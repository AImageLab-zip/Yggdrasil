"""The export worker's half of `specs/export/api-v1.md` implemented here: claims, input
pages, heartbeats and failure (archive parts, completion and purges: `archive`).

Export workers authenticate like processors, with the bearer token of their registration
(`processors.api`): a processor's token on these routes answers 403 `not-an-export-worker`, and
another worker's export is 404. Leases work as for jobs: a claim hands out the worker's oldest
queued export (`FOR UPDATE SKIP LOCKED`) with a fresh lease ID valid
``processor_lease_seconds``; every later call names it, and a stale or expired lease, or an
export that was cancelled, answers 409 `lease-lost` (a heartbeat on a cancelled export answers
its status, so the worker learns to stop). ``expiry.expire_leases`` requeues exports whose lease
expired and fails them at the third time.

Exports run while the project is `active`, `read-only` or `archived`.
"""

import asyncio
import time
import uuid
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Path, Query, Response
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.annotations.models import AnnotationLogBatch, AnnotationSession, current_status
from ygg_api.auth.sessions import AppSettings
from ygg_api.covers.service import CoverObject, export_objects
from ygg_api.data.models import Folder, FolderReader
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.exports import instance
from ygg_api.exports.models import (
    LEASED,
    Destination,
    Export,
    ExportInput,
    ExportInputKind,
    ExportPart,
    ExportStatus,
)
from ygg_api.exports.sweep import schedule_purge
from ygg_api.processors.api import (
    CLAIM_POLL_SECONDS,
    Caller,
    ClaimRequest,
    GrantedKey,
    InputObject,
    ManifestVersionDocument,
    ProcessorCaller,
    epoch_mismatch,
    input_objects,
)
from ygg_api.processors.models import Deployment, Processor, ProcessorKind, ProcessorStatus
from ygg_api.processors.schema import GrantedPayload, SignedJobError, is_none, utc
from ygg_api.projects.models import Project, ProjectStatus, Site
from ygg_api.schema import UUID7, ApiModel, Base64Bytes, SignedStatement
from ygg_api.settings import Settings
from ygg_api.snapshots.models import SnapshotEntry
from ygg_api.storage import AppStorage

INPUT_PAGE = 1000
RUNS_IN = frozenset({ProjectStatus.ACTIVE, ProjectStatus.READ_ONLY, ProjectStatus.ARCHIVED})
"""The project statuses exports run in (architecture §18)."""
FORWARD: dict[ExportStatus, frozenset[ExportStatus]] = {
    ExportStatus.CLAIMED: frozenset(
        {ExportStatus.CLAIMED, ExportStatus.RUNNING, ExportStatus.UPLOADING}
    ),
    ExportStatus.RUNNING: frozenset({ExportStatus.RUNNING, ExportStatus.UPLOADING}),
    ExportStatus.UPLOADING: frozenset({ExportStatus.UPLOADING}),
}
"""The states a heartbeat may move a leased export to."""


async def _export_worker(caller: ProcessorCaller) -> Caller:
    if caller.processor.kind is not ProcessorKind.EXPORT_WORKER:
        raise ProblemError(
            403, "not-an-export-worker", "Only an export worker's token reaches exports."
        )
    return caller


WorkerCaller = Annotated[Caller, Depends(_export_worker)]


class Counters(ApiModel):
    objects: Annotated[int, Field(ge=0)]
    bytes: Annotated[int, Field(ge=0)]


class ArchivePart(ApiModel):
    number: int
    size: int
    sha256: str


class PartLimits(ApiModel):
    part_max_bytes: int
    """Bytes of input (asset ciphertext) packed into one archive part before the next starts."""
    part_max_entries: int
    """Zip entries written into one archive part before the next starts."""


class LeaseSite(ApiModel):
    id: uuid.UUID
    name: str


class LeaseFolder(ApiModel):
    id: uuid.UUID
    readers: list[uuid.UUID]
    """The members whose names are on it (spec §6); none: open to every reader."""


class LeaseProject(ApiModel):
    slug: str
    title: str
    sites: list[LeaseSite]
    """The project's sites (ID and display name, plaintext, spec §4), for the dataset card's
    counts per site."""
    folders: Annotated[list[LeaseFolder] | None, Field(exclude_if=is_none)] = None
    """The folders of patients, in their order, with their readers; absent without folders. Their
    names are encrypted: the admin's client gives them with the parameters' `texts`."""


class ExportLease(ApiModel):
    """`urn:ygg:schema:export:api:lease:1`."""

    export: uuid.UUID
    lease: uuid.UUID
    expires: datetime
    heartbeat_seconds: int
    epoch: int
    destination: Destination
    days: int
    parameters: GrantedPayload
    statement: Annotated[SignedStatement | None, Field(exclude_if=is_none)] = None
    """The admin's signed export statement (YGG1 1.3 §6.3), which the worker verifies before it
    opens any key; absent for exports created before 1.3, which workers refuse."""
    totals: Counters
    progress: Counters
    parts: Annotated[list[ArchivePart] | None, Field(exclude_if=is_none)] = None
    """Archive parts an earlier lease completed: a new lease keeps them."""
    limits: PartLimits
    """Where the worker cuts archive parts."""
    project: LeaseProject
    """The project's slug and title (plaintext, spec §4), for the export manifest and card."""


class AnnotationLogObject(ApiModel):
    """A batch of the process log (contracts 1.37.0, export inputs only): the lease schema's
    `AnnotationLogObject`."""

    kind: Literal["annotation-log"] = "annotation-log"
    id: uuid.UUID
    session: uuid.UUID
    reader: uuid.UUID
    """The member whose session it is."""
    seq: int
    discarded: bool
    """Whether the member deleted the session."""
    payload: Base64Bytes
    """The `annotation-log` small object (YGG1 1.9)."""
    key: GrantedKey


class ExportInputsPage(ApiModel):
    """`urn:ygg:schema:export:api:inputs-page:1`."""

    objects: list[InputObject | AnnotationLogObject | CoverObject]
    next: Annotated[uuid.UUID | None, Field(exclude_if=is_none)] = None


class ExportHeartbeatRequest(ApiModel):
    lease: UUID7
    status: Literal["running", "uploading"] | None = None
    """Moves the export forward; absent leaves it."""
    progress: Counters | None = None
    """Objects and bytes done, at most the totals."""


class ExportHeartbeatResponse(ApiModel):
    status: ExportStatus
    expires: datetime


class ExportFailRequest(ApiModel):
    lease: UUID7
    error: SignedJobError | None = None
    """A `job-log` entry bound to the project and the export ID, sealed and signed."""


class ExportState(ApiModel):
    """`urn:ygg:schema:export:api:export:1`."""

    id: uuid.UUID
    worker: uuid.UUID
    status: ExportStatus
    destination: Destination
    created: datetime
    updated: datetime

    @classmethod
    def of(cls, row: Export) -> ExportState:
        return cls(
            id=row.id,
            worker=row.worker_id,
            status=row.status,
            destination=row.destination,
            created=utc(row.created_at),
            updated=utc(row.updated_at),
        )


router = APIRouter(prefix="/processors/{processor_id}/exports", tags=["processor"])


def _lease_out(
    export: Export,
    project: Project,
    settings: Settings,
    parts: list[ExportPart],
    sites: list[Site],
    folders: list[LeaseFolder],
) -> ExportLease:
    if export.lease_id is None or export.lease_expires_at is None:
        raise RuntimeError("A leased export without its lease")
    kept = [
        ArchivePart(number=row.number, size=row.size, sha256=row.sha256.hex())
        for row in sorted(parts, key=lambda row: row.number)
        if row.completed_at is not None and row.size is not None and row.sha256 is not None
    ]
    return ExportLease(
        export=export.id,
        lease=export.lease_id,
        expires=utc(export.lease_expires_at),
        heartbeat_seconds=max(1, settings.processor_lease_seconds // 4),
        epoch=project.epoch,
        destination=export.destination,
        days=export.days,
        parameters=GrantedPayload.model_validate(export.parameters),
        statement=(
            None
            if export.statement is None or export.statement_signature is None
            else SignedStatement(statement=export.statement, signature=export.statement_signature)
        ),
        totals=Counters(objects=export.objects_total, bytes=export.bytes_total),
        progress=Counters(objects=export.objects_done, bytes=export.bytes_done),
        parts=kept or None,
        limits=PartLimits(
            part_max_bytes=settings.export_part_max_bytes,
            part_max_entries=settings.export_part_max_entries,
        ),
        project=LeaseProject(
            slug=project.slug,
            title=project.title,
            sites=[LeaseSite(id=site.id, name=site.name) for site in sites],
            folders=folders or None,
        ),
    )


async def _try_claim(
    db: AsyncSession, worker_id: uuid.UUID, project_id: uuid.UUID, settings: Settings
) -> ExportLease | None:
    project = await db.scalar(
        select(Project).where(Project.id == project_id).execution_options(populate_existing=True)
    )
    if project is None or project.status not in RUNS_IN:
        raise ProblemError(409, "project-status", "The project does not run exports now.")
    worker = await db.scalar(
        select(Processor).where(Processor.id == worker_id).execution_options(populate_existing=True)
    )
    if worker is None or worker.status is not ProcessorStatus.ACTIVE:
        raise ProblemError(
            401,
            "invalid-token",
            "Missing, unknown, rotated or revoked processor token.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    export = await db.scalar(
        select(Export)
        .where(Export.worker_id == worker_id, Export.status == ExportStatus.QUEUED)
        .order_by(Export.id)
        .limit(1)
        .with_for_update(skip_locked=True)
    )
    if export is None:
        await db.rollback()
        return None
    return await lease(db, export, project, settings)


async def lease(
    db: AsyncSession, export: Export, project: Project, settings: Settings
) -> ExportLease:
    """Leases the queued ``export`` (locked by the caller) to its worker and commits."""
    export.status = ExportStatus.CLAIMED
    export.lease_id = uuid.uuid7()
    export.lease_expires_at = datetime.now(UTC) + timedelta(
        seconds=settings.processor_lease_seconds
    )
    await audit.append(
        db,
        audit.AuditAction.EXPORT_CLAIM,
        actor_id=export.worker_id,
        object_id=export.id,
        project_id=project.id,
    )
    parts = list(await db.scalars(select(ExportPart).where(ExportPart.export_id == export.id)))
    sites = list(
        await db.scalars(select(Site).where(Site.project_id == project.id).order_by(Site.id))
    )
    readers: dict[uuid.UUID, list[uuid.UUID]] = defaultdict(list)
    for folder_id, user_id in await db.execute(
        select(FolderReader.folder_id, FolderReader.user_id)
        .join(Folder, Folder.id == FolderReader.folder_id)
        .where(Folder.project_id == project.id)
        .order_by(FolderReader.user_id)
    ):
        readers[folder_id].append(user_id)
    folders = [
        LeaseFolder(id=folder_id, readers=readers[folder_id])
        for folder_id in await db.scalars(
            select(Folder.id)
            .where(Folder.project_id == project.id)
            .order_by(Folder.position, Folder.id)
        )
    ]
    await db.commit()
    return _lease_out(export, project, settings, parts, sites, folders)


@router.post(
    ":claim",
    response_model=ExportLease,
    responses={204: {"description": "No export arrived within `wait` seconds."}},
)
async def claim_export(
    caller: WorkerCaller,
    db: Session,
    settings: AppSettings,
    body: ClaimRequest | None = None,
) -> ExportLease | Response:
    """Wait up to `wait` seconds for a queued export and lease it; 204 when none arrives.

    Exports are handed out oldest first, each to exactly one claimant."""
    worker_id, project_id = caller.processor.id, caller.project.id
    deadline = time.monotonic() + (body or ClaimRequest()).wait
    while True:
        found = await _try_claim(db, worker_id, project_id, settings)
        if found is not None:
            return found
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return Response(status_code=204)
        await asyncio.sleep(min(CLAIM_POLL_SECONDS, remaining))


def _lease_lost() -> ProblemError:
    return ProblemError(
        409, "lease-lost", "The lease expired or was replaced, or the export was cancelled."
    )


async def leased(
    db: AsyncSession,
    caller: Caller,
    export_id: uuid.UUID,
    lease: uuid.UUID,
    *,
    lock: bool = True,
    ended: ExportStatus | None = None,
) -> Export:
    """The caller's export under ``lease`` (locked unless ``lock`` is false); also when it is
    already ``ended`` under it."""
    query = select(Export).where(Export.id == export_id, Export.worker_id == caller.processor.id)
    if lock:
        query = query.with_for_update()
    export = await db.scalar(query)
    if export is None:
        raise ProblemError(404, "not-found", "No such export.")
    if export.lease_id != lease:
        raise _lease_lost()
    if ended is not None and export.status is ended:
        return export
    if export.status not in LEASED or export.lease_expires_at is None:
        raise _lease_lost()
    if export.lease_expires_at <= datetime.now(UTC):
        raise _lease_lost()
    return export


@router.get("/{export_id}/inputs")
async def list_export_inputs(
    export_id: uuid.UUID,
    caller: WorkerCaller,
    db: Session,
    storage: AppStorage,
    settings: AppSettings,
    lease: Annotated[UUID7, Query(description="The lease ID from the claim.")],
    after: Annotated[UUID7 | None, Query(description="`next` of the previous page.")] = None,
    kind: Annotated[ExportInputKind | None, Query(description="Only inputs of this kind.")] = None,
    limit: Annotated[int, Query(ge=1, le=INPUT_PAGE)] = INPUT_PAGE,
) -> ExportInputsPage:
    """A page of the export's inputs in object ID order, with their granted keys and, for
    assets, fresh presigned GETs. Objects deleted since the export started are left out."""
    export = await leased(db, caller, export_id, lease, lock=False)
    query = select(ExportInput).where(ExportInput.export_id == export.id)
    if kind is not None:
        query = query.where(ExportInput.kind == kind)
    if after is not None:
        query = query.where(ExportInput.object_id > after)
    rows = list(await db.scalars(query.order_by(ExportInput.object_id).limit(limit + 1)))
    more = len(rows) > limit
    rows = rows[:limit]
    statuses = None
    if export.snapshot_id is not None:
        # An export of a snapshot reads what the snapshot froze.
        annotations = [row.object_id for row in rows if row.kind is ExportInputKind.ANNOTATION]
        statuses = {
            object_id: current_status(status)
            for object_id, status in (
                await db.execute(
                    select(SnapshotEntry.object_id, SnapshotEntry.status).where(
                        SnapshotEntry.snapshot_id == export.snapshot_id,
                        SnapshotEntry.object_id.in_(annotations),
                    )
                )
            ).all()
            if status is not None
        }
    logs = [row for row in rows if row.kind is ExportInputKind.ANNOTATION_LOG]
    boxes = [row for row in rows if row.kind is ExportInputKind.COVER]
    apart = (ExportInputKind.ANNOTATION_LOG, ExportInputKind.COVER)
    objects: list[InputObject | AnnotationLogObject | CoverObject] = list(
        await input_objects(
            db,
            caller.project,
            [row for row in rows if row.kind not in apart],
            storage,
            settings,
            statuses=statuses,
            folders=True,
        )
    )
    objects.extend(await _log_objects(db, caller.project.id, logs))
    objects.extend(
        await export_objects(db, caller.project.id, {row.object_id: row for row in boxes})
    )
    return ExportInputsPage(objects=objects, next=rows[-1].object_id if more else None)


async def _log_objects(
    db: AsyncSession, project_id: uuid.UUID, inputs: list[ExportInput]
) -> list[AnnotationLogObject]:
    """The process log batches among ``inputs``, in ID order, with their sessions' rows."""
    if not inputs:
        return []
    given = {row.object_id: row for row in inputs}
    found = await db.execute(
        select(AnnotationLogBatch, AnnotationSession)
        .join(AnnotationSession, AnnotationSession.id == AnnotationLogBatch.session_id)
        .where(AnnotationLogBatch.project_id == project_id, AnnotationLogBatch.id.in_(list(given)))
        .order_by(AnnotationLogBatch.id)
    )
    return [
        AnnotationLogObject(
            id=batch.id,
            session=session.id,
            reader=session.user_id,
            seq=batch.seq,
            discarded=session.discarded_at is not None,
            payload=batch.ciphertext,
            key=GrantedKey(epoch=given[batch.id].epoch, grant=given[batch.id].grant),
        )
        for batch, session in found
    ]


@router.get("/{export_id}/manifests/{version}")
async def get_export_manifest(
    export_id: uuid.UUID,
    version: Annotated[int, Path(ge=1)],
    caller: WorkerCaller,
    db: Session,
    lease: Annotated[UUID7, Query(description="The lease ID from the claim.")],
) -> ManifestVersionDocument:
    """A published manifest version of the export's project: the annotations an
    export holds name their task as `task@version`, and the archive carries those versions."""
    export = await leased(db, caller, export_id, lease, lock=False)
    manifest = await ManifestVersionDocument.load(db, export.project_id, version)
    if manifest is None:
        raise ProblemError(404, "not-found", "No such manifest version.")
    return manifest


@router.post("/{export_id}:heartbeat")
async def heartbeat_export(
    export_id: uuid.UUID,
    body: ExportHeartbeatRequest,
    caller: WorkerCaller,
    db: Session,
    settings: AppSettings,
) -> ExportHeartbeatResponse:
    """Renew the lease, optionally moving the export forward and reporting progress. A
    cancelled export answers `cancelled`: stop and abort the uploads."""
    export = await leased(db, caller, export_id, body.lease, ended=ExportStatus.CANCELLED)
    if export.status is ExportStatus.CANCELLED:
        expires = export.lease_expires_at or datetime.now(UTC)
        return ExportHeartbeatResponse(status=export.status, expires=utc(expires))
    if body.status is not None:
        if body.status not in FORWARD[export.status]:
            raise ProblemError(
                409,
                "export-status",
                f"A {export.status.value} export cannot move to {body.status}.",
            )
        export.status = ExportStatus(body.status)
    if body.progress is not None:
        if body.progress.objects > export.objects_total or body.progress.bytes > export.bytes_total:
            raise ProblemError(422, "invalid-progress", "Progress cannot exceed the totals.")
        export.objects_done = body.progress.objects
        export.bytes_done = body.progress.bytes
    export.lease_expires_at = datetime.now(UTC) + timedelta(
        seconds=settings.processor_lease_seconds
    )
    if caller.processor.deployment is Deployment.BUNDLED:
        await instance.mark_seen(db)
    await db.commit()
    return ExportHeartbeatResponse(status=export.status, expires=utc(export.lease_expires_at))


@router.post("/{export_id}:fail")
async def fail_export(
    export_id: uuid.UUID, body: ExportFailRequest, caller: WorkerCaller, db: Session
) -> ExportState:
    """End a leased export as `failed`, with optional sealed, signed details; repeating it
    returns the export."""
    export = await leased(db, caller, export_id, body.lease, ended=ExportStatus.FAILED)
    if export.status is not ExportStatus.FAILED:
        if body.error is not None:
            # A shared lock, so the epoch cannot rotate before this commits.
            project = await db.scalar(
                select(Project)
                .where(Project.id == caller.project.id)
                .with_for_update(read=True)
                .execution_options(populate_existing=True)
            )
            if project is None or body.error.content.epoch != project.epoch:
                raise epoch_mismatch()
            export.error = body.error.model_dump(mode="json", by_alias=True)
        export.status = ExportStatus.FAILED
        await audit.append(
            db,
            audit.AuditAction.EXPORT_FAIL,
            actor_id=caller.processor.id,
            object_id=export.id,
            project_id=caller.project.id,
        )
        await schedule_purge(db, export)
        await db.commit()
        await db.refresh(export)
    return ExportState.of(export)
