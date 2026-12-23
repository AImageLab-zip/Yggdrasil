"""Background jobs (Procrastinate) on the shared psycopg pool.

Tasks are declared on the module-level ``app`` (``@app.task``). Enqueue them with ``defer`` so
the job row is written in the caller's transaction: a job whose transaction rolls back never
exists, so it never runs.

``ygg-worker`` runs two workers in one process (``run_workers``): the housekeeping that may take
long (`PURGE_QUEUE`) has its own, so that it never holds back an email or the leases' expiry.
Several jobs therefore run at once: a task that must not overlap itself takes ``**alone(name)``.
"""

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any, TypedDict

import procrastinate
from procrastinate import signals
from procrastinate.tasks import Task
from psycopg_pool import AsyncConnectionPool
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import db, telemetry
from ygg_api.logs import configure_logging
from ygg_api.settings import get_settings

# The worker imports these modules so their tasks are registered.
TASK_MODULES = [
    "ygg_api.annotations.sessions",
    "ygg_api.auth.otp",
    "ygg_api.auth.housekeeping",
    "ygg_api.auth.notices",
    "ygg_api.projects.notify",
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
    "ygg_api.instance.maintenance",
    "ygg_api.plugins.notify",
    "ygg_api.instance.legal",
    "ygg_api.instance.retention",
]

app = procrastinate.App(connector=procrastinate.PsycopgConnector(), import_paths=TASK_MODULES)

PURGE_QUEUE = "purge"
"""The queue of sweeps, purges and retention, whose time grows with the data they go through."""
WORKERS = {"default": 4, PURGE_QUEUE: 1}
"""Each queue's worker, and how many of its jobs run at once: a slow mail server holds one place,
not the queue. With a listening connection per worker and one per job, well within the pool's
default size (``database_pool_max_size``, 10)."""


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


async def run_workers(bound: procrastinate.App) -> None:
    """Run every queue's worker (`WORKERS`) until a signal, or until one of them stops by itself:
    the others then finish their jobs and stop too, so that whoever started the process sees
    it end and starts it again."""
    workers = [
        asyncio.create_task(
            bound.run_worker_async(
                queues=[queue],
                name=queue,
                concurrency=concurrency,
                install_signal_handlers=False,
                worker_middleware=[telemetry.job_middleware],
            )
        )
        for queue, concurrency in WORKERS.items()
    ]
    stopping = asyncio.Event()

    def stop() -> None:
        # Once: a worker cancelled again would leave the jobs it is finishing.
        if not stopping.is_set():
            stopping.set()
            for worker in workers:
                worker.cancel()

    with signals.on_stop(stop):
        try:
            await asyncio.wait(workers, return_when=asyncio.FIRST_COMPLETED)
        finally:
            stop()
            ended = await asyncio.gather(*workers, return_exceptions=True)
    for outcome in ended:
        if isinstance(outcome, Exception):  # not the cancellation of a requested stop
            raise outcome


async def _run_worker() -> None:
    # Imported here: it imports the project modules, which import this one.
    from ygg_api.instance import project_keys

    async with db.open_database(get_settings()) as pool, open_jobs(pool) as bound:
        async with session() as task_session:
            await project_keys.announce(task_session, get_settings())
        await run_workers(bound)


def main() -> None:
    """``ygg-worker``: run jobs until SIGINT or SIGTERM."""
    configure_logging(get_settings().log_level)
    telemetry.configure(get_settings(), "ygg-worker")
    logging.getLogger(__name__).info("Worker starting")
    asyncio.run(_run_worker())
