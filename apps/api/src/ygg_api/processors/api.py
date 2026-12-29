"""The processor half of `specs/processor/api-v1.md` §4 implemented here: context, log,
claims, heartbeats, completion and failure (logs, uploads and results: ``outputs``).

Processors authenticate with a bearer token scoped to one project and one processor, never with
cookies, so these routes are exempt from the `Origin` check (architecture §7). A token that is
missing, unknown, rotated or revoked answers 401 `invalid-token`; a token of another processor
than the path's answers 403 `forbidden`; another processor's job is 404.

**Leases.** A claim hands out the oldest queued job of the processor (`FOR UPDATE SKIP LOCKED`,
so two claimants never get the same job) with a fresh lease ID, valid ``processor_lease_seconds``.
Every later call names that lease: a call with another lease ID, or after the lease expired, or
once the job was requeued or cancelled, answers 409 `lease-lost` (a heartbeat on a cancelled job
answers its status instead, so the processor learns to stop). ``expiry.expire_leases`` requeues
jobs whose lease expired and expires them at the third time.
"""

import asyncio
import time
import uuid
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, Literal, Protocol

from fastapi import APIRouter, Depends, Query, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import Field
from sqlalchemy import ScalarResult, func, or_, select, tuple_, update
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.annotations import service as annotation_service
from ygg_api.annotations import tasks
from ygg_api.annotations.models import (
    SECOND_READING,
    Annotation,
    AnnotationRevision,
    AnnotationStatus,
    ConsensusRule,
)
from ygg_api.annotations.routes import Archive, Provenance, archive_of, provenance
from ygg_api.annotations.service import MemberSignature
from ygg_api.annotations.service import Target as AnnotationTarget
from ygg_api.auth.sessions import AppSettings
from ygg_api.data.models import Asset, AssetRole, AssetState, KeyMode, Patient, Series, Study
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.exports import instance
from ygg_api.processors import pipeline
from ygg_api.processors.inputs import transcribes
from ygg_api.processors.models import (
    LEASED,
    Deployment,
    InputKind,
    Job,
    JobInput,
    JobOutput,
    JobStatus,
    OutputKind,
    Processor,
    ProcessorAccess,
    ProcessorKind,
    ProcessorStatus,
)
from ygg_api.processors.registration import token_hash
from ygg_api.processors.schema import (
    GrantedPayload,
    JobOut,
    JobTarget,
    ProcessorOut,
    SignedJobError,
    is_none,
    utc,
)
from ygg_api.projects import epochs, escrow, log, policy, server
from ygg_api.projects.log import SignedRecord
from ygg_api.projects.models import KeyEpoch, LogRecord, Project, ProjectStatus
from ygg_api.schema import UUID7, ApiModel, Base64Bytes, SignedStatement
from ygg_api.settings import Settings
from ygg_api.storage import AppStorage, Storage
from yggdrasil_processor.crypto import (
    Ygg1Error,
    decode_job_statement,
    sign_job_statement,
    verify_job_statement,
)

LOG_PAGE = 1000
CLAIM_POLL_SECONDS = 0.5
"""How often a waiting claim looks for a queued job again."""
FORWARD: dict[JobStatus, frozenset[JobStatus]] = {
    JobStatus.CLAIMED: frozenset({JobStatus.CLAIMED, JobStatus.RUNNING, JobStatus.UPLOADING}),
    JobStatus.RUNNING: frozenset({JobStatus.RUNNING, JobStatus.UPLOADING}),
    JobStatus.UPLOADING: frozenset({JobStatus.UPLOADING}),
}
"""The states a heartbeat may move a leased job to."""

bearer = HTTPBearer(
    auto_error=False,
    scheme_name="processorToken",
    description="A processor's token, scoped to one project and one processor.",
)


# --- Authentication ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Caller:
    processor: Processor
    project: Project


def _invalid_token() -> ProblemError:
    return ProblemError(
        401,
        "invalid-token",
        "Missing, unknown, rotated or revoked processor token.",
        headers={"WWW-Authenticate": "Bearer"},
    )


async def _bundled(db: AsyncSession, processor_id: uuid.UUID) -> tuple[Processor, Project]:
    """The instance token of the hosting server's export worker on the routes of one
    of its registrations: a `bundled` export worker whose keys it still announces."""
    row = (
        await db.execute(
            select(Processor, Project)
            .join(Project, Project.id == Processor.project_id)
            .where(Processor.id == processor_id)
        )
    ).one_or_none()
    if row is None:
        raise _invalid_token()
    processor, project = row
    if processor.kind is not ProcessorKind.EXPORT_WORKER or (
        processor.deployment is not Deployment.BUNDLED
    ):
        raise ProblemError(
            403, "forbidden", "The instance token acts for the hosting server's export workers."
        )
    if processor.status is ProcessorStatus.ACTIVE and instance.is_stale(
        processor, await instance.announced(db), project
    ):
        raise instance.stale_problem()
    return processor, project


async def _caller(
    processor_id: uuid.UUID,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    db: Session,
    settings: AppSettings,
) -> Caller:
    return await authenticate(
        db, settings, processor_id, None if credentials is None else credentials.credentials
    )


async def authenticate(
    db: AsyncSession, settings: Settings, processor_id: uuid.UUID, token: str | None
) -> Caller:
    """The processor (or export worker) whose bearer token is ``token``, on the routes of
    ``processor_id``; also for an interactive session's WebSocket."""
    if token is None:
        raise _invalid_token()
    row = (
        await db.execute(
            select(Processor, Project)
            .join(Project, Project.id == Processor.project_id)
            .where(Processor.token_hash == token_hash(token))
        )
    ).one_or_none()
    if row is not None:
        processor, project = row
    elif instance.token_matches(settings, token):
        processor, project = await _bundled(db, processor_id)
    else:
        raise _invalid_token()
    if processor.status is not ProcessorStatus.ACTIVE:
        raise _invalid_token()
    if processor.id != processor_id:
        raise ProblemError(403, "forbidden", "The token belongs to another processor.")
    if project.status is ProjectStatus.SUSPENDED:
        raise ProblemError(409, "project-status", "The project is suspended.")
    await mark_seen(db, processor.id)
    return Caller(processor, project)


SEEN_EVERY = timedelta(minutes=1)
"""How often a processor's requests stamp its `last_seen_at` (one write at most)."""


async def mark_seen(db: AsyncSession, processor_id: uuid.UUID) -> None:
    """Stamps the processor as seen now unless it was within `SEEN_EVERY`, and commits that
    alone: the request may answer an error or (a long-poll claim) take a while. Nothing else is
    pending when a route authenticates its caller."""
    now = datetime.now(UTC)
    stamped = await db.execute(
        update(Processor)
        .where(
            Processor.id == processor_id,
            or_(Processor.last_seen_at.is_(None), Processor.last_seen_at < now - SEEN_EVERY),
        )
        .values(last_seen_at=now)
        .returning(Processor.id)
        .execution_options(synchronize_session=False)
    )
    if stamped.first() is not None:
        await db.commit()


ProcessorCaller = Annotated[Caller, Depends(_caller)]


# --- Bodies -----------------------------------------------------------------------------------


class ManifestVersionDocument(ApiModel):
    version: int
    document: dict[str, Any]
    """The manifest as published."""
    text: str
    """The exact JSON text as published, whose UTF-8 bytes' SHA-256 the signed log's `manifest`
    record carries: processors check it (review finding G2-M6)."""

    @classmethod
    async def load(
        cls, db: AsyncSession, project_id: uuid.UUID, version: int
    ) -> ManifestVersionDocument | None:
        document = await tasks.manifest(db, project_id, version)
        text = await tasks.manifest_text(db, project_id, version)
        if document is None or text is None:
            return None
        return cls(version=version, document=document, text=text)


class PipelineVersionDocument(ApiModel):
    version: int
    text: str
    """The exact JSON text as published, whose UTF-8 bytes' SHA-256 the signed log's `pipeline`
    record carries: processors check it and read their step from it (YGG1 1.14)."""


class EpochInfo(ApiModel):
    epoch: int
    public_key: Base64Bytes
    """The epoch's X25519 public key; seal outputs to it after verifying `signed`."""
    signed: SignedRecord
    """The admin-signed `epoch` record that publishes `publicKey`."""


class ContextOut(ApiModel):
    """`urn:ygg:schema:processor:api:context:1`."""

    processor: ProcessorOut
    manifest: ManifestVersionDocument
    pipeline: Annotated[PipelineVersionDocument | None, Field(exclude_if=is_none)] = None
    """The current pipeline, once the project has one."""
    epoch: EpochInfo
    wrap: Annotated[epochs.EpochWrap | None, Field(exclude_if=is_none)] = None
    """For full-project access: the processor's newest epoch key wrap and the chain."""


class SignedLogEntry(ApiModel):
    seq: int
    type: str
    signed: SignedRecord
    created: datetime


class SignedLogPage(ApiModel):
    """`urn:ygg:schema:processor:api:signed-log:1`."""

    entries: list[SignedLogEntry]
    next: Annotated[int | None, Field(exclude_if=is_none)] = None
    """Pass as `after` for the next page; absent on the last."""


class ClaimRequest(ApiModel):
    wait: Annotated[int, Field(ge=0, le=60)] = 30
    """Seconds to hold the request open when no job is queued."""
    session: bool = False
    """Claim interactive sessions only; otherwise only other jobs."""


class GrantedKey(ApiModel):
    epoch: int
    grant: Base64Bytes
    """The object key sealed to the processor by the triggering client (per-job access)."""


class DerivedKey(ApiModel):
    epoch: int
    mode: Literal["derived"] = "derived"


class SealedKey(ApiModel):
    epoch: int
    mode: Literal["sealed"] = "sealed"
    sealed_key: Base64Bytes
    """The object key sealed to the epoch's public key."""


type KeyAccess = GrantedKey | DerivedKey | SealedKey


class WrittenBy(ApiModel):
    """For an object a processor wrote (since YGG1 1.3): its output signature and what a reader
    needs besides the object to verify it (specs/ygg1 §6.2). A processor trusts a `sealed` input
    only once this verifies against a processor of its replayed log (§2.3)."""

    processor: uuid.UUID
    """The registration ID of the processor that wrote it."""
    signature: Base64Bytes
    statement_hash: Annotated[Base64Bytes | None, Field(exclude_if=is_none)] = None
    """The SHA-256 of the writing job's statement, for a version 2 signature."""
    sealed_key: Annotated[Base64Bytes | None, Field(exclude_if=is_none)] = None
    """When the reader's key is a grant (since contracts 1.27.0): the key the processor sealed
    and signed, which the grant replaces, so the reader can verify the signature (YGG1 §6.3)."""
    meta_signature: Annotated[Base64Bytes | None, Field(exclude_if=is_none)] = None
    """For an asset of a derived series (contracts 1.28.0, YGG1 1.8): the signature over its
    `meta` (type `entity-meta`), besides `signature` over its container header."""


class EntityObject(ApiModel):
    kind: Literal["patient", "study", "series"]
    id: uuid.UUID
    parent: Annotated[uuid.UUID | None, Field(exclude_if=is_none)] = None
    """The patient of a study, the study of a series."""
    site: Annotated[uuid.UUID | None, Field(exclude_if=is_none)] = None
    """The site the row belongs to (plaintext, spec §4): the dataset card counts per site."""
    folder: Annotated[uuid.UUID | None, Field(exclude_if=is_none)] = None
    """The folder a patient is in (plaintext, spec §4), in an export's inputs only."""
    modality: Annotated[str | None, Field(exclude_if=is_none)] = None
    """The modality plugin of a series."""
    deid_receipt: Annotated[dict[str, Any] | None, Field(exclude_if=is_none)] = None
    """A series' de-identification receipt (`deid/receipt-v1`, plaintext; spec §4)."""
    meta: Base64Bytes
    meta_revision: int
    """The revision `meta` is bound to (YGG1 1.1), with the project, the kind and `parent`."""
    key: KeyAccess
    derived_from: Annotated[uuid.UUID | None, Field(exclude_if=is_none)] = None
    """A derived series' source (contracts 1.28.0), which its metadata repeats, signed."""
    written_by: Annotated[WrittenBy | None, Field(exclude_if=is_none)] = None
    """A derived series: its processor's signature over `meta` (YGG1 1.8)."""


class AssetObject(ApiModel):
    kind: Literal["asset"] = "asset"
    id: uuid.UUID
    parent: uuid.UUID
    """The series holding the asset."""
    size: int
    sha256: str
    chunk_size: int
    url: str
    """Presigned GET; it serves Range requests."""
    url_expires: datetime
    meta: Annotated[Base64Bytes | None, Field(exclude_if=is_none)] = None
    """The asset's `entity-meta` small object; absent for assets a processor wrote, which the
    referencing annotation's body describes."""
    meta_revision: Annotated[int | None, Field(exclude_if=is_none)] = None
    """The revision `meta` is bound to, with `meta`."""
    key: KeyAccess
    written_by: Annotated[WrittenBy | None, Field(exclude_if=is_none)] = None
    """For a processor's output: its signature, which the reader checks (YGG1 §2.3, §6.2)."""


class Envelope(ApiModel):
    """`urn:ygg:schema:annotation:envelope:1` of the revision the job reads."""

    id: uuid.UUID
    task: str
    type: str
    target: AnnotationTarget
    provenance: Provenance
    status: AnnotationStatus
    revision: int
    created: datetime
    modified: datetime
    consensus: Annotated[ConsensusRule | None, Field(exclude_if=is_none)] = None
    """The rule of a consensus; absent on readers' annotations."""
    reference: Annotated[Literal[True] | None, Field(exclude_if=is_none)] = None
    """True on a known answer (an admin's annotation of a gold item); absent otherwise."""
    reading: Annotated[Literal[2] | None, Field(exclude_if=is_none)] = None
    """2 on a reader's second reading of a hidden repeat item; absent otherwise."""
    frame: Annotated[int | None, Field(exclude_if=is_none)] = None
    """The video frame of a mask of one; absent otherwise."""
    archived: Annotated[Archive | None, Field(exclude_if=is_none)] = None
    """Set on an archived annotation, which an export may include."""


def envelope(annotation: Annotation, revision: AnnotationRevision) -> Envelope:
    """The envelope of ``revision``: the annotation's status if it is the current one."""
    current = revision.revision == annotation.revision
    return Envelope(
        id=annotation.id,
        task=f"{annotation.task_id}@{revision.task_version}",
        type=annotation.type,
        target=AnnotationTarget(kind=annotation.target_kind, id=annotation.target_id),
        provenance=provenance(annotation, revision),
        status=annotation.status if current else revision.status,
        revision=revision.revision,
        created=utc(annotation.created_at),
        modified=utc(revision.created_at),
        consensus=ConsensusRule(annotation.consensus) if annotation.consensus else None,
        reference=True if annotation.reference else None,
        reading=2 if annotation.reading == SECOND_READING else None,
        frame=annotation.frame,
        archived=archive_of(annotation),
    )


class AnnotationObject(ApiModel):
    kind: Literal["annotation"] = "annotation"
    envelope: Envelope
    payload: Base64Bytes
    """The revision's `annotation-payload` small object."""
    key: KeyAccess
    written_by: Annotated[WrittenBy | None, Field(exclude_if=is_none)] = None
    """For a processor's revision: its signature, which the reader checks (YGG1 §2.3, §6.2)."""
    signed_by: Annotated[MemberSignature | None, Field(exclude_if=is_none)] = None
    """For a member's revision written since YGG1 1.7: the member's annotation signature, which
    the reader checks against its replayed log (§6.5)."""


type InputObject = EntityObject | AssetObject | AnnotationObject


class OutputTask(ApiModel):
    output: str
    task: Annotated[str | None, Field(exclude_if=is_none)] = None
    """An annotation output's `task@manifestVersion`."""
    modality: Annotated[str | None, Field(exclude_if=is_none)] = None
    """A series output's modality entry (contracts 1.28.0), where its derived series go."""
    plugin: Annotated[str | None, Field(exclude_if=is_none)] = None
    """That entry's modality plugin."""


class LeaseOut(ApiModel):
    """`urn:ygg:schema:processor:api:lease:1`."""

    job: uuid.UUID
    lease: uuid.UUID
    expires: datetime
    heartbeat_seconds: int
    epoch: int
    manifest_version: int
    pipeline_version: Annotated[int | None, Field(exclude_if=is_none)] = None
    """The project's current pipeline version (contracts 1.64.0), absent before the first: the
    version `outputs` and the step's label mappings come from. A processor whose verified context
    has another reloads it, so a changed mapping takes effect on the next job."""
    targets: list[JobTarget]
    outputs: list[OutputTask]
    parameters: Annotated[GrantedPayload | None, Field(exclude_if=is_none)] = None
    statement: Annotated[SignedStatement | None, Field(exclude_if=is_none)] = None
    """The triggering member's signed job statement (YGG1 1.3 §6.3), which the processor verifies
    before it opens any key; absent for jobs created before 1.3, which processors refuse."""
    objects: list[InputObject]
    session: bool = False
    """An interactive session: connect to `…/jobs/{jobId}/session` once the inputs are
    ready (`api-v1.md` §6)."""


class HeartbeatRequest(ApiModel):
    lease: UUID7
    status: Literal["running", "uploading"] | None = None
    """Moves the job forward; absent leaves it."""


class HeartbeatResponse(ApiModel):
    status: JobStatus
    expires: datetime


class CompleteRequest(ApiModel):
    lease: UUID7


class FailRequest(ApiModel):
    lease: UUID7
    error: SignedJobError | None = None


# --- Context and log --------------------------------------------------------------------------


async def _signed(db: AsyncSession, project_id: uuid.UUID, seq: int) -> SignedRecord:
    row = await db.get_one(LogRecord, (project_id, seq))
    return SignedRecord(record=row.record, signature=row.signature, signer=row.signer)


router = APIRouter(prefix="/processors/{processor_id}", tags=["processor"])


@router.get("/context")
async def get_context(caller: ProcessorCaller, settings: AppSettings, db: Session) -> ContextOut:
    """The registration, the current manifest, the current epoch with its signed record and,
    for full-project access, the epoch key wrap and chain."""
    processor, project = caller.processor, caller.project
    if project.manifest_version is None:
        raise ProblemError(409, "no-manifest", "The project has no manifest.")
    if project.epoch == 0:
        raise ProblemError(409, "project-not-keyed", "The project has no key epoch yet.")
    manifest = await ManifestVersionDocument.load(db, project.id, project.manifest_version)
    if manifest is None:
        raise ProblemError(409, "no-manifest", "The project has no manifest.")
    epoch = await db.get_one(KeyEpoch, (project.id, project.epoch))
    wrap = await epochs.wrap_of(db, project.id, processor.id)
    if processor.access is ProcessorAccess.FULL_PROJECT and (
        wrap is None or wrap.epoch < project.epoch
    ):
        # An open project's server gives it the key it lacks; nobody has to share it.
        state = await log.log_state(db, project.id)
        if state is not None:
            rules = policy.policy_of(state)
            await rules.share_with_processors(db, settings, project, state)
            await db.commit()
            wrap = await epochs.wrap_of(db, project.id, processor.id)
    pipeline_text = (
        await pipeline.text(db, project.id, project.pipeline_version)
        if project.pipeline_version
        else None
    )
    return ContextOut(
        processor=ProcessorOut.of(processor),
        manifest=manifest,
        pipeline=(
            None
            if pipeline_text is None or project.pipeline_version is None
            else PipelineVersionDocument(version=project.pipeline_version, text=pipeline_text)
        ),
        epoch=EpochInfo(
            epoch=epoch.epoch,
            public_key=epoch.public_key,
            signed=await _signed(db, project.id, epoch.log_seq),
        ),
        wrap=wrap,
    )


@router.get("/log")
async def get_log(
    caller: ProcessorCaller,
    db: Session,
    after: Annotated[int, Query(ge=0, description="Return records after this `seq`.")] = 0,
) -> SignedLogPage:
    """The project's signed log, so the processor follows admin changes from its pinned root."""
    rows = list(
        await db.scalars(
            select(LogRecord)
            .where(LogRecord.project_id == caller.project.id, LogRecord.seq > after)
            .order_by(LogRecord.seq)
            .limit(LOG_PAGE)
        )
    )
    return SignedLogPage(
        entries=[
            SignedLogEntry(
                seq=row.seq,
                type=row.type,
                signed=SignedRecord(record=row.record, signature=row.signature, signer=row.signer),
                created=utc(row.created_at),
            )
            for row in rows
        ],
        next=rows[-1].seq if len(rows) == LOG_PAGE else None,
    )


# --- Leases -----------------------------------------------------------------------------------


class GivenInput(Protocol):
    """An object a job or an export may read, with the key granted for it (if any)."""

    @property
    def object_id(self) -> uuid.UUID: ...
    @property
    def kind(self) -> str: ...
    @property
    def revision(self) -> int | None: ...
    @property
    def epoch(self) -> int | None: ...
    @property
    def grant(self) -> bytes | None: ...


def _key(row_epoch: int, mode: KeyMode, sealed: bytes | None, given: GivenInput) -> KeyAccess:
    if given.grant is not None and given.epoch is not None:
        return GrantedKey(epoch=given.epoch, grant=given.grant)
    if mode is KeyMode.DERIVED:
        return DerivedKey(epoch=row_epoch)
    if sealed is None:
        raise RuntimeError("A sealed row without its sealed key")
    return SealedKey(epoch=row_epoch, sealed_key=sealed)


async def lease_objects(
    db: AsyncSession, project: Project, job: Job, storage: Storage, settings: Settings
) -> list[InputObject]:
    """Every input of the job that still exists, with its ciphertext, key access and, for
    assets, a presigned GET."""
    given = list(await db.scalars(select(JobInput).where(JobInput.job_id == job.id)))
    return await input_objects(db, project, given, storage, settings)


async def input_objects(
    db: AsyncSession,
    project: Project,
    inputs: Sequence[GivenInput],
    storage: Storage,
    settings: Settings,
    *,
    statuses: Mapping[uuid.UUID, AnnotationStatus] | None = None,
    folders: bool = False,
) -> list[InputObject]:
    """Those of ``inputs`` that still exist, with their ciphertext, key access and, for assets,
    a presigned GET; grouped by kind, each kind in ID order. Jobs and exports share it.

    With ``statuses`` (an export of a snapshot), the annotations it names are read even
    as tombstones, each with that status in its envelope: what the snapshot froze. With
    ``folders`` (an export) each patient names its folder."""
    given = {item.object_id: item for item in inputs}
    by_kind: dict[InputKind, list[uuid.UUID]] = defaultdict(list)
    for item in given.values():
        by_kind[InputKind(item.kind)].append(item.object_id)
    objects: list[InputObject] = []

    entity_models: tuple[tuple[InputKind, type[Patient] | type[Study] | type[Series]], ...] = (
        (InputKind.PATIENT, Patient),
        (InputKind.STUDY, Study),
        (InputKind.SERIES, Series),
    )
    for kind, model in entity_models:
        if not by_kind[kind]:
            continue
        rows: ScalarResult[Patient | Study | Series] = await db.scalars(
            select(model)
            .where(
                model.project_id == project.id,
                model.id.in_(by_kind[kind]),
                model.deleted_at.is_(None),
            )
            .order_by(model.id)
        )
        for row in rows:
            parent = (
                row.patient_id
                if isinstance(row, Study)
                else row.study_id
                if isinstance(row, Series)
                else None
            )
            objects.append(
                EntityObject(
                    kind=kind.value,
                    id=row.id,
                    parent=parent,
                    site=row.site_id,
                    folder=row.folder_id if folders and isinstance(row, Patient) else None,
                    modality=row.plugin if isinstance(row, Series) else None,
                    deid_receipt=row.deid_receipt if isinstance(row, Series) else None,
                    meta=row.enc_meta,
                    meta_revision=row.meta_revision,
                    key=_key(row.epoch, row.key_mode, row.sealed_key, given[row.id]),
                    **_derived(row, given[row.id]),
                )
            )

    if by_kind[InputKind.ASSET]:
        ttl = settings.processor_download_url_ttl_seconds
        expires = datetime.now(UTC) + timedelta(seconds=ttl)
        assets = await db.scalars(
            select(Asset)
            .where(
                Asset.project_id == project.id,
                Asset.id.in_(by_kind[InputKind.ASSET]),
                Asset.state == AssetState.COMPLETE,
                Asset.deleted_at.is_(None),
            )
            .order_by(Asset.id)
        )
        for asset in assets:
            written_by = (
                WrittenBy(
                    processor=asset.creator_processor_id,
                    signature=asset.signature,
                    statement_hash=asset.statement_hash,
                    sealed_key=asset.sealed_key if given[asset.id].grant is not None else None,
                    meta_signature=asset.meta_signature,
                )
                if asset.key_mode is KeyMode.SEALED
                and asset.creator_processor_id is not None
                and asset.signature is not None
                else None
            )
            objects.append(
                AssetObject(
                    id=asset.id,
                    parent=asset.parent_id,
                    size=asset.size,
                    sha256=asset.sha256.hex(),
                    chunk_size=asset.chunk_size,
                    url=storage.presign_get(asset.object_key, expires_in=ttl),
                    url_expires=expires,
                    meta=asset.enc_meta or None,
                    meta_revision=asset.meta_revision if asset.enc_meta else None,
                    key=_key(asset.epoch, asset.key_mode, asset.sealed_key, given[asset.id]),
                    written_by=written_by,
                )
            )

    if by_kind[InputKind.ANNOTATION]:
        annotations = {
            annotation.id: annotation
            for annotation in await db.scalars(
                select(Annotation).where(
                    Annotation.project_id == project.id,
                    Annotation.id.in_(by_kind[InputKind.ANNOTATION]),
                    # Exports may include archived annotations, and a snapshot's
                    # tombstones while the retention purge keeps them.
                    annotation_service.kept()
                    if statuses is None
                    else Annotation.id.in_(list(statuses)),
                )
            )
        }
        keys = [(row_id, given[row_id].revision or 0) for row_id in annotations]
        revisions = list(
            await db.scalars(
                select(AnnotationRevision)
                .where(
                    tuple_(AnnotationRevision.annotation_id, AnnotationRevision.revision).in_(keys)
                )
                .order_by(AnnotationRevision.annotation_id)
            )
        )
        # The processor that wrote each processor revision: its job's.
        job_ids = {r.job_id for r in revisions if r.signature is not None and r.job_id is not None}
        writers = (
            dict(
                (
                    await db.execute(select(Job.id, Job.processor_id).where(Job.id.in_(job_ids)))
                ).all()
            )
            if job_ids
            else {}
        )
        for revision in revisions:
            annotation = annotations[revision.annotation_id]
            writer = writers.get(revision.job_id) if revision.job_id is not None else None
            shown = envelope(annotation, revision)
            if statuses is not None:
                shown = shown.model_copy(update={"status": statuses[annotation.id]})
            objects.append(
                AnnotationObject(
                    envelope=shown,
                    payload=revision.payload,
                    key=_key(
                        revision.epoch, revision.key_mode, revision.sealed_key, given[annotation.id]
                    ),
                    written_by=WrittenBy(
                        processor=writer,
                        signature=revision.signature,
                        statement_hash=revision.statement_hash,
                        sealed_key=revision.sealed_key
                        if given[annotation.id].grant is not None
                        else None,
                    )
                    if revision.key_mode is KeyMode.SEALED
                    and writer is not None
                    and revision.signature is not None
                    else None,
                    signed_by=MemberSignature(
                        user=revision.signed_by, signature=revision.member_signature
                    )
                    if revision.signed_by is not None and revision.member_signature is not None
                    else None,
                )
            )
    return objects


_RETRY = object()


async def _vouch(db: AsyncSession, settings: Settings, project: Project, job: Job) -> None:
    """In an open project, sign the queued ``job``'s statement again as the server when the log no
    longer lists the member who signed it under the same key (they started over, or left): the
    processor would refuse the job (YGG1 §6.3), though nothing else about it changed. The server
    may start any job there anyway (1.14), so this grants nothing; ``created_by`` still says who
    asked. A session needs its member present, and an end-to-end encrypted project has no escrow
    signer: there the job stays refused."""
    if not policy.is_open(project) or job.session or job.statement is None:
        return
    seed = escrow.signer_seed(settings)
    state = await log.log_state(db, project.id)
    if seed is None or state is None or not server.signs(settings, state):
        return
    statement = decode_job_statement(job.statement)
    try:
        verify_job_statement(
            state,
            job.statement,
            job.statement_signature or b"",
            job_id=statement.job_id,
            processor_id=statement.processor_id,
            targets=statement.targets,
            parameters=statement.parameters,
            grants=statement.grants,
        )
    except Ygg1Error:
        job.statement, job.statement_signature = sign_job_statement(
            seed, replace(statement, signer=str(project.id))
        )


async def _try_claim(
    db: AsyncSession,
    processor_id: uuid.UUID,
    project_id: uuid.UUID,
    storage: Storage,
    settings: Settings,
    *,
    session: bool = False,
) -> LeaseOut | object | None:
    """Lease the processor's oldest queued job; None when there is none, ``_RETRY`` when the
    job taken had nothing left to read (it is cancelled)."""
    project = await db.scalar(
        select(Project).where(Project.id == project_id).execution_options(populate_existing=True)
    )
    if project is None or project.status is not ProjectStatus.ACTIVE:
        raise ProblemError(409, "project-status", "The project does not accept work now.")
    processor = await db.scalar(
        select(Processor)
        .where(Processor.id == processor_id)
        .execution_options(populate_existing=True)
    )
    if processor is None or processor.status is not ProcessorStatus.ACTIVE:
        raise _invalid_token()
    job = await db.scalar(
        select(Job)
        .where(
            Job.processor_id == processor_id,
            Job.status == JobStatus.QUEUED,
            Job.session.is_(session),
        )
        .order_by(Job.id)
        .limit(1)
        .with_for_update(skip_locked=True)
    )
    if job is None:
        await db.rollback()
        return None
    objects = await lease_objects(db, project, job, storage, settings)
    # A transcription session reads nothing; other jobs read something.
    if not objects and not transcribes(processor.descriptor):
        # Everything it would read was deleted since it was queued.
        job.status = JobStatus.CANCELLED
        await audit.append(
            db,
            audit.AuditAction.JOB_CANCEL,
            actor_id=None,
            object_id=job.id,
            project_id=project.id,
            site_id=job.site_id,
        )
        await db.commit()
        return _RETRY
    await _vouch(db, settings, project, job)
    lease_seconds = settings.processor_lease_seconds
    job.status = JobStatus.CLAIMED
    job.lease_id = uuid.uuid7()
    job.lease_expires_at = datetime.now(UTC) + timedelta(seconds=lease_seconds)
    document = await tasks.manifest(db, project.id, project.manifest_version or 0)
    entry = await pipeline.step(db, project, processor.entry_id) or {}
    outputs = [
        _output_task(document, b, project.manifest_version or 0) for b in entry.get("outputs", [])
    ]
    await audit.append(
        db,
        audit.AuditAction.JOB_CLAIM,
        actor_id=processor_id,
        object_id=job.id,
        project_id=project.id,
        site_id=job.site_id,
    )
    await db.commit()
    return LeaseOut(
        job=job.id,
        lease=job.lease_id,
        expires=utc(job.lease_expires_at),
        heartbeat_seconds=max(1, lease_seconds // 4),
        epoch=project.epoch,
        manifest_version=project.manifest_version or 0,
        pipeline_version=project.pipeline_version or None,
        targets=[JobTarget.model_validate(target) for target in job.targets],
        outputs=outputs,
        parameters=GrantedPayload.model_validate(job.parameters) if job.parameters else None,
        statement=None
        if job.statement is None or job.statement_signature is None
        else SignedStatement(statement=job.statement, signature=job.statement_signature),
        objects=objects,
        session=job.session,
    )


def _derived(row: Patient | Study | Series, given: Any) -> dict[str, Any]:
    """A derived series' source and its processor's signature, for an entity object."""
    if not isinstance(row, Series) or row.derived_from_series_id is None:
        return {}
    if row.creator_processor_id is None or row.signature is None:
        return {"derived_from": row.derived_from_series_id}
    return {
        "derived_from": row.derived_from_series_id,
        "written_by": WrittenBy(
            processor=row.creator_processor_id,
            signature=row.signature,
            statement_hash=row.statement_hash,
            sealed_key=row.sealed_key if given.grant is not None else None,
        ),
    }


def _output_task(document: Any, binding: dict[str, Any], version: int) -> OutputTask:
    """A lease's view of an output binding: a task ref, or a series output's modality entry
    and its plugin (contracts 1.28.0)."""
    if binding.get("task") == tasks.COVERS_TASK:
        return OutputTask(output=binding["output"], task=tasks.COVERS_REF)
    if "task" in binding:
        return OutputTask(output=binding["output"], task=f"{binding['task']}@{version}")
    plugins = {m["id"]: m["plugin"] for m in document.get("modalities", [])}
    return OutputTask(
        output=binding["output"],
        modality=binding["modality"],
        plugin=plugins.get(binding["modality"], ""),
    )


@router.post(
    "/jobs:claim",
    response_model=LeaseOut,
    responses={204: {"description": "No job arrived within `wait` seconds."}},
)
async def claim(
    caller: ProcessorCaller,
    db: Session,
    storage: AppStorage,
    settings: AppSettings,
    body: ClaimRequest | None = None,
) -> LeaseOut | Response:
    """Wait up to `wait` seconds for a queued job and lease it; 204 when none arrives.

    Jobs are handed out oldest first, each to exactly one claimant.
    """
    if caller.processor.kind is not ProcessorKind.PROCESSOR:
        raise ProblemError(
            403, "not-a-processor", "An export worker claims exports (`exports:claim`), not jobs."
        )
    processor_id, project_id = caller.processor.id, caller.project.id
    request = body or ClaimRequest()
    deadline = time.monotonic() + request.wait
    while True:
        found = await _try_claim(
            db, processor_id, project_id, storage, settings, session=request.session
        )
        if isinstance(found, LeaseOut):
            return found
        if found is _RETRY:
            continue
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return Response(status_code=204)
        await asyncio.sleep(min(CLAIM_POLL_SECONDS, remaining))


async def writable(db: AsyncSession, caller: Caller, *, share: bool = False) -> Project:
    """The caller's project row, locked until commit (``share``: against epoch rotations only,
    else against every data write too), when it accepts work."""
    project = await db.scalar(
        select(Project)
        .where(Project.id == caller.project.id)
        .with_for_update(read=share)
        .execution_options(populate_existing=True)
    )
    if project is None or project.status is not ProjectStatus.ACTIVE:
        raise ProblemError(409, "project-status", "The project does not accept work now.")
    return project


def epoch_mismatch() -> ProblemError:
    return ProblemError(
        409, "epoch-mismatch", "Seal to the current epoch: reload the context and seal again."
    )


async def leased(
    db: AsyncSession,
    caller: Caller,
    job_id: uuid.UUID,
    lease: uuid.UUID,
    *,
    ended: JobStatus | None = None,
) -> Job:
    """The caller's job under ``lease``, locked; also when it is already ``ended`` under it."""
    job = await db.scalar(
        select(Job)
        .where(Job.id == job_id, Job.processor_id == caller.processor.id)
        .with_for_update()
    )
    if job is None:
        raise ProblemError(404, "not-found", "No such job.")
    lost = ProblemError(
        409, "lease-lost", "The lease expired or was replaced, or the job was cancelled."
    )
    if job.lease_id != lease:
        raise lost
    if ended is not None and job.status is ended:
        return job
    if job.status not in LEASED or job.lease_expires_at is None:
        raise lost
    if job.lease_expires_at <= datetime.now(UTC):
        raise lost
    return job


@router.post("/jobs/{job_id}:heartbeat")
async def heartbeat(
    job_id: uuid.UUID,
    body: HeartbeatRequest,
    caller: ProcessorCaller,
    db: Session,
    settings: AppSettings,
) -> HeartbeatResponse:
    """Renew the lease, optionally moving the job to `running` or `uploading`. A cancelled job
    answers `cancelled`: stop working on it."""
    job = await leased(db, caller, job_id, body.lease, ended=JobStatus.CANCELLED)
    if job.status is JobStatus.CANCELLED:
        expires = job.lease_expires_at or datetime.now(UTC)
        return HeartbeatResponse(status=job.status, expires=utc(expires))
    if body.status is not None:
        if body.status not in FORWARD[job.status]:
            raise ProblemError(
                409, "job-status", f"A {job.status.value} job cannot move to {body.status}."
            )
        job.status = JobStatus(body.status)
    job.lease_expires_at = datetime.now(UTC) + timedelta(seconds=settings.processor_lease_seconds)
    await db.commit()
    return HeartbeatResponse(status=job.status, expires=utc(job.lease_expires_at))


@router.post("/jobs/{job_id}:complete")
async def complete(
    job_id: uuid.UUID, body: CompleteRequest, caller: ProcessorCaller, db: Session
) -> JobOut:
    """End a `running` or `uploading` job as `succeeded`; repeating it returns the job. The
    derived series written under this lease become ready (architecture §39)."""
    job = await leased(db, caller, job_id, body.lease, ended=JobStatus.SUCCEEDED)
    if job.status is JobStatus.CLAIMED:
        raise ProblemError(409, "job-status", "Report the job running before completing it.")
    if job.status is not JobStatus.SUCCEEDED:
        await ready_series(db, job, body.lease)
        job.status = JobStatus.SUCCEEDED
        await audit.append(
            db,
            audit.AuditAction.JOB_COMPLETE,
            actor_id=caller.processor.id,
            object_id=job.id,
            project_id=caller.project.id,
            site_id=job.site_id,
        )
        await db.commit()
        await db.refresh(job)
    return await JobOut.load(db, job)


async def ready_series(db: AsyncSession, job: Job, lease: uuid.UUID) -> None:
    """At the job's completion under ``lease``: the derived series it wrote under it become
    ready, each with at least one complete asset and none pending (409 `series-incomplete`
    otherwise). Those of other leases stay pending, for the purge."""
    ids = list(
        await db.scalars(
            select(JobOutput.object_id).where(
                JobOutput.job_id == job.id,
                JobOutput.kind == OutputKind.SERIES,
                JobOutput.lease_id == lease,
            )
        )
    )
    if not ids:
        return
    rows = list(
        await db.scalars(
            select(Series).where(
                Series.id.in_(ids), Series.deleted_at.is_(None), Series.pending.is_(True)
            )
        )
    )
    for row in rows:
        states = list(
            await db.scalars(
                select(Asset.state).where(
                    Asset.series_id == row.id,
                    Asset.role == AssetRole.SOURCE,
                    Asset.deleted_at.is_(None),
                )
            )
        )
        if not states or AssetState.PENDING in states:
            raise ProblemError(
                409,
                "series-incomplete",
                f"Derived series {row.id} needs its assets uploaded and complete first.",
            )
        row.pending = False
        row.updated_at = func.now()


@router.post("/jobs/{job_id}:fail")
async def fail(
    job_id: uuid.UUID, body: FailRequest, caller: ProcessorCaller, db: Session
) -> JobOut:
    """End a leased job as `failed`, with optional sealed error details; repeating it returns
    the job."""
    job = await leased(db, caller, job_id, body.lease, ended=JobStatus.FAILED)
    if job.status is not JobStatus.FAILED:
        if body.error is not None:
            # A shared lock, so the epoch cannot rotate before this commits.
            project = await db.scalar(
                select(Project)
                .where(Project.id == caller.project.id)
                .with_for_update(read=True)
                .execution_options(populate_existing=True)
            )
            if project is None or body.error.content.epoch != project.epoch:
                raise epoch_mismatch()
            job.error = body.error.model_dump(mode="json", by_alias=True)
        job.status = JobStatus.FAILED
        await audit.append(
            db,
            audit.AuditAction.JOB_FAIL,
            actor_id=caller.processor.id,
            object_id=job.id,
            project_id=caller.project.id,
            site_id=job.site_id,
        )
        await db.commit()
        await db.refresh(job)
    return await JobOut.load(db, job)
