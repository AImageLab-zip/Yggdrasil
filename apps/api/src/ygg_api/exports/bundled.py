"""The hosting server's export worker (architecture §18, "Two deployments").

The optional `export-worker` service of `deploy/compose.yml` runs `ygg-export-worker bundled`:
one identity for the instance, its keys made in its own volume. On every start it announces its
public keys, its descriptor and its version with the instance token
(``YGG_EXPORT_WORKER_TOKEN``, compared as a hash), and it then claims the queued exports of every
registration that names those keys, project by project, with the same token:

- ``PUT /v1/export-worker/announcement`` records what it announced (`bundled_export_worker`).
  New keys (a first start, or a lost volume) are an instance audit event, and the exports still
  waiting on registrations of the old keys are cancelled: nothing can package them any more.
- ``POST /v1/export-worker/exports:claim`` leases the oldest queued export of any `bundled`
  registration whose keys are the announced ones, and names its registration, project and the
  project's root (the hash of its genesis record), which the worker takes from the server: no
  out-of-band anchor can protect an export from the operator who runs this worker.
- Every other call goes to the registration's own routes (`processors.api`, `exports.api`,
  `exports.archive`), which accept the instance token for those registrations.

Admins see whether a bundled worker exists, with its keys and descriptor, at ``GET
/v1/export-worker``; registering those keys makes a `bundled` registration
(`exports.workers`), whose exports record that the operator can see them.
"""

import asyncio
import hashlib
import json
import time
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import Field
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.exports import instance
from ygg_api.exports.api import RUNS_IN, ExportLease, lease
from ygg_api.exports.models import FINAL, BundledWorker, Export, ExportStatus
from ygg_api.exports.sweep import schedule_purge
from ygg_api.processors import registration
from ygg_api.processors.api import CLAIM_POLL_SECONDS, ClaimRequest
from ygg_api.processors.models import Deployment, Processor, ProcessorKind, ProcessorStatus
from ygg_api.processors.registration import DescriptorBytes, ProcessorPublicKeys
from ygg_api.processors.schema import is_none
from ygg_api.projects.models import LogRecord, Project
from ygg_api.schema import ApiModel, Base64Bytes
from ygg_api.settings import Settings

WORKER_DESCRIPTOR = "urn:ygg:schema:export:worker-descriptor:1"
BUNDLED_DESTINATIONS = ["host"]
"""The bundled worker writes to the host's export storage only (architecture §18)."""

bearer = HTTPBearer(
    auto_error=False,
    scheme_name="exportWorkerInstanceToken",
    description="The hosting server's export worker's token (`YGG_EXPORT_WORKER_TOKEN`).",
)


def _invalid_token() -> ProblemError:
    return ProblemError(
        401,
        "invalid-token",
        "Missing or wrong export worker token, or no bundled export worker is configured.",
        headers={"WWW-Authenticate": "Bearer"},
    )


async def _instance(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    settings: AppSettings,
) -> None:
    if credentials is None or not instance.token_matches(settings, credentials.credentials):
        raise _invalid_token()


InstanceWorker = Annotated[None, Depends(_instance)]


class AnnouncementRequest(ApiModel):
    """`urn:ygg:schema:export:api:announcement-request:1`."""

    public_keys: ProcessorPublicKeys
    descriptor_bytes: DescriptorBytes
    """The export-worker descriptor it runs with, its exact bytes: admins register these."""
    version: Annotated[str, Field(min_length=1, max_length=64)]
    """The worker program's version."""


class AnnouncementResponse(ApiModel):
    """`urn:ygg:schema:export:api:announcement-response:1`."""

    changed: bool
    """Whether these keys are new: registrations of earlier keys stopped working."""
    registrations: int
    """Active registrations it packages exports for."""


class BundledClaim(ApiModel):
    """`urn:ygg:schema:export:api:bundled-claim:1`."""

    processor: uuid.UUID
    """The registration the export belongs to: the worker's other calls name it."""
    project: uuid.UUID
    root: str
    """The project's root (the SHA-256 of its genesis record, lowercase hexadecimal), which the
    worker replays the project's log against."""
    descriptor_bytes: Annotated[Base64Bytes | None, Field(exclude_if=is_none)] = None
    """The exact descriptor bytes the registration signed, when they are not the announced ones:
    an open project's registration from before the worker was upgraded."""
    lease: ExportLease


class BundledWorkerOut(ApiModel):
    public_keys: ProcessorPublicKeys
    descriptor: dict[str, Any]
    descriptor_bytes: Base64Bytes
    """The exact bytes to register (their SHA-256 goes into the signed `processor` record)."""
    version: str
    keys_since: datetime
    """When the worker first announced these keys; registrations made before are stale."""
    announced: datetime
    """Its latest start."""
    seen: datetime | None
    """When it last asked for work or renewed a lease; null before its first claim."""
    live: bool
    """Whether it was seen within the last few minutes: false means it stopped (or cannot reach
    this server), so new exports would wait."""


class ExportWorkerInstance(ApiModel):
    """What admins' clients need to register the hosting server's export worker."""

    bundled: BundledWorkerOut | None
    """The hosting server's export worker, or null when this server runs none (projects then
    use institution-run workers). An export it packages is visible to the operator."""


def bundled_out(row: BundledWorker) -> BundledWorkerOut:
    return BundledWorkerOut(
        public_keys=ProcessorPublicKeys(x25519=row.x25519_public, ed25519=row.ed25519_public),
        descriptor=row.descriptor,
        descriptor_bytes=row.descriptor_bytes,
        version=row.version,
        keys_since=row.keys_since.astimezone(UTC),
        announced=row.announced_at.astimezone(UTC),
        seen=row.seen_at.astimezone(UTC) if row.seen_at is not None else None,
        live=instance.is_live(row),
    )


member_router = APIRouter(prefix="/export-worker", tags=["exports"])
router = APIRouter(prefix="/export-worker", tags=["processor"])


@member_router.get("")
async def get_bundled_worker(
    auth: CurrentAuth, db: Session, settings: AppSettings
) -> ExportWorkerInstance:
    """Whether this server runs an export worker of its own, with its public keys and the
    descriptor to register. Its keys are not secret: anyone signed in may read them."""
    del auth
    row = await instance.announced(db) if settings.export_worker_token is not None else None
    return ExportWorkerInstance(bundled=bundled_out(row) if row is not None else None)


def _descriptor(data: bytes) -> dict[str, Any]:
    try:
        parsed = json.loads(data)
    except ValueError:
        parsed = None
    if not isinstance(parsed, dict):
        raise ProblemError(422, "descriptor-invalid", "The descriptor bytes are not a JSON object.")
    if problems := registration.descriptor_problems(parsed, WORKER_DESCRIPTOR):
        raise ProblemError(
            422,
            "descriptor-invalid",
            "The descriptor is not an export-worker descriptor.",
            errors=problems,
        )
    if parsed.get("destinations") != BUNDLED_DESTINATIONS:
        raise ProblemError(
            422,
            "descriptor-invalid",
            "The hosting server's export worker writes to the host's export storage only: its "
            'descriptor lists the destinations ["host"].',
        )
    return parsed


async def _cancel_stale(db: AsyncSession, bundled: BundledWorker) -> None:
    """Cancels the unfinished exports of `bundled` registrations of other keys or, but in open
    projects, another descriptor (`instance.is_stale`): the worker can no longer package them."""
    stale = (
        select(Processor.id)
        .join(Project, Project.id == Processor.project_id)
        .where(
            Processor.kind == ProcessorKind.EXPORT_WORKER,
            Processor.deployment == Deployment.BUNDLED,
            ~instance.packages(bundled),
        )
    )
    cancelled = await db.execute(
        update(Export)
        .where(Export.worker_id.in_(stale), Export.status.not_in(FINAL))
        .values(status=ExportStatus.CANCELLED)
        .returning(Export.id, Export.project_id)
    )
    for export_id, project_id in sorted(cancelled.all()):
        await audit.append(
            db,
            audit.AuditAction.EXPORT_CANCEL,
            actor_id=None,
            object_id=export_id,
            project_id=project_id,
        )
        export = await db.get_one(Export, export_id)
        await schedule_purge(db, export)


@router.put("/announcement")
async def announce_export_worker(
    body: AnnouncementRequest, _: InstanceWorker, db: Session
) -> AnnouncementResponse:
    """The bundled worker's public keys, descriptor and version, on each start."""
    descriptor = _descriptor(body.descriptor_bytes)
    now = datetime.now(UTC)
    row = await db.scalar(select(BundledWorker).where(BundledWorker.id == 1).with_for_update())
    keys = (body.public_keys.x25519, body.public_keys.ed25519)
    changed = row is None or (row.x25519_public, row.ed25519_public) != keys
    upgraded = row is not None and row.descriptor_bytes != body.descriptor_bytes
    if row is None:
        row = BundledWorker(id=1, keys_since=now)
        db.add(row)
    elif changed:
        row.keys_since = now
    row.x25519_public, row.ed25519_public = keys
    row.descriptor = descriptor
    row.descriptor_bytes = body.descriptor_bytes
    row.version = body.version
    row.announced_at = now
    await db.flush()
    if changed:
        await audit.append(db, audit.AuditAction.EXPORT_WORKER_KEYS, actor_id=None, instance=True)
    if changed or upgraded:
        await _cancel_stale(db, row)
    registrations = await db.scalar(
        select(func.count())
        .select_from(Processor)
        .join(Project, Project.id == Processor.project_id)
        .where(Processor.status == ProcessorStatus.ACTIVE, instance.packages(row))
    )
    await db.commit()
    return AnnouncementResponse(changed=changed, registrations=registrations or 0)


async def _root(db: AsyncSession, project_id: uuid.UUID) -> str:
    genesis = await db.get_one(LogRecord, (project_id, 1))
    return hashlib.sha256(genesis.record).hexdigest()


async def _try_claim(db: AsyncSession, settings: Settings) -> BundledClaim | None:
    bundled = await instance.announced(db)
    if bundled is None:
        await db.rollback()
        raise ProblemError(409, "not-announced", "Announce the worker's keys first.")
    export = await db.scalar(
        select(Export)
        .join(Processor, Processor.id == Export.worker_id)
        .join(Project, Project.id == Export.project_id)
        .where(
            Export.status == ExportStatus.QUEUED,
            Processor.status == ProcessorStatus.ACTIVE,
            instance.packages(bundled),
            Project.status.in_(RUNS_IN),
        )
        .order_by(Export.id)
        .limit(1)
        .with_for_update(of=Export, skip_locked=True)
    )
    if export is None:
        await db.rollback()
        return None
    project = await db.get_one(Project, export.project_id)
    root = await _root(db, project.id)
    worker = await db.get_one(Processor, export.worker_id)
    signed = None if instance.runs_descriptor(worker, bundled) else worker.descriptor_bytes
    leased = await lease(db, export, project, settings)
    return BundledClaim(
        processor=worker.id, project=project.id, root=root, descriptor_bytes=signed, lease=leased
    )


@router.post(
    "/exports:claim",
    response_model=BundledClaim,
    responses={204: {"description": "No export arrived within `wait` seconds."}},
)
async def claim_bundled_export(
    _: InstanceWorker,
    db: Session,
    settings: AppSettings,
    body: ClaimRequest | None = None,
) -> BundledClaim | Response:
    """Wait up to `wait` seconds for a queued export of any registration of the announced keys
    and lease it, oldest first; 204 when none arrives."""
    deadline = time.monotonic() + (body or ClaimRequest()).wait
    await instance.mark_seen(db)
    await db.commit()
    while True:
        found = await _try_claim(db, settings)
        if found is not None:
            return found
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return Response(status_code=204)
        await asyncio.sleep(min(CLAIM_POLL_SECONDS, remaining))
