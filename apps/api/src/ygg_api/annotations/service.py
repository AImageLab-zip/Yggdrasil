"""Writing annotations: the checks members' routes and processors' results share.

A new annotation (or revision) must:

- target a live row of the project that the writer's site scope covers: a patient, study,
  series, complete source asset, or (region level) an annotation of the task's `regionOf` task;
- name a task (`task@version`) that the named manifest version defines with this type and a
  level matching the target (and, at the series and asset levels, the target series' modality
  entry), and that the current manifest still defines the same way;
- carry its payload under the current epoch;
- reference only derived, complete, live assets filed under its target (its series, or a study
  or patient target's own row).

The server cannot read the body, so it checks only what the envelope says (specs/README.md,
annotation rules 4 and the target and task parts of 1).
"""

import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Any, Literal, Self

from pydantic import Field, StringConstraints, model_validator
from sqlalchemy import CTE, Exists, Select, exists, func, or_, select, update
from sqlalchemy.dialects.postgresql import array
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.annotations import tasks
from ygg_api.annotations.models import (
    FIRST_READING,
    Annotation,
    AnnotationDeletion,
    AnnotationRevision,
    AnnotationStatus,
    ConsensusRule,
    Method,
    RevisionStatus,
    TargetKind,
)
from ygg_api.data.models import Asset, AssetRole, AssetState, KeyMode, Patient, Series, Study
from ygg_api.data.rows import not_in_pending_series
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.projects import log
from ygg_api.projects.epochs import SealedKey, check_current
from ygg_api.projects.models import Project
from ygg_api.schema import ApiModel, Base64Bytes, OutputSignature, byte_length
from yggdrasil_processor import crypto
from yggdrasil_processor.crypto import SMALL_OVERHEAD

MAX_PAYLOAD_BYTES = 2**20
"""A payload holds a body and a selector; dense data goes into derived assets."""
MAX_REFERENCES = 100

TaskRef = Annotated[
    str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[1-9][0-9]{0,8}$")
]
"""`taskRef` of specs/common: a task ID and the manifest version it was read from."""


class Target(ApiModel):
    """What an annotation is about (`target` in specs/common)."""

    kind: TargetKind
    id: uuid.UUID


class MemberSignature(ApiModel):
    """A member's annotation signature (specs/ygg1 §6.5, YGG1 1.7; `MemberSignature` in
    specs/common): who wrote the revision and their Ed25519 signature over it."""

    user: uuid.UUID
    """The signing member's user ID."""
    signature: OutputSignature


class Payload(ApiModel):
    """An annotation revision's payload: a YGG1 small object of type `annotation-payload`, bound
    to the annotation ID and the revision number (specs/ygg1 §4), holding the body and selector
    (`urn:ygg:schema:annotation:payload:1`)."""

    enc: Annotated[Base64Bytes, byte_length(SMALL_OVERHEAD, MAX_PAYLOAD_BYTES)]
    epoch: Annotated[int, Field(ge=1)]
    key_mode: KeyMode = KeyMode.DERIVED
    """`derived` for members; `sealed` for processors, with `sealedKey`."""
    sealed_key: SealedKey | None = None
    signature: OutputSignature | None = None
    """A processor's output signature (specs/ygg1 §6.2) over the sealed key and `enc`: required
    of processors since outputs are signed (their results route), absent on members' payloads."""
    statement_hash: Annotated[Base64Bytes, byte_length(32, 32)] | None = None
    """With a processor's signature written since YGG1 1.3: the SHA-256 of its job's statement,
    which the signature (version 2, §6.2) binds. The server sets it from the job."""

    signed_by: MemberSignature | None = None
    """A member's annotation signature (specs/ygg1 §6.5, YGG1 1.7): required of members' writes
    since YGG1 1.7, checked against the project's log; absent on processors' payloads and on
    members' revisions written before."""

    @model_validator(mode="after")
    def _sealed_key_iff_sealed(self) -> Self:
        if (self.key_mode is KeyMode.SEALED) != (self.sealed_key is not None):
            raise ValueError("sealedKey is required for, and only for, the sealed key mode")
        if self.signature is not None and self.key_mode is not KeyMode.SEALED:
            raise ValueError("Only processors' sealed payloads carry a signature")
        if self.statement_hash is not None and self.signature is None:
            raise ValueError("Only processors' signed payloads carry a statement hash")
        if self.signed_by is not None and self.key_mode is not KeyMode.DERIVED:
            raise ValueError("Only members' derived payloads carry a member's signature")
        return self

    @classmethod
    def of(cls, row: AnnotationRevision) -> Payload:
        return cls(
            enc=row.payload,
            epoch=row.epoch,
            key_mode=row.key_mode,
            sealed_key=row.sealed_key,
            signature=row.signature,
            statement_hash=row.statement_hash,
            signed_by=MemberSignature(user=row.signed_by, signature=row.member_signature)
            if row.signed_by is not None and row.member_signature is not None
            else None,
        )


References = Annotated[list[uuid.UUID], Field(max_length=MAX_REFERENCES)]


@dataclass(frozen=True)
class Placement:
    """Where a target lies in the hierarchy."""

    site_id: uuid.UUID
    patient_id: uuid.UUID
    study_id: uuid.UUID | None = None
    series_id: uuid.UUID | None = None
    asset_id: uuid.UUID | None = None
    modality: str | None = None
    """The modality entry of the target's series."""
    task_id: str | None = None
    """For an annotation target, its task."""
    author_id: uuid.UUID | None = None
    """For an annotation target, the member who wrote it."""


@dataclass(frozen=True)
class Scope:
    """Whose rows a write may touch: a project, and a site unless the writer sees every site."""

    project: Project
    site: uuid.UUID | None


def _bad(pointer: str, slug: str, detail: str, status: int = 422) -> ProblemError:
    return ProblemError(
        status, slug, detail, errors=[InvalidParam(pointer=pointer, detail=detail, code=slug)]
    )


def in_scope[*Ts](query: Select[*Ts], model: Any, scope: Scope) -> Select[*Ts]:
    """Live rows of ``model`` in the scope; never a pending derived series or its assets
    (architecture §39)."""
    scoped = query.where(model.project_id == scope.project.id, model.deleted_at.is_(None))
    if scope.site is not None:
        scoped = scoped.where(model.site_id == scope.site)
    if model is Series:
        scoped = scoped.where(Series.pending.is_(False))
    elif model is Asset:
        scoped = scoped.where(not_in_pending_series())
    return scoped


async def _place(db: AsyncSession, scope: Scope, target: Target) -> Placement | None:
    match target.kind:
        case TargetKind.PATIENT:
            patient = await db.scalar(
                in_scope(select(Patient), Patient, scope).where(Patient.id == target.id)
            )
            return None if patient is None else Placement(patient.site_id, patient.id)
        case TargetKind.STUDY:
            study = await db.scalar(
                in_scope(select(Study), Study, scope).where(Study.id == target.id)
            )
            if study is None:
                return None
            return Placement(study.site_id, study.patient_id, study.id)
        case TargetKind.SERIES:
            series_row = (
                await db.execute(
                    in_scope(select(Series, Study.patient_id), Series, scope)
                    .join(Study, Study.id == Series.study_id)
                    .where(Series.id == target.id, Series.pending.is_(False))
                )
            ).one_or_none()
            if series_row is None:
                return None
            series, patient_id = series_row
            return Placement(
                series.site_id, patient_id, series.study_id, series.id, modality=series.modality
            )
        case TargetKind.ASSET:
            asset_row = (
                await db.execute(
                    in_scope(select(Asset, Series, Study.patient_id), Asset, scope)
                    .join(Series, Series.id == Asset.series_id)
                    .join(Study, Study.id == Series.study_id)
                    .where(
                        Asset.id == target.id,
                        Asset.role == AssetRole.SOURCE,
                        Asset.state == AssetState.COMPLETE,
                        Series.pending.is_(False),
                    )
                )
            ).one_or_none()
            if asset_row is None:
                return None
            asset, parent, patient_id = asset_row
            return Placement(
                parent.site_id,
                patient_id,
                parent.study_id,
                parent.id,
                asset.id,
                modality=parent.modality,
            )
        case TargetKind.ANNOTATION:
            region_row = (
                await db.execute(
                    in_scope(select(Annotation, Series.modality), Annotation, scope)
                    .outerjoin(Series, Series.id == Annotation.series_id)
                    .where(Annotation.id == target.id)
                )
            ).one_or_none()
            if region_row is None:
                return None
            region, modality = region_row
            return Placement(
                region.site_id,
                region.patient_id,
                region.study_id,
                region.series_id,
                region.asset_id,
                modality=modality,
                task_id=region.task_id,
                author_id=region.author_user_id,
            )


async def locate(db: AsyncSession, scope: Scope, target: Target) -> Placement:
    """The live target row the writer may see, or 422 `unknown-target`."""
    placement = await _place(db, scope, target)
    if placement is None:
        raise _bad(
            "/body/target", "unknown-target", f"No such {target.kind.value} in this project."
        )
    return placement


async def check_task(
    db: AsyncSession,
    project: Project,
    ref: str,
    type_: str,
    target: Target,
    placement: Placement,
    *,
    pointer: str = "/body/task",
) -> tasks.Json:
    """The task ``ref`` names, checked against the annotation's type and target."""
    task_id, version = tasks.parse_ref(ref)
    named = tasks.tasks_of(await tasks.manifest(db, project.id, version)).get(task_id)
    if named is None:
        raise _bad(pointer, "unknown-task", f"Manifest version {version} has no task {task_id!r}.")
    current_version = project.manifest_version or 0
    current = (
        named
        if version == current_version
        else tasks.tasks_of(await tasks.manifest(db, project.id, current_version)).get(task_id)
    )
    if current is None or not tasks.same_identity(named, current):
        raise _bad(
            pointer,
            "unknown-task",
            f"The current manifest (version {current_version}) no longer defines {task_id!r} so.",
        )
    if named["type"] != type_:
        raise _bad("/body/type", "task-mismatch", f"Task {task_id!r} has type {named['type']}.")
    level = named["level"]
    if tasks.LEVEL_TARGETS[level] is not target.kind:
        raise _bad(
            "/body/target/kind", "task-mismatch", f"Task {task_id!r} annotates the {level} level."
        )
    if level in ("series", "asset") and placement.modality != named["modality"]:
        raise _bad(
            "/body/target",
            "task-mismatch",
            f"Task {task_id!r} annotates {named['modality']!r} series.",
        )
    if level == "region" and placement.task_id != named["regionOf"]:
        raise _bad(
            "/body/target",
            "task-mismatch",
            f"Task {task_id!r} annotates the annotations of task {named['regionOf']!r}.",
        )
    return named


async def check_frame(
    db: AsyncSession, project: Project, task_ref: str, task: tasks.Json, frame: int | None
) -> None:
    """A mask of a video names the frame it lies on, and nothing else names one."""
    _, version = tasks.parse_ref(task_ref)
    document = await tasks.manifest(db, project.id, version)
    if tasks.framed(document, task):
        if frame is None:
            raise _bad("/body/frame", "frame-required", "A mask of a video names its frame.")
    elif frame is not None:
        raise _bad("/body/frame", "frame-unexpected", "Only masks of video frames name a frame.")


async def check_assets(
    db: AsyncSession, scope: Scope, placement: Placement, ids: Sequence[uuid.UUID]
) -> None:
    """Referenced assets are derived, complete, live and filed under the target: its series, or
    for a study or patient target (an attachment) that study or patient."""
    if len(set(ids)) != len(ids):
        raise _bad("/body/assets", "duplicate-id", "Each asset appears once.")
    found = {
        row.id: row
        for row in await db.scalars(in_scope(select(Asset), Asset, scope).where(Asset.id.in_(ids)))
    }
    for index, asset_id in enumerate(ids):
        row = found.get(asset_id)
        if (
            row is None
            or row.role is not AssetRole.DERIVED
            or row.state is not AssetState.COMPLETE
            or not _filed_under(row, placement)
        ):
            raise _bad(
                f"/body/assets/{index}",
                "invalid-asset",
                "Reference only complete derived assets filed under the target.",
            )


def _filed_under(asset: Asset, placement: Placement) -> bool:
    """Whether a derived asset is filed where the target is: under its series when it has one,
    else under its study, else its patient."""
    if placement.series_id is not None:
        return asset.series_id == placement.series_id
    if placement.study_id is not None:
        return asset.study_id == placement.study_id
    return asset.patient_id == placement.patient_id


async def check_derived_from(db: AsyncSession, scope: Scope, ids: Sequence[uuid.UUID]) -> None:
    if len(set(ids)) != len(ids):
        raise _bad("/body/provenance/derivedFrom", "duplicate-id", "Each annotation appears once.")
    query = select(Annotation.id).where(
        Annotation.project_id == scope.project.id, Annotation.id.in_(ids)
    )
    if scope.site is not None:
        query = query.where(Annotation.site_id == scope.site)
    known = set(await db.scalars(query))
    for index, annotation_id in enumerate(ids):
        if annotation_id not in known:
            raise _bad(
                f"/body/provenance/derivedFrom/{index}",
                "unknown-annotation",
                "No such annotation in this project.",
            )


@dataclass(frozen=True)
class Author:
    """A user, or a processor (its manifest ID and registered version)."""

    user_id: uuid.UUID | None = None
    processor: str | None = None
    processor_version: str | None = None


async def check_consensus_inputs(
    db: AsyncSession,
    scope: Scope,
    task_id: str,
    target: Target,
    ids: Sequence[uuid.UUID],
    frame: int | None = None,
) -> None:
    """A consensus names the readers' annotations it was derived from: at least one, each
    a live annotation of the same task, target (and video frame) that is neither a draft, a
    consensus nor a second reading."""
    pointer = "/body/provenance/derivedFrom"
    if not ids:
        raise _bad(pointer, "consensus-inputs", "A consensus names the annotations it combines.")
    query = select(Annotation.id).where(
        Annotation.project_id == scope.project.id,
        Annotation.id.in_(ids),
        Annotation.task_id == task_id,
        Annotation.target_id == target.id,
        Annotation.frame.is_not_distinct_from(frame),
        Annotation.deleted_at.is_(None),
        Annotation.consensus.is_(None),
        Annotation.dataset.is_(None),
        Annotation.reading == FIRST_READING,
        Annotation.status != AnnotationStatus.DRAFT,
    )
    known = set(await db.scalars(query))
    for index, annotation_id in enumerate(ids):
        if annotation_id not in known:
            raise _bad(
                f"{pointer}/{index}",
                "consensus-inputs",
                "A consensus combines live, non-draft readers' annotations of its task and target.",
            )


async def check_reader_free(
    db: AsyncSession,
    task_id: str,
    type_: str,
    target: Target,
    author: Author,
    consensus: ConsensusRule | None = None,
    frame: int | None = None,
    reading: int = FIRST_READING,
    run: bytes = b"",
    dataset: str | None = None,
) -> None:
    """One live annotation per task, target, reader and reading, except for shapes
    (`tasks.several`); and one live consensus per task and target, which belongs to no reader. A
    video's masks: one per frame of each. A processor has one per run (``run``, its job's run
    tag), and none beside an answer of its own that the task took as it is. An imported
    annotation (``dataset``) is no reader's: one per task, target, dataset and frame."""
    if tasks.several(type_):
        return
    query = select(func.count()).where(
        Annotation.task_id == task_id,
        Annotation.target_id == target.id,
        Annotation.frame.is_not_distinct_from(frame),
        Annotation.deleted_at.is_(None),
    )
    if consensus is not None:
        if await db.scalar(query.where(Annotation.consensus.is_not(None))):
            raise ProblemError(
                409, "consensus-exists", "This task already has a consensus here: revise it."
            )
        return
    if dataset is not None:
        if await db.scalar(query.where(Annotation.dataset == dataset)):
            raise ProblemError(
                409,
                "annotation-exists",
                "This dataset already has an annotation of this task here.",
            )
        return
    query = query.where(Annotation.consensus.is_(None), Annotation.dataset.is_(None))
    if author.user_id is not None:
        query = query.where(
            Annotation.author_user_id == author.user_id, Annotation.reading == reading
        )
    else:
        query = query.where(
            Annotation.author_processor == author.processor,
            or_(Annotation.run == run, Annotation.status == AnnotationStatus.SUBMITTED),
        )
    if await db.scalar(query):
        raise ProblemError(
            409, "annotation-exists", "This reader already has an annotation of this task here."
        )


@dataclass(frozen=True)
class Content:
    """What one revision says, beyond the annotation's fixed fields."""

    task_version: int
    status: AnnotationStatus
    method: Method
    payload: Payload
    assets: list[uuid.UUID]
    derived_from: list[uuid.UUID]
    job_id: uuid.UUID | None = None
    parameters_hash: bytes | None = None
    session_id: uuid.UUID | None = None
    """The member's annotation session it is written in (`sessions`)."""
    reverts_session_id: uuid.UUID | None = None
    """The discarded session of the writer's whose work it reverts (`sessions`)."""


def revision_row(
    annotation: Annotation, number: int, content: Content, author: Author
) -> AnnotationRevision:
    return AnnotationRevision(
        annotation_id=annotation.id,
        revision=number,
        project_id=annotation.project_id,
        task_version=content.task_version,
        status=RevisionStatus(content.status),
        method=content.method,
        processor_version=author.processor_version,
        job_id=content.job_id,
        parameters_hash=content.parameters_hash,
        derived_from=content.derived_from,
        assets=content.assets,
        session_id=content.session_id,
        reverts_session_id=content.reverts_session_id,
        payload=content.payload.enc,
        epoch=content.payload.epoch,
        key_mode=content.payload.key_mode,
        sealed_key=content.payload.sealed_key,
        signature=content.payload.signature,
        statement_hash=content.payload.statement_hash,
        signed_by=content.payload.signed_by.user if content.payload.signed_by else None,
        member_signature=content.payload.signed_by.signature if content.payload.signed_by else None,
    )


async def check_member_signature(
    db: AsyncSession,
    project: Project,
    *,
    writer: uuid.UUID,
    author: uuid.UUID,
    annotation_id: uuid.UUID,
    revision: int,
    target: Target,
    task_ref: str,
    consensus: str | None,
    derived_from: Sequence[uuid.UUID],
    payload: Payload,
    pointer: str = "/body/payload",
) -> None:
    """A member's revision must carry ``writer``'s annotation signature (specs/ygg1 §6.5) of an
    annotation by ``author``, which must verify against the project's log (422
    ``signature-required``, ``invalid-signature``). The server checks it so that an honest server
    holds no revision readers would flag; readers verify it again, since they do not trust the
    server."""
    signed = payload.signed_by
    if signed is None:
        raise _bad(
            f"{pointer}/signedBy",
            "signature-required",
            "Members sign their annotation revisions (YGG1 1.7).",
        )
    if signed.user != writer:
        raise _bad(
            f"{pointer}/signedBy/user", "invalid-signature", "The signature is not the caller's."
        )
    state = await log.log_state(db, project.id)
    if state is None:
        raise ProblemError(409, "log-missing", "The project has no signed log.")
    try:
        crypto.verify_annotation(
            state,
            crypto.AnnotationSignature(
                state.root,
                str(signed.user),
                str(author),
                str(annotation_id),
                revision,
                payload.epoch,
                crypto.BoundContext.annotation_payload(
                    str(project.id), target.kind.value, str(target.id), task_ref
                ),
                consensus,
                tuple(str(item) for item in derived_from),
                payload.enc,
            ),
            signed.signature,
        )
    except crypto.Ygg1Error as error:
        raise _bad(
            f"{pointer}/signedBy/signature",
            "invalid-signature",
            f"The annotation signature does not verify ({error.code}).",
        ) from None


async def insert(
    db: AsyncSession,
    scope: Scope,
    *,
    annotation_id: uuid.UUID,
    task_ref: str,
    type_: str,
    target: Target,
    author: Author,
    content: Content,
    consensus: ConsensusRule | None = None,
    correction: bool = False,
    reference: bool = False,
    reading: int = FIRST_READING,
    frame: int | None = None,
    run: bytes = b"",
    dataset: str | None = None,
) -> tuple[Annotation, tasks.Json]:
    """Check and add a new annotation with its first revision (flushed, not committed); with
    ``consensus``, a consensus of the readers' annotations ``content`` derives it from; with
    ``frame``, a mask of that video frame; with ``run``, a processor's result of that run; with
    ``dataset``, an imported annotation of that dataset.

    Returns the row and its task. The caller has checked that the ID is new.
    """
    check_current(scope.project, content.payload.epoch)
    placement = await locate(db, scope, target)
    task = await check_task(db, scope.project, task_ref, type_, target, placement)
    await check_frame(db, scope.project, task_ref, task, frame)
    await check_assets(db, scope, placement, content.assets)
    await check_derived_from(db, scope, content.derived_from)
    if consensus is not None:
        await check_consensus_inputs(db, scope, task["id"], target, content.derived_from, frame)
    await check_reader_free(
        db, task["id"], type_, target, author, consensus, frame, reading, run, dataset
    )
    row = Annotation(
        id=annotation_id,
        project_id=scope.project.id,
        site_id=placement.site_id,
        target_kind=target.kind,
        target_id=target.id,
        patient_id=placement.patient_id,
        study_id=placement.study_id,
        series_id=placement.series_id,
        asset_id=placement.asset_id,
        task_id=task["id"],
        type=type_,
        author_user_id=author.user_id,
        author_processor=author.processor,
        run=run,
        status=content.status,
        revision=1,
        consensus=consensus,
        correction=correction,
        reference=reference,
        reading=reading,
        frame=frame,
        dataset=dataset,
    )
    db.add(row)
    await db.flush()
    db.add(revision_row(row, 1, content, author))
    await db.flush()
    return row, task


async def insert_processor_result(
    db: AsyncSession,
    project: Project,
    *,
    annotation_id: uuid.UUID,
    processor: str,
    processor_version: str,
    job_id: uuid.UUID,
    parameters_hash: bytes,
    method: Literal[Method.AUTOMATIC, Method.SEMI_AUTOMATIC],
    task_ref: str,
    type_: str,
    target: Target,
    payload: Payload,
    assets: list[uuid.UUID],
    derived_from: list[uuid.UUID] | None = None,
    site: uuid.UUID | None = None,
    frame: int | None = None,
    run: bytes = b"",
) -> Annotation:
    """A processor's output (``processors.outputs`` calls it): a `proposal`, or `submitted` when
    the task takes its processors' outputs as they are (`autoAccept`). The payload's key is
    `sealed` to the epoch public key; the target and `derivedFrom` must lie in ``site`` when
    given (the job's). Flushed, not committed; the caller holds the project row lock, audits and
    commits. ``frame`` is the video frame of a mask of one.
    """
    if payload.key_mode is not KeyMode.SEALED:
        raise _bad("/body/payload/keyMode", "invalid-key-mode", "Processors seal their keys.")
    if await db.get(Annotation, annotation_id) is not None:
        raise ProblemError(409, "id-taken", "Another object uses this ID.")
    author = Author(processor=processor, processor_version=processor_version)
    task_id, _ = tasks.parse_ref(task_ref)
    current = tasks.tasks_of(await tasks.manifest(db, project.id, project.manifest_version or 0))
    auto = bool(current.get(task_id, {}).get("autoAccept", False))
    content = Content(
        task_version=tasks.parse_ref(task_ref)[1],
        status=AnnotationStatus.SUBMITTED if auto else AnnotationStatus.PROPOSAL,
        method=method,
        payload=payload,
        assets=assets,
        derived_from=derived_from or [],
        job_id=job_id,
        parameters_hash=parameters_hash,
    )
    row, _ = await insert(
        db,
        Scope(project, site),
        annotation_id=annotation_id,
        task_ref=task_ref,
        type_=type_,
        target=target,
        author=author,
        content=content,
        frame=frame,
        run=run,
    )
    return row


def referenced(asset: Any) -> Exists:
    """Whether a revision of a live annotation, current or earlier, names ``asset`` (an asset ID,
    or the column ``Asset.id`` in a correlated query) among its derived assets. Such an asset
    is in use: nobody deletes it (review finding M7) and no sweep removes it. So is one a
    revision of an annotation a member deleted in an annotation session names, which deleting or
    restoring a session can bring back, until the purge removes its tombstone.

    For one asset, or a few: over many rows it searches the revisions' arrays once per row
    (`referenced_assets` reads them once)."""
    return exists().where(
        AnnotationRevision.assets.contains(array([asset])),
        Annotation.id == AnnotationRevision.annotation_id,
        kept() | restorable(),
    )


def referenced_assets(among: Sequence[uuid.UUID] | None = None) -> CTE:
    """The IDs (column ``id``) of every asset for which `referenced` holds, as one set to join:
    each revision is read once, however many assets are checked against it. ``among`` limits it
    to the revisions naming one of those assets (the set may hold others they name too)."""
    revisions = [Annotation.id == AnnotationRevision.annotation_id, kept() | restorable()]
    if among is not None:
        revisions.append(AnnotationRevision.assets.overlap(list(among)))
    return named_assets(*revisions)


def named_assets(*where: Any) -> CTE:
    """The IDs (column ``id``) of the assets the revisions matching ``where`` name."""
    return (
        select(func.unnest(AnnotationRevision.assets).label("id"))
        .where(func.cardinality(AnnotationRevision.assets) > 0, *where)
        .distinct()
        .cte("named_assets")
        # Computed once, never pushed back into a search per row.
        .prefix_with("MATERIALIZED")
    )


def restorable() -> Any:
    """Tombstoned annotations a member deleted in an annotation session (the deletion at their
    current revision names one): deleting or restoring a session brings them back."""
    return exists().where(
        AnnotationDeletion.annotation_id == Annotation.id,
        AnnotationDeletion.revision == Annotation.revision,
        AnnotationDeletion.session_id.is_not(None),
    )


def kept() -> Any:
    """Annotations that still hold what they reference: live ones, and archived ones,
    which stay readable and exportable."""
    return Annotation.deleted_at.is_(None) | Annotation.archived_at.is_not(None)


async def tombstone(db: AsyncSession, *where: Any, at: datetime | None = None) -> list[uuid.UUID]:
    """Tombstone the live annotations matching ``where``, and the region-level annotations on
    them, at ``at`` (a `db.locked_now` time), or else at the current time rather than the
    transaction's start: callers hold the project lock, which they may have waited for. Returns
    the IDs of the live annotations it tombstoned, region-level ones first."""
    moment = at if at is not None else func.clock_timestamp()
    # Archived annotations under deleted rows become ordinary tombstones, which the purge
    # removes in time: they go with their patient's data.
    await db.execute(
        update(Annotation)
        .where(Annotation.archived_at.is_not(None), *where)
        .values(archived_at=None, archived_version=None, deleted_at=moment, updated_at=moment)
    )
    doomed = select(Annotation.id).where(Annotation.deleted_at.is_(None), *where)
    regions = await db.scalars(
        update(Annotation)
        .where(
            Annotation.deleted_at.is_(None),
            Annotation.target_kind == TargetKind.ANNOTATION,
            Annotation.target_id.in_(doomed.scalar_subquery()),
        )
        .values(deleted_at=moment, updated_at=moment)
        .returning(Annotation.id)
    )
    gone = list(regions)
    rows = await db.scalars(
        update(Annotation)
        .where(Annotation.deleted_at.is_(None), *where)
        .values(deleted_at=moment, updated_at=moment)
        .returning(Annotation.id)
    )
    return [*gone, *rows]
