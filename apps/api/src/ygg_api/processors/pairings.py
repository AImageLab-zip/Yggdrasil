"""Pairing codes for processors and export workers that another institution runs
(architecture §12, `specs/processor/api-v1.md` §4.2; owner decision of 21 November 2026).

Registering a processor someone else runs used to mean copying its descriptor and public keys to
the admin, and its registration ID, token and the project's root back to its operator. A pairing
carries that bootstrap instead:

1. An admin makes a short code (``POST /v1/projects/{id}/pairings``), shown once. It works once,
   for ``CODE_TTL``, and the server keeps only its keyed hash.
2. The operator enters it in the command line (``ygg-processor pair``, ``ygg-export-worker
   pair``), which sends the descriptor file's exact bytes and both public keys with it
   (``POST /v1/processors/pairings/redeem``). Wrong codes count against per-network and
   instance-wide limits.
3. The admin's browser shows what arrived and registers it the usual way: it signs the
   `processor` record over those bytes and keys, and the server runs every check of a
   registration (`processors.registration`, `exports.workers`). It then hands over the project's
   root as its verified log has it (``POST …/pairings/{id}/complete``).
4. The processor collects its registration ID, a fresh token and that root with a claim signed
   by its Ed25519 key (``POST /v1/processors/pairings/{id}/collect``), the same claims as
   ``POST /v1/processors/claims``, and checks the project's log against the root before it runs.

The code is only the bootstrap: it never authorizes anything a registration's signed record
does not, and the root reaches the processor through the server, so it is as trustworthy as the
server during the pairing (architecture §4.6).
"""

import hashlib
import hmac
import json
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from enum import StrEnum
from typing import Annotated

from fastapi import APIRouter, Request, Response
from pydantic import Field
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth import assurance, ratelimit
from ygg_api.auth.sessions import AppSettings, CurrentAuth, client_network
from ygg_api.db import Session
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.processors import claims, registration
from ygg_api.processors.models import (
    Processor,
    ProcessorKind,
    ProcessorPairing,
    ProcessorStatus,
)
from ygg_api.processors.registration import (
    DescriptorBytes,
    ProcessorPublicKeys,
    descriptor_problems,
)
from ygg_api.processors.schema import utc
from ygg_api.projects.authz import Permission, ProjectAccess, allowed, require
from ygg_api.projects.models import LogRecord
from ygg_api.schema import ApiModel, Base64Bytes, byte_length
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import record_hash

ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
"""Letters and digits that cannot be mistaken for one another (no 0/O, 1/I/L)."""
CODE_LENGTH = 8
"""31^8, about 8.5e11 codes, shown as two groups of four (``ABCD-2345``)."""
CODE_TTL = timedelta(minutes=15)
"""How long a new code works."""
PAIRED_TTL = timedelta(hours=1)
"""How long, once entered, the admin has to register it and the processor to collect it."""
MAX_LIVE = 5
"""Pairings open at once in one project."""
FAILURES_PER_NETWORK = 10
"""Wrong codes one client network may enter per rate-limit window."""
FAILURES_TOTAL = 200
"""Wrong codes the whole instance accepts per window: at most this many guesses among every
live code, whoever makes them."""

PROCESSOR_DESCRIPTOR = registration.DESCRIPTOR
WORKER_DESCRIPTOR = "urn:ygg:schema:export:worker-descriptor:1"


class PairingStatus(StrEnum):
    WAITING = "waiting"
    """The code was not entered yet."""
    ENTERED = "entered"
    """The processor entered it: the admin registers what it sent."""
    REGISTERED = "registered"
    """Registered: the processor collects its token and the root."""
    CONNECTED = "connected"
    """The processor collected them."""


def normalize(code: str) -> str:
    """The code as stored: capitals, without the dash or spaces people type."""
    return "".join(ch for ch in code.upper() if ch.isalnum())


def new_code() -> str:
    """A random code, ``XXXX-XXXX``."""
    raw = "".join(secrets.choice(ALPHABET) for _ in range(CODE_LENGTH))
    return f"{raw[:4]}-{raw[4:]}"


def code_hash(settings: Settings, normalized: str) -> bytes:
    """The keyed hash stored in place of the code: a copy of the table alone cannot be searched
    for live codes."""
    return hmac.digest(
        settings.auth_pepper.get_secret_value().encode(),
        f"processor-pairing\0{normalized}".encode(),
        hashlib.sha256,
    )


def status_of(row: ProcessorPairing) -> PairingStatus:
    if row.collected_at is not None:
        return PairingStatus.CONNECTED
    if row.processor_id is not None:
        return PairingStatus.REGISTERED
    if row.redeemed_at is not None:
        return PairingStatus.ENTERED
    return PairingStatus.WAITING


class PairingRequest(ApiModel):
    kind: ProcessorKind
    """What the code pairs: a `processor` or an `export-worker`."""


class PairingOut(ApiModel):
    id: uuid.UUID
    kind: ProcessorKind
    status: PairingStatus
    created_at: datetime
    expires_at: datetime
    descriptor_bytes: Base64Bytes | None
    """The descriptor file's exact bytes the processor sent with the code."""
    public_keys: ProcessorPublicKeys | None
    processor: uuid.UUID | None
    """The registration made from it."""

    @classmethod
    def of(cls, row: ProcessorPairing) -> PairingOut:
        keys = None
        if row.x25519_public is not None and row.ed25519_public is not None:
            keys = ProcessorPublicKeys(x25519=row.x25519_public, ed25519=row.ed25519_public)
        return cls(
            id=row.id,
            kind=row.kind,
            status=status_of(row),
            created_at=utc(row.created_at),
            expires_at=utc(row.expires_at),
            descriptor_bytes=row.descriptor_bytes,
            public_keys=keys,
            processor=row.processor_id,
        )


class PairingCreated(ApiModel):
    pairing: PairingOut
    code: str
    """Shown only here (``XXXX-XXXX``); the server keeps its keyed hash."""


class PairingCompletion(ApiModel):
    processor: uuid.UUID
    """The registration the admin's browser just made from the pairing's descriptor and keys."""
    root: Annotated[Base64Bytes, byte_length(32, 32)]
    """The project's root as the admin's verified log has it."""


class RedeemRequest(ApiModel):
    """`urn:ygg:schema:processor:api:pairing-redeem-request:1`."""

    code: Annotated[str, Field(min_length=1, max_length=32)]
    kind: ProcessorKind
    descriptor_bytes: DescriptorBytes
    """The descriptor file the processor runs with, byte for byte."""
    public_keys: ProcessorPublicKeys


class RedeemResponse(ApiModel):
    """`urn:ygg:schema:processor:api:pairing-redeem-response:1`."""

    pairing: uuid.UUID
    project: uuid.UUID
    expires_at: datetime
    """When the pairing ends if the admin has not registered it and it has not collected."""


class CollectRequest(ApiModel):
    """`urn:ygg:schema:processor:api:pairing-collect-request:1`."""

    claim: Annotated[Base64Bytes, byte_length(85, 339)]
    """A processor claim (specs/ygg1 §6.6) naming the pairing's keys."""
    signature: Annotated[Base64Bytes, byte_length(64, 64)]


class CollectResponse(ApiModel):
    """`urn:ygg:schema:processor:api:pairing-collect-response:1`."""

    status: PairingStatus
    """`entered` while the admin has not registered it; else `connected`, with the rest."""
    expires_at: datetime
    project: uuid.UUID
    processor: uuid.UUID | None = None
    """The registration ID (`YGG_PROCESSOR_ID`)."""
    token: str | None = None
    """A new token; any earlier one stopped working."""
    root: Base64Bytes | None = None
    """The project's root, the trust anchor to check the log against."""


def _now() -> datetime:
    return datetime.now(UTC)


async def purge_expired(db: AsyncSession, now: datetime | None = None) -> int:
    """Delete pairings past their expiry; the caller commits. Returns how many."""
    result = await db.execute(
        delete(ProcessorPairing)
        .where(ProcessorPairing.expires_at < (now or _now()))
        .returning(ProcessorPairing.id)
    )
    return len(result.all())


async def _kind_allowed(
    db: AsyncSession, auth: CurrentAuth, access: ProjectAccess, kind: ProcessorKind
) -> None:
    """An export worker's pairing also needs `data.export`, as registering one does; a
    processor's is a superadmin's (owner decision of 29 November 2026): project admins add the
    processors the installation offers, and connecting another is technical work."""
    if kind is ProcessorKind.EXPORT_WORKER:
        await require(db, auth.user, Permission.DATA_EXPORT, access.project.id)
    elif not assurance.acts_as_superadmin(auth.user):
        raise ProblemError(403, "superadmin-required", "Only superadmins connect processors.")


async def _find(db: AsyncSession, access: ProjectAccess, pairing_id: uuid.UUID) -> ProcessorPairing:
    row = await db.scalar(
        select(ProcessorPairing).where(
            ProcessorPairing.id == pairing_id,
            ProcessorPairing.project_id == access.project.id,
            ProcessorPairing.expires_at > _now(),
        )
    )
    if row is None:
        raise ProblemError(404, "not-found", "No such pairing, or it expired.")
    return row


router = APIRouter(prefix="/projects/{project_id}/pairings", tags=["processors"])


@router.post("", status_code=201)
async def create_pairing(
    body: PairingRequest,
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
    settings: AppSettings,
) -> PairingCreated:
    """Make a pairing code for a processor or export worker another institution runs; the code
    is shown once and works once, for 15 minutes."""
    await _kind_allowed(db, auth, access, body.kind)
    now = _now()
    live = await db.scalar(
        select(func.count())
        .select_from(ProcessorPairing)
        .where(ProcessorPairing.project_id == access.project.id, ProcessorPairing.expires_at > now)
    )
    if (live or 0) >= MAX_LIVE:
        raise ProblemError(
            409,
            "too-many-pairings",
            f"The project has {MAX_LIVE} pairings open: cancel one or wait for it to expire.",
        )
    code = new_code()
    row = ProcessorPairing(
        project_id=access.project.id,
        kind=body.kind,
        code_hash=code_hash(settings, normalize(code)),
        created_by=auth.user.id,
        expires_at=now + CODE_TTL,
    )
    db.add(row)
    await db.flush()
    await audit.append(
        db,
        audit.AuditAction.PROCESSOR_PAIRING_CREATE,
        actor_id=auth.user.id,
        object_id=row.id,
        project_id=access.project.id,
    )
    await db.commit()
    await db.refresh(row)
    return PairingCreated(pairing=PairingOut.of(row), code=code)


@router.get("")
async def list_pairings(
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE)], db: Session
) -> list[PairingOut]:
    """The project's open pairings, oldest first."""
    rows = await db.scalars(
        select(ProcessorPairing)
        .where(
            ProcessorPairing.project_id == access.project.id,
            ProcessorPairing.expires_at > _now(),
        )
        .order_by(ProcessorPairing.id)
    )
    return [PairingOut.of(row) for row in rows]


@router.get("/{pairing_id}")
async def get_pairing(
    pairing_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE)],
    db: Session,
) -> PairingOut:
    return PairingOut.of(await _find(db, access, pairing_id))


@router.post("/{pairing_id}/complete")
async def complete_pairing(
    pairing_id: uuid.UUID,
    body: PairingCompletion,
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> PairingOut:
    """Hand the processor of a pairing its registration and the project's root.

    The registration (``POST …/processors`` or ``POST …/export-workers``, signed as always)
    must name the keys and descriptor bytes the processor sent with the code: 409
    `pairing-mismatch` otherwise. The root must be the project's (409 `root-mismatch`)."""
    row = await _find(db, access, pairing_id)
    await _kind_allowed(db, auth, access, row.kind)
    if row.redeemed_at is None:
        raise ProblemError(409, "pairing-not-entered", "The code has not been entered yet.")
    if row.processor_id is not None:
        if row.processor_id != body.processor or row.root != body.root:
            raise ProblemError(409, "pairing-completed", "The pairing is already registered.")
        return PairingOut.of(row)
    processor = await registration.find(db, access.project, body.processor, row.kind)
    if (
        processor.status is not ProcessorStatus.ACTIVE
        or processor.x25519_public != row.x25519_public
        or processor.ed25519_public != row.ed25519_public
        or processor.descriptor_bytes != row.descriptor_bytes
    ):
        raise ProblemError(
            409,
            "pairing-mismatch",
            "The registration must name the keys and descriptor the processor sent.",
        )
    genesis = await db.scalar(
        select(LogRecord.record)
        .where(LogRecord.project_id == access.project.id, LogRecord.type == "genesis")
        .order_by(LogRecord.seq)
        .limit(1)
    )
    if genesis is None or record_hash(genesis) != body.root:
        raise ProblemError(409, "root-mismatch", "That is not the project's root.")
    row.processor_id = processor.id
    row.root = body.root
    await audit.append(
        db,
        audit.AuditAction.PROCESSOR_PAIRING_COMPLETE,
        actor_id=auth.user.id,
        object_id=row.id,
        project_id=access.project.id,
    )
    await db.commit()
    await db.refresh(row)
    return PairingOut.of(row)


@router.delete("/{pairing_id}", status_code=204)
async def cancel_pairing(
    pairing_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> Response:
    """End a pairing: its code stops working, and its processor collects nothing. A registration
    already made from it stays (revoke it like any other)."""
    row = await _find(db, access, pairing_id)
    await _kind_allowed(db, auth, access, row.kind)
    await db.delete(row)
    await audit.append(
        db,
        audit.AuditAction.PROCESSOR_PAIRING_CANCEL,
        actor_id=auth.user.id,
        object_id=row.id,
        project_id=access.project.id,
    )
    await db.commit()
    return Response(status_code=204)


processor_router = APIRouter(prefix="/processors/pairings", tags=["processor"])


def _wrong_code() -> ProblemError:
    return ProblemError(404, "invalid-code", "The code is wrong, used or expired.")


@processor_router.post("/redeem")
async def redeem_pairing(
    body: RedeemRequest, request: Request, db: Session, settings: AppSettings
) -> RedeemResponse:
    """Enter a pairing code with the processor's descriptor and public keys (no token: the code
    is the credential, once).

    404 `invalid-code` for a wrong, used or expired code; wrong codes count against the client
    network's and the instance's limits (429 `rate-limited`)."""
    network = client_network(request)
    # Checked before the code is judged, so a refused client learns nothing more.
    await ratelimit.check(db, settings, "pairing-failure-ip", network, FAILURES_PER_NETWORK)
    await ratelimit.check(db, settings, "pairing-failure", "all", FAILURES_TOTAL)
    normalized = normalize(body.code)
    row = None
    if len(normalized) == CODE_LENGTH and all(ch in ALPHABET for ch in normalized):
        row = await db.scalar(
            select(ProcessorPairing)
            .where(
                ProcessorPairing.code_hash == code_hash(settings, normalized),
                ProcessorPairing.expires_at > _now(),
                ProcessorPairing.redeemed_at.is_(None),
            )
            .with_for_update()
        )
    if row is None:
        await ratelimit.hit(db, settings, "pairing-failure-ip", network, FAILURES_PER_NETWORK)
        await ratelimit.hit(db, settings, "pairing-failure", "all", FAILURES_TOTAL)
        await db.commit()
        raise _wrong_code()
    if body.kind is not row.kind:
        what = "an export worker" if row.kind is ProcessorKind.EXPORT_WORKER else "a processor"
        raise ProblemError(409, "wrong-kind", f"This code is for {what}: enter it in that program.")
    schema = WORKER_DESCRIPTOR if row.kind is ProcessorKind.EXPORT_WORKER else PROCESSOR_DESCRIPTOR
    try:
        document = json.loads(body.descriptor_bytes)
    except ValueError:
        document = None
    problems = (
        descriptor_problems(document, schema, "/body/descriptorBytes")
        if isinstance(document, dict)
        else [
            InvalidParam(
                pointer="/body/descriptorBytes", detail="Not a JSON object.", code="not-json"
            )
        ]
    )
    if problems:
        raise ProblemError(
            422, "descriptor-invalid", "The descriptor does not pass validation.", errors=problems
        )
    now = _now()
    row.redeemed_at = now
    row.expires_at = now + PAIRED_TTL
    row.descriptor_bytes = body.descriptor_bytes
    row.x25519_public = body.public_keys.x25519
    row.ed25519_public = body.public_keys.ed25519
    await audit.append(
        db,
        audit.AuditAction.PROCESSOR_PAIRING_REDEEM,
        actor_id=None,
        object_id=row.id,
        project_id=row.project_id,
    )
    await db.commit()
    return RedeemResponse(pairing=row.id, project=row.project_id, expires_at=utc(row.expires_at))


@processor_router.post("/{pairing_id}/collect")
async def collect_pairing(
    pairing_id: uuid.UUID, body: CollectRequest, db: Session, settings: AppSettings
) -> CollectResponse:
    """Collect a pairing's registration ID, a fresh token and the project's root, against a
    claim signed with the key the processor sent with the code (specs/ygg1 §6.6).

    401 `invalid-claim` for a claim that does not verify, names other keys or another server,
    or is stale; 404 for a pairing that ended. While the admin has not registered it, the
    status is `entered` and nothing else is given."""
    claim = claims.verified_claim(settings, body.claim, body.signature)
    row = await db.scalar(
        select(ProcessorPairing)
        .where(ProcessorPairing.id == pairing_id, ProcessorPairing.expires_at > _now())
        .with_for_update()
    )
    if row is None or row.redeemed_at is None:
        raise ProblemError(404, "not-found", "No such pairing, or it expired.")
    if (claim.x25519, claim.ed25519) != (row.x25519_public, row.ed25519_public):
        raise ProblemError(401, "invalid-claim", "The claim names other keys than the pairing's.")
    await claims.accept_claim_time(db, claim)
    if row.processor_id is None:
        await db.commit()
        return CollectResponse(
            status=status_of(row), expires_at=utc(row.expires_at), project=row.project_id
        )
    processor = await db.get(Processor, row.processor_id, with_for_update=True)
    if processor is None or processor.status is not ProcessorStatus.ACTIVE:
        raise ProblemError(409, "processor-revoked", "The registration was revoked.")
    token = registration.new_token()
    now = _now()
    processor.token_hash = registration.token_hash(token)
    processor.last_seen_at = now
    row.collected_at = now
    await audit.append(
        db,
        audit.AuditAction.PROCESSOR_CLAIM,
        actor_id=processor.id,
        object_id=processor.id,
        project_id=processor.project_id,
    )
    await db.commit()
    return CollectResponse(
        status=PairingStatus.CONNECTED,
        expires_at=utc(row.expires_at),
        project=row.project_id,
        processor=processor.id,
        token=token,
        root=row.root,
    )
