"""Progress counts per task and status, and the annotator's "next item" queue (spec §12).

Both read the current manifest and only plaintext columns, within the caller's site scope.

**The queue** walks targets in one order: patient (by ID, which is creation order), study
ordinal and ID, series ID, asset ID, a patient before its studies and a study before its series.
The next item is the first target of a required task that lacks the caller's annotation of that
task and still needs readers (fewer users with live annotations than the task's `readers`). Tasks
with a show-if condition are left out: their conditions read encrypted answers, so only clients
know whether they apply. A task only assigned members annotate (`assignment: "assigned"`) is
offered to them alone. Consensus annotations and corrections are no reader's: no reader count
includes them.

**Corrections** (manifest `correction`, `ygg_api.annotations.correction`): once an item's readers
have all submitted, the queue offers it to the task's other annotators until it has a correction,
and progress counts it complete once it has a submitted one. A split that assigns correctors
(`split.correctors`) offers it to each of the item's correctors instead, and progress counts it
complete once each of them submitted a correction.

**Split tasks** (manifest `split`, `ygg_api.annotations.split`) give each item its own readers:
the queue offers an item of such a task only to them, and progress counts it complete once each
of them submitted an annotation of it.

**The area to annotate** (manifest `within`): an item of a task limited to an area is not ready,
and not offered, until its area is submitted (`area_ready`). Progress counts it all the same.

**Hidden repeat items** (manifest `repeat`, `ygg_api.annotations.research`): an item the task
repeats comes back to each reader who submitted their reading of it, as a second reading
(`reading` 2), once they have read `after` other items of the task since: such a due repeat comes
before the rest of the queue. When nothing else is left, the reader's remaining repeats come,
whatever the gap. The item says only `reading`; the cursor keeps the regular queue's place and
the repeats' apart. Second readings count in no progress figure.

**Optional work** (``optional``, the owner's answer of 21 November 2026): once nothing required is
left, the queue offers the targets of optional tasks (without show-if, at a queued level) that
lack the caller's annotation and still need readers, in the same order, past the regular place
(from the start when there is none); the item says `optional`, and the cursor keeps that place
apart too. Region-level optional tasks are not
offered.

**Region-level tasks** annotate what a reader draws: a required one is open work on each
of the caller's own live annotations of its `regionOf` task that lacks the caller's answer, and
the queue offers the target that annotation is on (its series or image). Their progress counts
those annotations of every reader: `targets` is the live annotations of the `regionOf` task
written by members, `completed` those with enough submitted answers.
"""

import base64
import binascii
import uuid
from collections.abc import Mapping
from datetime import datetime
from typing import Annotated, Any, Literal, NamedTuple

from fastapi import APIRouter, Query
from pydantic import Field
from sqlalchemy import (
    ColumnElement,
    Integer,
    Select,
    String,
    and_,
    cast,
    exists,
    func,
    literal,
    or_,
    select,
    tuple_,
    union,
)
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from sqlalchemy.types import Uuid

from ygg_api.annotations import assignments, correction, research, split, tasks
from ygg_api.annotations.independence import area_shapes
from ygg_api.annotations.models import (
    FIRST_READING,
    SECOND_READING,
    Annotation,
    AnnotationStatus,
    TargetKind,
)
from ygg_api.annotations.service import Scope, Target, in_scope
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.data.models import Asset, AssetRole, AssetState, Patient, Series, Study
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.projects.models import Project
from ygg_api.schema import ApiModel

NIL = uuid.UUID(int=0)
DONE = AnnotationStatus.SUBMITTED
"""The status that counts towards a task's completion."""
QUEUE_LEVELS = ("patient", "study", "series", "asset")


class StatusCounts(ApiModel):
    draft: int = 0
    submitted: int = 0
    proposal: int = 0


class TaskProgress(ApiModel):
    task: str
    """The task's ID in the current manifest."""
    level: str
    required: bool
    readers: int
    targets: int | None
    """Live targets at the task's level (and modality entry); at the region level, the live
    annotations of its `regionOf` task written by members. Null for a task the manifest cannot
    place."""
    completed: int
    """Targets with at least `readers` members' submitted annotations (with a split, one of each
    of the item's readers) and, for a task with a correction stage, a submitted correction.
    Since 1.65.0 processors' outputs taken as they are (`autoAccept`) no longer count, as in the
    queue: they show in `byStatus`."""
    by_status: StatusCounts
    """Live annotations of the task."""
    mine: StatusCounts
    """The caller's live annotations of the task."""


class Progress(ApiModel):
    manifest_version: int | None
    tasks: list[TaskProgress]


class NextItem(ApiModel):
    target: Target
    patient_id: uuid.UUID
    study_id: uuid.UUID | None
    series_id: uuid.UUID | None
    asset_id: uuid.UUID | None
    tasks: list[str]
    """The required tasks that lack the caller's annotation of this target, in manifest order;
    a region-level task when a shape or mask of the caller's on it lacks its answer; with
    `reading` 2, the tasks that read it a second time; with `optional`, the optional tasks open on
    it."""
    reading: Annotated[Literal[1, 2], Field(exclude_if=lambda value: value == 1)] = 1
    """2 when the item comes back for a second reading of `tasks` (manifest `repeat`)."""
    optional: Annotated[bool, Field(exclude_if=lambda value: not value)] = False
    """Present (true) when nothing required is left and `tasks` are optional work."""
    after: str
    """Pass as `after` to get the item following this one."""


class Next(ApiModel):
    item: NextItem | None
    """Null when nothing in the caller's scope needs them."""


class ItemStage(ApiModel):
    task: str
    """A task of the current manifest with a split and a correction stage."""
    target_id: uuid.UUID
    stage: Literal["reader", "corrector"] | None
    """What the split makes the caller on this item: one of its readers, one of its assigned
    correctors (`split.correctors`), or neither."""
    corrects: bool
    """Whether the caller may correct the item once its readers have all submitted: no reader of
    it and, when the split assigns correctors, one of them."""
    readers: int
    """How many readers the split gives the item: each of them submits before it is corrected."""


class ItemStages(ApiModel):
    items: list[ItemStage]
    """Per task with a split and a correction stage and per target asked for in the caller's
    scope at the task's level and modality entry."""


# --- Targets of a level -----------------------------------------------------------------------


def _key(
    patient: Any, ordinal: Any = None, study: Any = None, series: Any = None, asset: Any = None
) -> list[Any]:
    """Queue-order columns; the levels a target lacks sort first."""
    nil = literal(NIL, Uuid)
    return [
        patient.label("patient"),
        (ordinal if ordinal is not None else literal(-1, Integer)).label("ordinal"),
        (study if study is not None else nil).label("study"),
        (series if series is not None else nil).label("series"),
        (asset if asset is not None else nil).label("asset"),
    ]


def targets_of(level: str, modality: str | None, scope: Scope) -> Select[Any] | None:
    """Live targets of a task at ``level`` in the scope: `target` and the queue-order columns."""
    match level:
        case "patient":
            return in_scope(select(Patient.id.label("target"), *_key(Patient.id)), Patient, scope)
        case "study":
            return in_scope(
                select(Study.id.label("target"), *_key(Study.patient_id, Study.ordinal, Study.id)),
                Study,
                scope,
            )
        case "series":
            return in_scope(
                select(
                    Series.id.label("target"),
                    *_key(Study.patient_id, Study.ordinal, Study.id, Series.id),
                )
                .join(Study, Study.id == Series.study_id)
                .where(Series.modality == modality),
                Series,
                scope,
            )
        case "asset":
            return in_scope(
                select(
                    Asset.id.label("target"),
                    *_key(Study.patient_id, Study.ordinal, Study.id, Series.id, Asset.id),
                )
                .join(Series, Series.id == Asset.series_id)
                .join(Study, Study.id == Series.study_id)
                .where(
                    Series.modality == modality,
                    Series.deleted_at.is_(None),
                    Asset.role == AssetRole.SOURCE,
                    Asset.state == AssetState.COMPLETE,
                ),
                Asset,
                scope,
            )
    return None


INCOMPLETE_UPLOAD = and_(
    Series.expected_assets.is_not(None), Series.asset_count < Series.expected_assets
)
"""A series whose upload stopped short: fewer complete source assets than it stated."""


def queued_targets(level: str, modality: str | None, scope: Scope) -> Select[Any] | None:
    """`targets_of` as the reader's queue offers them: without the series of an incomplete
    upload, nor their images (they count in progress all the same)."""
    targets = targets_of(level, modality, scope)
    if targets is None or level not in ("series", "asset"):
        return targets
    return targets.where(~INCOMPLETE_UPLOAD)


def parents_of(task: tasks.Json, scope: Scope) -> Select[Any]:
    """The live annotations a region-level ``task`` annotates (of its `regionOf` task, first
    readings written by members) in the scope: `target` (the annotation's ID), its own target and
    the queue-order columns of that target."""
    parent = aliased(Annotation)
    return in_scope(
        select(
            parent.id.label("target"),
            parent.author_user_id.label("author"),
            parent.target_kind.label("kind"),
            parent.target_id.label("on"),
            *_key(
                parent.patient_id,
                Study.ordinal,
                parent.study_id,
                parent.series_id,
                func.coalesce(parent.asset_id, literal(NIL, Uuid)),
            ),
        )
        .join(Study, Study.id == parent.study_id)
        .where(
            parent.task_id == task["regionOf"],
            parent.author_user_id.is_not(None),
            parent.consensus.is_(None),
            parent.dataset.is_(None),
            # A second reading's region answers are given in the second reading, and counted
            # nowhere.
            parent.reading == FIRST_READING,
        ),
        parent,
        scope,
    )


def queued_region(task: tasks.Json) -> bool:
    """Whether the queue offers a region-level task: one the task panel answers as a field
    (geometry and labelmaps on a region are not offered), required and without show-if."""
    return (
        task["level"] == "region"
        and bool(task.get("required"))
        and "showIf" not in task
        and tasks.answerable_region(task["type"])
    )


READER = func.coalesce(cast(Annotation.author_user_id, String), Annotation.author_processor)
"""Who wrote an annotation: a user's ID or a processor's manifest ID."""


# --- Progress ---------------------------------------------------------------------------------


def _counts(rows: Mapping[str, int]) -> StatusCounts:
    return StatusCounts.model_validate(rows)


async def progress(
    db: AsyncSession, project: Project, site: uuid.UUID | None, user_id: uuid.UUID | None
) -> Progress:
    """Per task of the current manifest: targets, completed targets and annotations by status,
    within ``site`` (or every site), and those of ``user_id``."""
    scope = Scope(project, site)
    document = await tasks.manifest(db, project.id, project.manifest_version or 0)
    live = in_scope(
        select(Annotation.task_id, Annotation.status, func.count()), Annotation, scope
    ).where(
        Annotation.consensus.is_(None),
        Annotation.dataset.is_(None),
        Annotation.reading == FIRST_READING,
    )
    by_status: dict[str, dict[str, int]] = {}
    for task_id, status, count in await db.execute(
        live.group_by(Annotation.task_id, Annotation.status)
    ):
        by_status.setdefault(task_id, {})[status.value] = count
    mine: dict[str, dict[str, int]] = {}
    if user_id is not None:
        for task_id, status, count in await db.execute(
            live.where(Annotation.author_user_id == user_id).group_by(
                Annotation.task_id, Annotation.status
            )
        ):
            mine.setdefault(task_id, {})[status.value] = count

    result: list[TaskProgress] = []
    for task in tasks.tasks_of(document).values():
        readers = int(task.get("readers", 1))
        targets = (
            parents_of(task, scope)
            if task["level"] == "region" and "regionOf" in task
            else targets_of(task["level"], task.get("modality"), scope)
        )
        target_count: int | None = None
        if targets is not None:
            target_count = int(
                await db.scalar(select(func.count()).select_from(targets.subquery())) or 0
            )
        # Readers, not annotations: a reader may draw several shapes on one target. Members
        # only, as the queue counts them (since 1.65.0): a processor's output a task takes as it
        # is (`autoAccept`, an imported dataset) completes no item before someone looks at it.
        done = (
            in_scope(select(Annotation.target_id), Annotation, scope)
            .where(
                Annotation.task_id == task["id"],
                Annotation.author_user_id.is_not(None),
                Annotation.status == DONE,
                Annotation.consensus.is_(None),
                Annotation.dataset.is_(None),
                Annotation.correction.is_(False),
                Annotation.reference.is_(False),
                Annotation.reading == FIRST_READING,
            )
            .group_by(Annotation.target_id)
            .having(func.count(func.distinct(Annotation.author_user_id)) >= readers)
        )
        if task["level"] == "region" and targets is not None:
            # Answers on annotations that count: not on a processor's proposal.
            done = done.where(Annotation.target_id.in_(select(targets.subquery().c.target)))
        if correction.corrected(task) and targets is not None:
            completed = await _corrected(db, project, task, targets)
        elif split.split_of(task) is not None and targets is not None:
            completed = await _split_completed(db, project, task, targets)
        else:
            completed = int(await db.scalar(select(func.count()).select_from(done.subquery())) or 0)
        result.append(
            TaskProgress(
                task=task["id"],
                level=task["level"],
                required=bool(task.get("required", False)),
                readers=readers,
                targets=target_count,
                completed=completed,
                by_status=_counts(by_status.get(task["id"], {})),
                mine=_counts(mine.get(task["id"], {})),
            )
        )
    return Progress(manifest_version=project.manifest_version, tasks=result)


async def _corrected(
    db: AsyncSession, project: Project, task: tasks.Json, targets: Select[Any]
) -> int:
    """Items of a task with a correction stage in ``targets`` with a submitted correction (with
    assigned correctors, one of each of the item's correctors)."""
    if split.correctors_of(task):
        return await _assigned_completed(db, project, task, targets, split.CORRECTOR)
    live = targets.subquery()
    query = select(func.count()).where(
        exists().where(
            Annotation.project_id == project.id,
            Annotation.task_id == task["id"],
            Annotation.target_id == live.c.target,
            Annotation.deleted_at.is_(None),
            Annotation.correction.is_(True),
            Annotation.status == DONE,
        )
    )
    return int(await db.scalar(query.select_from(live)) or 0)


async def _split_completed(
    db: AsyncSession, project: Project, task: tasks.Json, targets: Select[Any]
) -> int:
    """Items of a split task in ``targets`` whose every reader submitted an annotation of it,
    as the stored split has it."""
    return await _assigned_completed(db, project, task, targets, split.READER)


async def _assigned_completed(
    db: AsyncSession, project: Project, task: tasks.Json, targets: Select[Any], stage: str
) -> int:
    """Items of a split task in ``targets`` whose every annotator of ``stage`` (`reader`, or
    `corrector`) submitted an annotation (a correction) of it, as the stored split has it."""
    live = targets.subquery()
    reader = split.ItemAssignment
    did = (
        exists()
        .where(
            Annotation.project_id == reader.project_id,
            Annotation.task_id == reader.task_id,
            Annotation.target_id == reader.target_id,
            Annotation.author_user_id == reader.user_id,
            Annotation.deleted_at.is_(None),
            Annotation.consensus.is_(None),
            Annotation.dataset.is_(None),
            Annotation.correction.is_(stage == split.CORRECTOR),
            Annotation.reference.is_(False),
            Annotation.reading == FIRST_READING,
            Annotation.status == DONE,
        )
        .correlate(reader)
    )
    per_item = (
        select(reader.target_id)
        .where(
            reader.project_id == project.id,
            reader.task_id == task["id"],
            reader.stage == stage,
            reader.target_id.in_(select(live.c.target)),
        )
        .group_by(reader.target_id)
        .having(func.count() == func.count().filter(did))
    )
    return int(await db.scalar(select(func.count()).select_from(per_item.subquery())) or 0)


# --- Queue ------------------------------------------------------------------------------------


Key = tuple[Any, ...]


class Cursor(NamedTuple):
    """Where the caller is in the queue: past ``regular`` among the regular items, past
    ``repeat`` among the repeats (second readings), and past ``optional`` among the optional work;
    None where they have not moved yet."""

    regular: Key | None = None
    repeat: Key | None = None
    optional: Key | None = None


def _key_text(key: Key) -> str:
    patient, ordinal, study, series, asset = key
    return f"{patient}|{ordinal}|{study}|{series}|{asset}"


def _encode_after(cursor: Cursor) -> str:
    """The regular place alone as before repeats existed; with a repeat place,
    `{regular or -}#{repeat}`; with an optional place, `{regular or -}#{repeat or -}#{optional}`."""
    regular = _key_text(cursor.regular) if cursor.regular is not None else "-"
    repeat = _key_text(cursor.repeat) if cursor.repeat is not None else "-"
    if cursor.optional is not None:
        raw = f"{regular}#{repeat}#{_key_text(cursor.optional)}"
    else:
        raw = regular if cursor.repeat is None else f"{regular}#{repeat}"
    return base64.urlsafe_b64encode(raw.encode()).decode("ascii")


def _key_of(text: str) -> Key:
    patient, ordinal, study, series, asset = text.split("|")
    return (
        uuid.UUID(patient),
        int(ordinal),
        uuid.UUID(study),
        uuid.UUID(series),
        uuid.UUID(asset),
    )


def _decode_after(after: str) -> Cursor:
    try:
        raw = base64.urlsafe_b64decode(after.encode("ascii")).decode()
        regular, _, rest = raw.partition("#")
        repeat, _, optional = rest.partition("#")
        return Cursor(
            None if regular == "-" else _key_of(regular),
            _key_of(repeat) if repeat and repeat != "-" else None,
            _key_of(optional) if optional else None,
        )
    except ValueError, UnicodeError, binascii.Error:
        raise ProblemError(422, "invalid-cursor", "Pass `after` from a previous item.") from None


_KINDS = {
    "patient": TargetKind.PATIENT,
    "study": TargetKind.STUDY,
    "series": TargetKind.SERIES,
    "asset": TargetKind.ASSET,
}


async def next_item(
    db: AsyncSession,
    project: Project,
    site: uuid.UUID | None,
    user_id: uuid.UUID,
    cursor: Cursor | None = None,
    *,
    optional: bool = False,
) -> NextItem | None:
    scope = Scope(project, site)
    cursor = cursor or Cursor()
    document = await tasks.manifest(db, project.id, project.manifest_version or 0)
    await split.ensure_all(db, project, document)
    allowed_tasks: list[tasks.Json] = []
    for task in tasks.tasks_of(document).values():
        if not assignments.assigned_task(task) or await assignments.may_annotate(
            db, project, task, user_id
        ):
            allowed_tasks.append(task)
    due = await _next_repeat(db, project, scope, allowed_tasks, user_id, cursor, gap=True)
    if due is not None:
        return due
    regular = await _next_regular(db, project, scope, allowed_tasks, user_id, cursor)
    if regular is not None:
        return regular
    remaining = await _next_repeat(db, project, scope, allowed_tasks, user_id, cursor, gap=False)
    if remaining is not None or not optional:
        return remaining
    return await _next_regular(db, project, scope, allowed_tasks, user_id, cursor, optional=True)


def _item(
    key: Key,
    kind: TargetKind,
    target_id: uuid.UUID,
    task_ids: list[str],
    after: Cursor,
    reading: Literal[1, 2] = 1,
    *,
    optional: bool = False,
) -> NextItem:
    patient, _, study, series, asset = key
    return NextItem(
        target=Target(kind=kind, id=target_id),
        patient_id=patient,
        study_id=None if study == NIL else study,
        series_id=None if series == NIL else series,
        asset_id=None if asset == NIL else asset,
        tasks=task_ids,
        reading=reading,
        optional=optional,
        after=_encode_after(after),
    )


async def _next_repeat(
    db: AsyncSession,
    project: Project,
    scope: Scope,
    allowed_tasks: list[tasks.Json],
    user_id: uuid.UUID,
    cursor: Cursor,
    *,
    gap: bool,
) -> NextItem | None:
    """The first item, past the cursor's repeat place, that a task repeats and the caller has
    submitted their first reading of but not yet their second; with ``gap``, only once they have
    read the task's `after` other items since."""
    best: tuple[Key, TargetKind, uuid.UUID] | None = None
    found_tasks: list[tuple[Key, str]] = []
    for task in allowed_tasks:
        options = research.repeat(task)
        if options is None or task["level"] not in QUEUE_LEVELS:
            continue
        targets = queued_targets(task["level"], task.get("modality"), scope)
        if targets is None:
            continue
        candidates = targets.subquery()
        key = [candidates.c[name] for name in ("patient", "ordinal", "study", "series", "asset")]

        def my_reading(row: Any, task_id: str = task["id"]) -> ColumnElement[bool]:
            return and_(
                row.task_id == task_id,
                row.author_user_id == user_id,
                row.deleted_at.is_(None),
                correction.reading(row),
            )

        mine, other = aliased(Annotation), aliased(Annotation)
        first_read = (
            select(func.min(mine.created_at))
            .where(my_reading(mine), mine.target_id == candidates.c.target, mine.status == DONE)
            .scalar_subquery()
        )
        query = select(candidates.c.target, *key).where(
            first_read.is_not(None),
            research.repeated_sql(project.id, task, candidates.c.target),
            ~exists().where(
                Annotation.task_id == task["id"],
                Annotation.target_id == candidates.c.target,
                Annotation.author_user_id == user_id,
                Annotation.deleted_at.is_(None),
                Annotation.reading == SECOND_READING,
                # A second reading left as a draft comes back until it is submitted.
                Annotation.status == DONE,
            ),
        )
        if gap:
            later = (
                select(func.count(func.distinct(other.target_id)))
                .where(
                    my_reading(other),
                    other.target_id != candidates.c.target,
                    other.created_at > first_read,
                )
                .scalar_subquery()
            )
            query = query.where(later >= options[2])
        if cursor.repeat is not None:
            query = query.where(tuple_(*key) > tuple_(*cursor.repeat))
        found = (await db.execute(query.order_by(*key).limit(1))).one_or_none()
        if found is None:
            continue
        target_id, *order = found
        found_key = tuple(order)
        found_tasks.append((found_key, task["id"]))
        if best is None or found_key < best[0]:
            best = (found_key, _KINDS[task["level"]], target_id)
    if best is None:
        return None
    first, kind, target_id = best
    return _item(
        first,
        kind,
        target_id,
        [task_id for found_key, task_id in found_tasks if found_key == first],
        Cursor(cursor.regular, first, cursor.optional),
        reading=2,
    )


def area_ready(project_id: uuid.UUID, task: tasks.Json, target_id: Any) -> ColumnElement[bool]:
    """Whether ``target_id`` has its area: a submitted annotation of the task ``task`` names in
    `within` (`independence.area_shapes`, what every annotator sees)."""
    area = aliased(Annotation)
    return exists().where(
        area.project_id == project_id,
        area.target_id == target_id,
        area.deleted_at.is_(None),
        area_shapes([task["within"]], area),
    )


def _open_query(
    project: Project,
    scope: Scope,
    task: tasks.Json,
    user_id: uuid.UUID,
    *,
    optional: bool = False,
) -> tuple[Select[Any], list[Any]] | None:
    """The targets of a required (with ``optional``, an optional), queued ``task`` that still need
    the caller (the queue's rule): `target` and the queue-order columns, and those columns; None
    for a task the queue skips."""
    if bool(task.get("required")) == optional:
        return None
    if "showIf" in task or task["level"] not in QUEUE_LEVELS:
        return None
    targets = queued_targets(task["level"], task.get("modality"), scope)
    if targets is None:
        return None
    candidates = targets.subquery()
    key = [candidates.c[name] for name in ("patient", "ordinal", "study", "series", "asset")]
    on_target = and_(
        Annotation.task_id == task["id"],
        Annotation.target_id == candidates.c.target,
        Annotation.deleted_at.is_(None),
        Annotation.consensus.is_(None),
        Annotation.dataset.is_(None),
    )
    readers = (
        select(func.count(func.distinct(Annotation.author_user_id)))
        .where(on_target, correction.reading())
        .scalar_subquery()
    )
    query = select(candidates.c.target, *key).where(
        ~exists().where(on_target, Annotation.author_user_id == user_id)
    )
    assigned_here = and_(
        split.ItemAssignment.project_id == project.id,
        split.ItemAssignment.task_id == task["id"],
        split.ItemAssignment.target_id == candidates.c.target,
        split.ItemAssignment.user_id == user_id,
    )
    if "within" in task:
        query = query.where(area_ready(project.id, task, candidates.c.target))
    reads_it = exists().where(assigned_here, split.ItemAssignment.stage == split.READER)
    to_read: ColumnElement[bool]
    if split.split_of(task) is not None:
        # The split names the item's readers: the caller must be one of them.
        to_read = reads_it
    else:
        to_read = readers < int(task.get("readers", 1))
    if correction.corrected(task):
        # Or, once its readings are complete, a corrector: no reader, and no correction yet.
        to_correct = correction.readings_complete(project.id, task, candidates.c.target)
        if split.correctors_of(task):
            # Assigned correctors: each of the item's, whoever corrected it already.
            to_correct = and_(
                to_correct,
                exists().where(assigned_here, split.ItemAssignment.stage == split.CORRECTOR),
            )
        else:
            to_correct = and_(
                to_correct, ~exists().where(on_target, Annotation.correction.is_(True))
            )
            if split.split_of(task) is not None:
                to_correct = and_(to_correct, ~reads_it)
        query = query.where(or_(to_read, to_correct))
    else:
        query = query.where(to_read)
    return query, key


def _region_query(
    task: tasks.Json, scope: Scope, user_id: uuid.UUID
) -> tuple[Select[Any], list[Any]]:
    """The targets holding an annotation of the caller's that region-level ``task`` annotates and
    that lacks the caller's answer: the annotation's target kind and ID, the queue-order columns;
    and those columns."""
    parents = parents_of(task, scope).subquery()
    key = [parents.c[name] for name in ("patient", "ordinal", "study", "series", "asset")]
    query = select(parents.c.kind, parents.c.on, *key).where(
        parents.c.author == user_id,
        ~exists().where(
            Annotation.task_id == task["id"],
            Annotation.target_id == parents.c.target,
            Annotation.author_user_id == user_id,
            Annotation.deleted_at.is_(None),
            Annotation.consensus.is_(None),
            Annotation.dataset.is_(None),
        ),
    )
    return query, key


async def _next_regular(
    db: AsyncSession,
    project: Project,
    scope: Scope,
    allowed_tasks: list[tasks.Json],
    user_id: uuid.UUID,
    cursor: Cursor,
    *,
    optional: bool = False,
) -> NextItem | None:
    """The first item past the cursor's regular place that still needs the caller; with
    ``optional``, the first with optional work open past its optional place (at first, past its
    regular place: the queue moves on from the item on screen)."""
    after = (cursor.optional or cursor.regular) if optional else cursor.regular
    best: tuple[tuple[Any, ...], TargetKind, uuid.UUID] | None = None
    pending: list[tuple[tuple[Any, ...], str]] = []

    def found_at(found_key: tuple[Any, ...], task_id: str, kind: TargetKind, on: uuid.UUID) -> None:
        nonlocal best
        pending.append((found_key, task_id))
        if best is None or found_key < best[0]:
            best = (found_key, kind, on)

    for task in allowed_tasks:
        if queued_region(task):
            if optional:
                continue
            found_region = await _next_region(db, task, scope, user_id, after)
            if found_region is not None:
                found_at(*found_region)
            continue
        built = _open_query(project, scope, task, user_id, optional=optional)
        if built is None:
            continue
        query, key = built
        if after is not None:
            query = query.where(tuple_(*key) > tuple_(*after))
        found = (await db.execute(query.order_by(*key).limit(1))).one_or_none()
        if found is None:
            continue
        target_id, *order = found
        found_at(tuple(order), task["id"], _KINDS[task["level"]], target_id)
    if best is None:
        return None
    first, kind, target_id = best
    return _item(
        first,
        kind,
        target_id,
        [task_id for found_key, task_id in pending if found_key == first],
        Cursor(cursor.regular, cursor.repeat, first)
        if optional
        else Cursor(first, cursor.repeat, cursor.optional),
        optional=optional,
    )


async def _next_region(
    db: AsyncSession,
    task: tasks.Json,
    scope: Scope,
    user_id: uuid.UUID,
    after: tuple[Any, ...] | None,
) -> tuple[tuple[Any, ...], str, TargetKind, uuid.UUID] | None:
    """The first target, after ``after``, holding an annotation of the caller's that region-level
    ``task`` annotates and that lacks the caller's answer: its queue key, the task, the target."""
    query, key = _region_query(task, scope, user_id)
    if after is not None:
        query = query.where(tuple_(*key) > tuple_(*after))
    found = (await db.execute(query.order_by(*key).limit(1))).one_or_none()
    if found is None:
        return None
    kind, on, *order = found
    return tuple(order), task["id"], kind, on


# --- Work status ------------------------------------------------------------------------------

WORK_LIMIT = 20_000
"""Rows the work status answers at most; past it, `truncated`."""


class WorkItem(ApiModel):
    task: str
    """The task's ID in the current manifest."""
    target: Target
    patient_id: uuid.UUID
    study_id: uuid.UUID | None
    series_id: uuid.UUID | None
    status: Literal["todo", "draft", "submitted"] | None
    """`todo` when the queue still offers the target to the caller for this task; else the
    caller's own annotations of it: `draft` when one of them is a draft, else `submitted`; null
    for a target only assigned to them."""
    assigned: Annotated[bool, Field(exclude_if=lambda value: not value)] = False
    """Present (true) when a split names the caller among the target's readers or correctors."""
    others: Annotated[int, Field(exclude_if=lambda value: not value)] = 0
    """Since 1.65.0, on tasks that are not independent (`independent: false`) only: how many
    other members hold a live annotation (draft or submitted) of the task on the target. Absent
    when none, and always on independent tasks, whose readings stay blind. No names."""
    others_saved_at: Annotated[datetime | None, Field(exclude_if=lambda value: value is None)] = (
        None
    )
    """When the latest of those annotations was saved (with `others`)."""


class Work(ApiModel):
    manifest_version: int | None
    items: list[WorkItem]
    """Per task and target: the caller's own work and the queue's open work for them, in no
    particular order. Hidden repeat items (second readings) are never listed."""
    truncated: bool
    """More rows than `WORK_LIMIT`: the list is cut."""
    others: bool = False
    """Since 1.65.0: whether some task of the manifest is not independent, so that the items
    say how many other members worked on them (`WorkItem.others`)."""


def _ids(
    patient: Any, study: Any, series: Any
) -> tuple[uuid.UUID, uuid.UUID | None, uuid.UUID | None]:
    return (
        patient,
        None if study in (None, NIL) else study,
        None if series in (None, NIL) else series,
    )


async def work(
    db: AsyncSession, project: Project, site: uuid.UUID | None, user_id: uuid.UUID
) -> Work:
    """The caller's work status per task and target within ``site`` (or every site), from
    plaintext columns only: what the queue still offers them, their own annotations' status and
    the split's assignments. Other members' annotations only on tasks that are not independent,
    where they show anyway: how many members and when the latest was saved, no names; on
    independent tasks nothing beyond what the queue already implies."""
    scope = Scope(project, site)
    document = await tasks.manifest(db, project.id, project.manifest_version or 0)
    await split.ensure_all(db, project, document)
    found: dict[tuple[str, uuid.UUID], WorkItem] = {}

    def put(
        task_id: str,
        kind: TargetKind,
        target_id: uuid.UUID,
        ids: tuple[uuid.UUID, uuid.UUID | None, uuid.UUID | None],
        status: Literal["todo", "draft", "submitted"] | None,
    ) -> None:
        held = found.get((task_id, target_id))
        if held is None:
            found[(task_id, target_id)] = WorkItem(
                task=task_id,
                target=Target(kind=kind, id=target_id),
                patient_id=ids[0],
                study_id=ids[1],
                series_id=ids[2],
                status=status,
            )
            return
        # Open work wins, then a draft.
        order = {None: 0, "submitted": 1, "draft": 2, "todo": 3}
        if order[status] > order[held.status]:
            held.status = status

    for task in tasks.tasks_of(document).values():
        if assignments.assigned_task(task) and not await assignments.may_annotate(
            db, project, task, user_id
        ):
            continue
        if queued_region(task):
            region, _ = _region_query(task, scope, user_id)
            for kind, on, patient, _ordinal, study, series, _asset in await db.execute(
                region.limit(WORK_LIMIT)
            ):
                put(task["id"], kind, on, _ids(patient, study, series), "todo")
            continue
        built = _open_query(project, scope, task, user_id)
        if built is None:
            continue
        query, _ = built
        for target_id, patient, _ordinal, study, series, _asset in await db.execute(
            query.limit(WORK_LIMIT)
        ):
            put(task["id"], _KINDS[task["level"]], target_id, _ids(patient, study, series), "todo")

    mine = in_scope(
        select(
            Annotation.task_id,
            Annotation.target_kind,
            Annotation.target_id,
            Annotation.patient_id,
            Annotation.study_id,
            Annotation.series_id,
            Annotation.status,
        ),
        Annotation,
        scope,
    ).where(
        Annotation.author_user_id == user_id,
        Annotation.consensus.is_(None),
        Annotation.dataset.is_(None),
        Annotation.reading == FIRST_READING,
        Annotation.status != AnnotationStatus.PROPOSAL,
    )
    for task_id, kind, target_id, patient, study, series, status in await db.execute(
        mine.limit(WORK_LIMIT)
    ):
        put(
            task_id,
            kind,
            target_id,
            _ids(patient, study, series),
            "draft" if status == AnnotationStatus.DRAFT else "submitted",
        )

    # Others' work, on tasks that are not independent only (spec §12): counts, never names.
    open_tasks = [
        task
        for task in tasks.tasks_of(document).values()
        if task.get("independent", True) is False and task["level"] != "region"
    ]
    for task in open_tasks:
        others = in_scope(
            select(
                Annotation.target_kind,
                Annotation.target_id,
                Annotation.patient_id,
                Annotation.study_id,
                Annotation.series_id,
                func.count(func.distinct(Annotation.author_user_id)),
                func.max(Annotation.updated_at),
            ),
            Annotation,
            scope,
        ).where(
            Annotation.task_id == task["id"],
            Annotation.author_user_id.is_not(None),
            Annotation.author_user_id != user_id,
            Annotation.consensus.is_(None),
            Annotation.dataset.is_(None),
            Annotation.reference.is_(False),
            Annotation.reading == FIRST_READING,
            Annotation.status.in_((AnnotationStatus.DRAFT, AnnotationStatus.SUBMITTED)),
        )
        rows = await db.execute(
            others.group_by(
                Annotation.target_kind,
                Annotation.target_id,
                Annotation.patient_id,
                Annotation.study_id,
                Annotation.series_id,
            ).limit(WORK_LIMIT)
        )
        for kind, target_id, patient, study, series, count, saved in rows:
            put(task["id"], kind, target_id, _ids(patient, study, series), None)
            held = found[(task["id"], target_id)]
            held.others = int(count)
            held.others_saved_at = saved

    # The split's assignments: the caller's targets, with or without work of theirs yet.
    for task in tasks.tasks_of(document).values():
        if split.split_of(task) is None:
            continue
        targets = targets_of(task["level"], task.get("modality"), scope)
        if targets is None:
            continue
        sub = targets.subquery()
        rows = await db.execute(
            select(sub.c.target, sub.c.patient, sub.c.study, sub.c.series)
            .join(
                split.ItemAssignment,
                and_(
                    split.ItemAssignment.target_id == sub.c.target,
                    split.ItemAssignment.project_id == project.id,
                    split.ItemAssignment.task_id == task["id"],
                    split.ItemAssignment.user_id == user_id,
                ),
            )
            .limit(WORK_LIMIT)
        )
        for target_id, patient, study, series in rows:
            kind = _KINDS[task["level"]]
            put(task["id"], kind, target_id, _ids(patient, study, series), None)
            found[(task["id"], target_id)].assigned = True
    items = list(found.values())
    return Work(
        manifest_version=project.manifest_version,
        items=items[:WORK_LIMIT],
        truncated=len(items) > WORK_LIMIT,
        others=bool(open_tasks),
    )


QUEUE_COUNT_LIMIT = 10_000
"""The most items `queue_left` counts."""


async def queue_left(
    db: AsyncSession,
    project: Project,
    site: uuid.UUID | None,
    user_id: uuid.UUID,
    document: tasks.Json | None,
) -> int:
    """How many items the caller's queue still offers them over the required tasks, as "Next
    item" walks it (`_open_query`, `_region_query`), at most `QUEUE_COUNT_LIMIT`. A target
    two tasks need counts once. A split's assignments count as last brought up to date (by the
    worklist or "Next item"): this read writes nothing."""
    scope = Scope(project, site)
    targets: list[Select[Any]] = []
    for task in tasks.tasks_of(document).values():
        if assignments.assigned_task(task) and not await assignments.may_annotate(
            db, project, task, user_id
        ):
            continue
        if queued_region(task):
            region, _ = _region_query(task, scope, user_id)
            targets.append(region.with_only_columns(region.selected_columns[1]))
            continue
        built = _open_query(project, scope, task, user_id)
        if built is not None:
            query, _ = built
            targets.append(query.with_only_columns(query.selected_columns[0]))
    if not targets:
        return 0
    every = union(*targets).subquery()
    capped = select(every).limit(QUEUE_COUNT_LIMIT).subquery()
    return int(await db.scalar(select(func.count()).select_from(capped)) or 0)


router = APIRouter(prefix="/projects/{project_id}/annotations", tags=["annotations"])


@router.get("/progress")
async def get_progress(
    access: Annotated[ProjectAccess, allowed(Permission.DATA_READ)],
    auth: CurrentAuth,
    db: Session,
) -> Progress:
    """Progress of every task of the current manifest within the caller's site scope."""
    return await progress(db, access.project, access.site_scope, auth.user.id)


@router.get("/stages")
async def get_stages(
    access: Annotated[ProjectAccess, allowed(Permission.ANNOTATIONS_WRITE)],
    auth: CurrentAuth,
    db: Session,
    target: Annotated[
        list[uuid.UUID],
        Query(description="The items asked about (targets on screen).", max_length=100),
    ],
) -> ItemStages:
    """The caller's stage on each item of the split tasks with a correction stage: whether they
    read it or correct it, so the workspace offers the readers' annotations to correct only to
    whom the server lets correct them (spec §6)."""
    project = access.project
    scope = Scope(project, access.site_scope)
    document = await tasks.manifest(db, project.id, project.manifest_version or 0)
    asked = set(target)
    found: list[ItemStage] = []
    ensured = False
    for task in tasks.tasks_of(document).values():
        if split.split_of(task) is None or not correction.corrected(task):
            continue
        if tasks.several(task["type"]):
            continue
        targets = targets_of(task["level"], task.get("modality"), scope)
        if targets is None or not asked:
            continue
        sub = targets.subquery()
        here = set(await db.scalars(select(sub.c.target).where(sub.c.target.in_(asked))))
        if not here:
            continue
        if not ensured:
            await split.ensure_all(db, project, document)
            ensured = True
        rows = await db.execute(
            select(
                split.ItemAssignment.target_id,
                split.ItemAssignment.user_id,
                split.ItemAssignment.stage,
            ).where(
                split.ItemAssignment.project_id == project.id,
                split.ItemAssignment.task_id == task["id"],
                split.ItemAssignment.target_id.in_(here),
            )
        )
        readers: dict[uuid.UUID, int] = {}
        mine: dict[uuid.UUID, str] = {}
        for target_id, user_id, stage in rows:
            if stage == split.READER:
                readers[target_id] = readers.get(target_id, 0) + 1
            if user_id == auth.user.id:
                # A reader of the item is never its corrector too.
                mine[target_id] = stage if mine.get(target_id) != split.READER else split.READER
        assigned = split.correctors_of(task) > 0
        for target_id in sorted(here, key=str):
            held = mine.get(target_id)
            found.append(
                ItemStage(
                    task=task["id"],
                    target_id=target_id,
                    stage="reader"
                    if held == split.READER
                    else "corrector"
                    if held == split.CORRECTOR
                    else None,
                    corrects=held != split.READER and (not assigned or held == split.CORRECTOR),
                    readers=readers.get(target_id, 0),
                )
            )
    if ensured:
        await db.commit()
    return ItemStages(items=found)


@router.get("/next")
async def get_next(
    access: Annotated[ProjectAccess, allowed(Permission.ANNOTATIONS_WRITE)],
    auth: CurrentAuth,
    db: Session,
    after: Annotated[
        str | None,
        Query(description="`after` of the current item, to skip it.", max_length=512),
    ] = None,
    optional: Annotated[
        bool,
        Query(description="Once nothing required is left, offer optional work too."),
    ] = False,
) -> Next:
    """The next target the caller should annotate, in queue order."""
    cursor = _decode_after(after) if after is not None else None
    item = await next_item(
        db, access.project, access.site_scope, auth.user.id, cursor, optional=optional
    )
    # `next_item` brings split tasks up to date first (`split.ensure`).
    await db.commit()
    return Next(item=item)


@router.get("/work")
async def get_work(
    access: Annotated[ProjectAccess, allowed(Permission.ANNOTATIONS_WRITE)],
    auth: CurrentAuth,
    db: Session,
) -> Work:
    """The caller's own work per task and target, for the worklist's status marks and filter
    (spec §12): open work as the queue has it, their annotations' status, their assignments,
    and on tasks that are not independent how many other members worked on each target.
    Plaintext columns only (spec §4); other readers' answers are never involved."""
    result = await work(db, access.project, access.site_scope, auth.user.id)
    # `work` brings split tasks up to date first (`split.ensure`).
    await db.commit()
    return result
