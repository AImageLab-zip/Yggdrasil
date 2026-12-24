"""What a job reads: the objects under its targets that its processor's descriptor asks for.

For each target, at the descriptor's input level (patient, study or series):

- the target itself, and its live studies and series below it, series only of the descriptor's
  modality plugins;
- the complete, live source assets of those series;
- the live annotations lying in the target whose type and status the descriptor's `annotations`
  name (only `accepted` when it names no status; `accepted` means `submitted` since review gave
  way to correction, and `rejected` matches nothing), of the task the manifest entry binds the
  input to (contracts 1.34.0; any task of the type when unbound), at their current revision, and
  the complete, live derived assets those revisions reference.

Each target must already have every annotation the descriptor requires; an `optional` one
(contracts 1.81.0) is read where there is one. A processor of
interaction mode `transcribe` reads nothing: its sessions only check their target. For
per-job access the triggering client grants exactly these objects' keys, each for the epoch of
the object's current key (the epoch its `object-key-grant` binds, specs/ygg1 §6.1). Everything
here reads plaintext columns only.
"""

import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import ColumnElement, and_, exists, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.annotations import tasks
from ygg_api.annotations.models import (
    FIRST_READING,
    Annotation,
    AnnotationRevision,
    AnnotationStatus,
    TargetKind,
)
from ygg_api.data.models import Asset, AssetRole, AssetState, Patient, Series, Study
from ygg_api.data.rows import scoped
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.processors.models import InputKind, Job, JobTrigger, Processor
from ygg_api.processors.schema import JobTarget
from ygg_api.projects.authz import ProjectAccess
from ygg_api.projects.models import Project

MAX_INPUTS = 100_000
MAX_ERRORS = 100

_MODELS: dict[str, type[Patient] | type[Study] | type[Series]] = {
    "patient": Patient,
    "study": Study,
    "series": Series,
}


@dataclass(frozen=True)
class InputRef:
    kind: InputKind
    id: uuid.UUID
    epoch: int
    """The epoch of the object's current key."""
    revision: int | None = None
    """For annotations, the revision the job reads."""


def transcribes(descriptor: dict[str, Any]) -> bool:
    """Whether the processor runs `transcribe` sessions, which read no inputs (api-v1 §6.3)."""
    interaction = descriptor.get("interaction")
    return isinstance(interaction, dict) and interaction.get("mode") == "transcribe"


def _unknown(indexes: Sequence[int], slug: str, detail: str) -> ProblemError:
    errors = [
        InvalidParam(pointer=f"/body/targets/{index}", detail=detail, code=slug)
        for index in indexes[:MAX_ERRORS]
    ]
    return ProblemError(422, slug, detail, errors=errors)


async def collect(
    db: AsyncSession,
    access: ProjectAccess,
    descriptor: dict[str, Any],
    targets: list[JobTarget],
    entry: dict[str, Any] | None = None,
) -> tuple[uuid.UUID, list[InputRef]]:
    """The site of the targets and every object the job reads, or a 422 problem. ``entry`` is
    the processor's manifest entry, whose input bindings choose the tasks read."""
    inputs = descriptor["inputs"]
    level: str = inputs["level"]
    modalities = set(inputs["modalities"])
    wrong = [index for index, target in enumerate(targets) if target.kind != level]
    if wrong:
        raise _unknown(wrong, "invalid-target", f"The processor runs on {level} targets.")

    model = _MODELS[level]
    ids = [target.id for target in targets]
    rows = {
        row.id: row
        for row in await db.scalars(
            scoped(model, access).where(model.id.in_(ids), model.deleted_at.is_(None))
        )
    }
    missing = [index for index, target_id in enumerate(ids) if target_id not in rows]
    if missing:
        raise _unknown(missing, "unknown-target", "No such target.")
    off = [
        index
        for index, target_id in enumerate(ids)
        if isinstance(row := rows[target_id], Series) and row.plugin not in modalities
    ]
    if off:
        raise _unknown(off, "invalid-target", "The processor does not read this modality.")
    sites = {row.site_id for row in rows.values()}
    if len(sites) != 1:
        raise ProblemError(422, "mixed-sites", "A job's targets must lie in one site.")
    [site] = sites
    if transcribes(descriptor):
        # A transcription session hears the member's voice and reads nothing of the
        # project: the target only says where the member works (its site, the audit).
        return site, []

    found: list[InputRef] = []
    patients = [row for row in rows.values() if isinstance(row, Patient)]
    studies: list[Study] = [row for row in rows.values() if isinstance(row, Study)]
    series: list[Series] = [row for row in rows.values() if isinstance(row, Series)]
    found += [InputRef(InputKind.PATIENT, row.id, row.epoch) for row in patients]
    if patients:
        studies = list(
            await db.scalars(
                scoped(Study, access)
                .where(
                    Study.patient_id.in_([row.id for row in patients]),
                    Study.deleted_at.is_(None),
                )
                .order_by(Study.id)
            )
        )
    found += [InputRef(InputKind.STUDY, row.id, row.epoch) for row in studies]
    if studies:
        series = list(
            await db.scalars(
                scoped(Series, access)
                .where(
                    Series.study_id.in_([row.id for row in studies]),
                    Series.plugin.in_(modalities),
                    Series.deleted_at.is_(None),
                )
                .order_by(Series.id)
            )
        )
    found += [InputRef(InputKind.SERIES, row.id, row.epoch) for row in series]
    if series:
        assets = await db.scalars(
            scoped(Asset, access)
            .where(
                Asset.series_id.in_([row.id for row in series]),
                Asset.role == AssetRole.SOURCE,
                Asset.state == AssetState.COMPLETE,
                Asset.deleted_at.is_(None),
            )
            .order_by(Asset.id)
        )
        found += [InputRef(InputKind.ASSET, row.id, row.epoch) for row in assets]

    found += await _annotations(
        db, access, inputs.get("annotations", []), input_tasks(descriptor, entry), level, ids
    )
    if len(found) > MAX_INPUTS:
        raise ProblemError(
            422, "too-many-inputs", f"A job may read at most {MAX_INPUTS} objects; split it."
        )
    return site, found


def input_tasks(descriptor: dict[str, Any], entry: dict[str, Any] | None) -> list[str | None]:
    """The task each of the descriptor's input annotations reads (contracts 1.34.0): the
    one the manifest entry binds its input ID to, or None (every task of its type) when it is
    unbound or has no ID."""
    bound = {b["input"]: b["task"] for b in (entry or {}).get("inputs", [])}
    return [
        bound.get(requirement["id"]) if "id" in requirement else None
        for requirement in descriptor["inputs"].get("annotations", [])
    ]


async def output_modalities(
    db: AsyncSession, project: Project, entry: dict[str, Any]
) -> frozenset[str] | None:
    """The modality entries a step's results belong to: those of the tasks its outputs are bound
    to, or None (no restriction) when it binds none, a task without a `modality`, or an output
    that writes new series. The step's automatic jobs take only series of these entries, so a
    processor added once per task does not run on the other tasks' images; a member's job on
    another series is still accepted (``collect``)."""
    defined = tasks.tasks_of(await tasks.manifest(db, project.id, project.manifest_version or 0))
    found = {
        defined.get(binding.get("task"), {}).get("modality") for binding in entry.get("outputs", [])
    }
    return None if None in found or not found else frozenset(found)


def awaited(descriptor: dict[str, Any]) -> bool:
    """Whether each target must have annotations before the processor can run on it (stacked
    processors): some entry of the descriptor's `annotations` is not `optional`."""
    return any(not r.get("optional") for r in descriptor["inputs"].get("annotations", []))


async def ready_targets(
    db: AsyncSession,
    access: ProjectAccess,
    processor: Processor,
    entry: dict[str, Any],
    after: uuid.UUID | None,
    limit: int,
    since: datetime | None = None,
) -> list[JobTarget]:
    """Targets an automatic (on-upload) processor whose descriptor requires annotations can run
    on now (architecture §12, "Stacked processors"): live targets at its level (series of its
    modalities; with ``output_modalities``, only series of these or items that hold one) that
    have, for every requirement that is not optional, an annotation of the bound task (or of the
    type) in its statuses that the processor did not write itself, and no on-upload job of this
    processor yet. With ``since``, only targets with a series that arrived since
    (``arrived_since``). Plaintext columns only; ordered by ID, after ``after``."""
    descriptor = processor.descriptor
    if not awaited(descriptor) or transcribes(descriptor):
        return []
    required = descriptor["inputs"]["annotations"]
    level: str = descriptor["inputs"]["level"]
    model = _MODELS[level]
    within = within_column(level)
    query = scoped(model, access).where(model.deleted_at.is_(None))
    if model is Series:
        query = query.where(Series.plugin.in_(descriptor["inputs"]["modalities"]))
    # The study or patient each series lies in, for the targets above the series.
    holder = {"series": Series.id, "study": Series.study_id, "patient": Study.patient_id}[level]
    if (modalities := await output_modalities(db, access.project, entry)) is not None:
        holding = (
            select(holder)
            .select_from(Series)
            .join(Study, Study.id == Series.study_id)
            .where(
                Series.project_id == access.project.id,
                Series.deleted_at.is_(None),
                Series.pending.is_(False),
                Series.plugin.in_(descriptor["inputs"]["modalities"]),
                Series.modality.in_(modalities),
            )
            .correlate(None)
        )
        query = query.where(model.id.in_(holding))
    for requirement, task in zip(required, input_tasks(descriptor, entry), strict=True):
        if requirement.get("optional"):
            continue
        query = query.where(
            exists().where(
                Annotation.project_id == access.project.id,
                within == model.id,
                *matches(requirement, task),
                # Never its own output (the loop guard): a processor that reads the task it
                # writes is not started again by its own results.
                Annotation.author_processor.is_distinct_from(processor.entry_id),
            )
        )
    query = query.where(
        ~exists().where(
            Job.processor_id == processor.id,
            Job.trigger == JobTrigger.ON_UPLOAD,
            Job.trigger_target_id == model.id,
        )
    )
    if since is not None:
        arrived = (
            select(holder)
            .select_from(Series)
            .join(Study, Study.id == Series.study_id)
            .where(
                Series.project_id == access.project.id,
                Series.deleted_at.is_(None),
                Series.pending.is_(False),
                arrived_since(since),
            )
            .correlate(None)
        )
        query = query.where(model.id.in_(arrived))
    if after is not None:
        query = query.where(model.id > after)
    rows = await db.scalars(query.order_by(model.id).limit(limit))
    return [JobTarget(kind=level, id=row.id) for row in rows]


def arrived_since(moment: datetime) -> ColumnElement[bool]:
    """Series that arrived since ``moment``: uploaded since, or, for a derived series, written by
    a job started since (one started before still reads what was there before)."""
    return and_(
        Series.created_at >= moment,
        Series.job_id.is_(None) | exists().where(Job.id == Series.job_id, Job.created_at >= moment),
    )


def within_column(level: str) -> Any:
    """The annotation column naming the target at ``level`` an annotation lies in."""
    return {
        TargetKind.PATIENT: Annotation.patient_id,
        TargetKind.STUDY: Annotation.study_id,
        TargetKind.SERIES: Annotation.series_id,
    }[TargetKind(level)]


def statuses(requirement: dict[str, Any]) -> list[AnnotationStatus]:
    """The current statuses a descriptor's required annotation counts (spec §10): `accepted`
    (the default) is `submitted` since annotations are corrected rather than reviewed, and
    `rejected` matches nothing any more."""
    named = {
        "submitted" if name == "accepted" else name
        for name in requirement.get("status", ["accepted"])
    }
    return [status for status in AnnotationStatus if status.value in named]


def matches(requirement: dict[str, Any], task: str | None) -> list[Any]:
    """Conditions on a live annotation that meets ``requirement`` (its type and statuses),
    of ``task`` when the input is bound to one."""
    conditions: list[Any] = [
        Annotation.type == requirement["type"],
        Annotation.status.in_(statuses(requirement)),
        Annotation.deleted_at.is_(None),
        # A reader's second reading of a repeat item is for agreement statistics only.
        Annotation.reading == FIRST_READING,
    ]
    if task is not None:
        conditions.append(Annotation.task_id == task)
    return conditions


async def _annotations(
    db: AsyncSession,
    access: ProjectAccess,
    required: list[dict[str, Any]],
    bound: list[str | None],
    level: str,
    target_ids: list[uuid.UUID],
) -> list[InputRef]:
    """The annotations the descriptor asks for, their revisions' derived assets, and a check
    that every target has each kind that is not optional."""
    if not required:
        return []
    within = within_column(level)
    chosen: dict[uuid.UUID, Annotation] = {}
    for index, (requirement, task) in enumerate(zip(required, bound, strict=True)):
        counted = statuses(requirement)
        rows = list(
            await db.scalars(
                scoped(Annotation, access).where(
                    within.in_(target_ids), *matches(requirement, task)
                )
            )
        )
        covered = {getattr(row, f"{level}_id") for row in rows}
        lacking = [i for i, target_id in enumerate(target_ids) if target_id not in covered]
        if lacking and not requirement.get("optional"):
            of_task = f" of task {task!r}" if task is not None else ""
            raise _unknown(
                lacking,
                "missing-annotation",
                f"The processor needs a {requirement['type']} annotation{of_task} "
                f"({', '.join(counted) or 'no current status'}) on each target"
                f" (descriptor requirement {index}).",
            )
        chosen.update((row.id, row) for row in rows)
    if not chosen:
        return []
    keys = [(row.id, row.revision) for row in chosen.values()]
    revisions = list(
        await db.scalars(
            select(AnnotationRevision)
            .where(tuple_(AnnotationRevision.annotation_id, AnnotationRevision.revision).in_(keys))
            .order_by(AnnotationRevision.annotation_id)
        )
    )
    found = [
        InputRef(InputKind.ANNOTATION, revision.annotation_id, revision.epoch, revision.revision)
        for revision in revisions
    ]
    referenced = {asset_id for revision in revisions for asset_id in revision.assets}
    if referenced:
        assets = await db.scalars(
            scoped(Asset, access)
            .where(
                Asset.id.in_(referenced),
                Asset.state == AssetState.COMPLETE,
                Asset.deleted_at.is_(None),
            )
            .order_by(Asset.id)
        )
        found += [InputRef(InputKind.ASSET, row.id, row.epoch) for row in assets]
    return found
