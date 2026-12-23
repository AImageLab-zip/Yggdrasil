"""Independent opinions: an annotator sees the others' annotations of a task on a target
only once they have submitted their own there, when the task is `independent` (the manifest's
default). Processors' proposals and the annotator's own work always show. Admins see everything;
members who do not annotate (viewers) see every submitted answer, and no one but admins sees
another reader's drafts. Annotators never see known answers or other readers'
second readings of hidden repeat items, and on an item
where a task's AI help is withheld they see no processor's annotation of it before submitting
their own (`research`).

Imported annotations (`dataset`, `ygg annotate`) follow the task's `importedVisibility`
(contracts 1.66.0): `always` shows them to every annotator, `after-submitting` once the annotator
has submitted their own answer there, `never` to no annotator (admins and members who do not
annotate still see them). Without the setting, an independent task shows them after submitting,
any other task always.

A task with a correction stage (`correction`) shows the readers' annotations of an item to the
annotators who are not among its readers once every reader has submitted: they are its
correctors (spec §6). When the split assigns correctors (`split.correctors`), only the item's
assigned correctors see them.

The area to annotate (manifest `within`) is the task's instruction, not an opinion: every
annotator sees the submitted shapes of the task that draws it, whatever that task's settings.

This is the server's part, a filter of what the annotation routes answer; the payloads stay
encrypted under keys every member holds, so independence is a workflow guarantee, not a
cryptographic one (architecture §19).
"""

import uuid
from collections.abc import Collection
from typing import Any

from sqlalchemy import ColumnElement, and_, exists, func, not_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from ygg_api.annotations import correction, published, research, split, tasks
from ygg_api.annotations.models import (
    FIRST_READING,
    Annotation,
    AnnotationRevision,
    AnnotationStatus,
    ProposalOffer,
)
from ygg_api.processors.models import Job, JobTrigger
from ygg_api.projects.authz import Permission, ProjectAccess


def independent(task: tasks.Json) -> bool:
    return bool(task.get("independent", True))


IMPORTED_ALWAYS = "always"
IMPORTED_AFTER_SUBMITTING = "after-submitting"
IMPORTED_NEVER = "never"


def imported_visibility(task: tasks.Json) -> str:
    """When annotators of ``task`` see its imported annotations (manifest `importedVisibility`):
    by default after submitting on an independent task, always on any other."""
    value = task.get("importedVisibility")
    if value in (IMPORTED_ALWAYS, IMPORTED_AFTER_SUBMITTING, IMPORTED_NEVER):
        return str(value)
    return IMPORTED_AFTER_SUBMITTING if independent(task) else IMPORTED_ALWAYS


def sees_everything(access: ProjectAccess) -> bool:
    """Admins: every reader's annotations, drafts included, and every reader's sessions."""
    return Permission.AUDIT_READ in access.permissions


def _annotates(access: ProjectAccess) -> bool:
    return Permission.ANNOTATIONS_WRITE in access.permissions


def own_or_submitted(user_id: uuid.UUID) -> ColumnElement[bool]:
    """Another reader's draft stays theirs (and the admins'): the caller sees their own
    annotations, submitted ones and processors' proposals."""
    return or_(
        Annotation.status != AnnotationStatus.DRAFT,
        Annotation.author_user_id == user_id,
    )


def _corrector(project_id: uuid.UUID, task: tasks.Json, user_id: uuid.UUID) -> ColumnElement[bool]:
    """``user_id`` is no reader of the annotation's item of ``task`` (with assigned correctors:
    is one of its correctors) and its readings are complete."""
    mine = aliased(Annotation)
    reads: Any = exists().where(
        mine.task_id == Annotation.task_id,
        mine.target_id == Annotation.target_id,
        mine.author_user_id == user_id,
        mine.deleted_at.is_(None),
        correction.reading(mine),
    )
    condition = and_(
        Annotation.task_id == task["id"],
        ~reads,
        correction.readings_complete(project_id, task, Annotation.target_id),
    )
    if split.split_of(task) is not None:
        reader = split.ItemAssignment
        assigned = and_(
            reader.project_id == project_id,
            reader.task_id == task["id"],
            reader.target_id == Annotation.target_id,
            reader.user_id == user_id,
        )
        if split.correctors_of(task):
            # Assigned correctors: only the item's see its readings.
            condition = and_(condition, exists().where(assigned, reader.stage == split.CORRECTOR))
        else:
            condition = and_(condition, ~exists().where(assigned, reader.stage == split.READER))
    return condition


def offered_run(project_id: uuid.UUID, processor: Any) -> Any:
    """The run annotators are offered proposals of, for the processor entry ``processor`` (a
    column or a value): the one an admin chose (`ProposalOffer`), else the one of the
    processor's first result in the project (tombstoned ones count: a re-run keeps the place).
    Null while the processor has written nothing."""
    chosen = (
        select(ProposalOffer.run)
        .where(ProposalOffer.project_id == project_id, ProposalOffer.entry_id == processor)
        .scalar_subquery()
    )
    earliest = aliased(Annotation)
    first = (
        select(earliest.run)
        .where(earliest.project_id == project_id, earliest.author_processor == processor)
        .order_by(earliest.created_at, earliest.id)
        .limit(1)
        .scalar_subquery()
    )
    return func.coalesce(chosen, first)


def _started_by(user_id: uuid.UUID) -> ColumnElement[bool]:
    """A processor's annotation written by a job ``user_id`` started themselves (not one their
    browser started for the project on an upload)."""
    return exists().where(
        AnnotationRevision.annotation_id == Annotation.id,
        AnnotationRevision.revision == 1,
        AnnotationRevision.job_id == Job.id,
        Job.created_by == user_id,
        Job.trigger == JobTrigger.MANUAL,
    )


def _other_runs(project_id: uuid.UUID, user_id: uuid.UUID) -> ColumnElement[bool]:
    """True for a processor's proposal of another run than the one annotators are offered, unless
    ``user_id`` started that run themselves: they asked for its result.

    A processor run with several sets of parameters (an agent with several models) leaves a
    proposal of each on a target; annotators are offered one run's only (`offered_run`), so
    that what a reader may start from does not depend on which runs came later. Admins,
    statistics and exports read them all."""
    return and_(
        Annotation.author_processor.is_not(None),
        Annotation.status == AnnotationStatus.PROPOSAL,
        Annotation.run != offered_run(project_id, Annotation.author_processor),
        ~_started_by(user_id),
    )


def area_shapes(area_tasks: Collection[str], row: Any = Annotation) -> ColumnElement[bool]:
    """``row`` is part of an area to annotate: a submitted shape of one of ``area_tasks`` (tasks
    another names in `within`), whoever drew it, first readings only."""
    return and_(
        row.task_id.in_(area_tasks),
        row.status == AnnotationStatus.SUBMITTED,
        row.reference.is_(False),
        row.reading == FIRST_READING,
    )


async def visible_to(
    db: AsyncSession, access: ProjectAccess, user_id: uuid.UUID
) -> ColumnElement[bool] | None:
    """The condition on `Annotation` rows the caller may see, or None when they see all.

    Besides independence: annotators never see known answers nor the others' second readings
    (`research`), and on an item where a task's AI help is withheld (`randomAssist`) they see
    no processor's annotation of the task until they have submitted their own (`research`).

    Of one processor's proposals, annotators are offered those of one run (jobs with the same
    run tag): the one an admin chose, else the processor's first in the project (`offered_run`);
    besides, those of the jobs they started themselves (`_started_by`).

    Nobody but admins sees another reader's drafts (`own_or_submitted`). The submitted shapes of
    an area to annotate show to every annotator (`area_shapes`).

    A visitor of a demo project sees only what it publishes (`published`)."""
    if access.visitor:
        return published.shown(access.project)
    if sees_everything(access):
        return None
    if not _annotates(access):
        return own_or_submitted(user_id)
    project = access.project
    document = await tasks.manifest(db, project.id, project.manifest_version or 0)
    every_task = list(tasks.tasks_of(document).values())
    mine = aliased(Annotation)
    answered: Any = exists().where(
        mine.task_id == Annotation.task_id,
        mine.target_id == Annotation.target_id,
        mine.author_user_id == user_id,
        mine.consensus.is_(None),
        mine.dataset.is_(None),
        mine.deleted_at.is_(None),
        mine.status == AnnotationStatus.SUBMITTED,
    )
    conditions: list[ColumnElement[bool]] = [
        own_or_submitted(user_id),
        Annotation.reference.is_(False),
        or_(Annotation.reading == FIRST_READING, Annotation.author_user_id == user_id),
        not_(_other_runs(project.id, user_id)),
    ]
    for task in every_task:
        if research.random_assist(task) is not None:
            conditions.append(
                not_(
                    and_(
                        Annotation.task_id == task["id"],
                        Annotation.author_processor.is_not(None),
                        research.withheld(project.id, task),
                        ~answered,
                    )
                )
            )
    imported = Annotation.dataset.is_not(None)
    shown_by = {task["id"]: imported_visibility(task) for task in every_task}
    never = [task_id for task_id, rule in shown_by.items() if rule == IMPORTED_NEVER]
    if never:
        conditions.append(not_(and_(imported, Annotation.task_id.in_(never))))
    later = [
        task["id"]
        for task in every_task
        if not independent(task) and shown_by[task["id"]] == IMPORTED_AFTER_SUBMITTING
    ]
    if later:
        conditions.append(or_(not_(and_(imported, Annotation.task_id.in_(later))), answered))
    always = [
        task["id"]
        for task in every_task
        if independent(task) and shown_by[task["id"]] == IMPORTED_ALWAYS
    ]
    hidden_tasks = [task for task in every_task if independent(task)]
    if hidden_tasks:
        corrects = [
            _corrector(project.id, task, user_id)
            for task in hidden_tasks
            if correction.corrected(task)
        ]
        conditions.append(
            or_(
                Annotation.task_id.not_in([task["id"] for task in hidden_tasks]),
                Annotation.author_user_id.is_(None),
                and_(Annotation.author_user_id == user_id, Annotation.consensus.is_(None)),
                answered,
                *corrects,
                *([and_(imported, Annotation.task_id.in_(always))] if always else []),
            )
        )
    areas = tasks.areas_of(document)
    return or_(and_(*conditions), area_shapes(areas)) if areas else and_(*conditions)
