"""Background jobs (Procrastinate) on the shared psycopg pool.

Tasks are declared on the module-level ``app`` (``@app.task``). Enqueue them with ``defer`` so
the job row is written in the caller's transaction: a job whose transaction rolls back never
exists, so it never runs.

``ygg-worker`` runs three workers in one process (``run_workers``): the housekeeping that may take
long (`PURGE_QUEUE`) and the emails to many people (`BULK_QUEUE`) have their own, so that they never
hold back a sign-in code or the leases' expiry.
Several jobs therefore run at once: a task that must not overlap itself takes ``**alone(name)``.

``ygg-worker`` either works or ends. It waits for a database that is not there yet; once it runs,
a `Watchdog` ends the process when a worker stopped by itself or the database shows no heartbeat
of theirs for a minute, so that Compose starts it again.
"""

import asyncio
import logging
import os
import threading
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, TypedDict

import procrastinate
import psycopg
from procrastinate import signals
from procrastinate.tasks import Task
from procrastinate.worker import Worker
from psycopg_pool import AsyncConnectionPool
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import db, telemetry
from ygg_api.logs import configure_logging
from ygg_api.settings import Settings, get_settings

logger = logging.getLogger(__name__)

# The worker imports these modules so their tasks are registered.
TASK_MODULES = [
    "ygg_api.annotations.sessions",
    "ygg_api.auth.otp",
    "ygg_api.auth.second_step_notices",
    "ygg_api.auth.housekeeping",
    "ygg_api.auth.notices",
    "ygg_api.projects.notify",
    "ygg_api.projects.appointments",
    "ygg_api.projects.notices",
    "ygg_api.projects.demo",
    "ygg_api.projects.server",
    "ygg_api.processors.expiry",
    "ygg_api.processors.autorun",
    "ygg_api.exports.expiry",
    "ygg_api.exports.sweep",
    "ygg_api.exports.notify",
    "ygg_api.instance.purge",
    "ygg_api.instance.requests",
    "ygg_api.instance.notices",
    "ygg_api.instance.alerts",
    "ygg_api.instance.disk",
    "ygg_api.instance.maintenance",
    "ygg_api.plugins.notify",
    "ygg_api.instance.legal",
    "ygg_api.instance.retention",
    "ygg_api.instance.unused_accounts",
    "ygg_api.instance.update_emails",
]

app = procrastinate.App(connector=procrastinate.PsycopgConnector(), import_paths=TASK_MODULES)

PURGE_QUEUE = "purge"
"""The queue of sweeps, purges and retention, whose time grows with the data they go through."""
BULK_QUEUE = "bulk"
"""The queue of emails to many people at once, one after the other."""
WORKERS = {"default": 4, PURGE_QUEUE: 1, BULK_QUEUE: 1}
"""Each queue's worker, and how many of its jobs run at once: a slow mail server holds one place,
not the queue. With a listening connection per worker and one per job, within the pool's default
size (``database_pool_max_size``, 10)."""


class Alone(TypedDict):
    lock: str
    queueing_lock: str


def alone(name: str) -> Alone:
    """Options of a periodic task that never runs twice at once (`lock`), nor waits twice
    (`queueing_lock`). A job whose worker was killed keeps its lock until
    ``instance.purge.recover_jobs`` ends it."""
    return {"lock": name, "queueing_lock": name}


@asynccontextmanager
async def open_jobs(pool: AsyncConnectionPool) -> AsyncIterator[procrastinate.App]:
    """Bind ``app`` to ``pool`` for the lifetime of the block.

    A fresh connector per block means a closed pool is never reused.
    """
    with app.replace_connector(procrastinate.PsycopgConnector()) as bound:
        await bound.open_async(pool)
        try:
            yield bound
        finally:
            await bound.close_async()


@asynccontextmanager
async def session() -> AsyncIterator[AsyncSession]:
    """A database session for a running task, on the pool ``app`` is bound to."""
    connector = app.connector
    if not isinstance(connector, procrastinate.PsycopgConnector):
        raise TypeError("The job app is not bound to a psycopg pool")
    engine = db.create_engine(connector.pool)
    try:
        async with db.create_sessionmaker(engine)() as task_session:
            yield task_session
    finally:
        await engine.dispose()


async def defer(
    session: AsyncSession,
    task: Task[Any, Any, Any],
    *,
    delay_seconds: int | None = None,
    **kwargs: Any,
) -> int:
    """Enqueue ``task`` inside ``session``'s transaction. It runs only once that commits, and
    not before ``delay_seconds`` have passed when given."""
    connection = await db.driver_connection(session)
    if delay_seconds is None:
        return await task.configure(connection=connection).defer_async(**kwargs)
    return await task.configure(
        connection=connection, schedule_in={"seconds": delay_seconds}
    ).defer_async(**kwargs)


GRACE_SECONDS = 60.0
"""How long `ygg-worker` may go without a sign of life (`Watchdog`)."""
HEARTBEAT_SECONDS = 10.0
"""How often each worker writes its heartbeat (Procrastinate's default)."""
RETRY_SECONDS = 5.0
"""How often a starting worker looks for a database that is not there."""


class Watchdog(threading.Thread):
    """Ends the process, with an error, once nobody fed it for ``grace`` seconds.

    A thread and ``os._exit``, not an exception in the event loop: what it guards against (a query
    whose answer never comes, a job that never ends, clean-up that waits for either) would hold an
    orderly exit too. The jobs it cuts short are recovered (``instance.purge.recover_jobs``).

    Each feed also touches ``alive_file``, whose age the container's health check reads
    (``ygg-admin check-worker``).
    """

    def __init__(self, grace: float, alive_file: Path | None = None) -> None:
        super().__init__(name="watchdog", daemon=True)
        self._grace = grace
        self._alive_file = alive_file
        self._fed = time.monotonic()
        self._disarmed = threading.Event()

    def feed(self, *, alive: bool = True) -> None:
        """Start the grace again; without ``alive`` the health check hears nothing of it."""
        self._fed = time.monotonic()
        if alive and self._alive_file is not None:
            self._alive_file.touch()

    def disarm(self) -> None:
        self._disarmed.set()

    def run(self) -> None:
        while not self._disarmed.wait(min(1.0, self._grace / 4)):
            if time.monotonic() - self._fed > self._grace:
                # On its own thread: with the log's reader stuck, writing to it would block.
                message = "No sign of life from the job workers: ending the process"
                threading.Thread(target=logger.critical, args=(message,), daemon=True).start()
                time.sleep(1)
                os._exit(1)


async def _watch(bound: procrastinate.App, workers: list[Worker], watchdog: Watchdog) -> None:
    """Feed the watchdog while the database has a recent heartbeat of every worker. A query that
    fails or never returns feeds nothing."""
    while True:
        try:
            row = await bound.connector.execute_query_one_async(
                "SELECT count(*) AS alive FROM procrastinate_workers WHERE id = ANY(%(ids)s)"
                " AND last_heartbeat > now() - make_interval(secs => %(age)s)",
                ids=[worker.worker_id for worker in workers if worker.worker_id is not None],
                age=3 * HEARTBEAT_SECONDS,
            )
        except procrastinate.exceptions.ConnectorException:
            logger.warning("The database does not answer the job workers")
        else:
            if row["alive"] == len(workers):
                watchdog.feed()
        await asyncio.sleep(HEARTBEAT_SECONDS / 2)


async def run_workers(bound: procrastinate.App, watchdog: Watchdog | None = None) -> None:
    """Run every queue's worker (`WORKERS`) until a signal or a cancellation, which let their jobs
    finish. When one of them stops by itself the others stop too and this raises, so that whoever
    started the process sees it end and starts it again; jobs then have what is left of
    ``watchdog``'s grace to finish."""
    bound.perform_import_paths()  # type: ignore[no-untyped-call]
    workers = [
        Worker(
            bound,
            queues=[queue],
            name=queue,
            concurrency=concurrency,
            install_signal_handlers=False,
            update_heartbeat_interval=HEARTBEAT_SECONDS,
            worker_middleware=[telemetry.job_middleware],
        )
        for queue, concurrency in WORKERS.items()
    ]
    runs = [asyncio.create_task(worker.run()) for worker in workers]  # type: ignore[no-untyped-call]
    watch = asyncio.create_task(_watch(bound, workers, watchdog)) if watchdog else None
    stopping = False
    requested = False

    def stop() -> None:
        # Once: a worker cancelled again would leave the jobs it is finishing.
        nonlocal stopping
        if not stopping:
            stopping = True
            for run in runs:
                run.cancel()

    def request_stop() -> None:
        nonlocal requested
        requested = True
        if watchdog:
            watchdog.disarm()
        stop()

    with signals.on_stop(request_stop):
        try:
            await asyncio.wait(runs, return_when=asyncio.FIRST_COMPLETED)
        except asyncio.CancelledError:
            request_stop()
            raise
        finally:
            stop()
            if watch:
                watch.cancel()
            ended = await asyncio.gather(*runs, return_exceptions=True)
    for outcome in ended:
        if isinstance(outcome, Exception):  # not the cancellation of a requested stop
            raise outcome
    if not requested:
        # Procrastinate ends a worker without an error when its listening connection fails.
        raise RuntimeError("A job worker stopped by itself")


async def _wait_for_database(settings: Settings, watchdog: Watchdog) -> None:
    """Return once the database answers. Waiting here, and not in a restart every half minute,
    keeps a long outage to one line of the log."""
    waiting = False
    while True:
        try:
            connection = await psycopg.AsyncConnection.connect(
                settings.database_dsn, **db.CONNECTION_OPTIONS
            )
        except psycopg.OperationalError:
            if not waiting:
                logger.warning("The database is not available: waiting for it")
            waiting = True
            watchdog.feed(alive=False)
            await asyncio.sleep(RETRY_SECONDS)
        else:
            await connection.close()
            if waiting:
                logger.info("The database is available")
            return


async def _run_worker(watchdog: Watchdog) -> None:
    # Imported here: it imports the project modules, which import this one.
    from ygg_api.instance import project_keys

    await _wait_for_database(get_settings(), watchdog)
    async with db.open_database(get_settings()) as pool, open_jobs(pool) as bound:
        async with session() as task_session:
            await project_keys.announce(task_session, get_settings())
        await run_workers(bound, watchdog)


def main() -> None:
    """``ygg-worker``: run jobs until SIGINT or SIGTERM."""
    settings = get_settings()
    configure_logging(settings.log_level)
    telemetry.configure(settings, "ygg-worker")
    logger.info("Worker starting")
    watchdog = Watchdog(GRACE_SECONDS, settings.worker_alive_file)
    watchdog.start()
    asyncio.run(_run_worker(watchdog))
