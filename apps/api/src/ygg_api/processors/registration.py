"""Registering processors, their tokens and keys: the member half of `specs/processor/api-v1.md`.

An admin's client signs a `processor` record (specs/ygg1 §13.3) committing to the registration
ID it chose, the manifest entry, the SHA-256 of the descriptor's exact bytes, the processor's
two public keys and its access mode. The server appends it to the log, checks it against the
request and the current manifest, and returns a bearer token once. The request carries the
descriptor as parsed JSON and its exact bytes: the server checks them against the
record's hash and the parsed descriptor and serves them, so members' clients can check what they
display against the signed record. The processor checks its own descriptor file the same way.

A processor with full-project access is a recipient of epoch keys like a member. Its admin's
client wraps the current epoch key to it (``POST …/processors/{id}/wrap``) right after
registering, and every later rotation must wrap to it until a signed `removal` takes it out of
the log, in the same request as the rotation that removal requires.

Revoking the token (``DELETE …/token``) stops the processor at once, without a signature, and
cancels its open jobs; the signed removal is what takes it out of the log.
"""

import hashlib
import json
import secrets
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Query, Response
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, contracts
from ygg_api.annotations import tasks
from ygg_api.auth.models import User
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.exports.models import FINAL as EXPORT_FINAL
from ygg_api.exports.models import Export, ExportStatus
from ygg_api.processors import inputs, pipeline
from ygg_api.processors.models import (
    FINAL,
    CatalogEntry,
    Job,
    JobStatus,
    Processor,
    ProcessorAccess,
    ProcessorKind,
    ProcessorStatus,
)
from ygg_api.processors.schema import Epoch, JobTarget, LocalId, ProcessorOut, utc
from ygg_api.projects import epochs, log, policy
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.projects.models import KeyWrap, Project
from ygg_api.schema import ApiModel, Base64Bytes, byte_length
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import Record

DESCRIPTOR = "urn:ygg:schema:processor:descriptor:1"
TOKEN_PREFIX = "yggp_"  # noqa: S105 (not a secret: makes leaked tokens easy to recognize)
MAX_ERRORS = 100

PublicKey = Annotated[Base64Bytes, byte_length(32, 32)]
MAX_DESCRIPTOR_BYTES = 65536
DescriptorBytes = Annotated[Base64Bytes, byte_length(1, MAX_DESCRIPTOR_BYTES)]


def new_token() -> str:
    """An opaque bearer token: 48 URL-safe characters, 256 random bits."""
    return TOKEN_PREFIX + secrets.token_urlsafe(32)


def token_hash(token: str) -> bytes:
    return hashlib.sha256(token.encode()).digest()


class ProcessorPublicKeys(ApiModel):
    x25519: PublicKey
    ed25519: PublicKey


class RegistrationRequest(ApiModel):
    """`urn:ygg:schema:processor:api:registration-request:1`."""

    processor: LocalId
    """The processor entry of the manifest."""
    descriptor: dict[str, Any]
    """The processor descriptor (`urn:ygg:schema:processor:descriptor:1`)."""
    descriptor_bytes: DescriptorBytes | None = None
    """The descriptor file's exact bytes: their SHA-256 is the record's, and they parse to
    `descriptor`. Members hash them before showing the descriptor."""
    public_keys: ProcessorPublicKeys
    access: ProcessorAccess
    signed: log.SignedRecord
    """The admin-signed `processor` record."""


class RegistrationResponse(ApiModel):
    processor: ProcessorOut
    token: str
    """Shown only here; the server keeps its hash."""


class TokenResponse(ApiModel):
    token: str
    """The new token; the previous one stopped working."""


class ProcessorWrap(ApiModel):
    epoch: Epoch
    """The current epoch."""
    key: epochs.SealedKey
    """Its private key sealed to the processor's X25519 key (purpose `epoch-key`)."""


class ProjectProcessor(ProcessorOut):
    """A processor as members list it: the contract's fields and what the UI needs."""

    descriptor_document: dict[str, Any]
    """The registered descriptor."""
    descriptor_bytes: Base64Bytes | None
    """The descriptor file's exact bytes, when the registration carried them: members check
    their SHA-256 against the signed record before showing the descriptor."""
    holds_key: bool
    """For full-project access, whether it holds the current epoch's key; always false for
    per-job access."""
    revoked_at: datetime | None
    last_seen_at: datetime | None
    """When the processor last reached the server (its token or a signed claim), to the minute;
    null if it never did. Nothing picks up its jobs when this is old."""


async def project_processor(db: AsyncSession, row: Processor, project: Project) -> ProjectProcessor:
    holds = False
    if row.access is ProcessorAccess.FULL_PROJECT and project.epoch:
        holds = await db.get(KeyWrap, (project.id, row.id, project.epoch)) is not None
    return ProjectProcessor(
        **ProcessorOut.fields_of(row),
        descriptor_document=row.descriptor,
        descriptor_bytes=row.descriptor_bytes,
        holds_key=holds,
        revoked_at=row.revoked_at,
        last_seen_at=None if row.last_seen_at is None else utc(row.last_seen_at),
    )


def descriptor_problems(
    descriptor: dict[str, Any], schema: str = DESCRIPTOR, at: str = "/body/descriptor"
) -> list[InvalidParam]:
    found = contracts.validator(schema).iter_errors(descriptor)
    problems = [
        InvalidParam(
            pointer=at + "".join(f"/{part}" for part in error.absolute_path),
            detail=error.message,
            code=str(error.validator),
        )
        for error in found
    ]
    if not problems and schema == DESCRIPTOR:
        # Input IDs (contracts 1.34.0) are unique within the descriptor: a manifest binds each.
        seen: set[str] = set()
        required = descriptor["inputs"].get("annotations", [])
        for index, requirement in enumerate(required):
            input_id = requirement.get("id")
            if input_id is None:
                continue
            if input_id in seen:
                problems.append(
                    InvalidParam(
                        pointer=f"{at}/inputs/annotations/{index}/id",
                        detail=f"Input ID {input_id!r} is used twice.",
                        code="duplicate-id",
                    )
                )
            seen.add(input_id)
    return problems[:MAX_ERRORS]


def _check_entry(document: Any, entry: dict[str, Any] | None, body: RegistrationRequest) -> None:
    """The pipeline (or, before the project's first pipeline version, the manifest) has the
    processor's step, and it passes ``check_step`` against the request's descriptor."""
    if entry is None:
        raise ProblemError(422, "not-in-pipeline", f"The pipeline has no step {body.processor!r}.")
    check_step(entry, document, body.descriptor, body.access)


async def _check_offered(db: AsyncSession, project: Project, body: RegistrationRequest) -> None:
    """Project admins add processors the installation offers (owner decision of 29 November
    2026): the registration names the exact descriptor bytes and keys of a catalog entry offered
    to every project or to this one. Connecting any other processor is a superadmin's."""
    offered = body.descriptor_bytes is not None and await db.scalar(
        select(CatalogEntry.id).where(
            CatalogEntry.withdrawn_at.is_(None),
            CatalogEntry.descriptor_sha256 == hashlib.sha256(body.descriptor_bytes).digest(),
            CatalogEntry.x25519_public == body.public_keys.x25519,
            CatalogEntry.ed25519_public == body.public_keys.ed25519,
            (CatalogEntry.project_id.is_(None)) | (CatalogEntry.project_id == project.id),
        )
    )
    if not offered:
        raise ProblemError(
            403,
            "not-offered",
            "Only processors the installation offers can be added; ask a superadmin to connect "
            "this one.",
        )


def _mapping_problem(where: str, detail: str) -> ProblemError:
    return ProblemError(422, "invalid-label-mapping", f"{where}: {detail}")


def check_step(entry: dict[str, Any], document: Any, descriptor: Any, access: str) -> None:
    """A step (or manifest entry) enables a processor with the same access as the request and
    the descriptor, a trigger the descriptor supports, and bindings from the descriptor's
    annotation outputs to tasks of the manifest of the same type that have every label the
    output writes, once mapped (contracts 1.63.0), and from its series outputs (contracts 1.28.0)
    to modality entries of the plugin they produce, which accept the formats both list; its input
    bindings (contracts 1.34.0) bind the descriptor's input IDs, each once, to tasks of their
    types, mapping only labels those tasks define onto labels the input reads."""
    if not entry["access"] == access == descriptor["access"]:
        raise ProblemError(
            422,
            "access-mismatch",
            "The request, the pipeline step and the descriptor must name the same access.",
        )
    if entry["trigger"] not in descriptor["triggers"]:
        raise ProblemError(
            422, "unsupported-trigger", f"The processor does not support {entry['trigger']!r}."
        )
    outputs = {output["id"]: output for output in descriptor["outputs"]}
    types = {task["id"]: task["type"] for task in document.get("tasks", [])}
    # Boxes that suggest covering a part of a picture go to no task of the manifest.
    written_to = {**types, tasks.COVERS_TASK: tasks.COVERS_TYPE}
    labels = {
        task["id"]: {label.get("id") for label in task.get("config", {}).get("labels", [])}
        for task in document.get("tasks", [])
    }
    modalities = {m["id"]: m for m in document.get("modalities", [])}
    for binding in entry.get("outputs", []):
        output = outputs.get(binding["output"])
        if "modality" in binding:
            modality = modalities.get(binding["modality"])
            formats = set(output.get("formats", [])) if output is not None else set()
            accepted = set(modality.get("formats", [])) if modality is not None else set()
            if (
                output is None
                or output.get("kind") != "series"
                or modality is None
                or modality["plugin"] != output["modality"]
                or (formats and accepted and not formats <= accepted)
            ):
                raise ProblemError(
                    422,
                    "invalid-binding",
                    f"The pipeline binds output {binding['output']!r} to modality entry "
                    f"{binding['modality']!r}: the descriptor must define it as a series "
                    "output of that entry's plugin, in formats the entry accepts.",
                )
            continue
        if (
            output is None
            or output.get("kind", "annotation") != "annotation"
            or written_to.get(binding["task"]) != output["type"]
        ):
            raise ProblemError(
                422,
                "invalid-binding",
                f"The pipeline binds output {binding['output']!r} to task {binding['task']!r}: "
                "the descriptor must define that output with the task's type.",
            )
        written = output.get("labels", [])
        mapping: dict[str, str | None] = binding.get("labels", {})
        if unknown := sorted(set(mapping) - set(written)):
            raise _mapping_problem(
                f"Output {binding['output']!r}",
                f"the processor writes no label {', '.join(unknown)}.",
            )
        if binding["task"] == tasks.COVERS_TASK:
            continue  # A cover's label has no meaning (covers-v1 §2).
        # The task has every label the output writes, once mapped: the processor's results
        # name them, and a task without them refuses each result after the work is done.
        lacking = sorted(
            {
                target
                for label in written
                if (target := mapping.get(label, label)) is not None
                and target not in labels[binding["task"]]
            }
        )
        if lacking:
            raise ProblemError(
                422,
                "missing-labels",
                f"Output {binding['output']!r} writes labels that task {binding['task']!r} "
                f"lacks: {', '.join(lacking)}. Map them to the task's labels, add them to the "
                "task, or bind the output to a task that has them.",
            )
    # Input bindings (contracts 1.34.0): each names an input ID of the descriptor, once, and a
    # task of that input's type.
    required = {r["id"]: r for r in descriptor["inputs"].get("annotations", []) if "id" in r}
    bound: set[str] = set()
    for binding in entry.get("inputs", []):
        requirement = required.get(binding["input"])
        if (
            requirement is None
            or binding["input"] in bound
            or types.get(binding["task"]) != requirement["type"]
        ):
            raise ProblemError(
                422,
                "invalid-binding",
                f"The pipeline binds input {binding['input']!r} to task {binding['task']!r}: "
                "the descriptor must define that input with the task's type, and the step "
                "bind it once.",
            )
        bound.add(binding["input"])
        mapping_in: dict[str, str] = binding.get("labels", {})
        if unknown := sorted(set(mapping_in) - labels[binding["task"]]):
            raise _mapping_problem(
                f"Input {binding['input']!r}",
                f"task {binding['task']!r} has no label {', '.join(unknown)}.",
            )
        read = requirement.get("labels")
        if read is not None and (unread := sorted(set(mapping_in.values()) - set(read))):
            raise _mapping_problem(
                f"Input {binding['input']!r}", f"the processor reads no label {', '.join(unread)}."
            )


def check_descriptor_bytes(record: Record, descriptor_bytes: bytes, descriptor: Any) -> None:
    """The record states the bytes' SHA-256, and they parse to ``descriptor``."""
    if hashlib.sha256(descriptor_bytes).digest() != record.bytes_field("descriptorSha256"):
        raise ProblemError(
            422,
            "record-rejected",
            "The record must state the SHA-256 of the descriptor bytes.",
        )
    try:
        parsed = json.loads(descriptor_bytes)
    except ValueError:
        parsed = None
    if parsed != descriptor:
        raise ProblemError(
            422,
            "descriptor-invalid",
            "The descriptor bytes must parse to the descriptor.",
            errors=[
                InvalidParam(
                    pointer="/body/descriptorBytes",
                    detail="The bytes parse to another descriptor.",
                    code="descriptor-mismatch",
                )
            ],
        )


async def check_id_free(db: AsyncSession, registration_id: uuid.UUID) -> None:
    """A registration ID must be new, never a user's nor a project's (the server's in its log):
    wraps share one recipient namespace."""
    for model in (Processor, User, Project):
        if await db.get(model, registration_id) is not None:
            raise ProblemError(409, "id-taken", "Choose another registration ID.")


def _check_record(record: Record, body: RegistrationRequest) -> uuid.UUID:
    if (
        record.str_field("entryId") != body.processor
        or record.bytes_field("x25519") != body.public_keys.x25519
        or record.bytes_field("ed25519") != body.public_keys.ed25519
        or record.str_field("access") != body.access
    ):
        raise ProblemError(
            422,
            "record-rejected",
            "The record must name the request's entry, public keys and access.",
        )
    if body.descriptor_bytes is not None:
        check_descriptor_bytes(record, body.descriptor_bytes, body.descriptor)
    # Record decoding already refuses IDs that are not UUIDv7.
    return uuid.UUID(record.str_field("processorId"))


async def find(
    db: AsyncSession,
    project: Project,
    processor_id: uuid.UUID,
    kind: ProcessorKind = ProcessorKind.PROCESSOR,
) -> Processor:
    """The project's processor (or export worker) with this ID; 404 for any other kind."""
    row = await db.scalar(
        select(Processor).where(
            Processor.id == processor_id,
            Processor.project_id == project.id,
            Processor.kind == kind,
        )
    )
    if row is None:
        raise ProblemError(404, "not-found", "No such processor.")
    return row


async def count_active(db: AsyncSession, project: Project, kind: ProcessorKind) -> int:
    """Active registrations of one kind: processors and export workers are counted apart."""
    found = await db.scalar(
        select(func.count())
        .select_from(Processor)
        .where(
            Processor.project_id == project.id,
            Processor.status == ProcessorStatus.ACTIVE,
            Processor.kind == kind,
        )
    )
    return found or 0


async def revoke(db: AsyncSession, processor: Processor, actor_id: uuid.UUID) -> None:
    """Stop a processor at once: no token, `revoked`, and its open jobs (an export worker's open
    exports) cancelled, each with its own `job.cancel` (`export.cancel`) event by ``actor_id``
    (review finding L22). The caller commits."""
    if processor.status is ProcessorStatus.ACTIVE:
        processor.status = ProcessorStatus.REVOKED
        processor.token_hash = None
        processor.revoked_at = datetime.now(UTC)
    cancelled = await db.execute(
        update(Job)
        .where(Job.processor_id == processor.id, Job.status.not_in(FINAL))
        .values(status=JobStatus.CANCELLED)
        .returning(Job.id, Job.site_id)
    )
    for job_id, site_id in sorted(cancelled.all()):
        await audit.append(
            db,
            audit.AuditAction.JOB_CANCEL,
            actor_id=actor_id,
            object_id=job_id,
            project_id=processor.project_id,
            site_id=site_id,
        )
    exports = await db.execute(
        update(Export)
        .where(Export.worker_id == processor.id, Export.status.not_in(EXPORT_FINAL))
        .values(status=ExportStatus.CANCELLED)
        .returning(Export.id)
    )
    for (export_id,) in sorted(exports.all()):
        await audit.append(
            db,
            audit.AuditAction.EXPORT_CANCEL,
            actor_id=actor_id,
            object_id=export_id,
            project_id=processor.project_id,
        )


async def remove(
    db: AsyncSession,
    settings: Settings,
    project: Project,
    signed: log.SignedRecord,
    record: Record,
    rotation: epochs.Rotation | None,
    processor: Processor,
    signer: User,
) -> ProjectProcessor:
    """A signed `removal` of a processor (``POST …/removals``): it leaves the log, its token
    and jobs stop, and, for full-project access, the epoch rotates in the same request so it
    holds no current key. The caller holds the project row lock."""
    await log.append(db, project, signed, record)
    full = processor.access is ProcessorAccess.FULL_PROJECT
    if full and rotation is None:
        raise ProblemError(
            422,
            "rotation-required",
            "Removing a processor with full-project access rotates the epoch in the same request.",
        )
    if rotation is not None:
        await epochs.rotate(db, settings, project, rotation, signer)
    await revoke(db, processor, signer.id)
    await db.execute(
        delete(KeyWrap).where(
            KeyWrap.project_id == project.id, KeyWrap.recipient_id == processor.id
        )
    )
    await audit.append(
        db,
        audit.AuditAction.PROCESSOR_REMOVE,
        actor_id=signer.id,
        object_id=processor.id,
        project_id=project.id,
    )
    await db.commit()
    await db.refresh(processor)
    return await project_processor(db, processor, project)


router = APIRouter(prefix="/projects/{project_id}/processors", tags=["processors"])


@router.post("", status_code=201)
async def register(
    body: RegistrationRequest,
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE, lock=True)],
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
) -> RegistrationResponse:
    """Register a processor with its admin-signed `processor` record; the token is shown once.

    The current manifest must enable the processor's entry with the same access. A processor
    with full-project access then needs the current epoch key (``POST …/{id}/wrap``), which in
    an open project the server gives it here.
    """
    project = access.project
    record = log.decode(body.signed, project, auth.user)
    if record.type != "processor":
        raise ProblemError(422, "record-rejected", "Expected a processor record.")
    # The head first: a stale client learns to re-read before anything else. Every refusal
    # below rolls the append back with the transaction.
    state = await log.append(db, project, body.signed, record)
    processor_id = _check_record(record, body)
    if problems := descriptor_problems(body.descriptor):
        raise ProblemError(
            422, "descriptor-invalid", "The descriptor does not pass validation.", errors=problems
        )
    if project.manifest_version is None:
        raise ProblemError(409, "no-manifest", "Publish a manifest that enables it first.")
    document = await tasks.manifest(db, project.id, project.manifest_version)
    _check_entry(document, await pipeline.step(db, project, body.processor), body)
    if not auth.user.is_superadmin:
        await _check_offered(db, project, body)
    if await count_active(db, project, ProcessorKind.PROCESSOR) >= project.quota_processors:
        raise ProblemError(
            409,
            "processor-quota",
            f"The project allows {project.quota_processors} active processors.",
        )
    await check_id_free(db, processor_id)

    token = new_token()
    row = Processor(
        id=processor_id,
        project_id=project.id,
        entry_id=body.processor,
        descriptor=body.descriptor,
        descriptor_bytes=body.descriptor_bytes,
        descriptor_sha256=record.bytes_field("descriptorSha256"),
        x25519_public=body.public_keys.x25519,
        ed25519_public=body.public_keys.ed25519,
        access=body.access,
        status=ProcessorStatus.ACTIVE,
        token_hash=token_hash(token),
        log_seq=record.seq,
        created_by=auth.user.id,
    )
    db.add(row)
    await db.flush()
    await audit.append(
        db,
        audit.AuditAction.PROCESSOR_REGISTER,
        actor_id=auth.user.id,
        object_id=processor_id,
        project_id=project.id,
    )
    await policy.policy_of(state).share_with_processors(db, settings, project, state)
    await db.commit()
    await db.refresh(row)
    return RegistrationResponse(processor=ProcessorOut.of(row), token=token)


@router.get("")
async def list_processors(
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ)], db: Session
) -> list[ProjectProcessor]:
    """The project's processors, oldest first, revoked ones included."""
    rows = await db.scalars(
        select(Processor)
        .where(
            Processor.project_id == access.project.id,
            Processor.kind == ProcessorKind.PROCESSOR,
        )
        .order_by(Processor.id)
    )
    return [await project_processor(db, row, access.project) for row in rows]


@router.get("/{processor_id}")
async def get_processor(
    processor_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ)],
    db: Session,
) -> ProjectProcessor:
    row = await find(db, access.project, processor_id)
    return await project_processor(db, row, access.project)


class ReadyTargets(ApiModel):
    items: list[JobTarget]
    next: uuid.UUID | None
    """`after` for the next page; null on the last."""


@router.get("/{processor_id}/ready")
async def ready_targets(
    processor_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.JOBS_RUN)],
    db: Session,
    after: Annotated[
        uuid.UUID | None, Query(description="`next` of the previous page, to continue from it.")
    ] = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 100,
) -> ReadyTargets:
    """Targets an automatic processor that reads annotations can now run on (stacked
    processors, architecture §12): each has the inputs the descriptor requires, of the tasks the
    manifest entry binds, and no on-upload job of the processor yet. Members' clients start
    them, as they start on-upload jobs; the server keeps one per processor and target."""
    row = await find(db, access.project, processor_id)
    if row.kind is not ProcessorKind.PROCESSOR or row.status is not ProcessorStatus.ACTIVE:
        return ReadyTargets(items=[], next=None)
    entry = await pipeline.step(db, access.project, row.entry_id)
    if entry is None or entry["trigger"] != "on-upload":
        return ReadyTargets(items=[], next=None)
    found = await inputs.ready_targets(db, access, row, entry, after, limit + 1)
    more = len(found) > limit
    items = found[:limit]
    return ReadyTargets(items=items, next=items[-1].id if more else None)


@router.post("/{processor_id}/wrap")
async def wrap_key(
    processor_id: uuid.UUID,
    body: ProcessorWrap,
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> ProjectProcessor:
    """Share the current epoch key with a processor that has full-project access."""
    project = access.project
    row = await find(db, project, processor_id)
    if row.status is not ProcessorStatus.ACTIVE:
        raise ProblemError(409, "processor-revoked", "The processor was revoked.")
    if row.access is not ProcessorAccess.FULL_PROJECT:
        raise ProblemError(
            409, "not-full-project", "Only processors with full-project access hold epoch keys."
        )
    if project.epoch == 0:
        raise ProblemError(409, "project-not-keyed", "Create the project's first epoch first.")
    epochs.check_current(project, body.epoch)
    await db.merge(
        KeyWrap(project_id=project.id, recipient_id=row.id, epoch=body.epoch, key=body.key)
    )
    await audit.append(
        db,
        audit.AuditAction.PROCESSOR_WRAP,
        actor_id=auth.user.id,
        object_id=row.id,
        project_id=project.id,
    )
    await db.commit()
    return await project_processor(db, row, project)


@router.post("/{processor_id}/token")
async def rotate_token(
    processor_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> TokenResponse:
    """Replace the processor's token; the previous one stops working at once. A superadmin's
    (owner decision of 29 November 2026): tokens are the operators' business."""
    if not auth.user.is_superadmin:
        raise ProblemError(403, "superadmin-required", "Only superadmins handle processor tokens.")
    row = await find(db, access.project, processor_id)
    if row.status is not ProcessorStatus.ACTIVE:
        raise ProblemError(409, "processor-revoked", "The processor was revoked.")
    token = new_token()
    row.token_hash = token_hash(token)
    await audit.append(
        db,
        audit.AuditAction.PROCESSOR_TOKEN,
        actor_id=auth.user.id,
        object_id=row.id,
        project_id=access.project.id,
    )
    await db.commit()
    return TokenResponse(token=token)


@router.delete("/{processor_id}/token", status_code=204)
async def revoke_token(
    processor_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> Response:
    """Revoke the processor: its token stops working at once and its open jobs are cancelled.

    It stays in the signed log until an admin signs its removal, which a processor with
    full-project access needs together with an epoch rotation.
    """
    row = await find(db, access.project, processor_id)
    if row.status is ProcessorStatus.ACTIVE:
        await revoke(db, row, auth.user.id)
        await audit.append(
            db,
            audit.AuditAction.PROCESSOR_REVOKE,
            actor_id=auth.user.id,
            object_id=row.id,
            project_id=access.project.id,
        )
        await db.commit()
    return Response(status_code=204)
