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
