"""Research options of a task (manifest, since 1.38.0; spec §6), all off unless the manifest asks:

- **Randomised AI help** (`randomAssist`): AI help with the task, its interactive processors'
  tools and processors' annotations of it, is offered on a seeded random share of its items and
  withheld on the others. An item's arm is a hash of the project, the task, the seed and the
  target, so the server, clients and anyone holding the manifest compute the same arms (`offered`
  here, `withheld` as SQL). On a withheld item an annotator sees no processor's annotation of the
  task until they have submitted their own (`independence.visible_to`); clients do not offer the
  task's interactive tools there, unless the task keeps them (`tools` `kept`, since 1.53.0), which
  changes nothing here.
- **Known answers** (`knownAnswers`): an admin's annotation of such a task, unless the admin is
  one of the item's readers (an assignee of the task, a name on the patient's folder), is a known
  answer (`Annotation.reference`), flagged when it is
  created. It is no reader's and annotators never see it.
- **Self-rated confidence** (`confidenceOf`): a task of its own, an ordinal scale bound like the
  task it rates; the manifest rules check it (`projects.manifests`) and nothing else here differs.
- **Hidden repeat items** (`repeat`): a seeded random share of the task's items (`repeated`, the
  same hash with `repeat`) comes back to each reader who submitted their reading of it, later in
  their queue (`progress`), as a second, independent reading (`Annotation.reading` 2,
  `check_second_reading`); a confidence task rating the task is asked again with it, as a second
  reading of its own. It is no reader's, and only its author, admins and members who do not
  annotate see it (`independence.visible_to`); the web app keeps the first reading off screen
  while the reader reads the item again.

Like independence, these are workflow guarantees: the payloads stay encrypted under keys every
member holds.
"""

import hashlib
import uuid
from typing import Any

from sqlalchemy import ColumnElement, String, cast, func, literal, select, true
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.annotations import assignments, correction, folders, tasks
from ygg_api.annotations.models import SECOND_READING, Annotation, AnnotationStatus
from ygg_api.errors import ProblemError
from ygg_api.projects.authz import ProjectAccess, Role

_SPAN = 1 << 64


def random_assist(task: tasks.Json) -> tuple[int, int] | None:
    """The per cent of items offered AI help and the seed, for a task that randomises it."""
    options = task.get("randomAssist")
    if not isinstance(options, dict):
        return None
    return int(options["percent"]), int(options.get("seed", 0))


def _prefix(kind: str, project_id: uuid.UUID, task: tasks.Json, seed: int) -> str:
    return f"{kind}|{project_id}|{task['id']}|{seed}|"


def _threshold(percent: int) -> int:
    return percent * _SPAN // 100


def _below(prefix: str, target_id: uuid.UUID, percent: int) -> bool:
    """Whether the first 8 bytes of SHA-256(``prefix`` + target), as a big-endian integer, are
    below ``percent`` per cent of 2^64."""
    digest = hashlib.sha256(f"{prefix}{target_id}".encode()).digest()
    return int.from_bytes(digest[:8], "big") < _threshold(percent)


def _head(prefix: str, target: Any) -> ColumnElement[bytes]:
    """The first 8 bytes of SHA-256(``prefix`` + ``target``), as SQL."""
    text = literal(prefix, String) + cast(target, String)
    return func.substr(func.sha256(func.convert_to(text, "UTF8")), 1, 8)


def offered(project_id: uuid.UUID, task: tasks.Json, target_id: uuid.UUID) -> bool:
    """Whether AI help with ``task`` is offered on ``target_id`` (always, unless it is
    randomised): the first 8 bytes of SHA-256(`assist|{project}|{task}|{seed}|{target}`), as a
    big-endian integer, are below `percent` per cent of 2^64."""
    options = random_assist(task)
    if options is None:
        return True
    percent, seed = options
    return _below(_prefix("assist", project_id, task, seed), target_id, percent)


def withheld(
    project_id: uuid.UUID, task: tasks.Json, target: Any = Annotation.target_id
) -> ColumnElement[bool]:
    """Whether AI help with ``task`` is withheld on ``target`` (by default the `Annotation`
    row's), as SQL (``task`` randomises it): the hash of `offered`, its first 8 bytes compared
    as bytes."""
    percent, seed = random_assist(task) or (100, 0)
    head = _head(_prefix("assist", project_id, task, seed), target)
    return head >= _threshold(percent).to_bytes(8, "big")


def repeat(task: tasks.Json | None) -> tuple[int, int, int] | None:
    """The per cent of items read twice, the seed and the gap (`after`), for a task with
    hidden repeat items."""
    options = task.get("repeat") if task is not None else None
    if not isinstance(options, dict):
        return None
    return int(options["percent"]), int(options.get("seed", 0)), int(options.get("after", 10))


def repeated(project_id: uuid.UUID, task: tasks.Json, target_id: uuid.UUID) -> bool:
    """Whether ``task`` repeats ``target_id`` (never, unless it has repeat items): the first 8
    bytes of SHA-256(`repeat|{project}|{task}|{seed}|{target}`), as a big-endian integer, are
    below `percent` per cent of 2^64."""
    options = repeat(task)
    if options is None:
        return False
    percent, seed, _ = options
    return _below(_prefix("repeat", project_id, task, seed), target_id, percent)


def repeated_sql(project_id: uuid.UUID, task: tasks.Json, target: Any) -> ColumnElement[bool]:
    """`repeated` as SQL, of ``target`` (a column; ``task`` has repeat items)."""
    percent, seed, _ = repeat(task) or (0, 0, 0)
    if percent >= 100:
        return true()  # Every item; 2^64 has no 8-byte form.
    head = _head(_prefix("repeat", project_id, task, seed), target)
    return head < _threshold(percent).to_bytes(8, "big")


async def check_second_reading(
    db: AsyncSession,
    project_id: uuid.UUID,
    task: tasks.Json | None,
    target_id: uuid.UUID,
    user_id: uuid.UUID,
) -> None:
    """Checks that the caller may read ``target_id`` a second time: ``task`` repeats it (422
    `not-repeated`) and the caller has submitted their first reading of it (409
    `first-reading-open`)."""
    if task is None or not repeated(project_id, task, target_id):
        raise ProblemError(422, "not-repeated", "The task does not read this item a second time.")
    first = await db.scalar(
        select(Annotation.id)
        .where(
            Annotation.project_id == project_id,
            Annotation.task_id == task["id"],
            Annotation.target_id == target_id,
            Annotation.author_user_id == user_id,
            Annotation.deleted_at.is_(None),
            Annotation.status == AnnotationStatus.SUBMITTED,
            correction.reading(),
        )
        .limit(1)
    )
    if first is None:
        raise ProblemError(
            409, "first-reading-open", "The first reading of this item is not submitted yet."
        )


async def check_region_reading(
    db: AsyncSession, project_id: uuid.UUID, parent_id: uuid.UUID, user_id: uuid.UUID, reading: int
) -> None:
    """Checks that a region answer has its shape's or mask's reading (422 `not-repeated`): on a
    second reading's, a second reading of the same reader; elsewhere a first reading."""
    parent = await db.scalar(
        select(Annotation).where(
            Annotation.project_id == project_id,
            Annotation.id == parent_id,
            Annotation.deleted_at.is_(None),
        )
    )
    if parent is None:
        return  # The target check reports it.
    again = parent.reading == SECOND_READING
    if reading == SECOND_READING and not (again and parent.author_user_id == user_id):
        raise ProblemError(
            422, "not-repeated", "Only the region answers of one's own second reading are one."
        )
    if reading != SECOND_READING and again:
        raise ProblemError(
            422, "not-repeated", "A second reading's shapes and masks take second readings only."
        )


def known_answers(task: tasks.Json | None) -> bool:
    """Whether ``task`` takes known answers."""
    return bool(task is not None and task.get("knownAnswers", False))


async def gives_known_answer(
    db: AsyncSession,
    access: ProjectAccess,
    task: tasks.Json | None,
    patient_id: uuid.UUID,
    user_id: uuid.UUID,
) -> bool:
    """Whether a new annotation of ``task`` on an item of ``patient_id`` by the caller is a known
    answer: the task takes known answers and the caller is an admin who is not one of its
    assignees nor, on an open task, a name on the patient's folder."""
    if task is None or not known_answers(task) or access.membership.role != Role.ADMIN:
        return False
    if folders.applies(task):
        return not await db.scalar(select(folders.reads(patient_id, user_id)))
    return user_id not in await assignments.assignees(db, access.project.id, task["id"])
