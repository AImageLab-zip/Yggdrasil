"""Exports as project admins create, fill, start, cancel and list them (spec §14, arch §18).

Creation is staged, since a large export carries millions of key grants:

1. ``POST …/exports`` makes a draft: the export worker, the destination (one the worker's
   descriptor lists), the days to keep the archive (1 to 30, default 7) and the parameters, sealed
   at the current epoch as a `bound-export-parameters` small object (bound to the export ID,
   which the admin's client chooses, and the destination; YGG1 1.2) granted to the worker.
2. ``POST …/exports/{id}/inputs`` adds up to 10,000 objects per request, each with its key
   granted to the worker. The server checks that each is a live object of the project of the
   stated kind (complete assets only; annotations at their current revision), that the grant
   names the epoch of the object's key (`stale-grant`), and that nothing is listed twice;
   re-sending an object already added with the same grant changes nothing.
3. ``POST …/exports/{id}:start`` checks that every derived asset an annotation references is
   among the inputs (`missing-derived-asset`) and that the project has fewer than
   ``export_max_active`` unfinished exports (`too-many-exports`), fixes the input list and
   queues the export for its worker.

The admin's browser is the only source of the selection (labels live in encrypted bodies): the
server never derives inputs and never decrypts, it only keeps the set inside the project and
consistent. A draft not started within ``export_draft_ttl_hours`` is deleted (`expiry`).

Every route needs `data.export`, which only admins hold and which the project's status allows
while it is `active`, `read-only` or `archived`.
"""

import uuid
from collections import defaultdict
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Query
from pydantic import Field
from sqlalchemy import and_, func, insert, select, text, true, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.annotations import service as annotation_service
from ygg_api.annotations.models import Annotation, AnnotationLogBatch, AnnotationRevision
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.covers import service as covers
from ygg_api.covers.checks import can_cover, is_picture
from ygg_api.covers.models import Cover, PictureCheck
from ygg_api.data.models import Asset, AssetRole, AssetState, Patient, Series, Study
from ygg_api.db import Session
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.exports import instance
from ygg_api.exports.models import (
    FINAL,
    UNFINISHED,
    Destination,
    Export,
    ExportCovers,
    ExportInput,
    ExportInputKind,
    ExportPart,
    ExportPurpose,
    ExportStatus,
)
from ygg_api.exports.sweep import schedule_purge
from ygg_api.processors.models import Deployment, Processor, ProcessorKind, ProcessorStatus
from ygg_api.processors.schema import Epoch, GrantedPayload, JobError, utc
from ygg_api.projects import epochs, log
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.projects.sharing import DataCheck, check_note, require_check
from ygg_api.schema import UUID7, ApiModel, EncryptedText, SignedStatement
from ygg_api.snapshots.models import Snapshot, SnapshotEntry
from yggdrasil_processor.crypto import Ygg1Error, statement_parameters, verify_export_statement

MAX_INPUTS_PER_REQUEST = 10_000
MAX_ERRORS = 100
DEFAULT_DAYS = 7

Days = Annotated[int, Field(ge=1, le=30)]


class ExportCreateRequest(ApiModel):
    id: UUID7
    """The export's ID, chosen by the admin's client (YGG1 1.2): its `bound-export-parameters`,
    its `export-key-grant` grants and its statement are bound to it."""
    worker: uuid.UUID
    """The export worker's registration ID."""
    destination: Destination
    """One of the destinations the worker's descriptor lists."""
    days: Days = DEFAULT_DAYS
    """How long the archive is kept once ready."""
    parameters: GrantedPayload
    """The parameters (formats, selected tasks, labels and statuses, licence, card text): a
    `bound-export-parameters` small object sealed at the current epoch, bound to the export ID
    and the destination, its key granted to the worker (`export-key-grant`, YGG1 1.2)."""
    snapshot: uuid.UUID | None = None
    """A sealed dataset snapshot of the project the export packages: its inputs must then
    be the snapshot's entries, annotations at the snapshot's revisions (which may be older than
    their current ones, and tombstones the retention purge kept)."""
    title: EncryptedText | None = None
    """The release's title, sealed for the project's admins (a `project-text` small object), so
    the Releases list can name it; the server cannot open it."""
    purpose: ExportPurpose | None = None
    """Required (422 `data-check-required`, as an app from before it was asked is told too): to
    share with others, or for the project's own work. It never changes: a release to share is made
    anew. An `internal` one's parameters say `internal`, for its archive (contracts 1.82.0)."""
    data_check: DataCheck = None
    """Required to share (422 `data-check-required`): the version of the text by which the admin
    states that the data holds nothing that identifies a person (spec §7; currently 1). Not kept
    for an `internal` release."""
    looked_through: bool | None = None
    """The other way to share: instead of stating it, the admin looks through the release's
    pictures in the Anonymize mode, where the project has it on (422 `anonymize-off` otherwise).
    The start is refused until all of them are checked (409 `pictures-not-checked`), and when the
    release holds items the mode does not support (409 `statement-needed`), unless it carries the
    statement after all."""
    covers: ExportCovers | None = None
    """What happens to the covered parts of the pictures: `apply` (also when
    absent) blacks them out, `leave` packages the pictures as they are (422 `covers-left` unless
    `purpose` is `internal`)."""
    statement: SignedStatement
    """The export statement the admin signed (YGG1 1.3 §6.3; review finding R1-H1): this ID,
    worker, destination, days and parameters. The export worker verifies it against the signed
    log and refuses the export otherwise; the server checks that it is the caller's, an admin's
    of the log, and names this export."""


class ExportStartRequest(ApiModel):
    data_check: DataCheck = None
    """For a release to share made with `lookedThrough` whose pictures are not all checked, or that
    holds what cannot be checked there: the statement (`ExportCreateRequest.dataCheck`), made
    now."""


class ExportInputIn(ApiModel):
    kind: ExportInputKind
    id: uuid.UUID
    revision: Annotated[int, Field(ge=1)] | None = None
    """For annotations and covers (required): the current revision, whose payload the admin's client
    verified; for an export of a snapshot, the revision the snapshot names."""
    epoch: Epoch
    """The epoch of the object's key, which the grant binds."""
    grant: epochs.SealedKey
    """The object key HPKE-sealed to the worker for this export (`export-key-grant`, YGG1 1.2)."""


class ExportInputsRequest(ApiModel):
    inputs: Annotated[list[ExportInputIn], Field(min_length=1, max_length=MAX_INPUTS_PER_REQUEST)]


class ExportInputsResponse(ApiModel):
    added: int
    """Objects this request added (those already in the export are not counted again)."""
    total: int
    """Objects in the export now."""


class Counters(ApiModel):
    objects: int
    bytes: int
    """Ciphertext bytes of the input assets."""


class PartOut(ApiModel):
    number: int
    size: int
    sha256: str
    """Lowercase hexadecimal, as the worker stated it."""


class PictureCounts(ApiModel):
    total: int
    checked: int
    """Those somebody had checked in the Anonymize mode when the release started."""


class UnsupportedCount(ApiModel):
    plugin: str
    items: int


class ExportOut(ApiModel):
    """An export as admins list it."""

    id: uuid.UUID
    worker: uuid.UUID
    status: ExportStatus
    destination: Destination
    operator_visible: bool
    """Whether the hosting server's worker packages it: the operator can see the data."""
    days: int
    created_by: uuid.UUID
    totals: Counters
    """The inputs and their ciphertext bytes (fixed once started)."""
    progress: Counters
    """What the worker reported done."""
    expiries: int
    """Leases that expired; the third fails the export."""
    downloads: int
    created: datetime
    updated: datetime
    started: datetime | None
    ready: datetime | None
    expires: datetime | None
    revoked: datetime | None
    purged: datetime | None
    size: int
    """Bytes of the completed archive parts."""
    parts: list[PartOut]
    """The completed archive parts (for `worker`, as the worker listed them)."""
    link: EncryptedText | None
    """The link token sealed for the project's admins (an `export-link` small object), once
    set; the server cannot open it."""
    link_protected: bool
    """Whether downloads through the link need its code (`X-Ygg-Link-Code`)."""
    title: EncryptedText | None
    """The title sealed for the project's admins (a `project-text` small object), when the
    release has one."""
    snapshot: uuid.UUID | None
    """The dataset snapshot it packages, while that snapshot exists."""
    purpose: ExportPurpose | None
    """What it is for; null for exports from before it was asked."""
    data_check: int | None
    """The version of the statement that its data was checked (`createdBy` made it, at `created`);
    null for an internal release, one whose pictures were looked through instead, and for exports
    from before it was asked."""
    looked_through: bool
    """Shared after looking through its pictures, without that statement."""
    covers: ExportCovers | None
    """What it does with covered parts; null for exports from before there were any."""
    pictures: PictureCounts | None
    """Its pictures (what the Anonymize mode supports), and how many were checked; null for a
    draft, and for exports from before."""
    unsupported: list[UnsupportedCount] = Field(default_factory=list)
    """For a release to share: its series the Anonymize mode does not support, by modality plugin.
    Nobody checked them in Yggdrasil. Counted from its inputs when asked, kept in no column."""
    covers_changed: bool = False
    """Boxes on its pictures were drawn, changed or removed since it started: it does not have
    them as they are now."""

    @classmethod
    def of(
        cls,
        row: Export,
        parts: list[ExportPart] | None = None,
        covers_changed: bool = False,
        unsupported: list[UnsupportedCount] | None = None,
    ) -> ExportOut:
        done = [
            PartOut(number=part.number, size=part.size, sha256=part.sha256.hex())
            for part in sorted(parts or [], key=lambda part: part.number)
            if part.completed_at is not None and part.size is not None and part.sha256 is not None
        ]

        def at(moment: datetime | None) -> datetime | None:
            return utc(moment) if moment is not None else None

        return cls(
            id=row.id,
            worker=row.worker_id,
            status=row.status,
            destination=row.destination,
            operator_visible=row.operator_visible,
            days=row.days,
            created_by=row.created_by,
            totals=Counters(objects=row.objects_total, bytes=row.bytes_total),
            progress=Counters(objects=row.objects_done, bytes=row.bytes_done),
            expiries=row.expiries,
            downloads=row.downloads,
            created=utc(row.created_at),
            updated=utc(row.updated_at),
            started=at(row.started_at),
            ready=at(row.ready_at),
            expires=at(row.expires_at),
            revoked=at(row.revoked_at),
            purged=at(row.purged_at),
            size=sum(part.size for part in done),
            parts=done,
            link=EncryptedText.model_validate(row.link) if row.link is not None else None,
            link_protected=row.link_code_hash is not None,
            title=EncryptedText.model_validate(row.title) if row.title is not None else None,
            snapshot=row.snapshot_id,
            purpose=row.purpose,
            data_check=row.data_check,
            looked_through=row.looked_through,
            covers=row.covers,
            pictures=None
            if row.pictures is None or row.pictures_checked is None
            else PictureCounts(total=row.pictures, checked=row.pictures_checked),
            covers_changed=covers_changed,
            unsupported=unsupported or [],
        )


async def _parts_of(
    db: AsyncSession, export_ids: list[uuid.UUID]
) -> dict[uuid.UUID, list[ExportPart]]:
    found: dict[uuid.UUID, list[ExportPart]] = defaultdict(list)
    if export_ids:
        for part in await db.scalars(
            select(ExportPart).where(
                ExportPart.export_id.in_(export_ids), ExportPart.completed_at.is_not(None)
            )
        ):
            found[part.export_id].append(part)
    return found


async def _covers_changed(db: AsyncSession, export_ids: list[uuid.UUID]) -> set[uuid.UUID]:
    """The exports that black covered parts out and hold a picture whose boxes people have drawn,
    moved or removed since they started."""
    if not export_ids:
        return set()
    changed = await db.scalars(
        select(Export.id)
        .distinct()
        .join(
            Cover,
            and_(
                Cover.project_id == Export.project_id,
                Cover.author_user_id.is_not(None),
                Cover.updated_at > Export.started_at,
            ),
        )
        .join(
            ExportInput,
            and_(ExportInput.export_id == Export.id, ExportInput.object_id == Cover.series_id),
        )
        .where(Export.id.in_(export_ids), Export.covers == ExportCovers.APPLY)
    )
    return set(changed)


async def _unsupported(
    db: AsyncSession, export_ids: list[uuid.UUID]
) -> dict[uuid.UUID, list[UnsupportedCount]]:
    """What nobody could check of the releases to share among these (`ExportOut.unsupported`)."""
    found: dict[uuid.UUID, list[UnsupportedCount]] = defaultdict(list)
    if export_ids:
        for export_id, plugin, items in await db.execute(
            select(Export.id, Series.plugin, func.count())
            .join(Series, Series.project_id == Export.project_id)
            .join(
                ExportInput,
                and_(ExportInput.export_id == Export.id, ExportInput.object_id == Series.id),
            )
            .where(
                Export.id.in_(export_ids),
                Export.purpose == ExportPurpose.SHARING,
                Series.asset_count > 0,
                ~can_cover(),
            )
            .group_by(Export.id, Series.plugin)
            .order_by(Series.plugin)
        ):
            found[export_id].append(UnsupportedCount(plugin=plugin, items=items))
    return found


async def export_out(db: AsyncSession, row: Export) -> ExportOut:
    """``row`` as admins see it, with its completed parts."""
    changed = await _covers_changed(db, [row.id])
    parts = (await _parts_of(db, [row.id]))[row.id]
    return ExportOut.of(row, parts, row.id in changed, (await _unsupported(db, [row.id]))[row.id])


class ExportInputOut(ApiModel):
    kind: ExportInputKind
    id: uuid.UUID
    revision: int | None
    epoch: int
    """The epoch of the granted key."""


class ExportDetail(ExportOut):
    parameters: GrantedPayload
    """The parameters as the admin's client sealed them (admins derive their key)."""
    error: JobError | None
    """The sealed, signed details the worker gave when it failed the export, if any."""
    location: JobError | None
    """`worker` destination: the sealed, signed note of where the worker stored the archive."""
    statement: SignedStatement | None
    """The export statement the creating admin signed (YGG1 1.3 §6.3); its SHA-256 is what the
    worker's version 2 signatures of `error` and `location` bind (§6.2). Null before 1.3."""
    inputs: list[ExportInputOut]
    """A page of the granted objects, in ID order."""
    next: str | None
    """Pass as `after` for the next page of inputs; null on the last."""


class ExportPage(ApiModel):
    items: list[ExportOut]
    next: str | None
    """Pass as `after` for the next page (older exports); null on the last."""


def _problem(
    status: int, slug: str, detail: str, pointers: list[str] | None = None
) -> ProblemError:
    errors = [
        InvalidParam(pointer=pointer, detail=detail, code=slug)
        for pointer in (pointers or [])[:MAX_ERRORS]
    ]
    return ProblemError(status, slug, detail, errors=errors or None)


async def _export(db: AsyncSession, access: ProjectAccess, export_id: uuid.UUID) -> Export:
    """The project's export, locked until commit."""
    row = await db.scalar(
        select(Export)
        .where(Export.id == export_id, Export.project_id == access.project.id)
        .with_for_update()
    )
    if row is None:
        raise ProblemError(404, "not-found", "No such export.")
    return row


router = APIRouter(prefix="/projects/{project_id}/exports", tags=["exports"])


@router.post("", status_code=201)
async def create_export(
    body: ExportCreateRequest,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> ExportOut:
    """Create a draft export for one of the project's export workers."""
    internal = body.purpose is ExportPurpose.INTERNAL
    project = access.project
    looked = body.purpose is ExportPurpose.SHARING and body.looked_through is True
    if looked and not project.anonymize:
        raise _problem(
            422,
            "anonymize-off",
            "The project has not turned on the mode in which pictures are looked through.",
            ["/body/lookedThrough"],
        )
    stated = body.data_check if body.purpose is ExportPurpose.SHARING else None
    data_check = None if internal or (looked and stated is None) else require_check(stated)
    if body.covers is ExportCovers.LEAVE and not internal:
        raise _problem(
            422,
            "covers-left",
            "Only an internal release may show the covered parts of its pictures.",
            ["/body/covers"],
        )
    worker = await db.scalar(
        select(Processor).where(Processor.id == body.worker, Processor.project_id == project.id)
    )
    if worker is None:
        raise ProblemError(422, "unknown-export-worker", "The project has no such export worker.")
    if worker.kind is not ProcessorKind.EXPORT_WORKER:
        raise ProblemError(
            422, "not-an-export-worker", "A processor runs jobs; choose an export worker."
        )
    if worker.status is not ProcessorStatus.ACTIVE:
        raise ProblemError(409, "processor-revoked", "The export worker was revoked.")
    if worker.deployment is Deployment.BUNDLED:
        if instance.is_stale(worker, await instance.announced(db), project):
            raise instance.stale_problem()
        if body.destination is not Destination.HOST:
            raise _problem(
                422,
                "unsupported-destination",
                "The hosting server's export worker writes to the host's export storage only.",
                ["/body/destination"],
            )
    if body.destination not in worker.descriptor.get("destinations", []):
        raise _problem(
            422,
            "unsupported-destination",
            f"The export worker does not write to {body.destination.value!r}.",
            ["/body/destination"],
        )
    epochs.check_current(project, body.parameters.epoch)
    if body.title is not None:
        epochs.check_current(project, body.title.epoch)
    await _check_statement(db, project.id, auth.user.id, worker.id, body)
    if body.snapshot is not None:
        snapshot = await db.scalar(
            select(Snapshot).where(Snapshot.id == body.snapshot, Snapshot.project_id == project.id)
        )
        if snapshot is None or snapshot.sealed_at is None:
            raise _problem(
                422,
                "unknown-snapshot",
                "The project has no such sealed snapshot.",
                ["/body/snapshot"],
            )
    if await db.get(Export, body.id) is not None:
        raise ProblemError(409, "id-taken", "Another export uses this ID.")
    row = Export(
        id=body.id,
        project_id=project.id,
        created_by=auth.user.id,
        worker_id=worker.id,
        operator_visible=worker.deployment is Deployment.BUNDLED,
        destination=body.destination,
        status=ExportStatus.DRAFT,
        days=body.days,
        parameters=body.parameters.model_dump(mode="json", by_alias=True),
        statement=body.statement.statement,
        statement_signature=body.statement.signature,
        snapshot_id=body.snapshot,
        purpose=body.purpose,
        data_check=data_check,
        looked_through=looked,
        covers=body.covers or ExportCovers.APPLY,
        title=body.title.model_dump(mode="json", by_alias=True) if body.title else None,
    )
    db.add(row)
    await db.flush()
    await audit.append(
        db,
        audit.AuditAction.EXPORT_CREATE,
        actor_id=auth.user.id,
        object_id=row.id,
        project_id=project.id,
        note=_create_note(body, data_check),
    )
    if row.operator_visible:
        await audit.append(
            db,
            audit.AuditAction.EXPORT_OPERATOR_VISIBLE,
            actor_id=auth.user.id,
            object_id=row.id,
            project_id=project.id,
        )
    await db.commit()
    await db.refresh(row)
    return ExportOut.of(row)


def _create_note(body: ExportCreateRequest, data_check: int | None) -> str | None:
    """What the audit keeps of the choice: internal (and whether covered parts show), the
    statement, or the look through the pictures."""
    if body.purpose is ExportPurpose.INTERNAL:
        return (
            "internal, covered parts visible" if body.covers is ExportCovers.LEAVE else "internal"
        )
    return check_note(data_check) or "looked-through"


async def _check_statement(
    db: AsyncSession,
    project_id: uuid.UUID,
    caller: uuid.UUID,
    worker_id: uuid.UUID,
    body: ExportCreateRequest,
) -> None:
    """The export statement must name this export as the request does, and be signed by the
    caller as an admin of the replayed log (YGG1 1.3 §6.3). Defence in depth: the export worker
    verifies it against its own replay, whatever the server says."""
    state = await log.log_state(db, project_id)
    if state is None:
        raise ProblemError(409, "log-missing", "The project has no signed log.")
    parameters = body.parameters
    try:
        statement = verify_export_statement(
            state,
            body.statement.statement,
            body.statement.signature,
            export_id=str(body.id),
            worker_id=str(worker_id),
            destination=body.destination.value,
            days=body.days,
            parameters=statement_parameters(
                str(parameters.id), parameters.epoch, parameters.ciphertext
            ),
            current=True,
        )
    except Ygg1Error as error:
        raise _problem(
            422,
            "invalid-statement",
            f"The export statement does not verify: {error}",
            ["/body/statement"],
        ) from None
    if statement.signer != str(caller):
        raise _problem(
            422,
            "invalid-statement",
            "The export statement is not the caller's.",
            ["/body/statement"],
        )


REVISED = frozenset({ExportInputKind.ANNOTATION, ExportInputKind.COVER})
"""Inputs that name the revision they export."""

type Located = tuple[int, int, int | None]
"""What the server knows of an object: the epoch of its key, its ciphertext size (assets; 0
otherwise) and, for annotations, its current revision."""


async def locate(
    db: AsyncSession,
    project_id: uuid.UUID,
    kind: ExportInputKind,
    ids: list[uuid.UUID],
    at_revisions: dict[uuid.UUID, int] | None = None,
) -> dict[uuid.UUID, Located]:
    """The live objects of this kind among ``ids`` in the project. With ``at_revisions`` (an export
    of a snapshot), annotations are found at those revisions, tombstones included."""
    found: dict[uuid.UUID, Located] = {}
    if kind is ExportInputKind.ASSET:
        rows = await db.execute(
            select(Asset.id, Asset.epoch, Asset.size).where(
                Asset.project_id == project_id,
                Asset.id.in_(ids),
                Asset.deleted_at.is_(None),
                Asset.state == AssetState.COMPLETE,
                # A small copy of a picture, which no cover reaches.
                Asset.role != AssetRole.THUMBNAIL,
            )
        )
        return {row_id: (epoch, size, None) for row_id, epoch, size in rows}
    if kind is ExportInputKind.COVER:
        live = await covers.locate(db, project_id, ids)
        return {row_id: (epoch, 0, revision) for row_id, (epoch, revision) in live.items()}
    if kind is ExportInputKind.ANNOTATION_LOG:
        batches = await db.execute(
            select(AnnotationLogBatch.id, AnnotationLogBatch.epoch).where(
                AnnotationLogBatch.project_id == project_id, AnnotationLogBatch.id.in_(ids)
            )
        )
        return {row_id: (epoch, 0, None) for row_id, epoch in batches}
    if kind is ExportInputKind.ANNOTATION:
        annotations = await db.execute(
            select(Annotation.id, Annotation.revision).where(
                Annotation.project_id == project_id,
                Annotation.id.in_(ids),
                # Archived annotations stay exportable; a snapshot's, while kept.
                annotation_service.kept() if at_revisions is None else true(),
            )
        )
        current = {
            row_id: revision if at_revisions is None else at_revisions[row_id]
            for row_id, revision in annotations
            if at_revisions is None or row_id in at_revisions
        }
        if current:
            revisions = await db.execute(
                select(AnnotationRevision.annotation_id, AnnotationRevision.epoch).where(
                    tuple_(AnnotationRevision.annotation_id, AnnotationRevision.revision).in_(
                        list(current.items())
                    )
                )
            )
            for row_id, epoch in revisions:
                found[row_id] = (epoch, 0, current[row_id])
        return found
    models: dict[ExportInputKind, type[Patient] | type[Study] | type[Series]] = {
        ExportInputKind.PATIENT: Patient,
        ExportInputKind.STUDY: Study,
        ExportInputKind.SERIES: Series,
    }
    model = models[kind]
    entities = await db.execute(
        select(model.id, model.epoch).where(
            model.project_id == project_id,
            model.id.in_(ids),
            model.deleted_at.is_(None),
            # A pending derived series is nobody's yet (architecture §39).
            *([Series.pending.is_(False)] if model is Series else []),
        )
    )
    return {row_id: (epoch, 0, None) for row_id, epoch in entities}


@router.post("/{export_id}/inputs")
async def add_inputs(
    export_id: uuid.UUID,
    body: ExportInputsRequest,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    db: Session,
) -> ExportInputsResponse:
    """Add objects with their key grants to a draft export (at most 10,000 per request)."""
    export = await _export(db, access, export_id)
    if export.status is not ExportStatus.DRAFT:
        raise ProblemError(
            409, "export-status", "Only a draft accepts inputs; a started export is fixed."
        )
    inputs = body.inputs
    seen: dict[uuid.UUID, int] = {}
    duplicates = []
    for index, item in enumerate(inputs):
        if item.id in seen:
            duplicates.append(f"/body/inputs/{index}/id")
        seen[item.id] = index
    if duplicates:
        raise _problem(422, "duplicate-input", "List each object once.", duplicates)
    revisions = [
        f"/body/inputs/{index}/revision"
        for index, item in enumerate(inputs)
        if (item.kind in REVISED) != (item.revision is not None)
    ]
    if revisions:
        raise _problem(
            422,
            "invalid-revision",
            "Annotations and covers name the revision they export; other objects name none.",
            revisions,
        )

    snapshot_revisions: dict[uuid.UUID, int] | None = None
    if export.snapshot_id is not None:
        snapshot_revisions = await _snapshot_entries(db, export.snapshot_id, inputs)
    by_kind: dict[ExportInputKind, list[uuid.UUID]] = defaultdict(list)
    for item in inputs:
        by_kind[item.kind].append(item.id)
    located: dict[uuid.UUID, Located] = {}
    for kind, ids in by_kind.items():
        found = await locate(db, access.project.id, kind, ids, snapshot_revisions)
        located.update({object_id: found[object_id] for object_id in ids if object_id in found})
    if unknown := [
        f"/body/inputs/{index}/id" for index, item in enumerate(inputs) if item.id not in located
    ]:
        raise _problem(
            422,
            "unknown-object",
            "Each input must be a live object of the project of the stated kind (assets: "
            "complete ones).",
            unknown,
        )
    if stale_revision := [
        f"/body/inputs/{index}/revision"
        for index, item in enumerate(inputs)
        if item.revision is not None and item.revision != located[item.id][2]
    ]:
        raise _problem(
            409,
            "stale-revision",
            "Export the current revision; it was revised since you read it.",
            stale_revision,
        )
    if stale := [
        f"/body/inputs/{index}/epoch"
        for index, item in enumerate(inputs)
        if item.epoch != located[item.id][0]
    ]:
        raise _problem(
            409,
            "stale-grant",
            "Grant each object's current key: the object was re-encrypted under another epoch.",
            stale,
        )

    stored = {
        row.object_id: row
        for row in await db.scalars(
            select(ExportInput).where(
                ExportInput.export_id == export.id, ExportInput.object_id.in_(list(seen))
            )
        )
    }
    if conflicts := [
        f"/body/inputs/{index}/id"
        for index, item in enumerate(inputs)
        if item.id in stored
        and (stored[item.id].kind, stored[item.id].revision, stored[item.id].grant)
        != (item.kind, item.revision, item.grant)
    ]:
        raise _problem(
            409,
            "duplicate-input",
            "The export already holds these objects with another grant.",
            conflicts,
        )
    new = [item for item in inputs if item.id not in stored]
    if new:
        await db.execute(
            insert(ExportInput),
            [
                {
                    "export_id": export.id,
                    "object_id": item.id,
                    "kind": item.kind,
                    "revision": item.revision,
                    "epoch": item.epoch,
                    "grant": item.grant,
                }
                for item in new
            ],
        )
        export.objects_total += len(new)
        export.bytes_total += sum(located[item.id][1] for item in new)
    total = export.objects_total
    await db.commit()
    return ExportInputsResponse(added=len(new), total=total)


async def _snapshot_entries(
    db: AsyncSession, snapshot_id: uuid.UUID, inputs: list[ExportInputIn]
) -> dict[uuid.UUID, int]:
    """For an export of a snapshot: each input must be one of the snapshot's entries, of its
    kind and, for an annotation, at its revision (422 `outside-snapshot`); the process log is
    no snapshot's and may come with any. Returns the annotations' revisions."""
    entries = {
        entry.object_id: entry
        for entry in await db.scalars(
            select(SnapshotEntry).where(
                SnapshotEntry.snapshot_id == snapshot_id,
                SnapshotEntry.object_id.in_([item.id for item in inputs]),
            )
        )
    }
    if outside := [
        f"/body/inputs/{index}/id"
        for index, item in enumerate(inputs)
        # The process log and covers are no snapshot's: covers are applied as they are now.
        if item.kind not in (ExportInputKind.ANNOTATION_LOG, ExportInputKind.COVER)
        and (
            (entry := entries.get(item.id)) is None
            or (entry.kind.value, entry.revision) != (item.kind.value, item.revision)
        )
    ]:
        raise _problem(
            422,
            "outside-snapshot",
            "An export of a snapshot takes the snapshot's objects, annotations at its revisions.",
            outside,
        )
    return {
        entry.object_id: entry.revision for entry in entries.values() if entry.revision is not None
    }


async def _missing_derived_assets(db: AsyncSession, export_id: uuid.UUID) -> list[uuid.UUID]:
    """Derived assets the exported annotation revisions reference but the inputs lack."""
    rows = await db.scalars(
        text(
            """
            SELECT DISTINCT referenced.asset
            FROM export_inputs AS input
            JOIN annotation_revisions AS revision
              ON revision.annotation_id = input.object_id AND revision.revision = input.revision
            CROSS JOIN LATERAL unnest(revision.assets) AS referenced(asset)
            WHERE input.export_id = :export_id
              AND input.kind = 'annotation'
              AND NOT EXISTS (
                SELECT 1 FROM export_inputs AS listed
                WHERE listed.export_id = :export_id
                  AND listed.kind = 'asset'
                  AND listed.object_id = referenced.asset
              )
            LIMIT :limit
            """
        ),
        {"export_id": export_id, "limit": MAX_ERRORS},
    )
    return list(rows)


async def _check_covers(db: AsyncSession, export: Export) -> None:
    """Every box on an exported file is among the inputs, as it is now, or none when the release
    leaves the pictures as they are. Without this an app from before covers, or a page open since
    before the last box was drawn, would release a covered name (spec §7)."""
    files = select(ExportInput.object_id).where(
        ExportInput.export_id == export.id, ExportInput.kind == ExportInputKind.ASSET
    )
    boxes = await db.execute(
        select(Cover.id, Cover.revision).where(
            covers.applied(export.project_id), covers.on_assets(files)
        )
    )
    wanted = {cover_id: revision for cover_id, revision in boxes}
    listed = await db.execute(
        select(ExportInput.object_id, ExportInput.revision).where(
            ExportInput.export_id == export.id, ExportInput.kind == ExportInputKind.COVER
        )
    )
    given = {cover_id: revision for cover_id, revision in listed}
    if export.covers is ExportCovers.LEAVE:
        wanted = {}
    if given != wanted:
        raise ProblemError(
            409,
            "covers-changed",
            f"{len(wanted)} boxes cover parts of these pictures now, and the release has "
            f"{len(given)}, or not as they are now. Read them again and make the release anew; if "
            "the page does not, reload it.",
        )


async def _count_pictures(db: AsyncSession, export: Export) -> int:
    """How many pictures the release holds, and how many somebody checked by now. Returns how many
    items it holds that the Anonymize mode does not support, so nobody can check them there."""
    held = (
        select(Asset.series_id)
        .join(ExportInput, ExportInput.object_id == Asset.id)
        .where(
            ExportInput.export_id == export.id,
            ExportInput.kind == ExportInputKind.ASSET,
            Asset.role == AssetRole.SOURCE,
        )
    )
    counted = await db.execute(
        select(
            func.count().filter(is_picture()),
            func.count(PictureCheck.series_id).filter(is_picture()),
            func.count().filter(~can_cover()),
        )
        .select_from(Series)
        .outerjoin(PictureCheck, PictureCheck.series_id == Series.id)
        .where(Series.id.in_(held))
    )
    export.pictures, export.pictures_checked, unsupported = counted.one()
    return unsupported


def _check_looked_through(export: Export, unsupported: int, data_check: int | None) -> int | None:
    """Looking through the pictures means every one of them. A release that rests on it alone
    starts once all are checked and it holds nothing else; the statement, made now, is enough too.
    Returns it when made."""
    if not export.looked_through or export.data_check is not None:
        return None
    if data_check is not None:
        export.data_check = require_check(data_check)
        return export.data_check
    if unsupported:
        raise _problem(
            409,
            "statement-needed",
            f"Anonymize does not support {unsupported} of the items in this release (videos, "
            "whole-slide images, 3D surfaces, signals), so nobody looked at them there. State that "
            "you checked the data.",
            ["/body/dataCheck"],
        )
    total, checked = export.pictures or 0, export.pictures_checked or 0
    if total and checked == total:
        return None
    detail = (
        f"{checked} of {total} pictures were looked at. Look at the others, or state that you "
        "checked the data."
        if total
        else "The release has no pictures to look at. State that you checked the data."
    )
    raise _problem(409, "pictures-not-checked", detail, ["/body/dataCheck"])


@router.post("/{export_id}:start")
async def start_export(
    export_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT, lock=True)],
    auth: CurrentAuth,
    db: Session,
    settings: AppSettings,
    body: ExportStartRequest | None = None,
) -> ExportOut:
    """Queue a draft for its worker; its inputs are fixed from now on."""
    project = access.project
    export = await _export(db, access, export_id)
    if export.status is not ExportStatus.DRAFT:
        raise ProblemError(409, "export-status", f"The export is {export.status.value}.")
    worker = await db.get_one(Processor, export.worker_id)
    if worker.status is not ProcessorStatus.ACTIVE:
        raise ProblemError(409, "processor-revoked", "The export worker was revoked.")
    if instance.is_stale(worker, await instance.announced(db), project):
        raise instance.stale_problem()
    if export.objects_total == 0:
        raise ProblemError(422, "no-inputs", "Add the objects to export first.")
    if missing := await _missing_derived_assets(db, export.id):
        raise ProblemError(
            422,
            "missing-derived-asset",
            "Include every derived asset the exported annotations reference; missing: "
            + ", ".join(str(asset_id) for asset_id in missing[:5])
            + ("…" if len(missing) > 5 else "."),
        )
    await _check_covers(db, export)
    unsupported = await _count_pictures(db, export)
    stated = _check_looked_through(export, unsupported, body.data_check if body else None)
    active = await db.scalar(
        select(func.count())
        .select_from(Export)
        .where(Export.project_id == project.id, Export.status.in_(UNFINISHED))
    )
    if (active or 0) >= settings.export_max_active:
        raise ProblemError(
            409,
            "too-many-exports",
            f"The project allows {settings.export_max_active} unfinished exports at once.",
        )
    export.status = ExportStatus.QUEUED
    export.started_at = datetime.now(UTC)
    await audit.append(
        db,
        audit.AuditAction.EXPORT_GRANT,
        actor_id=auth.user.id,
        object_id=export.id,
        project_id=project.id,
        note=check_note(stated),
    )
    await db.commit()
    await db.refresh(export)
    return await export_out(db, export)


@router.post("/{export_id}:cancel")
async def cancel_export(
    export_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    auth: CurrentAuth,
    db: Session,
) -> ExportOut:
    """Cancel an export that is not ready or ended; a worker holding its lease learns it from
    its next heartbeat and must stop."""
    export = await _export(db, access, export_id)
    if export.status in FINAL:
        raise ProblemError(409, "export-final", f"The export already ended: {export.status.value}.")
    export.status = ExportStatus.CANCELLED
    await audit.append(
        db,
        audit.AuditAction.EXPORT_CANCEL,
        actor_id=auth.user.id,
        object_id=export.id,
        project_id=access.project.id,
    )
    await schedule_purge(db, export)
    await db.commit()
    await db.refresh(export)
    return await export_out(db, export)


@router.get("")
async def list_exports(
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    db: Session,
    status: Annotated[ExportStatus | None, Query(description="Only exports in this state.")] = None,
    after: Annotated[uuid.UUID | None, Query(description="`next` of the previous page.")] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> ExportPage:
    """The project's exports, newest first."""
    query = select(Export).where(Export.project_id == access.project.id)
    if status is not None:
        query = query.where(Export.status == status)
    if after is not None:
        query = query.where(Export.id < after)
    rows = list(await db.scalars(query.order_by(Export.id.desc()).limit(limit + 1)))
    more = len(rows) > limit
    rows = rows[:limit]
    parts = await _parts_of(db, [row.id for row in rows])
    changed = await _covers_changed(db, [row.id for row in rows])
    unsupported = await _unsupported(db, [row.id for row in rows])
    return ExportPage(
        items=[
            ExportOut.of(row, parts[row.id], row.id in changed, unsupported[row.id]) for row in rows
        ],
        next=str(rows[-1].id) if more else None,
    )


@router.get("/{export_id}")
async def get_export(
    export_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.DATA_EXPORT)],
    db: Session,
    after: Annotated[UUID7 | None, Query(description="`next` of the previous inputs page.")] = None,
    kind: Annotated[ExportInputKind | None, Query(description="Only inputs of this kind.")] = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 500,
) -> ExportDetail:
    """An export with a page of the objects granted to its worker, in ID order."""
    export = await db.scalar(
        select(Export).where(Export.id == export_id, Export.project_id == access.project.id)
    )
    if export is None:
        raise ProblemError(404, "not-found", "No such export.")
    query = select(ExportInput).where(ExportInput.export_id == export.id)
    if kind is not None:
        query = query.where(ExportInput.kind == kind)
    if after is not None:
        query = query.where(ExportInput.object_id > after)
    rows = list(await db.scalars(query.order_by(ExportInput.object_id).limit(limit + 1)))
    more = len(rows) > limit
    rows = rows[:limit]
    return ExportDetail(
        **(await export_out(db, export)).model_dump(),
        parameters=GrantedPayload.model_validate(export.parameters),
        error=JobError.model_validate(export.error) if export.error else None,
        location=JobError.model_validate(export.location) if export.location else None,
        statement=None
        if export.statement is None or export.statement_signature is None
        else SignedStatement(statement=export.statement, signature=export.statement_signature),
        inputs=[
            ExportInputOut(kind=row.kind, id=row.object_id, revision=row.revision, epoch=row.epoch)
            for row in rows
        ],
        next=str(rows[-1].object_id) if more else None,
    )
