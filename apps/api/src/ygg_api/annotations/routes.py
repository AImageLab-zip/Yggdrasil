"""Members' annotation routes: create, revise, submit, tombstone, list.

**Who may do what** (spec §2, §6):

- **create** (`annotations.write`): → `draft` or `submitted`;
- **new revision** (`annotations.write`, the author): → `draft` or `submitted`;
- **submit** (`annotations.write`, the author): `draft` → `submitted`;
- **delete** (`annotations.write`, the author), recorded with the annotation session it was
  deleted in (`annotation_deletions`);
- **undelete** (`annotations.write`, the author): an annotation deleted in an annotation session
  comes back with a new revision, when deleting that session or restoring an earlier one;
- **import** (`annotations.import`): a create naming a `dataset` brings in that dataset's own
  annotation (`ygg annotate`): submitted, no reading, derived from nothing; any member who may
  import revises or deletes it.

There is no review: a member's annotation derived from other members' submitted annotations of
the same task and target is a **correction** (`correction`, the task's second stage), and one
derived from a processor's proposal is the member's own reading that corrects it.

**Several readers**: each reader keeps their own annotation. A **consensus** (`consensus`
set to its rule) is created by an admin (`annotations.consensus`) from readers' annotations of
one task and target, which `provenance.derivedFrom` names; any admin revises, submits or deletes
it. A task whose
manifest entry says `assignment: "assigned"` takes new annotations only from its assignees
(`assignments`), and an `independent` task's opinions stay hidden from other annotators until
they submit their own (`independence`); any other task takes them, on a patient whose folder has
names, only from those (`folders`, 403 `not-a-reader`).

Processors' outputs (`proposal`, or `submitted` when the task takes them as they are) come
through ``service.insert_processor_result``.
Every write locks the project row, checks the current epoch, stays in the writer's site and is
audited. Revisions are append-only: a new one names the number it will have (409
`revision-conflict` otherwise), and a retry of the newest returns it.
"""

import uuid
from collections import Counter
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Response
from pydantic import Field
from sqlalchemy import func, or_, select, tuple_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.annotations import (
    assignments,
    correction,
    folders,
    independence,
    published,
    research,
    service,
    sessions,
    tasks,
)
from ygg_api.annotations.models import (
    SECOND_READING,
    Annotation,
    AnnotationDeletion,
    AnnotationRevision,
    AnnotationSession,
    AnnotationStatus,
    ConsensusRule,
    Method,
    RevisionStatus,
    TargetKind,
)
from ygg_api.annotations.service import (
    Author,
    Content,
    Payload,
    Placement,
    References,
    Scope,
    Target,
    TaskRef,
)
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.covers.checks import require_checked
from ygg_api.data.models import KeyMode
from ygg_api.data.routes import PluginRef
from ygg_api.data.rows import Cursor, Limit, UpdatedSince, page, scoped
from ygg_api.db import Session, locked_now
from ygg_api.errors import ProblemError
from ygg_api.projects import policy
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.projects.epochs import check_current
from ygg_api.projects.sharing import DataCheck, check_note, require_check
from ygg_api.schema import UUID7, ApiModel
from ygg_api.settings import Settings

Reader = Annotated[ProjectAccess, allowed(Permission.DATA_READ)]
Viewer = Annotated[ProjectAccess, allowed(Permission.DATA_READ, visitors=True)]
"""Members who read data, and visitors of a demo project (spec §9), who see what it publishes
(`published`) under pseudonyms."""
Publisher = Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)]
Annotator = Annotated[ProjectAccess, allowed(Permission.ANNOTATIONS_WRITE, lock=True)]
Importer = Annotated[ProjectAccess, allowed(Permission.ANNOTATIONS_IMPORT, lock=True)]

REVISABLE = frozenset({AnnotationStatus.DRAFT, AnnotationStatus.SUBMITTED})

DatasetName = Annotated[
    str, Field(min_length=1, max_length=120, pattern=r"^[^\x00-\x1f\x7f]*\S[^\x00-\x1f\x7f]*$")
]
"""An imported annotation's dataset (`Annotation.dataset`): printable, not blank."""


# --- Bodies -----------------------------------------------------------------------------------


class ProvenanceIn(ApiModel):
    """How the author made this revision. The actor is the signed-in user."""

    method: Method = Method.MANUAL
    derived_from: References = Field(default_factory=list)
    """Annotations this one was derived from: an edited proposal, or, for a correction, the
    readers' annotations it corrects."""


class AnnotationIn(ApiModel):
    id: UUID7
    """Generated by the client: the payload is bound to it."""
    task: TaskRef
    """`task@manifestVersion`."""
    type: PluginRef
    target: Target
    status: Literal[AnnotationStatus.DRAFT, AnnotationStatus.SUBMITTED] = AnnotationStatus.DRAFT
    provenance: ProvenanceIn = Field(default_factory=ProvenanceIn)
    payload: Payload
    """Revision 1's payload."""
    assets: References = Field(default_factory=list)
    """Derived assets the body references, filed under the target's series."""
    consensus: ConsensusRule | None = None
    """Creates a consensus with this rule (admins): `provenance.derivedFrom` names the
    readers' annotations of the same task and target it combines."""
    frame: Annotated[int | None, Field(ge=0, le=2**31 - 1)] = None
    """For a mask of a video, required there: the zero-based frame its payload's `pixel`
    selector names. A reader keeps one such mask per task, target and frame."""
    session: uuid.UUID | None = None
    """The caller's annotation session it is written in (`annotation-sessions`)."""
    reading: Literal[1, 2] = 1
    """2: the caller's second reading of a hidden repeat item (manifest `repeat`), once their
    first reading of it is submitted; also the confidence rating (`confidenceOf`) asked again
    with it."""
    dataset: DatasetName | None = None
    """Imports the annotation as the named dataset's own (`annotations.import`, `ygg annotate`):
    submitted, no reading, derived from nothing; the task's `importedVisibility` says when
    annotators see it."""


class RevisionIn(ApiModel):
    revision: Annotated[int, Field(ge=2, le=2**31 - 1)]
    """The number of the new revision: the current one plus one."""
    task: TaskRef
    """The same task, possibly under a newer manifest version."""
    status: Literal[AnnotationStatus.DRAFT, AnnotationStatus.SUBMITTED] = AnnotationStatus.DRAFT
    provenance: ProvenanceIn = Field(default_factory=ProvenanceIn)
    payload: Payload
    assets: References = Field(default_factory=list)
    session: uuid.UUID | None = None
    """The caller's annotation session it is written in (`annotation-sessions`)."""
    reverts: uuid.UUID | None = None
    """A discarded annotation session of the caller's whose work this revision reverts: it puts
    back the annotation's state from before that session (`annotation-sessions/{id}/discard`)."""


class StatusIn(ApiModel):
    status: Literal[AnnotationStatus.SUBMITTED]
    revision: Annotated[int, Field(ge=1)]
    """The revision the caller acts on, which must still be the current one."""


class UserActor(ApiModel):
    kind: Literal["user"] = "user"
    id: uuid.UUID


class ProcessorActor(ApiModel):
    kind: Literal["processor"] = "processor"
    id: str
    """The processor's ID in the manifest."""
    version: str


def _is_false(value: object) -> bool:
    return value is False


def _is_none(value: object) -> bool:
    return value is None


class Provenance(ApiModel):
    """The envelope's `provenance`; absent members are left out."""

    actor: Annotated[UserActor | ProcessorActor, Field(discriminator="kind")]
    method: Method
    job: Annotated[uuid.UUID | None, Field(exclude_if=_is_none)] = None
    """The job that produced the revision (processors)."""
    parameters_hash: Annotated[str | None, Field(exclude_if=_is_none)] = None
    """The job parameters' hash (processors): an HMAC under the parameters' key since YGG1 1.1."""
    derived_from: Annotated[list[uuid.UUID] | None, Field(exclude_if=_is_none)] = None
    migrated_by: Annotated[uuid.UUID | None, Field(exclude_if=_is_none)] = None
    """The admin whose client wrote this revision while publishing a manifest version that
    renamed or merged IDs its body names; the actor stays the author."""


class Superseded(ApiModel):
    """Who replaced a processor's annotation, and when (`ygg annotate --supersede`)."""

    by: str
    """The dataset whose import superseded it."""
    at: datetime


class Archive(ApiModel):
    """The envelope's `archived`."""

    at: datetime
    manifest_version: int
    """The manifest version whose publication archived the annotation."""


def archive_of(row: Annotation) -> Archive | None:
    if row.archived_at is None or row.archived_version is None:
        return None
    return Archive(at=row.archived_at.astimezone(UTC), manifest_version=row.archived_version)


class _Revision(ApiModel):
    revision: int
    task: str
    """`task@manifestVersion`."""
    provenance: Provenance
    modified: datetime
    """When this revision was written."""
    payload: Payload
    assets: list[uuid.UUID]
    session: Annotated[uuid.UUID | None, Field(exclude_if=_is_none)] = None
    """The member's annotation session the revision was written in; absent outside one."""
    reverts: Annotated[uuid.UUID | None, Field(exclude_if=_is_none)] = None
    """The discarded annotation session whose work the revision reverts; absent otherwise."""


class RevisionOut(_Revision):
    """One revision of an annotation: what changes between revisions, and its payload."""

    status: RevisionStatus
    """The status it was written with: `accepted` and `rejected` only on revisions written
    while annotations were reviewed."""


class AnnotationOut(_Revision):
    """An annotation at its current revision. `id`, `task`, `type`, `target`, `provenance`,
    `status`, `revision`, `created` and `modified` form its envelope
    (`urn:ygg:schema:annotation:envelope:1`)."""

    id: uuid.UUID
    site_id: uuid.UUID
    type: str
    target: Target
    patient_id: uuid.UUID
    """The patient the target belongs to (or is)."""
    study_id: uuid.UUID | None
    series_id: uuid.UUID | None
    asset_id: uuid.UUID | None
    status: AnnotationStatus
    """The current status."""
    created: datetime
    """When revision 1 was written."""
    consensus: Annotated[ConsensusRule | None, Field(exclude_if=_is_none)] = None
    """The rule of a consensus; absent on readers' annotations."""
    correction: bool
    """A correction of other readers' annotations, which `provenance.derivedFrom` names: the
    task's second stage (spec §6)."""
    reference: Annotated[bool, Field(exclude_if=_is_false)] = False
    """Present (true) on a known answer: an admin's annotation of a task with known answers
    (spec §6), which annotators never see."""
    dataset: Annotated[str | None, Field(exclude_if=_is_none)] = None
    """Present on an imported annotation (`ygg annotate`): the dataset it comes from, which
    clients show as its author; the actor is the member who imported it."""
    superseded: Annotated[Superseded | None, Field(exclude_if=_is_none)] = None
    """Present on a processor's annotation a dataset's import superseded: clients leave it out;
    it stays, and comes back when the supersession is restored."""
    published: Annotated[bool, Field(exclude_if=_is_false)] = False
    """Present (true) on an annotation an admin published to a demo project's visitors
    (spec §9)."""
    reading: Annotated[Literal[1, 2], Field(exclude_if=lambda value: value == 1)] = 1
    """Present (2) on a reader's second reading of a hidden repeat item (spec §6), which only its
    author, admins and members who do not annotate see."""
    frame: Annotated[int | None, Field(exclude_if=_is_none)] = None
    """The video frame of a mask of one; absent otherwise."""
    archived: Annotated[Archive | None, Field(exclude_if=_is_none)] = None
    """Set on an annotation a manifest edit archived, which lists return with
    `archived=true` (and, as a tombstone, with `updatedSince`)."""
    updated_at: datetime
    deleted_at: datetime | None
    """Set on tombstones, which only lists with `updatedSince` return; archived annotations are
    tombstones too."""


class AnnotationPage(ApiModel):
    items: list[AnnotationOut]
    next: str | None


# --- Output -----------------------------------------------------------------------------------


def _utc(moment: datetime) -> datetime:
    return moment.astimezone(UTC)


def provenance(row: Annotation, revision: AnnotationRevision) -> Provenance:
    """The envelope's provenance of ``revision``."""
    actor: UserActor | ProcessorActor
    if row.author_user_id is not None:
        actor = UserActor(id=row.author_user_id)
    else:
        actor = ProcessorActor(
            id=str(row.author_processor), version=str(revision.processor_version)
        )
    return Provenance(
        actor=actor,
        method=revision.method,
        job=revision.job_id,
        parameters_hash=revision.parameters_hash.hex() if revision.parameters_hash else None,
        derived_from=list(revision.derived_from) or None,
        migrated_by=revision.migrated_by,
    )


def _revision_fields(row: Annotation, revision: AnnotationRevision) -> dict[str, Any]:
    return {
        "revision": revision.revision,
        "task": f"{row.task_id}@{revision.task_version}",
        "status": revision.status,
        "provenance": provenance(row, revision),
        "modified": _utc(revision.created_at),
        "payload": Payload.of(revision),
        "assets": list(revision.assets),
        "session": revision.session_id,
        "reverts": revision.reverts_session_id,
    }


def _revision_out(row: Annotation, revision: AnnotationRevision) -> RevisionOut:
    return RevisionOut(**_revision_fields(row, revision))


def annotation_out(row: Annotation, current: AnnotationRevision) -> AnnotationOut:
    return AnnotationOut(
        **{
            **_revision_fields(row, current),
            "status": row.status,
            "id": row.id,
            "site_id": row.site_id,
            "type": row.type,
            "target": Target(kind=row.target_kind, id=row.target_id),
            "patient_id": row.patient_id,
            "study_id": row.study_id,
            "series_id": row.series_id,
            "asset_id": row.asset_id,
            "created": _utc(row.created_at),
            "consensus": ConsensusRule(row.consensus) if row.consensus else None,
            "frame": row.frame,
            "archived": archive_of(row),
            "correction": row.correction,
            "reference": row.reference,
            "dataset": row.dataset,
            "superseded": (
                Superseded(by=row.superseded_by, at=row.superseded_at.astimezone(UTC))
                if row.superseded_by is not None and row.superseded_at is not None
                else None
            ),
            "published": row.published,
            "reading": row.reading,
            "updated_at": row.updated_at,
            "deleted_at": row.deleted_at,
        }
    )


async def current_revisions(
    db: AsyncSession, rows: list[Annotation]
) -> dict[uuid.UUID, AnnotationRevision]:
    if not rows:
        return {}
    keys = [(row.id, row.revision) for row in rows]
    found = await db.scalars(
        select(AnnotationRevision).where(
            tuple_(AnnotationRevision.annotation_id, AnnotationRevision.revision).in_(keys)
        )
    )
    return {revision.annotation_id: revision for revision in found}


def _shown(access: ProjectAccess, settings: Settings, item: AnnotationOut) -> AnnotationOut:
    """``item`` as the caller may read it: for a visitor of a demo project, its author is a
    pseudonym (`published.pseudonym`), without the member's signature, the annotation session or
    who migrated it."""
    if not access.visitor:
        return item
    actor = item.provenance.actor
    if isinstance(actor, UserActor):
        actor = UserActor(id=published.pseudonym(settings, access.project.id, actor.id))
    return item.model_copy(
        update={
            "provenance": item.provenance.model_copy(update={"actor": actor, "migrated_by": None}),
            "payload": item.payload.model_copy(update={"signed_by": None}),
            "session": None,
            "reverts": None,
        }
    )


async def _out(db: AsyncSession, row: Annotation) -> AnnotationOut:
    current = await db.get_one(AnnotationRevision, (row.id, row.revision))
    return annotation_out(row, current)


# --- Helpers ----------------------------------------------------------------------------------


def _scope(access: ProjectAccess) -> Scope:
    return Scope(access.project, access.site_scope)


def _content(
    body: AnnotationIn | RevisionIn, task_version: int, reverts: uuid.UUID | None = None
) -> Content:
    return Content(
        task_version=task_version,
        status=body.status,
        method=body.provenance.method,
        payload=body.payload,
        assets=body.assets,
        derived_from=body.provenance.derived_from,
        session_id=body.session,
        reverts_session_id=reverts,
    )


def _members_derive(payload: Payload) -> None:
    if payload.key_mode is not KeyMode.DERIVED:
        raise ProblemError(
            422, "invalid-key-mode", "Members derive payload keys from the epoch secret."
        )


def _author_only(row: Annotation, auth: CurrentAuth, access: ProjectAccess) -> None:
    """Only the author changes an annotation; any admin changes a consensus, and any member who
    may import an imported annotation."""
    if row.consensus is not None:
        access.demand(Permission.ANNOTATIONS_CONSENSUS)
        return
    if row.dataset is not None:
        access.demand(Permission.ANNOTATIONS_IMPORT)
        return
    if row.author_user_id != auth.user.id:
        raise ProblemError(403, "not-author", "Only the author changes this annotation.")


async def _current_task(db: AsyncSession, access: ProjectAccess, task_id: str) -> tasks.Json:
    project = access.project
    document = await tasks.manifest(db, project.id, project.manifest_version or 0)
    return tasks.tasks_of(document).get(task_id)


async def _read_again(
    db: AsyncSession, access: ProjectAccess, task: tasks.Json | None
) -> tasks.Json | None:
    """The task whose hidden repeat items a second reading of ``task`` reads again: the task
    itself, or the task a confidence task rates (the rating is asked again with it)."""
    rated = task.get("confidenceOf") if task is not None else None
    return task if not isinstance(rated, str) else await _current_task(db, access, rated)


async def _check_assigned(
    db: AsyncSession,
    access: ProjectAccess,
    task: tasks.Json | None,
    target: Target,
    placement: Placement,
    user_id: uuid.UUID,
    derived_from: list[uuid.UUID],
    frame: int | None,
) -> bool:
    """Checks that the caller may annotate the item; whether the new annotation is a correction
    (`correction.classify`), which the item's readers do not write. Answers on the caller's own
    shape or mask go with it, whatever folder its patient is in now."""
    project = access.project
    if task is None:
        return False
    if not await assignments.may_annotate(db, project, task, user_id):
        raise ProblemError(
            403, "not-assigned", "Only the members assigned to this task annotate it."
        )
    patient_id = placement.patient_id
    if await correction.classify(
        db, project, task, target.id, patient_id, user_id, derived_from, frame
    ):
        return True
    if (
        folders.applies(task)
        and placement.author_id != user_id
        and not await db.scalar(
            select(or_(~folders.named(patient_id), folders.reads(patient_id, user_id)))
        )
    ):
        raise ProblemError(
            403, "not-a-reader", "This patient is in a folder that other members read."
        )
    return False


async def _visible(
    db: AsyncSession,
    access: ProjectAccess,
    auth: CurrentAuth,
    annotation_id: uuid.UUID,
    *,
    tombstones: bool = False,
) -> Annotation:
    """An annotation the caller may see, independence included (404 otherwise): a live one, or
    with ``tombstones`` a deleted one too."""
    query = scoped(Annotation, access).where(Annotation.id == annotation_id)
    if not tombstones:
        query = query.where(Annotation.deleted_at.is_(None))
    if (condition := await independence.visible_to(db, access, auth.user.id)) is not None:
        query = query.where(condition)
    row = await db.scalar(query)
    if row is None:
        raise ProblemError(404, "not-found", "No such annotation.")
    return row


def _at_revision(row: Annotation, revision: int) -> None:
    if row.revision != revision:
        raise ProblemError(
            409, "revision-conflict", f"The annotation is at revision {row.revision}."
        )


async def _record(
    db: AsyncSession,
    action: audit.AuditAction,
    auth: CurrentAuth,
    row: Annotation,
    note: str | None = None,
) -> None:
    await audit.append(
        db,
        action,
        actor_id=auth.user.id,
        object_id=row.id,
        project_id=row.project_id,
        site_id=row.site_id,
        note=note,
    )


async def _append_revision(
    db: AsyncSession,
    access: ProjectAccess,
    auth: CurrentAuth,
    row: Annotation,
    body: RevisionIn,
) -> AnnotationSession | None:
    """Checks ``body`` as revision ``body.revision`` of ``row`` and appends it; returns the
    annotation session it names."""
    _at_revision(row, body.revision - 1)
    if row.status not in REVISABLE:
        raise ProblemError(
            409, "invalid-transition", f"A {row.status.value} annotation is not revised."
        )
    task_id, version = tasks.parse_ref(body.task)
    if task_id != row.task_id:
        raise ProblemError(422, "task-mismatch", f"The annotation belongs to task {row.task_id!r}.")
    scope = _scope(access)
    session = await sessions.check_for_write(db, access, auth.user.id, body.session)
    reverts = await sessions.check_revert(db, access, auth.user.id, body.reverts)
    check_current(access.project, body.payload.epoch)
    target = Target(kind=row.target_kind, id=row.target_id)
    placement = await service.locate(db, scope, target)
    await service.check_task(db, access.project, body.task, row.type, target, placement)
    await service.check_assets(db, scope, placement, body.assets)
    await service.check_derived_from(db, scope, body.provenance.derived_from)
    if row.consensus is not None:
        await service.check_consensus_inputs(
            db, scope, row.task_id, target, body.provenance.derived_from
        )
    await service.check_member_signature(
        db,
        access.project,
        writer=auth.user.id,
        author=row.author_user_id or auth.user.id,
        annotation_id=row.id,
        revision=body.revision,
        target=target,
        task_ref=body.task,
        consensus=row.consensus,
        derived_from=body.provenance.derived_from,
        payload=body.payload,
    )
    content = _content(body, version, reverts)
    db.add(service.revision_row(row, body.revision, content, Author(user_id=auth.user.id)))
    row.revision = body.revision
    row.status = content.status
    return session


def _check_import(body: AnnotationIn, access: ProjectAccess) -> None:
    """An imported annotation is a dataset's finished answer: submitted, no consensus, no second
    reading, derived from nothing (422 `invalid-import`)."""
    access.demand(Permission.ANNOTATIONS_IMPORT)
    if (
        body.status is not AnnotationStatus.SUBMITTED
        or body.consensus is not None
        or body.reading != 1
        or body.provenance.derived_from
        or body.target.kind == TargetKind.ANNOTATION
    ):
        raise ProblemError(
            422,
            "invalid-import",
            "An imported annotation is submitted, on an image, series, study or patient, and"
            " derived from nothing.",
        )


async def _import(
    db: AsyncSession,
    access: ProjectAccess,
    auth: CurrentAuth,
    body: AnnotationIn,
    version: int,
    session: AnnotationSession | None,
) -> AnnotationOut:
    """Creates an imported annotation: the task must exist in the current manifest (422
    `unknown-task`); assignments, folders, known answers and correction do not apply, since it is
    no reading."""
    task_id, _ = tasks.parse_ref(body.task)
    if await _current_task(db, access, task_id) is None:
        raise ProblemError(422, "unknown-task", f"The manifest has no task {task_id!r}.")
    row, _ = await service.insert(
        db,
        _scope(access),
        annotation_id=body.id,
        task_ref=body.task,
        type_=body.type,
        target=body.target,
        author=Author(user_id=auth.user.id),
        content=_content(body, version),
        frame=body.frame,
        dataset=body.dataset,
    )
    await service.check_member_signature(
        db,
        access.project,
        writer=auth.user.id,
        author=auth.user.id,
        annotation_id=body.id,
        revision=1,
        target=body.target,
        task_ref=body.task,
        consensus=None,
        derived_from=[],
        payload=body.payload,
    )
    await _record(db, audit.AuditAction.ANNOTATION_IMPORT, auth, row)
    await sessions.after_write(db, session)
    await db.commit()
    await db.refresh(row)
    return await _out(db, row)


router = APIRouter(prefix="/projects/{project_id}/annotations", tags=["annotations"])


class SupersedeIn(ApiModel):
    processor: Annotated[str, Field(min_length=1, max_length=64)]
    """The processor's manifest entry whose annotations are superseded."""
    dataset: DatasetName
    """The dataset whose import replaces them."""
    targets: Annotated[list[uuid.UUID], Field(min_length=1, max_length=1000)]
    """The targets (images, series) the import covers."""
    dry_run: bool = False
    """Count only."""
    restore: bool = False
    """Bring back what this dataset superseded of the processor's on the targets."""


class SupersedeOut(ApiModel):
    count: int
    """How many annotations were (with `dryRun`, would be) superseded or restored."""


@router.post("/supersede")
async def supersede(
    body: SupersedeIn, access: Importer, auth: CurrentAuth, db: Session
) -> SupersedeOut:
    """Supersedes a processor's live annotations on the targets of a dataset's import
    (`annotations.import`, `ygg annotate --supersede`): kept and exported, but clients leave them
    out, so an image does not show the processor's answers beside the dataset's. Nothing is
    deleted; `restore` brings them back. Audited once per call (`annotation.supersede`)."""
    query = scoped(Annotation, access).where(
        Annotation.author_processor == body.processor,
        Annotation.target_id.in_(body.targets),
        Annotation.deleted_at.is_(None),
    )
    if body.restore:
        query = query.where(Annotation.superseded_by == body.dataset)
    else:
        query = query.where(Annotation.superseded_at.is_(None))
    rows = list(await db.scalars(query))
    if not body.dry_run and rows:
        moment = await locked_now(db)
        for row in rows:
            row.superseded_by = None if body.restore else body.dataset
            row.superseded_at = None if body.restore else moment
        verb = "restored" if body.restore else "superseded"
        # One event per site: an annotation's events name its site.
        for site_id, count in Counter(row.site_id for row in rows).items():
            await audit.append(
                db,
                audit.AuditAction.ANNOTATION_SUPERSEDE,
                actor_id=auth.user.id,
                project_id=access.project.id,
                site_id=site_id,
                note=f"{count} of {body.processor} {verb} by {body.dataset}",
            )
        await db.commit()
    return SupersedeOut(count=len(rows))


REMOVED_AT_ONCE = 5000
"""The most annotations one call of `remove_import` deletes: its transaction holds the project."""


class RemoveImportIn(ApiModel):
    dataset: DatasetName
    """The dataset whose annotations are deleted."""
    dry_run: bool = False
    """Count only."""


class RemoveImportOut(ApiModel):
    tasks: dict[str, int]
    """How many annotations of the dataset this call deleted (with `dryRun`, how many there are),
    by task ID."""
    left: int
    """How many are still there: call again until none is."""
    restored: int
    """Processors' annotations the dataset had superseded, brought back by the last call (with
    `dryRun`, how many it would bring back)."""


@router.post("/remove-import")
async def remove_import(
    body: RemoveImportIn, access: Importer, auth: CurrentAuth, db: Session
) -> RemoveImportOut:
    """Deletes every annotation a dataset's import brought in (`annotations.import`, `ygg
    annotate --remove`), as deleting each does: tombstones the purge removes in time, the
    region-level answers on their shapes with them; what readers started from them stays theirs.
    At most 5000 a call. With the last ones, the processors' annotations the dataset had
    superseded come back. Audited as deletions, once per call and site (`annotation.delete`)."""
    live = scoped(Annotation, access).where(Annotation.deleted_at.is_(None))
    mine = live.where(Annotation.dataset == body.dataset)
    superseded = live.where(Annotation.superseded_by == body.dataset)
    counts = await db.execute(
        mine.with_only_columns(Annotation.task_id, func.count()).group_by(Annotation.task_id)
    )
    tasks_left = {task: count for task, count in counts}
    if body.dry_run:
        back = await db.scalar(superseded.with_only_columns(func.count()))
        return RemoveImportOut(tasks=tasks_left, left=sum(tasks_left.values()), restored=back or 0)
    rows = (
        await db.execute(
            mine.with_only_columns(Annotation.id, Annotation.task_id, Annotation.site_id)
            .order_by(Annotation.id)
            .limit(REMOVED_AT_ONCE)
        )
    ).all()
    moment = await locked_now(db)
    if rows:
        await service.tombstone(db, Annotation.id.in_([row.id for row in rows]), at=moment)
        for site_id, count in Counter(row.site_id for row in rows).items():
            await audit.append(
                db,
                audit.AuditAction.ANNOTATION_DELETE,
                actor_id=auth.user.id,
                project_id=access.project.id,
                site_id=site_id,
                note=f"{count} imported from {body.dataset}",
            )
    left = sum(tasks_left.values()) - len(rows)
    restored = [] if left > 0 else list(await db.scalars(superseded))
    if restored:
        for answer in restored:
            answer.superseded_by = None
            answer.superseded_at = None
        for site_id, count in Counter(row.site_id for row in restored).items():
            await audit.append(
                db,
                audit.AuditAction.ANNOTATION_SUPERSEDE,
                actor_id=auth.user.id,
                project_id=access.project.id,
                site_id=site_id,
                note=f"{count} restored: {body.dataset} was removed",
            )
    await db.commit()
    return RemoveImportOut(
        tasks=dict(Counter(row.task_id for row in rows)), left=left, restored=len(restored)
    )


# --- Writes -----------------------------------------------------------------------------------


@router.post("", status_code=201, responses={200: {"description": "Already created"}})
async def create_annotation(
    body: AnnotationIn, response: Response, access: Annotator, auth: CurrentAuth, db: Session
) -> AnnotationOut:
    """Create an annotation with its first revision; a retry returns it (200). A consensus
    (`consensus`) needs `annotations.consensus`; another annotation of a task only its assignees
    annotate, an assignment. One derived from other members' submitted annotations of the task
    and target is a correction (the task's second stage)."""
    _members_derive(body.payload)
    if body.consensus is not None:
        access.demand(Permission.ANNOTATIONS_CONSENSUS)
    if body.dataset is not None:
        _check_import(body, access)
    found = await db.get(Annotation, body.id)
    if found is not None:
        first = await db.get(AnnotationRevision, (found.id, 1))
        site_scope = access.site_scope
        if (
            found.project_id != access.project.id
            or (site_scope is not None and found.site_id != site_scope)
            or found.deleted_at is not None
            or found.author_user_id != auth.user.id
            or (found.target_kind, found.target_id) != (body.target.kind, body.target.id)
            or first is None
            or first.payload != body.payload.enc
            or found.consensus != body.consensus
            or found.frame != body.frame
            or found.reading != body.reading
            or found.dataset != body.dataset
        ):
            # One answer whatever project or site holds the ID (as `rows.existing`).
            raise ProblemError(409, "id-taken", "Another object uses this ID.")
        response.status_code = 200
        return await _out(db, found)
    task_id, version = tasks.parse_ref(body.task)
    session = await sessions.check_for_write(db, access, auth.user.id, body.session)
    if body.dataset is not None:
        return await _import(db, access, auth, body, version, session)
    task = await _current_task(db, access, task_id) if body.consensus is None else None
    placement = await service.locate(db, _scope(access), body.target)
    # A known answer is no reading: folders and the assignment do not apply to it.
    reference = await research.gives_known_answer(
        db, access, task, placement.patient_id, auth.user.id
    )
    second = body.reading == SECOND_READING
    if second and (body.consensus is not None or reference):
        raise ProblemError(
            422, "not-repeated", "A consensus or a known answer is not read a second time."
        )
    if body.target.kind == TargetKind.ANNOTATION:
        # A region answer: its shape's or mask's reading.
        await research.check_region_reading(
            db, access.project.id, body.target.id, auth.user.id, body.reading
        )
    elif second:
        await research.check_second_reading(
            db, access.project.id, await _read_again(db, access, task), body.target.id, auth.user.id
        )
    corrects = (
        body.consensus is None
        and not reference
        and await _check_assigned(
            db,
            access,
            task,
            body.target,
            placement,
            auth.user.id,
            body.provenance.derived_from,
            body.frame,
        )
    )
    if corrects and second:
        raise ProblemError(
            422, "not-repeated", "A second reading is the reader's own, not a correction."
        )
    if body.consensus is None and not reference:
        await require_checked(
            db, access.project, placement.patient_id, placement.study_id, placement.series_id
        )
    row, _ = await service.insert(
        db,
        _scope(access),
        annotation_id=body.id,
        task_ref=body.task,
        type_=body.type,
        target=body.target,
        author=Author(user_id=auth.user.id),
        content=_content(body, version),
        consensus=body.consensus,
        correction=corrects,
        reference=reference,
        reading=body.reading,
        frame=body.frame,
    )
    # Last, so the envelope's own problems are reported first; the insert rolls back with it.
    await service.check_member_signature(
        db,
        access.project,
        writer=auth.user.id,
        author=auth.user.id,
        annotation_id=body.id,
        revision=1,
        target=body.target,
        task_ref=body.task,
        consensus=body.consensus.value if body.consensus else None,
        derived_from=body.provenance.derived_from,
        payload=body.payload,
    )
    await _record(db, audit.AuditAction.ANNOTATION_CREATE, auth, row)
    await sessions.after_write(db, session)
    await db.commit()
    await db.refresh(row)
    return await _out(db, row)


@router.post(
    "/{annotation_id}/revisions",
    status_code=201,
    responses={200: {"description": "Already added"}},
)
async def revise_annotation(
    annotation_id: uuid.UUID,
    body: RevisionIn,
    response: Response,
    access: Annotator,
    auth: CurrentAuth,
    db: Session,
) -> AnnotationOut:
    """Append a revision; old revisions never change. Only the author revises (any admin, a
    consensus)."""
    row = await _visible(db, access, auth, annotation_id)
    _author_only(row, auth, access)
    _members_derive(body.payload)
    if body.revision == row.revision:
        newest = await db.get_one(AnnotationRevision, (row.id, row.revision))
        if newest.payload == body.payload.enc:
            response.status_code = 200
            return annotation_out(row, newest)
    session = await _append_revision(db, access, auth, row, body)
    await _record(db, audit.AuditAction.ANNOTATION_REVISE, auth, row)
    await sessions.after_write(db, session)
    await db.commit()
    await db.refresh(row)
    return await _out(db, row)


@router.post("/{annotation_id}/status")
async def set_status(
    annotation_id: uuid.UUID,
    body: StatusIn,
    access: Annotator,
    auth: CurrentAuth,
    db: Session,
) -> AnnotationOut:
    """Submit a draft (its author; any admin, a consensus)."""
    row = await _visible(db, access, auth, annotation_id)
    _at_revision(row, body.revision)
    _author_only(row, auth, access)
    if row.status is AnnotationStatus.SUBMITTED:
        return await _out(db, row)  # A retry.
    if row.status is not AnnotationStatus.DRAFT:
        raise ProblemError(
            409, "invalid-transition", f"A {row.status.value} annotation is not submitted."
        )
    row.status = AnnotationStatus.SUBMITTED
    await _record(db, audit.AuditAction.ANNOTATION_SUBMIT, auth, row)
    await db.commit()
    await db.refresh(row)
    return await _out(db, row)


@router.delete("/{annotation_id}", status_code=204)
async def delete_annotation(
    annotation_id: uuid.UUID,
    access: Annotator,
    auth: CurrentAuth,
    db: Session,
    session_id: Annotated[
        uuid.UUID | None,
        Query(
            alias="session",
            description="The caller's annotation session it is deleted in (`annotation-sessions`).",
        ),
    ] = None,
) -> Response:
    """Tombstone an annotation, with the region annotations on it. The deletion of it and of
    the caller's own region annotations on it is recorded with the revision each was at and the
    session named, so deleting that session, or restoring an earlier one, brings them back
    (`…/undelete`). No key signs it, so an admin signed in with an emailed code alone passes the
    second step first."""
    access.confirmed()
    row = await _visible(db, access, auth, annotation_id)
    _author_only(row, auth, access)
    session = await sessions.check_for_write(db, access, auth.user.id, session_id)
    moment = await locked_now(db)
    gone = await service.tombstone(db, Annotation.id == row.id, at=moment)
    recorded = (
        await db.execute(
            select(Annotation.id, Annotation.revision).where(
                Annotation.id.in_(gone),
                (Annotation.id == row.id) | (Annotation.author_user_id == auth.user.id),
            )
        )
    ).all()
    for gone_id, revision in recorded:
        db.add(
            AnnotationDeletion(
                annotation_id=gone_id,
                revision=revision,
                user_id=auth.user.id,
                session_id=session.id if session is not None else None,
                deleted_at=moment,
            )
        )
    await _record(db, audit.AuditAction.ANNOTATION_DELETE, auth, row)
    await sessions.after_write(db, session)
    await db.commit()
    return Response(status_code=204)


@router.post("/{annotation_id}/undelete")
async def undelete_annotation(
    annotation_id: uuid.UUID,
    body: RevisionIn,
    access: Annotator,
    auth: CurrentAuth,
    db: Session,
) -> AnnotationOut:
    """Bring back an annotation deleted in an annotation session, with a new revision (the
    state its client seals again): deleting that session (`reverts` names it) or restoring an
    earlier one. Only its author (any admin, a consensus); its target must be live (a region
    annotation's shape or mask comes back first), and a reader's place on the target must be free
    (409 `slot-taken`: another annotation of theirs took it since). An annotation deleted
    outside a session, with its patient, study, series or asset, or archived does not come back
    (409 `not-restorable`). A retry returns it."""
    row = await _visible(db, access, auth, annotation_id, tombstones=True)
    _author_only(row, auth, access)
    _members_derive(body.payload)
    if row.deleted_at is None:
        newest = await db.get_one(AnnotationRevision, (row.id, row.revision))
        if body.revision == row.revision and newest.payload == body.payload.enc:
            return annotation_out(row, newest)  # A retry.
        raise ProblemError(409, "not-deleted", "The annotation is not deleted.")
    deletion = await db.get(AnnotationDeletion, (row.id, row.revision))
    if row.archived_at is not None or deletion is None or deletion.session_id is None:
        raise ProblemError(
            409,
            "not-restorable",
            "Only an annotation deleted in an annotation session comes back.",
        )
    moment = await locked_now(db)
    session = await _append_revision(db, access, auth, row, body)
    row.deleted_at = None
    row.updated_at = moment
    try:
        async with db.begin_nested():
            await db.flush()
    except IntegrityError:
        raise ProblemError(
            409, "slot-taken", "Another annotation of the reader's took its place since."
        ) from None
    await _record(db, audit.AuditAction.ANNOTATION_UNDELETE, auth, row)
    await sessions.after_write(db, session)
    await db.commit()
    await db.refresh(row)
    return await _out(db, row)


class Publication(ApiModel):
    published: bool
    data_check: DataCheck = None
    """Required to publish (422 `data-check-required`): the version of the text by which the admin
    states that what visitors will see identifies nobody (spec §7)."""


@router.put("/{annotation_id}/published")
async def publish(
    annotation_id: uuid.UUID,
    body: Publication,
    access: Publisher,
    auth: CurrentAuth,
    db: Session,
) -> AnnotationOut:
    """Publish a live annotation to the visitors of a demo project (spec §9), a known answer or a
    reference reading, or withdraw it; they see it unless it is a draft or a second reading.
    Only an open project publishes (409 `project-not-open`): its server holds the key anyway."""
    policy.require_server_held(access.project, "Only an open project, with public data, publishes.")
    row = await _visible(db, access, auth, annotation_id)
    if row.published != body.published:
        data_check = require_check(body.data_check) if body.published else None
        row.published = body.published
        row.updated_at = await locked_now(db)
        await _record(db, audit.AuditAction.ANNOTATION_PUBLISH, auth, row, check_note(data_check))
        await db.commit()
        await db.refresh(row)
    return await _out(db, row)


# --- Reads ------------------------------------------------------------------------------------


@router.get("")
async def list_annotations(
    access: Viewer,
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
    updated_since: UpdatedSince,
    target_id: Annotated[uuid.UUID | None, Query(alias="targetId")] = None,
    patient_id: Annotated[uuid.UUID | None, Query(alias="patientId")] = None,
    series_id: Annotated[uuid.UUID | None, Query(alias="seriesId")] = None,
    task: Annotated[str | None, Query(description="A task ID.", max_length=64)] = None,
    dataset: Annotated[
        str | None, Query(description="Imported annotations of this dataset only.", max_length=120)
    ] = None,
    archived: Annotated[
        bool, Query(description="List the archived annotations instead of live ones.")
    ] = False,
    cursor: Cursor = None,
    limit: Limit = 500,
) -> AnnotationPage:
    """The annotations the caller may see at their current revision, in `(updatedAt, id)`
    order, optionally of one target, patient, series, task or imported dataset. An annotator sees
    the others' annotations of an independent task on a target once they have submitted their own
    there.
    With `archived`, the annotations manifest edits archived, which stay readable.

    A visitor of a demo project gets what it publishes (spec §9: published annotations, those
    of public tasks and processors' outputs, never drafts), each member named by a pseudonym and
    without their signature."""
    query = scoped(Annotation, access)
    if archived:
        query = query.where(Annotation.archived_at.is_not(None))
        # Archived annotations are tombstones: from the epoch, `page` keeps them.
        updated_since = updated_since or datetime(1970, 1, 1, tzinfo=UTC)
    if (condition := await independence.visible_to(db, access, auth.user.id)) is not None:
        query = query.where(condition)
    if target_id is not None:
        query = query.where(Annotation.target_id == target_id)
    if patient_id is not None:
        query = query.where(Annotation.patient_id == patient_id)
    if series_id is not None:
        query = query.where(Annotation.series_id == series_id)
    if task is not None:
        query = query.where(Annotation.task_id == task)
    if dataset is not None:
        query = query.where(Annotation.dataset == dataset)
    rows, next_ = await page(db, query, Annotation, updated_since, cursor, limit)
    current = await current_revisions(db, rows)
    items = [annotation_out(row, current[row.id]) for row in rows]
    return AnnotationPage(items=[_shown(access, settings, item) for item in items], next=next_)


Tombstones = Annotated[
    bool,
    Query(
        alias="deleted",
        description="Answer a deleted annotation too (a tombstone, as lists with "
        "`updatedSince` return it).",
    ),
]


@router.get("/{annotation_id}")
async def get_annotation(
    annotation_id: uuid.UUID,
    access: Viewer,
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
    tombstones: Tombstones = False,
) -> AnnotationOut:
    """An annotation at its current revision; for a visitor, as lists show it."""
    row = await _visible(db, access, auth, annotation_id, tombstones=tombstones)
    return _shown(access, settings, await _out(db, row))


@router.get("/{annotation_id}/revisions")
async def list_revisions(
    annotation_id: uuid.UUID,
    access: Reader,
    auth: CurrentAuth,
    db: Session,
    tombstones: Tombstones = False,
) -> list[RevisionOut]:
    """Every revision, oldest first. Of another reader's annotation, only admins get the
    earlier revisions written as drafts (the current one is what the annotation shows)."""
    row = await _visible(db, access, auth, annotation_id, tombstones=tombstones)
    query = select(AnnotationRevision).where(AnnotationRevision.annotation_id == row.id)
    if not independence.sees_everything(access) and row.author_user_id != auth.user.id:
        query = query.where(
            or_(
                AnnotationRevision.status != RevisionStatus.DRAFT,
                AnnotationRevision.revision == row.revision,
            )
        )
    revisions = await db.scalars(query.order_by(AnnotationRevision.revision))
    return [_revision_out(row, revision) for revision in revisions]
