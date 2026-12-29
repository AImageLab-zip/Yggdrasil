"""Correction, the optional second stage of a task (spec §6, manifest `correction`).

Readers annotate an item independently; once each of its readers has submitted, other annotators
of the task (**correctors**: not among the item's readers) see the readers' annotations and save
a corrected one derived from them, or confirm one unchanged by saving it as theirs. A correction
is an ordinary member's annotation whose first revision's `provenance.derivedFrom` names other
members' annotations of the same task and target; the server marks it (`Annotation.correction`)
when it is created, so the reader counts leave it out. Processors' proposals are corrected the
same way, in either stage: a reading derived from a proposal is still a reading.

The item's readings are complete when at least `readers` members have submitted or, on a patient
whose folder has names (`folders`), when each of those has: they are its readers. The task's final
value on the item is then its latest submitted correction (spec §6).
"""

import uuid
from collections.abc import Sequence
from typing import Any

from sqlalchemy import ColumnElement, and_, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from ygg_api.annotations import folders, tasks
from ygg_api.annotations.models import FIRST_READING, Annotation, AnnotationStatus
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.projects.models import Project


def _bad(pointer: str, slug: str, detail: str) -> ProblemError:
    return ProblemError(
        422, slug, detail, errors=[InvalidParam(pointer=pointer, detail=detail, code=slug)]
    )


def corrected(task: tasks.Json) -> bool:
    """Whether ``task`` has a correction stage."""
    return bool(task.get("correction", False))


def derives_any(task: tasks.Json) -> bool:
    """Whether annotators of ``task`` may start from any other member's submitted annotation of
    it (manifest `derive: "any"`, since 1.65.0): community correction, the new annotation still
    a reading, not a correction. The manifest allows it only on non-independent tasks."""
    return task.get("derive") == "any" and task.get("independent", True) is False


def reading(row: Any = Annotation) -> ColumnElement[bool]:
    """A reader's annotation: a member's, neither a consensus, an imported annotation, a
    correction, a known answer nor a second reading."""
    return and_(
        row.author_user_id.is_not(None),
        row.consensus.is_(None),
        row.dataset.is_(None),
        row.correction.is_(False),
        row.reference.is_(False),
        row.reading == FIRST_READING,
    )


def readings_complete(
    project_id: uuid.UUID, task: tasks.Json, target_id: Any, patient_id: Any, frame: Any = None
) -> ColumnElement[bool]:
    """Whether the readers of ``task`` have all submitted on ``target_id``, an item of
    ``patient_id`` (values or columns of a correlated query), as SQL. ``frame``: a video frame's
    masks count per frame."""
    done = aliased(Annotation)
    on_item = [
        done.project_id == project_id,
        done.task_id == task["id"],
        done.target_id == target_id,
        done.deleted_at.is_(None),
        done.status == AnnotationStatus.SUBMITTED,
        reading(done),
    ]
    if frame is not None:
        on_item.append(done.frame.is_not_distinct_from(frame))
    readers = (
        select(func.count(func.distinct(done.author_user_id))).where(*on_item).scalar_subquery()
    )
    enough = readers >= int(task.get("readers", 1))
    if not folders.applies(task):
        return enough
    return or_(
        and_(~folders.named(patient_id), enough),
        folders.every_name(
            patient_id, lambda user: exists().where(*on_item, done.author_user_id == user)
        ),
    )


async def classify(
    db: AsyncSession,
    project: Project,
    task: tasks.Json | None,
    target_id: uuid.UUID,
    patient_id: uuid.UUID,
    user_id: uuid.UUID,
    derived_from: Sequence[uuid.UUID],
    frame: int | None,
) -> bool:
    """Whether a new annotation of ``user_id``'s derived from ``derived_from`` is a correction,
    checked: other members' annotations of the same task and target among them make it one,
    which needs a task with a correction stage (422 `no-correction`), submitted inputs (422
    `correction-inputs`), complete readings (409 `readings-incomplete`) and a corrector who is
    not a name on the patient's folder (403 `reader-corrects`). On a task that derives from any
    annotation (`derive: "any"`) it is no correction, only submitted inputs are checked (422
    `derive-inputs`)."""
    if task is None or not derived_from:
        return False
    found = list(
        await db.execute(
            select(Annotation.id, Annotation.status).where(
                Annotation.project_id == project.id,
                Annotation.id.in_(derived_from),
                Annotation.task_id == task["id"],
                Annotation.target_id == target_id,
                Annotation.deleted_at.is_(None),
                Annotation.author_user_id != user_id,
                reading(),
            )
        )
    )
    if not found:
        return False
    pointer = "/body/provenance/derivedFrom"
    if derives_any(task):
        # Community correction: building on another member's submitted work is a reading of
        # the caller's own, so no stage applies; drafts stay their authors'.
        if any(status is not AnnotationStatus.SUBMITTED for _, status in found):
            raise _bad(pointer, "derive-inputs", "Start only from submitted annotations.")
        return False
    if not corrected(task) or tasks.several(task["type"]) or task["level"] == "region":
        raise _bad(
            pointer,
            "no-correction",
            "This task has no correction stage: derive only from processors' proposals.",
        )
    if any(status is not AnnotationStatus.SUBMITTED for _, status in found):
        raise _bad(pointer, "correction-inputs", "A correction derives from submitted annotations.")
    if folders.applies(task) and await db.scalar(select(folders.reads(patient_id, user_id))):
        raise ProblemError(
            403, "reader-corrects", "You read this patient's folder: another member corrects it."
        )
    if not await db.scalar(
        select(readings_complete(project.id, task, target_id, patient_id, frame))
    ):
        raise ProblemError(
            409, "readings-incomplete", "The item's readers have not all submitted yet."
        )
    return True
