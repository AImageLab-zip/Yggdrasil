"""Pipelines: a project's processors, apart from its manifest (specs/pipeline/v1, YGG1 1.14,
contracts 1.63.0; owner decision of 29 November 2026).

The manifest says what the data means: modalities, tasks, labels. Which processors run, when, on
what and how their labels map onto the tasks is the pipeline's, a document of its own that admins
sign version by version with a `pipeline` log record, exactly as they sign the manifest. Changing
it never touches the manifest, so annotators see no new version. The signature keeps what it
always kept: a server cannot attach a processor, change what a step reads or writes, or widen its
access without an admin's browser (spec §10).

A project whose log has no `pipeline` record yet keeps its manifest's `processors` entries,
which play the pipeline's role (``steps``); the first pipeline version an admin's client signs
takes them over with the same IDs, so registrations stay valid, and the manifest stops carrying
them.

A publication carries the pipeline's exact JSON text and the admin's `pipeline` record, whose
hash covers the text's UTF-8 bytes. The server checks, in order:

1. the text is JSON without duplicate members or non-finite numbers;
2. the record continues the log and passes its rules (409 when the head moved);
3. the JSON Schema;
4. the rules beyond it (specs/README.md): unique step IDs, the version increment, bindings to
   tasks and modality entries the current manifest has, label mappings onto labels those tasks
   define, every active registration's step present and each such step still valid for the
   registered descriptor (``registration.check_step``);
5. the record names this version and the SHA-256 of these bytes.

Any refusal rolls back the whole transaction, the log append included.
"""

import hashlib
import json
import uuid
from collections import OrderedDict
from collections.abc import Iterator
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, contracts
from ygg_api.annotations import tasks
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.processors.models import Processor, ProcessorKind, ProcessorStatus
from ygg_api.projects import log
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.projects.models import LogRecord, PipelineVersion, Project
from ygg_api.schema import ApiModel

PIPELINE = "urn:ygg:schema:pipeline:1"
MAX_PIPELINE_CHARS = 200_000
MAX_ERRORS = 100
ROOT = "/pipeline"

type Json = Any

_cache: OrderedDict[tuple[uuid.UUID, int], Json] = OrderedDict()
_CACHE_SIZE = 256


# --- Reading ------------------------------------------------------------------------------------


async def document(db: AsyncSession, project_id: uuid.UUID, version: int) -> Json | None:
    """The parsed pipeline ``version`` of a project, or None if it was never published.

    Callers must not change the document: it is shared.
    """
    key = (project_id, version)
    if (found := _cache.get(key)) is not None:
        _cache.move_to_end(key)
        return found
    row = await db.get(PipelineVersion, (project_id, version))
    if row is None:
        return None
    parsed = json.loads(row.document)
    _cache[key] = parsed
    if len(_cache) > _CACHE_SIZE:
        _cache.popitem(last=False)
    return parsed


async def text(db: AsyncSession, project_id: uuid.UUID, version: int) -> str | None:
    """The exact JSON text of pipeline ``version`` as published, or None."""
    row = await db.get(PipelineVersion, (project_id, version))
    return None if row is None else row.document.decode("utf-8")


async def steps(db: AsyncSession, project: Project) -> list[Json]:
    """The project's processor steps: its current pipeline's, or, before its first pipeline
    version, its current manifest's `processors` entries."""
    if project.pipeline_version:
        found = await document(db, project.id, project.pipeline_version)
        return list((found or {}).get("steps", []))
    manifest = await tasks.manifest(db, project.id, project.manifest_version or 0)
    return list((manifest or {}).get("processors", []))


async def step(db: AsyncSession, project: Project, entry_id: str) -> Json | None:
    """The step (or, before the first pipeline version, the manifest entry) with this ID."""
    for found in await steps(db, project):
        if found["id"] == entry_id:
            return found
    return None


# --- Checking -----------------------------------------------------------------------------------


def _pointer(path: list[str | int]) -> str:
    return "".join("/" + str(part).replace("~", "~0").replace("/", "~1") for part in path)


def _problem(path: list[str | int], detail: str, code: str) -> InvalidParam:
    return InvalidParam(pointer=ROOT + _pointer(path), detail=detail, code=code)


def _invalid(errors: list[InvalidParam]) -> ProblemError:
    return ProblemError(
        422,
        "pipeline-invalid",
        "The pipeline does not pass validation.",
        errors=errors[:MAX_ERRORS],
    )


def _no_duplicates(pairs: list[tuple[str, Json]]) -> dict[str, Json]:
    keys = [key for key, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ValueError("duplicate member")
    return dict(pairs)


def _no_constant(name: str) -> Json:
    raise ValueError(f"{name} is not JSON")


def parse(source: str) -> tuple[bytes, Json]:
    """The UTF-8 bytes of ``source`` and the JSON value they hold, or a 422 problem."""
    try:
        data = source.encode("utf-8")
        parsed = json.loads(source, object_pairs_hook=_no_duplicates, parse_constant=_no_constant)
    except ValueError as error:  # Includes JSONDecodeError and UnicodeEncodeError.
        raise _invalid([_problem([], f"Not a valid JSON document: {error}", "json")]) from None
    return data, parsed


def schema_problems(pipeline: Json) -> list[InvalidParam]:
    found = contracts.validator(PIPELINE).iter_errors(pipeline)
    return [
        InvalidParam(
            pointer=ROOT + _pointer(list(error.absolute_path)),
            detail=error.message,
            code=str(error.validator),
            schema_path=_pointer(list(error.absolute_schema_path)),
        )
        for error in sorted(found, key=lambda e: [str(p) for p in e.absolute_path])
    ]


def rule_problems(pipeline: Json, manifest: Json, latest_version: int) -> list[InvalidParam]:
    """The rules beyond JSON Schema that need no descriptor (specs/README.md, pipeline v1)."""
    return list(_rules(pipeline, manifest, latest_version))


def _rules(pipeline: Json, manifest: Json, latest_version: int) -> Iterator[InvalidParam]:
    if pipeline["pipelineVersion"] != latest_version + 1:
        yield _problem(["pipelineVersion"], f"Expected version {latest_version + 1}.", "version")
    tasks_by_id = {task["id"]: task for task in manifest.get("tasks", [])}
    labels = {
        task_id: {label.get("id") for label in task.get("config", {}).get("labels", [])}
        for task_id, task in tasks_by_id.items()
    }
    modalities = {m["id"] for m in manifest.get("modalities", [])}
    seen: set[str] = set()
    for index, entry in enumerate(pipeline["steps"]):
        if entry["id"] in seen:
            yield _problem(["steps", index, "id"], f"Duplicate step ID {entry['id']!r}.", "unique")
        seen.add(entry["id"])
        for o_index, binding in enumerate(entry.get("outputs", [])):
            path: list[str | int] = ["steps", index, "outputs", o_index]
            if "modality" in binding:
                if binding["modality"] not in modalities:
                    yield _problem(
                        [*path, "modality"],
                        f"The manifest has no modality entry {binding['modality']!r}.",
                        "reference",
                    )
                continue
            if binding["task"] == tasks.COVERS_TASK:
                continue
            if binding["task"] not in tasks_by_id:
                yield _problem(
                    [*path, "task"], f"The manifest has no task {binding['task']!r}.", "reference"
                )
                continue
            for label, target in binding.get("labels", {}).items():
                if target is not None and target not in labels[binding["task"]]:
                    yield _problem(
                        [*path, "labels", label],
                        f"Task {binding['task']!r} has no label {target!r}.",
                        "reference",
                    )
        for i_index, binding in enumerate(entry.get("inputs", [])):
            path = ["steps", index, "inputs", i_index]
            if binding["task"] not in tasks_by_id:
                yield _problem(
                    [*path, "task"], f"The manifest has no task {binding['task']!r}.", "reference"
                )
                continue
            for label in binding.get("labels", {}):
                if label not in labels[binding["task"]]:
                    yield _problem(
                        [*path, "labels", label],
                        f"Task {binding['task']!r} has no label {label!r}.",
                        "reference",
                    )


async def registration_problems(
    db: AsyncSession, project: Project, pipeline: Json, manifest: Json
) -> list[InvalidParam]:
    """Every active registration keeps its step, valid for its registered descriptor: an admin
    removes a processor (its signed `removal`) before the step it runs."""
    # Imported here: registration imports this module.
    from ygg_api.processors.registration import check_step

    by_id = {entry["id"]: (index, entry) for index, entry in enumerate(pipeline["steps"])}
    rows = await db.scalars(
        select(Processor).where(
            Processor.project_id == project.id,
            Processor.kind == ProcessorKind.PROCESSOR,
            Processor.status == ProcessorStatus.ACTIVE,
        )
    )
    problems: list[InvalidParam] = []
    for row in rows:
        found = by_id.get(row.entry_id)
        if found is None:
            problems.append(
                _problem(
                    ["steps"],
                    f"Processor {row.id} runs step {row.entry_id!r}: remove the processor "
                    "before its step.",
                    "step-in-use",
                )
            )
            continue
        index, entry = found
        try:
            check_step(entry, manifest, row.descriptor, row.access.value)
        except ProblemError as error:
            problems.append(_problem(["steps", index], error.detail or "", error.slug))
    return problems


def manifest_problems(project: Project, steps_: list[Json], manifest: Json) -> list[InvalidParam]:
    """For a manifest being published: once the log has a pipeline record the manifest carries
    no processors, and it keeps every task and modality entry a pipeline step binds."""
    problems: list[InvalidParam] = []
    if project.pipeline_version and "processors" in manifest:
        problems.append(
            InvalidParam(
                pointer="/manifest/processors",
                detail="Processors belong to the project's pipeline now.",
                code="processors-moved",
            )
        )
    if not project.pipeline_version:
        return problems
    task_ids = {task["id"] for task in manifest.get("tasks", [])}
    modality_ids = {m["id"] for m in manifest.get("modalities", [])}
    labels = {
        task["id"]: {label.get("id") for label in task.get("config", {}).get("labels", [])}
        for task in manifest.get("tasks", [])
    }
    for entry in steps_:
        for binding in [*entry.get("outputs", []), *entry.get("inputs", [])]:
            if "output" in binding and binding.get("task") == tasks.COVERS_TASK:
                continue
            if "task" in binding and binding["task"] not in task_ids:
                problems.append(_used(f"task {binding['task']!r}", entry["id"]))
            elif "modality" in binding and binding["modality"] not in modality_ids:
                problems.append(_used(f"modality entry {binding['modality']!r}", entry["id"]))
            elif "task" in binding:
                mapped = binding.get("labels", {})
                named = (
                    set(mapped)
                    if "input" in binding
                    else {target for target in mapped.values() if target is not None}
                )
                if lost := sorted(named - labels[binding["task"]]):
                    problems.append(
                        _used(f"labels {', '.join(lost)} of task {binding['task']!r}", entry["id"])
                    )
    return problems


async def manifest_registration_problems(
    db: AsyncSession, project: Project, steps_: list[Json], manifest: Json
) -> list[InvalidParam]:
    """For a manifest being published once the log has a pipeline record: every active
    registration's step stays valid under it, its outputs' labels, once mapped, among their
    tasks' (contracts 1.63.0). A label an output writes under its own ID is not in the step, so
    ``manifest_problems`` alone would let the manifest drop it and every job of the step fail."""
    if not project.pipeline_version:
        return []
    found = await registration_problems(db, project, {"steps": steps_}, manifest)
    return [
        InvalidParam(
            pointer="/manifest",
            detail=f"{problem.detail} Change the pipeline first.",
            code="used-by-pipeline",
        )
        for problem in found
    ]


def _used(what: str, step_id: str) -> InvalidParam:
    return InvalidParam(
        pointer="/manifest",
        detail=f"Pipeline step {step_id!r} uses {what}: change the pipeline first.",
        code="used-by-pipeline",
    )


# --- Routes -------------------------------------------------------------------------------------


class PublishPipeline(ApiModel):
    pipeline: Annotated[str, Field(min_length=2, max_length=MAX_PIPELINE_CHARS)]
    """The pipeline as exact JSON text. The server stores and serves its UTF-8 bytes, which
    `record` hashes."""
    record: log.SignedRecord
    """The admin's `pipeline` record for this version."""


class PipelineInfo(ApiModel):
    version: int
    sha256: str
    """Lowercase hex SHA-256 of the pipeline's UTF-8 bytes."""
    log_seq: int
    """The `pipeline` record publishing it."""
    signer: uuid.UUID
    created_at: datetime


class Pipeline(PipelineInfo):
    pipeline: str
    """The exact JSON text."""


def _info(row: PipelineVersion, signer: uuid.UUID) -> PipelineInfo:
    return PipelineInfo(
        version=row.version,
        sha256=row.sha256.hex(),
        log_seq=row.log_seq,
        signer=signer,
        created_at=row.created_at,
    )


def _versions(project_id: uuid.UUID) -> Any:
    return (
        select(PipelineVersion, LogRecord.signer_id)
        .join(
            LogRecord,
            (LogRecord.project_id == PipelineVersion.project_id)
            & (LogRecord.seq == PipelineVersion.log_seq),
        )
        .where(PipelineVersion.project_id == project_id)
    )


router = APIRouter(prefix="/projects/{project_id}/pipelines", tags=["processors"])


@router.get("")
async def list_pipelines(
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ)], db: Session
) -> list[PipelineInfo]:
    """Published pipeline versions, oldest first."""
    rows = await db.execute(_versions(access.project.id).order_by(PipelineVersion.version))
    return [_info(row, signer) for row, signer in rows]


@router.get("/{version}")
async def get_pipeline(
    version: int,
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ)],
    db: Session,
) -> Pipeline:
    """One pipeline version with its exact text."""
    found = (
        await db.execute(_versions(access.project.id).where(PipelineVersion.version == version))
    ).one_or_none()
    if found is None:
        raise ProblemError(404, "not-found", "No such pipeline version.")
    row, signer = found
    return Pipeline(**_info(row, signer).model_dump(), pipeline=row.document.decode("utf-8"))


@router.post("", status_code=201)
async def publish_pipeline(
    body: PublishPipeline,
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> PipelineInfo:
    """Publish the next pipeline version with its signed `pipeline` record."""
    project = access.project
    data, pipeline = parse(body.pipeline)
    record = log.decode(body.record, project, auth.user)
    if record.type != "pipeline":
        raise ProblemError(422, "record-rejected", "Expected a pipeline record.")
    # The head first: a stale client learns to re-read before anything else. Every refusal
    # below rolls the append back with the transaction.
    await log.append(db, project, body.record, record)
    if problems := schema_problems(pipeline):
        raise _invalid(problems)
    if project.manifest_version is None:
        raise ProblemError(409, "no-manifest", "Publish the project's manifest first.")
    manifest = await tasks.manifest(db, project.id, project.manifest_version) or {}
    latest = project.pipeline_version or 0
    problems = rule_problems(pipeline, manifest, latest)
    problems += await registration_problems(db, project, pipeline, manifest)
    if problems:
        raise _invalid(problems)
    digest = hashlib.sha256(data).digest()
    if record.int_field("version") != pipeline["pipelineVersion"]:
        raise ProblemError(422, "record-rejected", "The record names another pipeline version.")
    if record.bytes_field("sha256") != digest:
        raise ProblemError(422, "record-rejected", "The record hashes other pipeline bytes.")
    row = PipelineVersion(
        project_id=project.id,
        version=pipeline["pipelineVersion"],
        document=data,
        sha256=digest,
        log_seq=record.seq,
    )
    db.add(row)
    project.pipeline_version = row.version
    await audit.append(
        db,
        audit.AuditAction.PIPELINE_PUBLISH,
        actor_id=auth.user.id,
        object_id=project.id,
        project_id=project.id,
    )
    await db.commit()
    await db.refresh(row)
    return _info(row, auth.user.id)
