"""Interactive sessions (`specs/processor/api-v1.md` §6): the WebSockets of a session's
member and processor, and the relay between them.

A session is a job (`jobs.session`) its creator keeps open while they work. The member's client
and the processor each open one WebSocket; the server relays every binary frame of one side to
the other, in order and as it is: sealed `session-message` small objects (YGG1 1.5 §4.4) under a
key the server never holds. Nothing is stored. Text frames are the server's own events
(`waiting`, `busy`, `connected`, `ended`).

**Relay across processes.** The two sockets may land in different API processes (uvicorn runs
several workers), so frames travel through PostgreSQL's ``LISTEN``/``NOTIFY``: each process holds
one listening connection (opened on its first session) and hands what arrives to its local
sockets by job and side. A frame is cut into notifications of at most ``_CHUNK`` bytes, sent in
one transaction, so it arrives whole and in order; notifications are transient (PostgreSQL keeps
them in memory until every listener read them), so ciphertext only passes through.

**The processor's frames wait for the member.** The two sides connect in either order, and a
notification nobody listens to is lost. The member's socket records itself (`session_seen_at`)
and sends `listening` only once its mailbox is open; until then the processor's socket holds the
first frame it read and reads no other. A member who does not come within ``MEMBER_SECONDS``
ends the session, so it never keeps a processor.

**One connection per side, ever.** A session's message numbers start from 0 on each side and do
not resume, so the member and the processor each connect once (`session_member_at`,
`session_processor_at`); a second connection is refused. The session ends, for both, when either
socket closes, when the member's sign-in session ends, after ``session_idle_seconds`` without a
message from the member, or when the job is cancelled or its lease is lost (`session_ended_at`).
A processor whose session ended completes the job; a session that never reached its processor is
cancelled. Lease expiry cancels a session rather than requeue it (``expiry``).

**Sharing a processor.** A processor serves a few sessions at a time (one by default). A member
whose session waits because the processor serves others is told so (`busy`), and a session quiet
for ``GIVE_WAY_SECONDS`` ends (`yielded`) when another one waits.
"""

import asyncio
import base64
import contextlib
import json
import logging
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, Literal

import psycopg
from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect
from psycopg_pool import AsyncConnectionPool
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from starlette.websockets import WebSocketState

from ygg_api import audit
from ygg_api.auth.cookies import ACCESS_COOKIE
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.sessions import authenticate as authenticate_member
from ygg_api.errors import ProblemError
from ygg_api.processors.api import authenticate as authenticate_processor
from ygg_api.processors.models import FINAL, LEASED, Job, JobStatus, ProcessorKind
from ygg_api.projects.authz import Permission, require
from ygg_api.settings import Settings

logger = logging.getLogger(__name__)

Side = Literal["member", "processor"]
OTHER: dict[Side, Side] = {"member": "processor", "processor": "member"}

MAX_MESSAGE_BYTES = 1 << 20
"""The largest message a side may send (`api-v1.md` §6.2)."""
CHANNEL = "ygg_session"
_CHUNK = 5400
"""Bytes of a frame per notification: base64 keeps it under PostgreSQL's 8000-byte payload."""
POLL_SECONDS = 5.0
"""How often a socket checks its job, its lease and (the member's) sign-in session."""
SEEN_SECONDS = 15.0
"""How often the member's socket records that the member is still there."""
STALE = timedelta(seconds=SEEN_SECONDS * 3)
"""A member's socket that has not recorded itself for this long is gone."""
MEMBER_SECONDS = 30.0
"""How long a connected processor waits for the member's socket."""
GIVE_WAY_SECONDS = 60.0
"""How long a session is quiet (the processor answered, the member sent nothing since) before it
gives way to one that waits for the same processor."""

# Close codes (`api-v1.md` §6.2).
UNAUTHENTICATED, FORBIDDEN, NOT_FOUND, CONFLICT = 4401, 4403, 4404, 4409


# --- The relay ---------------------------------------------------------------------------------


@dataclass
class _Mailbox:
    """What arrives for one local socket: frames (bytes) and events (dicts), in order."""

    queue: asyncio.Queue[bytes | dict[str, Any]] = field(default_factory=asyncio.Queue)
    parts: list[bytes] = field(default_factory=list)


class SessionHub:
    """This process's end of the relay: one listening connection and the local sockets."""

    def __init__(self, dsn: str, pool: AsyncConnectionPool) -> None:
        self._dsn = dsn
        self._pool = pool
        self._boxes: dict[tuple[uuid.UUID, Side], _Mailbox] = {}
        self._listener: psycopg.AsyncConnection[Any] | None = None
        self._reader: asyncio.Task[None] | None = None
        self._starting = asyncio.Lock()

    async def _listen(self) -> None:
        async with self._starting:
            if self._reader is not None and not self._reader.done():
                return
            connection = await psycopg.AsyncConnection.connect(self._dsn, autocommit=True)
            await connection.execute(f"LISTEN {CHANNEL}")
            self._listener = connection
            self._reader = asyncio.create_task(self._read(connection))

    async def _read(self, connection: psycopg.AsyncConnection[Any]) -> None:
        try:
            async for notification in connection.notifies():
                self._dispatch(notification.payload)
        except (psycopg.Error, OSError) as error:
            logger.warning("Session relay lost its listener", extra={"error": str(error)})
        finally:
            # Frames may have been lost: every local session ends.
            for box in self._boxes.values():
                box.queue.put_nowait({"event": "ended", "reason": "relay-lost"})
            with contextlib.suppress(psycopg.Error, OSError):
                await connection.close()

    def _dispatch(self, payload: str) -> None:
        job, side, kind, index, count, data = payload.split("|", 5)
        box = self._boxes.get((uuid.UUID(job), side))  # type: ignore[arg-type]
        if box is None:
            return
        if kind == "e":
            box.queue.put_nowait(json.loads(data))
            return
        box.parts.append(base64.b64decode(data))
        if int(index) + 1 == int(count):
            box.queue.put_nowait(b"".join(box.parts))
            box.parts.clear()

    async def open(self, job_id: uuid.UUID, side: Side) -> _Mailbox:
        """Starts receiving what is relayed to ``side`` of the session (before anything that
        could make the other side send)."""
        await self._listen()
        box = _Mailbox()
        self._boxes[(job_id, side)] = box
        return box

    def close(self, job_id: uuid.UUID, side: Side) -> None:
        self._boxes.pop((job_id, side), None)

    async def send(self, job_id: uuid.UUID, to: Side, item: bytes | dict[str, Any]) -> None:
        """Relays a frame or an event to ``to``, wherever its socket is."""
        if isinstance(item, dict):
            payloads = [f"{job_id}|{to}|e|0|1|{json.dumps(item, separators=(',', ':'))}"]
        else:
            chunks = [item[i : i + _CHUNK] for i in range(0, len(item), _CHUNK)] or [b""]
            payloads = [
                f"{job_id}|{to}|b|{n}|{len(chunks)}|{base64.b64encode(chunk).decode('ascii')}"
                for n, chunk in enumerate(chunks)
            ]
        async with self._pool.connection() as connection, connection.transaction():
            for payload in payloads:
                await connection.execute("SELECT pg_notify(%s, %s)", (CHANNEL, payload))

    async def aclose(self) -> None:
        if self._reader is not None:
            self._reader.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._reader
        if self._listener is not None:
            await self._listener.close()


async def notify_ended(hub: SessionHub, job_id: uuid.UUID, reason: str) -> None:
    """Tells both sides of a session that it ended (a cancelled job, say)."""
    for side in ("member", "processor"):
        with contextlib.suppress(psycopg.Error, OSError):
            await hub.send(job_id, side, {"event": "ended", "reason": reason})


# --- The sockets -------------------------------------------------------------------------------


class _Refused(Exception):
    def __init__(self, code: int, reason: str) -> None:
        super().__init__(reason)
        self.code = code
        self.reason = reason


def _refused(error: ProblemError) -> _Refused:
    code = {401: UNAUTHENTICATED, 403: FORBIDDEN, 404: NOT_FOUND}.get(error.status, CONFLICT)
    return _Refused(code, error.slug)


async def _close(websocket: WebSocket, code: int, reason: str) -> None:
    if websocket.client_state is WebSocketState.CONNECTED:
        with contextlib.suppress(RuntimeError, WebSocketDisconnect):
            await websocket.close(code=code, reason=reason)


async def _end(
    db: AsyncSession,
    job_id: uuid.UUID,
    *,
    actor: uuid.UUID | None,
    cancel: bool,
    tell: Callable[[], Awaitable[None]] | None = None,
) -> bool:
    """Marks the session ended; ``cancel`` cancels its job if it has not ended. Returns whether
    this call ended it (it had not ended before). When it does, ``tell`` relays why to the other
    side before the end is committed, so that side's next check cannot see the end first and
    report it without the reason."""
    job = await db.scalar(select(Job).where(Job.id == job_id).with_for_update())
    if job is None:
        return False
    first = job.session_ended_at is None
    if first:
        job.session_ended_at = datetime.now(UTC)
        if tell is not None:
            await tell()
    if cancel and job.status not in FINAL:
        job.status = JobStatus.CANCELLED
        await audit.append(
            db,
            audit.AuditAction.JOB_CANCEL,
            actor_id=actor,
            object_id=job.id,
            project_id=job.project_id,
            site_id=job.site_id,
        )
    await db.commit()
    return first


async def _busy(db: AsyncSession, job: uuid.UUID, processor: uuid.UUID) -> int | None:
    """How many sessions wait before queued session ``job`` when its processor is serving others;
    None when it serves none (it is off, or about to take this one)."""
    serving = await db.scalar(
        select(Job.id)
        .where(
            Job.processor_id == processor,
            Job.session.is_(True),
            Job.status.in_(LEASED),
            Job.lease_expires_at > datetime.now(UTC),
            Job.session_ended_at.is_(None),
            Job.id != job,
        )
        .limit(1)
    )
    if serving is None:
        return None
    # Claims take the oldest first (`api._try_claim`).
    return (
        await db.scalar(
            select(func.count()).where(
                Job.processor_id == processor,
                Job.session.is_(True),
                Job.status == JobStatus.QUEUED,
                Job.id < job,
            )
        )
        or 0
    )


async def _wanted(db: AsyncSession, processor: uuid.UUID) -> bool:
    """Whether a session waits for ``processor`` and none that ended is already making room. One
    that just connected does not count: a processor with room takes it at once."""
    moment = datetime.now(UTC)
    waiting = await db.scalar(
        select(func.count()).where(
            Job.processor_id == processor,
            Job.session.is_(True),
            Job.status == JobStatus.QUEUED,
            Job.session_member_at < moment - timedelta(seconds=POLL_SECONDS),
            Job.session_seen_at > moment - STALE,
        )
    )
    if not waiting:
        return False
    ending = await db.scalar(
        select(func.count()).where(
            Job.processor_id == processor,
            Job.session.is_(True),
            Job.status.in_(LEASED),
            Job.lease_expires_at > moment,
            Job.session_ended_at.is_not(None),
        )
    )
    return waiting > (ending or 0)


class _Relay:
    """One socket of a session: what it reads goes to the other side, what is relayed to it goes
    out, and its checks run every ``POLL_SECONDS`` until one side ends it."""

    def __init__(
        self,
        websocket: WebSocket,
        hub: SessionHub,
        sessionmaker: async_sessionmaker[AsyncSession],
        job_id: uuid.UUID,
        side: Side,
        box: _Mailbox,
    ) -> None:
        self.websocket = websocket
        self.hub = hub
        self.sessionmaker = sessionmaker
        self.job_id = job_id
        self.side = side
        self.box = box
        self.reason: str | None = None
        """Why this side ended the session, if it did (relayed to the other side)."""
        self.peer = False
        """The other side is connected (the member's socket: the processor)."""
        self.listening = asyncio.Event()
        """The member's mailbox is open: the processor's frames may go (the processor's socket)."""
        self.last_message = asyncio.get_running_loop().time()
        self.quiet_since: float | None = None
        """When the other side last sent something, if this side sent nothing since."""

    def end(self, reason: str) -> None:
        if self.reason is None:
            self.reason = reason

    async def inbound(self) -> None:
        while self.reason is None:
            message = await self.websocket.receive()
            if message["type"] == "websocket.disconnect":
                self.end(f"{self.side}-left")
                return
            data = message.get("bytes")
            if data is None:
                self.end("protocol")
                return
            if len(data) > MAX_MESSAGE_BYTES:
                self.end("too-large")
                return
            if self.side == "member" and not self.peer:
                self.end("protocol")
                return
            self.last_message = asyncio.get_running_loop().time()
            self.quiet_since = None
            if self.side == "processor":
                await self.listening.wait()
            await self.hub.send(self.job_id, OTHER[self.side], data)

    async def outbound(self) -> None:
        while self.reason is None:
            item = await self.box.queue.get()
            if isinstance(item, bytes):
                self.quiet_since = asyncio.get_running_loop().time()
                await self.websocket.send_bytes(item)
                continue
            event = item.get("event")
            if event == "connected":
                if not self.peer:
                    self.peer = True
                    self.last_message = asyncio.get_running_loop().time()
                    await self.websocket.send_json({"event": "connected"})
            elif event == "listening":
                self.listening.set()
            elif event in ("waiting", "busy"):
                if not self.peer:
                    await self.websocket.send_json(item)
            elif event == "ended":
                # Ended by the other side or the server: say so, without relaying it back.
                await self.websocket.send_json(item)
                self.reason = ""
                return

    async def checks(self, check: Callable[[AsyncSession], Awaitable[str | None]]) -> None:
        while self.reason is None:
            await asyncio.sleep(POLL_SECONDS)
            async with self.sessionmaker() as db:
                reason = await check(db)
            if reason is not None:
                self.end(reason)
                return

    async def run(self, check: Callable[[AsyncSession], Awaitable[str | None]]) -> None:
        tasks = [
            asyncio.create_task(self.inbound()),
            asyncio.create_task(self.outbound()),
            asyncio.create_task(self.checks(check)),
        ]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        for task in tasks:
            if not task.cancelled() and (error := task.exception()) is not None:
                if not isinstance(error, WebSocketDisconnect):
                    logger.warning(
                        "Session socket failed",
                        extra={"job": str(self.job_id), "side": self.side, "error": repr(error)},
                    )
                self.end(f"{self.side}-left")


router = APIRouter(tags=["sessions"])


@router.websocket("/projects/{project_id}/jobs/{job_id}/session")
async def member_session(websocket: WebSocket, project_id: uuid.UUID, job_id: uuid.UUID) -> None:
    """The member's end of an interactive session (`api-v1.md` §6.2): only the job's creator,
    from the web app's origin, once."""
    await websocket.accept()
    app = websocket.app
    settings: Settings = app.state.settings
    hub: SessionHub = app.state.sessions
    sessionmaker: async_sessionmaker[AsyncSession] = app.state.sessionmaker
    try:
        if websocket.headers.get("origin") not in {o.rstrip("/") for o in settings.web_origins}:
            raise _Refused(FORBIDDEN, "origin-not-allowed")
        async with sessionmaker() as db:
            try:
                auth = await authenticate_member(db, websocket.cookies.get(ACCESS_COOKIE))
                access = await require(db, auth.user, Permission.JOBS_RUN, project_id)
            except ProblemError as error:
                raise _refused(error) from None
            job = await db.scalar(select(Job).where(Job.id == job_id, Job.project_id == project_id))
            if job is None or (access.site_scope is not None and job.site_id != access.site_scope):
                raise _Refused(NOT_FOUND, "not-found")
            if job.created_by != auth.user.id:
                raise _Refused(FORBIDDEN, "forbidden")
            if not job.session:
                raise _Refused(CONFLICT, "not-a-session")
            if job.status in FINAL or job.session_ended_at is not None:
                raise _Refused(CONFLICT, "job-final")
            claimed = await db.execute(
                update(Job)
                .where(Job.id == job_id, Job.session_member_at.is_(None))
                .values(session_member_at=datetime.now(UTC))
            )
            if claimed.rowcount != 1:  # type: ignore[attr-defined]
                raise _Refused(CONFLICT, "already-connected")
            await db.commit()
            user_id, session_id = auth.user.id, auth.session.id
            processor_id = job.processor_id
    except _Refused as refused:
        await _close(websocket, refused.code, refused.reason)
        return

    box = await hub.open(job_id, "member")
    relay = _Relay(websocket, hub, sessionmaker, job_id, "member", box)
    try:
        # Listening from here on, so the processor's frames may come: recorded for a processor
        # that connects later, said to one that is already there.
        async with sessionmaker() as db:
            processor_at = await db.scalar(
                update(Job)
                .where(Job.id == job_id)
                .values(session_seen_at=datetime.now(UTC))
                .returning(Job.session_processor_at)
            )
            await db.commit()
        await hub.send(job_id, "processor", {"event": "listening"})
        if processor_at is not None:
            relay.peer = True
        told: dict[str, Any] = {"event": "connected" if relay.peer else "waiting"}
        await websocket.send_json(told)
        idle = settings.session_idle_seconds
        loop = asyncio.get_running_loop()
        seen = loop.time()

        async def check(db: AsyncSession) -> str | None:
            nonlocal seen, told
            now = loop.time()
            if now - relay.last_message > idle:
                return "idle"
            row = (
                await db.execute(select(Job.status, Job.session_ended_at).where(Job.id == job_id))
            ).one_or_none()
            if row is None or row.status in FINAL:
                return "cancelled"
            if row.session_ended_at is not None:
                return "ended"
            moment = datetime.now(UTC)
            active = await db.scalar(
                select(SessionRow.id).where(
                    SessionRow.id == session_id,
                    SessionRow.user_id == user_id,
                    SessionRow.revoked_at.is_(None),
                    SessionRow.expires_at > moment,
                )
            )
            if active is None:
                return "signed-out"
            if not relay.peer:
                ahead = await _busy(db, job_id, processor_id)
                if ahead is not None:
                    # Its turn comes: the wait is not the member's idleness.
                    relay.last_message = now
                state: dict[str, Any] = (
                    {"event": "waiting"} if ahead is None else {"event": "busy", "ahead": ahead}
                )
                if state != told:
                    told = state
                    box.queue.put_nowait(state)
            elif (
                relay.quiet_since is not None
                and now - relay.quiet_since > GIVE_WAY_SECONDS
                and await _wanted(db, processor_id)
            ):
                return "yielded"
            if now - seen >= SEEN_SECONDS:
                seen = now
                await db.execute(update(Job).where(Job.id == job_id).values(session_seen_at=moment))
                await db.commit()
            return None

        await relay.run(check)
    finally:
        hub.close(job_id, "member")
    reason = relay.reason or ""

    async def tell_processor() -> None:
        if reason:
            await hub.send(job_id, "processor", {"event": "ended", "reason": reason})

    async with sessionmaker() as db:
        # A session its processor never reached is cancelled; one it reached ends, and the
        # processor completes its job.
        await _end(db, job_id, actor=user_id, cancel=not relay.peer, tell=tell_processor)
    if reason:
        with contextlib.suppress(RuntimeError, WebSocketDisconnect):
            await websocket.send_json({"event": "ended", "reason": reason})
    await _close(websocket, 1000, reason or "ended")


@router.websocket("/processors/{processor_id}/jobs/{job_id}/session")
async def processor_session(
    websocket: WebSocket,
    processor_id: uuid.UUID,
    job_id: uuid.UUID,
    lease: Annotated[uuid.UUID | None, Query()] = None,
) -> None:
    """The processor's end of an interactive session (`api-v1.md` §6.2): with its bearer token
    and the job's current lease, once."""
    await websocket.accept()
    app = websocket.app
    settings: Settings = app.state.settings
    hub: SessionHub = app.state.sessions
    sessionmaker: async_sessionmaker[AsyncSession] = app.state.sessionmaker
    header = websocket.headers.get("authorization") or ""
    scheme, _, token = header.partition(" ")
    try:
        async with sessionmaker() as db:
            try:
                caller = await authenticate_processor(
                    db, settings, processor_id, token if scheme.lower() == "bearer" else None
                )
            except ProblemError as error:
                raise _refused(error) from None
            if caller.processor.kind is not ProcessorKind.PROCESSOR:
                raise _Refused(FORBIDDEN, "not-a-processor")
            job = await db.scalar(
                select(Job).where(Job.id == job_id, Job.processor_id == processor_id)
            )
            if job is None:
                raise _Refused(NOT_FOUND, "not-found")
            if not job.session:
                raise _Refused(CONFLICT, "not-a-session")
            if (
                job.lease_id != lease
                or job.status not in LEASED
                or job.lease_expires_at is None
                or job.lease_expires_at <= datetime.now(UTC)
            ):
                raise _Refused(CONFLICT, "lease-lost")
            if job.session_ended_at is not None:
                raise _Refused(CONFLICT, "job-final")
            claimed = await db.execute(
                update(Job)
                .where(Job.id == job_id, Job.session_processor_at.is_(None))
                .values(session_processor_at=datetime.now(UTC))
            )
            if claimed.rowcount != 1:  # type: ignore[attr-defined]
                raise _Refused(CONFLICT, "already-connected")
            await db.commit()
    except _Refused as refused:
        await _close(websocket, refused.code, refused.reason)
        return

    box = await hub.open(job_id, "processor")
    relay = _Relay(websocket, hub, sessionmaker, job_id, "processor", box)
    relay.peer = True
    try:
        await hub.send(job_id, "member", {"event": "connected"})
        async with sessionmaker() as db:
            if await db.scalar(select(Job.session_seen_at).where(Job.id == job_id)) is not None:
                relay.listening.set()
        loop = asyncio.get_running_loop()
        connected = loop.time()

        async def check(db: AsyncSession) -> str | None:
            row = (
                await db.execute(
                    select(
                        Job.status,
                        Job.lease_id,
                        Job.lease_expires_at,
                        Job.session_ended_at,
                        Job.session_member_at,
                        Job.session_seen_at,
                    ).where(Job.id == job_id)
                )
            ).one_or_none()
            moment = datetime.now(UTC)
            if row is None or row.status is JobStatus.CANCELLED:
                return "cancelled"
            if (
                row.lease_id != lease
                or row.status not in LEASED
                or row.lease_expires_at is None
                or row.lease_expires_at <= moment
            ):
                return "lease-lost"
            if row.session_ended_at is not None:
                return "ended"
            if not relay.listening.is_set() and loop.time() - connected > MEMBER_SECONDS:
                return "member-left"
            # The member's socket records itself every SEEN_SECONDS; a process that stopped
            # (crashed) leaves it stale.
            seen = row.session_seen_at or row.session_member_at
            if row.session_member_at is not None and seen is not None and moment - seen > STALE:
                return "member-left"
            return None

        await relay.run(check)
    finally:
        hub.close(job_id, "processor")
    reason = relay.reason or ""

    async def tell_member() -> None:
        if reason:
            await hub.send(job_id, "member", {"event": "ended", "reason": reason})

    async with sessionmaker() as db:
        await _end(db, job_id, actor=None, cancel=False, tell=tell_member)
    if reason:
        with contextlib.suppress(RuntimeError, WebSocketDisconnect):
            await websocket.send_json({"event": "ended", "reason": reason})
    await _close(websocket, 1000, reason or "ended")
