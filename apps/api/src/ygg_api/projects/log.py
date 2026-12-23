"""The project's signed log (specs/ygg1 §13 and §14) on the server side.

Records and signatures are stored exactly as received. Before appending, the server replays the
log with the reference implementation (`yggdrasil_processor.crypto`): the record must continue
the head (compare-and-swap, 409 otherwise), be signed by an admin of the replayed admin set and
follow every replay rule. Clients replay and verify the log themselves; this is defence in
depth, not the trust anchor.

The replayed state is cached per process, so an append replays only the records added
since, not the whole log with every signature. A cached state is used only while the record at
its head is still stored with the same hash: a transaction that appended and then rolled back,
or another process that appended meanwhile, never leaves a stale state in use.
"""

import uuid
from collections import OrderedDict
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth.models import User
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.projects.models import LogRecord, Project
from ygg_api.schema import UUID7, ApiModel, Base64Bytes, byte_length
from yggdrasil_processor.crypto import (
    LogState,
    Record,
    Ygg1Error,
    decode_record,
    record_hash,
    replay_log,
)

MAX_RECORD_BYTES = 4096
CACHED_LOGS = 512
"""Replayed states kept per process, least recently used first out."""

_states: OrderedDict[uuid.UUID, LogState] = OrderedDict()


class SignedRecord(ApiModel):
    """A signed log record (`SignedRecord` in specs/common)."""

    record: Annotated[Base64Bytes, byte_length(1, MAX_RECORD_BYTES)]
    """The record's exact bytes (specs/ygg1 §13.1)."""
    signature: Annotated[Base64Bytes, byte_length(64, 64)]
    """Ed25519 signature over `record`."""
    signer: UUID7
    """User ID of the signing admin; equals the record's signer. The project ID for a record
    the server signs in an open project (specs/ygg1 1.11, 1.16)."""


class LogEntry(SignedRecord):
    seq: int
    type: str
    logged_at: datetime
    """When the server stored the record. Not signed: clients show it with key changes."""


_SLUGS = {"malformed": "record-malformed", "authentication-failed": "record-signature"}


def _refused(error: Ygg1Error) -> ProblemError:
    return ProblemError(422, _SLUGS.get(error.code, "record-rejected"), str(error))


def decode(signed: SignedRecord, project: Project, signer: User) -> Record:
    """Decode a record ``signer`` submits to ``project``; it must be theirs and the project's."""
    try:
        record = decode_record(signed.record)
    except Ygg1Error as error:
        raise _refused(error) from None
    if record.project_id != str(project.id):
        raise ProblemError(422, "record-rejected", "The record belongs to another project.")
    if record.signer != str(signed.signer) or signed.signer != signer.id:
        raise ProblemError(422, "record-rejected", "Submit only records you signed yourself.")
    return record


async def _cached(db: AsyncSession, project_id: uuid.UUID) -> LogState | None:
    """The cached state, if the record at its head is still the one it replayed."""
    state = _states.get(project_id)
    if state is None:
        return None
    head = await db.scalar(
        select(LogRecord.record).where(
            LogRecord.project_id == project_id, LogRecord.seq == state.head_seq
        )
    )
    if head is None or record_hash(head) != state.head_hash:
        del _states[project_id]
        return None
    _states.move_to_end(project_id)
    return state


async def log_state(db: AsyncSession, project_id: uuid.UUID) -> LogState | None:
    """The replayed log, or None while it is empty."""
    state = await _cached(db, project_id)
    rows = (
        await db.execute(
            select(LogRecord.record, LogRecord.signature)
            .where(
                LogRecord.project_id == project_id,
                LogRecord.seq > (state.head_seq if state else 0),
            )
            .order_by(LogRecord.seq)
        )
    ).all()
    if rows:
        # Every stored record passed this replay when appended; a failure here is corruption.
        entries = [(record, signature) for record, signature in rows]
        state = replay_log(project_id, entries, state=state)
    if state is not None:
        _states[project_id] = state
        _states.move_to_end(project_id)
        while len(_states) > CACHED_LOGS:
            _states.popitem(last=False)
    return state


async def append(
    db: AsyncSession, project: Project, signed: SignedRecord, record: Record
) -> LogState:
    """Append a decoded record after replaying the log; the caller holds the project row lock
    (``require(..., lock=True)``) and commits. Returns the state after the record."""
    return await append_all(db, project, [(signed, record)])


async def append_all(
    db: AsyncSession, project: Project, records: Sequence[tuple[SignedRecord, Record]]
) -> LogState:
    """``append`` of consecutive records that replay as one batch: a log the server founds is one
    only with its first three (specs/ygg1 §14.1, 1.16)."""
    state = await log_state(db, project.id)
    head_seq = state.head_seq if state else 0
    seq, previous = head_seq, state.head_hash if state else bytes(32)
    for signed, record in records:
        if record.seq != seq + 1 or record.previous != previous:
            raise ProblemError(
                409,
                "log-conflict",
                f"The log head is at {head_seq}: read the log again, re-check and sign again.",
            )
        seq, previous = record.seq, record_hash(signed.record)
    try:
        after = replay_log(
            project.id, [(signed.record, signed.signature) for signed, _ in records], state=state
        )
    except Ygg1Error as error:
        raise _refused(error) from None
    db.add_all(
        LogRecord(
            project_id=project.id,
            seq=record.seq,
            type=record.type,
            record=signed.record,
            signature=signed.signature,
            # The server's own records have no signing account (specs/ygg1 1.11, 1.16).
            signer_id=None if signed.signer == project.id else signed.signer,
        )
        for signed, record in records
    )
    await db.flush()
    return after


router = APIRouter(prefix="/projects/{project_id}", tags=["projects"])


@router.get("/log")
async def list_log(
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ)],
    db: Session,
    after: Annotated[int, Query(ge=0, description="Return records after this `seq`.")] = 0,
    limit: Annotated[int, Query(ge=1, le=1000)] = 1000,
) -> list[LogEntry]:
    """The signed log in order, for clients to replay and verify (specs/ygg1 §14)."""
    return await entries(db, access.project.id, after, limit)


async def entries(
    db: AsyncSession, project_id: uuid.UUID, after: int, limit: int
) -> list[LogEntry]:
    """Up to ``limit`` records of the project's log after ``after``, in order."""
    rows = await db.scalars(
        select(LogRecord)
        .where(LogRecord.project_id == project_id, LogRecord.seq > after)
        .order_by(LogRecord.seq)
        .limit(limit)
    )
    return [
        LogEntry(
            seq=row.seq,
            type=row.type,
            record=row.record,
            signature=row.signature,
            signer=row.signer,
            logged_at=row.created_at,
        )
        for row in rows
    ]


@router.post("/genesis", status_code=201)
async def post_genesis(
    body: SignedRecord,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> LogEntry:
    """Start the project's log with the creator's `genesis` record, rooting the admin set.

    Only the project's creator may post it, signed with the identity keys of their account.
    """
    project, user = access.project, auth.user
    if user.id != project.creator_id:
        raise ProblemError(403, "forbidden", "Only the project's creator signs its genesis.")
    record = decode(body, project, user)
    if record.type != "genesis":
        raise ProblemError(422, "record-rejected", "Expected a genesis record.")
    if (record.bytes_field("x25519"), record.bytes_field("ed25519")) != (
        user.x25519_public,
        user.ed25519_public,
    ):
        raise ProblemError(
            422, "record-rejected", "The genesis keys must be your account's identity keys."
        )
    await append(db, project, body, record)
    access.membership.record_seq = record.seq
    await audit.append(
        db,
        audit.AuditAction.PROJECT_GENESIS,
        actor_id=user.id,
        object_id=project.id,
        project_id=project.id,
    )
    await db.commit()
    return LogEntry(
        **body.model_dump(), seq=record.seq, type=record.type, logged_at=datetime.now(UTC)
    )
