import asyncio
import subprocess
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import procrastinate
from fastapi import FastAPI
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ygg_api import jobs
from ygg_api.instance import purge

runs: list[str] = []


@jobs.app.task(name="tests.record_run")
async def record_run(marker: str) -> None:
    runs.append(marker)


async def test_job_enqueued_in_a_rolled_back_transaction_never_runs(app: FastAPI) -> None:
    sessionmaker: async_sessionmaker[AsyncSession] = app.state.sessionmaker
    runs.clear()

    async with sessionmaker() as session:
        await jobs.defer(session, record_run, marker="rolled back")
        await session.rollback()
    async with sessionmaker() as session:
        await jobs.defer(session, record_run, marker="committed")
        await session.commit()

    async with sessionmaker() as session:
        queued = await session.scalar(text("SELECT count(*) FROM procrastinate_jobs"))
    assert queued == 1

    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)
    assert runs == ["committed"]


@jobs.app.task(name="tests.retried", retry=procrastinate.RetryStrategy(max_attempts=3))
async def retried() -> None:
    pass


async def test_jobs_of_a_stopped_worker_are_recovered(app: FastAPI) -> None:
    """A deploy that kills the worker mid-job leaves the job `doing`: the purge sweep queues it
    again when its task retries, and marks it failed otherwise (a periodic task with a lock)."""
    sessionmaker: async_sessionmaker[AsyncSession] = app.state.sessionmaker
    async with sessionmaker() as db:
        await db.execute(text("DELETE FROM procrastinate_jobs"))
        gone = await db.scalar(
            text(
                "INSERT INTO procrastinate_workers (last_heartbeat) "
                "VALUES (now() - interval '1 hour') RETURNING id"
            )
        )
        alive = await db.scalar(
            text("INSERT INTO procrastinate_workers DEFAULT VALUES RETURNING id")
        )
        rows = [
            ("tests.retried", None, gone),
            ("instance.purge_sweep", "instance.purge_sweep", gone),
            ("tests.record_run", None, alive),
        ]
        for task, lock, worker in rows:
            await db.execute(
                text(
                    "INSERT INTO procrastinate_jobs "
                    "(queue_name, task_name, queueing_lock, args, status, worker_id, attempts) "
                    "VALUES ('default', :task, :lock, '{}', 'doing', :worker, 0)"
                ),
                {"task": task, "lock": lock, "worker": worker},
            )
        await db.commit()

    assert await purge.recover_stalled_jobs(jobs.app) == (1, 1)

    async with sessionmaker() as db:
        found = await db.execute(text("SELECT task_name, status FROM procrastinate_jobs"))
        states: dict[str, str] = {task: status for task, status in found.all()}
        await db.execute(text("DELETE FROM procrastinate_jobs"))
        await db.execute(text("DELETE FROM procrastinate_workers"))
        await db.commit()
    assert states == {
        "tests.retried": "todo",
        "instance.purge_sweep": "failed",
        # A live worker's job is still running.
        "tests.record_run": "doing",
    }


started = asyncio.Event()
release = asyncio.Event()
quick_ran = asyncio.Event()
finished: list[str] = []


@jobs.app.task(name="tests.long_purge", queue=jobs.PURGE_QUEUE)
async def long_purge() -> None:
    started.set()
    await release.wait()
    finished.append("long")


@jobs.app.task(name="tests.quick")
async def quick() -> None:
    quick_ran.set()


@asynccontextmanager
async def running_workers() -> AsyncIterator[asyncio.Task[None]]:
    """`ygg-worker`'s workers, with their events new for this test's loop."""
    global started, release, quick_ran
    started, release, quick_ran = asyncio.Event(), asyncio.Event(), asyncio.Event()
    finished.clear()
    workers = asyncio.create_task(jobs.run_workers(jobs.app))
    try:
        yield workers
    finally:
        release.set()
        workers.cancel()
        await asyncio.gather(workers, return_exceptions=True)


async def test_a_long_purge_does_not_hold_back_the_other_jobs(app: FastAPI) -> None:
    """The purge sweep once took ten minutes, and an invitation's email waited for it."""
    sessionmaker: async_sessionmaker[AsyncSession] = app.state.sessionmaker
    async with sessionmaker() as db:
        await jobs.defer(db, long_purge)
        await db.commit()
    async with running_workers() as workers:
        await asyncio.wait_for(started.wait(), 20)
        async with sessionmaker() as db:
            await jobs.defer(db, quick)
            await db.commit()
        await asyncio.wait_for(quick_ran.wait(), 20)
        assert finished == []  # The long one still runs.

        # A stop lets it finish.
        workers.cancel()
        await asyncio.sleep(0.2)
        assert not workers.done()
        release.set()
        await asyncio.wait([workers], timeout=20)
        assert workers.done() and finished == ["long"]


def test_the_worker_knows_every_task_the_api_queues() -> None:
    """The worker imports ``TASK_MODULES`` only: a task it does not know fails there, unseen by
    tests that run jobs in a process where the whole API is loaded."""
    script = (
        "from ygg_api import jobs; jobs.app.perform_import_paths(); known = set(jobs.app.tasks); "
        "import ygg_api.app; print(*sorted(set(jobs.app.tasks) - known))"
    )
    ran = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, check=True)  # noqa: S603
    assert ran.stdout.split() == []


def test_every_queue_has_a_worker_and_no_periodic_task_overlaps_itself() -> None:
    jobs.app.perform_import_paths()  # type: ignore[no-untyped-call]
    ours = [task for task in jobs.app.tasks.values() if task.queue != "builtin"]
    assert {task.queue for task in ours} == set(jobs.WORKERS)
    periodic = {each.task for each in jobs.app.periodic_registry.periodic_tasks.values()}
    assert len(periodic) >= 12
    # Recovery frees the locks of jobs that were cut short, so it cannot wait for one itself.
    assert {task.name for task in periodic if task.lock is None} == {"instance.recover_jobs"}
    assert all(task.queueing_lock for task in periodic)
    long = {"instance.purge_sweep", "instance.reconcile_storage", "instance.retention_sweep"}
    assert {task.queue for task in ours if task.name in long | {"exports.sweep"}} == {
        jobs.PURGE_QUEUE
    }


async def test_a_lock_a_stopped_worker_left_is_freed(app: FastAPI) -> None:
    """A deploy kills the worker mid-sweep: the lock its job holds must not stop the next ones."""
    sessionmaker: async_sessionmaker[AsyncSession] = app.state.sessionmaker
    name = "instance.purge_sweep"
    async with sessionmaker() as db:
        await db.execute(text("DELETE FROM procrastinate_jobs"))
        await db.execute(
            text(
                "INSERT INTO procrastinate_jobs (queue_name, task_name, lock, queueing_lock, args,"
                " status) VALUES ('purge', :task, :lock, :queueing, '{}', 'doing')"
            ),
            {"task": name, "lock": name, "queueing": name},
        )
        await jobs.defer(db, purge.recover_jobs, timestamp=0)
        await db.commit()
    await jobs.app.run_worker_async(
        queues=["default"], wait=False, install_signal_handlers=False, listen_notify=False
    )
    async with sessionmaker() as db:
        left = await db.scalar(
            text("SELECT count(*) FROM procrastinate_jobs WHERE status = 'doing' AND lock = :name"),
            {"name": name},
        )
    assert left == 0
