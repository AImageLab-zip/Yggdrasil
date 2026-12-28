"""Registering export workers: processors of the kind `export-worker` (architecture §18).

An export worker is registered like a processor (`processors.registration`): an admin's client
signs a `processor` record (specs/ygg1 §13.3) naming the registration ID, the fixed entry
`export`, the SHA-256 of the exact bytes of an **export-worker descriptor**
(`urn:ygg:schema:export:worker-descriptor:1`), both public keys and `per-job` access. Both
descriptor schemas are closed, so the signed hash binds the kind: a processor descriptor never
passes here, nor an export-worker descriptor on the processor route. The manifest is not
involved, and access is always `per-job`: an export receives only the keys an admin granted.

The worker then uses the processor routes for its context and log, and the export routes of
`exports.api` with its bearer token. Tokens rotate and revoke here as for processors; the signed
removal goes through ``POST …/removals`` like any processor's. Registering needs `data.export`
(so it works in the statuses exports do, `archived` included) and the role's
`processors.manage`.
"""

import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Response
from sqlalchemy import select

from ygg_api import audit
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.exports import instance
from ygg_api.exports.models import BundledWorker
from ygg_api.processors import registration
from ygg_api.processors.models import (
    Deployment,
    Processor,
    ProcessorAccess,
    ProcessorKind,
    ProcessorStatus,
)
from ygg_api.processors.registration import (
    DescriptorBytes,
    ProcessorPublicKeys,
    RegistrationResponse,
    TokenResponse,
)
from ygg_api.processors.schema import ProcessorOut
from ygg_api.projects import log, policy
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.projects.models import Project
from ygg_api.schema import ApiModel, Base64Bytes

WORKER_DESCRIPTOR = "urn:ygg:schema:export:worker-descriptor:1"
ENTRY = "export"
"""The fixed local ID an export worker's `processor` record names as its entry."""


class ExportWorkerRegistrationRequest(ApiModel):
    """`urn:ygg:schema:export:api:registration-request:1`."""

    descriptor: dict[str, Any]
    """The export-worker descriptor (`urn:ygg:schema:export:worker-descriptor:1`)."""
    descriptor_bytes: DescriptorBytes
    """The descriptor file's exact bytes: their SHA-256 is the record's."""
    public_keys: ProcessorPublicKeys
    signed: log.SignedRecord
    """The admin-signed `processor` record (entry `export`, access `per-job`)."""


class ExportWorkerOut(ProcessorOut):
    """An export worker as admins list it."""

    kind: ProcessorKind
    deployment: Deployment
    """`external` (run by the institution), or `bundled` (the hosting server's: the
    server sets it when the registration names the keys that worker announced)."""
    stale: bool
    """`bundled` only: the hosting server's worker announced other keys since (it lost them),
    so it can no longer package this registration's exports; register it again."""
    descriptor_document: dict[str, Any]
    descriptor_bytes: Base64Bytes | None
    """The descriptor file's exact bytes: admins' clients check them against the record."""
    revoked_at: datetime | None

    @classmethod
    def of_row(
        cls, row: Processor, bundled: BundledWorker | None, project: Project
    ) -> ExportWorkerOut:
        return cls(
            **ProcessorOut.fields_of(row),
            kind=row.kind,
            deployment=row.deployment,
            stale=instance.is_stale(row, bundled, project),
            descriptor_document=row.descriptor,
            descriptor_bytes=row.descriptor_bytes,
            revoked_at=row.revoked_at,
        )


def _manages(access: ProjectAccess) -> None:
    """Registering and managing export workers also needs the role's `processors.manage`."""
    if Permission.PROCESSORS_MANAGE not in access.permissions:
        raise ProblemError(403, "forbidden", "Your role does not allow processors.manage.")


router = APIRouter(prefix="/projects/{project_id}/export-workers", tags=["exports"])


@router.post("", status_code=201)
async def register_export_worker(
    body: ExportWorkerRegistrationRequest,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT, lock=True)],
    auth: CurrentAuth,
    db: Session,
    settings: AppSettings,
) -> RegistrationResponse:
    """Register an export worker with its admin-signed `processor` record; the token is shown
    once. Access is `per-job` only."""
    _manages(access)
    project = access.project
    record = log.decode(body.signed, project, auth.user)
    if record.type != "processor":
        raise ProblemError(422, "record-rejected", "Expected a processor record.")
    await log.append(db, project, body.signed, record)
    if (
        record.str_field("entryId") != ENTRY
        or record.bytes_field("x25519") != body.public_keys.x25519
        or record.bytes_field("ed25519") != body.public_keys.ed25519
    ):
        raise ProblemError(
            422,
            "record-rejected",
            f"The record must name the entry {ENTRY!r} and the request's public keys.",
        )
    if record.str_field("access") != ProcessorAccess.PER_JOB:
        raise ProblemError(
            422, "access-mismatch", "An export worker has per-job access: it is granted keys."
        )
    registration.check_descriptor_bytes(record, body.descriptor_bytes, body.descriptor)
    # The hosting server's worker holds these keys: its registration is `bundled`, and it runs
    # with the descriptor it announced (the host's export storage only).
    bundled = await instance.announced(db) if settings.export_worker_token is not None else None
    deployment = Deployment.EXTERNAL
    if bundled is not None and (body.public_keys.x25519, body.public_keys.ed25519) == (
        bundled.x25519_public,
        bundled.ed25519_public,
    ):
        if body.descriptor_bytes != bundled.descriptor_bytes:
            raise ProblemError(
                422,
                "descriptor-invalid",
                "The hosting server's export worker runs with the descriptor it announced: "
                "register those exact bytes (GET /v1/export-worker).",
            )
        deployment = Deployment.BUNDLED
    if problems := registration.descriptor_problems(body.descriptor, WORKER_DESCRIPTOR):
        raise ProblemError(
            422,
            "descriptor-invalid",
            "The descriptor is not an export-worker descriptor.",
            errors=problems,
        )
    # A server-encrypted project's admins neither choose nor see that worker: no limit stops it.
    if (
        not (deployment is Deployment.BUNDLED and policy.is_open(project))
        and await registration.count_active(db, project, ProcessorKind.EXPORT_WORKER)
        >= project.quota_processors
    ):
        raise ProblemError(
            409,
            "processor-quota",
            f"The project allows {project.quota_processors} active export workers.",
        )
    worker_id = uuid.UUID(record.str_field("processorId"))
    await registration.check_id_free(db, worker_id)

    token = registration.new_token()
    row = Processor(
        id=worker_id,
        project_id=project.id,
        kind=ProcessorKind.EXPORT_WORKER,
        deployment=deployment,
        entry_id=ENTRY,
        descriptor=body.descriptor,
        descriptor_bytes=body.descriptor_bytes,
        descriptor_sha256=record.bytes_field("descriptorSha256"),
        x25519_public=body.public_keys.x25519,
        ed25519_public=body.public_keys.ed25519,
        access=ProcessorAccess.PER_JOB,
        status=ProcessorStatus.ACTIVE,
        token_hash=registration.token_hash(token),
        log_seq=record.seq,
        created_by=auth.user.id,
    )
    db.add(row)
    await db.flush()
    await audit.append(
        db,
        audit.AuditAction.PROCESSOR_REGISTER,
        actor_id=auth.user.id,
        object_id=worker_id,
        project_id=project.id,
    )
    await db.commit()
    await db.refresh(row)
    return RegistrationResponse(processor=ProcessorOut.of(row), token=token)


@router.get("")
async def list_export_workers(
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)], db: Session
) -> list[ExportWorkerOut]:
    """The project's export workers, oldest first, revoked ones included."""
    rows = await db.scalars(
        select(Processor)
        .where(
            Processor.project_id == access.project.id,
            Processor.kind == ProcessorKind.EXPORT_WORKER,
        )
        .order_by(Processor.id)
    )
    bundled = await instance.announced(db)
    return [ExportWorkerOut.of_row(row, bundled, access.project) for row in rows]


@router.get("/{worker_id}")
async def get_export_worker(
    worker_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    db: Session,
) -> ExportWorkerOut:
    row = await registration.find(db, access.project, worker_id, ProcessorKind.EXPORT_WORKER)
    return ExportWorkerOut.of_row(row, await instance.announced(db), access.project)


@router.post("/{worker_id}/token")
async def rotate_export_worker_token(
    worker_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> TokenResponse:
    """Replace the export worker's token; the previous one stops working at once."""
    _manages(access)
    row = await registration.find(db, access.project, worker_id, ProcessorKind.EXPORT_WORKER)
    if row.status is not ProcessorStatus.ACTIVE:
        raise ProblemError(409, "processor-revoked", "The export worker was revoked.")
    token = registration.new_token()
    row.token_hash = registration.token_hash(token)
    await audit.append(
        db,
        audit.AuditAction.PROCESSOR_TOKEN,
        actor_id=auth.user.id,
        object_id=row.id,
        project_id=access.project.id,
    )
    await db.commit()
    return TokenResponse(token=token)


@router.delete("/{worker_id}/token", status_code=204)
async def revoke_export_worker_token(
    worker_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> Response:
    """Revoke the export worker: its token stops working at once and its open exports are
    cancelled. It stays in the signed log until an admin signs its removal."""
    _manages(access)
    row = await registration.find(db, access.project, worker_id, ProcessorKind.EXPORT_WORKER)
    if row.status is ProcessorStatus.ACTIVE:
        await registration.revoke(db, row, auth.user.id)
        await audit.append(
            db,
            audit.AuditAction.PROCESSOR_REVOKE,
            actor_id=auth.user.id,
            object_id=row.id,
            project_id=access.project.id,
        )
        await db.commit()
    return Response(status_code=204)
