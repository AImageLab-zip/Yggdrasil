"""`ygg-worker` and the API's pool when the database goes away and comes back.

The worker runs as its own process, as in production, on the test database through a proxy that
can refuse connections (a stopped server) or swallow what they carry (one that hangs, or a cut-off
host). Its grace is seconds here, a minute in production.
"""

import asyncio
import os
import sys
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path

import pytest
from psycopg_pool import PoolTimeout
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ygg_api import admin, db, jobs
from ygg_api.settings import Settings

GRACE = 6.0
WORKER = f"""
import asyncio
from ygg_api import jobs

@jobs.app.task(name="tests.endless", queue=jobs.PURGE_QUEUE)
async def endless():
    await asyncio.Event().wait()

@jobs.app.task(name="tests.nothing")
async def nothing():
    pass

jobs.GRACE_SECONDS = {GRACE}
jobs.HEARTBEAT_SECONDS = 1.0
jobs.RETRY_SECONDS = 0.5
jobs.main()
"""


class Proxy:
    """The database's address, for a server that can be made to disappear."""

    def __init__(self, host: str, port: int) -> None:
        self.target = (host, port)
        self.port = 0
        self._server: asyncio.Server | None = None
        self._streams: set[asyncio.StreamWriter] = set()
        self._flowing = asyncio.Event()
        self._flowing.set()

    async def start(self) -> None:
        self._flowing.set()
        self._server = await asyncio.start_server(self._serve, "127.0.0.1", self.port)
        self.port = self._server.sockets[0].getsockname()[1]

    async def stop(self) -> None:
        """Refuse connections and close the ones there are."""
        if self._server is not None:
            self._server.close()
            self._server = None
        for stream in list(self._streams):
            stream.close()

    def hang(self) -> None:
        """Accept connections, answer nothing."""
        self._flowing.clear()

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        up_reader, up_writer = await asyncio.open_connection(*self.target)
        pair = {writer, up_writer}
        self._streams |= pair

        async def pump(source: asyncio.StreamReader, sink: asyncio.StreamWriter) -> None:
            while data := await source.read(65536):
                await self._flowing.wait()
                sink.write(data)
                await sink.drain()

        pumps = [
            asyncio.create_task(pump(reader, up_writer)),
            asyncio.create_task(pump(up_reader, writer)),
        ]
        try:
            await asyncio.wait(pumps, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in pumps:
                task.cancel()
            await asyncio.gather(*pumps, return_exceptions=True)
            for stream in pair:
                stream.close()
            self._streams -= pair


@pytest.fixture
async def proxy(settings: Settings) -> AsyncIterator[Proxy]:
    url = make_url(settings.database_url)
    found = Proxy(url.host or "127.0.0.1", url.port or 5432)
    await found.start()
    try:
        yield found
    finally:
        await found.stop()


@pytest.fixture
def through_proxy(settings: Settings, proxy: Proxy, tmp_path: Path) -> Settings:
    url = make_url(settings.database_url).set(host="127.0.0.1", port=proxy.port)
    return settings.model_copy(
        update={
            "database_url": url.render_as_string(hide_password=False),
            "worker_alive_file": tmp_path / "alive",
        }
    )


@asynccontextmanager
async def worker(settings: Settings, log: Path) -> AsyncIterator[asyncio.subprocess.Process]:
    env = {
        **os.environ,
        "YGG_DATABASE_URL": settings.database_url,
        "YGG_WORKER_ALIVE_FILE": str(settings.worker_alive_file),
    }
    root = Path(__file__).parents[3]  # deploy/dev.env is read from there
    with log.open("ab") as out:
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-c", WORKER, env=env, cwd=root, stdout=out, stderr=out
        )
    try:
        yield process
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


async def until(done: Callable[[], Awaitable[bool]], seconds: float = 30) -> None:
    async with asyncio.timeout(seconds):
        while not await done():  # noqa: ASYNC110 (what is awaited is in the database)
            await asyncio.sleep(0.2)


@pytest.fixture
def heartbeats(sessionmaker: async_sessionmaker[AsyncSession]) -> Callable[[], Awaitable[bool]]:
    async def both() -> bool:
        async with sessionmaker() as session:
            found: int | None = await session.scalar(
                text(
                    "SELECT count(*) FROM procrastinate_workers"
                    " WHERE last_heartbeat > now() - interval '3 seconds'"
                )
            )
        return found == len(jobs.WORKERS)

    return both


async def status_of(sessionmaker: async_sessionmaker[AsyncSession], task: str) -> str | None:
    async with sessionmaker() as session:
        found: str | None = await session.scalar(
            text("SELECT status::text FROM procrastinate_jobs WHERE task_name = :task"),
            {"task": task},
        )
    return found


async def defer(sessionmaker: async_sessionmaker[AsyncSession], task: str, queue: str) -> None:
    async with sessionmaker() as session:
        await session.execute(
            text(
                "INSERT INTO procrastinate_jobs (queue_name, task_name, args)"
                " VALUES (:queue, :task, '{}')"
            ),
            {"queue": queue, "task": task},
        )
        await session.commit()


@pytest.fixture
def short_grace(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(jobs, "GRACE_SECONDS", GRACE)


@pytest.mark.usefixtures("short_grace")
async def test_the_worker_ends_when_the_database_hangs_and_starts_again_once_it_is_back(
    proxy: Proxy,
    through_proxy: Settings,
    heartbeats: Callable[[], Awaitable[bool]],
    sessionmaker: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    log = tmp_path / "worker.log"

    async def healthy() -> bool:
        return admin.worker_alive(through_proxy)

    assert not await healthy()
    async with worker(through_proxy, log) as process:
        await until(heartbeats)
        proxy.hang()
        # Without the watchdog it waits for the answers for ever.
        assert await asyncio.wait_for(process.wait(), GRACE + 10) == 1
    assert "No sign of life from the job workers" in log.read_text()

    # Compose starts it again while the database is still away: it waits, quietly.
    await proxy.stop()
    log.unlink()
    async with worker(through_proxy, log) as process:
        await asyncio.sleep(GRACE + 3)
        assert process.returncode is None
        assert not await healthy()
        assert len(log.read_text().splitlines()) < 5, log.read_text()

        await proxy.start()
        await until(healthy)
        await defer(sessionmaker, "tests.nothing", "default")

        async def ran() -> bool:
            return await status_of(sessionmaker, "tests.nothing") == "succeeded"

        await until(ran)
        process.terminate()
        assert await asyncio.wait_for(process.wait(), 20) == 0


async def test_the_worker_ends_though_a_job_does_not(
    proxy: Proxy,
    through_proxy: Settings,
    heartbeats: Callable[[], Awaitable[bool]],
    sessionmaker: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    """One worker's loop dies with its connection, the other waits for its job for ever: the
    process stayed, with nothing running."""
    await defer(sessionmaker, "tests.endless", jobs.PURGE_QUEUE)
    async with worker(through_proxy, tmp_path / "worker.log") as process:
        await until(heartbeats)

        async def running() -> bool:
            return await status_of(sessionmaker, "tests.endless") == "doing"

        await until(running)
        await proxy.stop()
        assert await asyncio.wait_for(process.wait(), GRACE + 10) == 1


async def test_a_worker_that_stops_by_itself_is_an_error(
    monkeypatch: pytest.MonkeyPatch, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    """Procrastinate ends a worker without an exception when its listener fails."""

    async def ended(self: object) -> None:
        del self

    monkeypatch.setattr("procrastinate.worker.Worker.run", ended)
    with pytest.raises(RuntimeError, match="stopped by itself"):
        await jobs.run_workers(jobs.app)


async def test_the_api_reconnects_soon_after_a_long_outage(
    proxy: Proxy, through_proxy: Settings
) -> None:
    """The pool tries again less and less often: after an hour down it must not take minutes."""
    async with db.open_database(through_proxy) as pool:
        assert pool.reconnect_timeout <= 15
        pool.reconnect_timeout = 1.0  # the outage outlasts it
        async with pool.connection() as connection:
            await connection.execute("SELECT 1")
        await proxy.stop()
        for _ in range(3):
            with pytest.raises(PoolTimeout):
                async with pool.connection(timeout=1.5):
                    pass
        await proxy.start()
        started = time.monotonic()
        async with pool.connection(timeout=20) as connection:
            await connection.execute("SELECT 1")
        assert time.monotonic() - started < 15
