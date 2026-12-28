"""What processors write (`specs/processor/api-v1.md` §4): log lines, output assets and
annotation results. Every route takes the job's lease, like the rest of the processor API.

- **Logs** are sealed `job-log` small objects, stored as they arrive and idempotent by `seq`
  (a repeated `seq` is ignored). Members list them as ciphertext (``job_routes``).
- **Uploads** reserve `derived` assets with `sealed` keys, filed under the series of the target
  each names: one of the job's targets or an object inside one. They reuse the slots (URLs bound
  to the declared length and SHA-256), completion (size and checksum checks) and quota of
  ``data.assets``; the first request moves the job to `uploading`.
- **Derived series** (architecture §39) are new series next to a source series of the job,
  in the modality entry the manifest binds the series output to: created pending, `sealed`
  and signed, with their assets uploaded like outputs but with their own signed metadata
  (role `source`). The job's completion under the lease that wrote them makes them ready.
- **Results** are annotations written through ``annotations.service.insert_processor_result``:
  the server sets the provenance (the processor's manifest ID and descriptor version, the job,
  the method and the parameters hash), revision 1 and the status (`proposal`, or `submitted`
  when the task takes its processors' outputs as they are). A result references only assets
  this job requested for its target, complete. A later job of the same run (the same run tag,
  `Job.run_tag`; or the same job under a new lease) supersedes the processor's proposals of
  that task on that target, which are tombstoned; a job of another run writes its proposal
  beside them (``annotations.independence`` offers annotators those of one run only).
  A `submitted` result stays and blocks a second result of a one-per-reader task
  (`annotation-exists`).

- **Covers** (`specs/annotation/covers-v1.md`): boxes posted to the reserved task `ygg.covers` are
  no annotations but suggestions to black out a part of a picture (`ygg_api.covers`).

Everything is sealed to the current epoch (`epoch-mismatch` otherwise), recorded among the job's
outputs and audited.
"""

import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Response
from pydantic import AwareDatetime, Field, StringConstraints
from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.annotations import service, tasks
from ygg_api.annotations.models import (
    Annotation,
    AnnotationRevision,
    AnnotationStatus,
    Method,
    TargetKind,
)
from ygg_api.auth.sessions import AppSettings
from ygg_api.covers import service as covers
from ygg_api.covers.models import Cover, CoverRevision
from ygg_api.data import assets
from ygg_api.data.models import Asset, AssetRole, AssetState, KeyMode, Series
from ygg_api.data.rows import MAX_ENC_META_BYTES
from ygg_api.db import Session
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.processors import pipeline
from ygg_api.processors.api import (
    Caller,
    Envelope,
    ProcessorCaller,
    envelope,
    epoch_mismatch,
    leased,
    writable,
)
from ygg_api.processors.models import (
    Job,
    JobLog,
    JobOutput,
    JobStatus,
    OutputKind,
    Processor,
)
from ygg_api.processors.schema import Epoch, JobTarget, SignedPayload
from ygg_api.projects.epochs import SealedKey
from ygg_api.projects.models import Project
from ygg_api.schema import UUID7, ApiModel, Base64Bytes, OutputSignature, byte_length
from ygg_api.storage import AppStorage
from yggdrasil_processor.crypto import CHUNK_SIZE, SMALL_OVERHEAD

MAX_LOG_ENTRIES = 1000
"""Log lines per request."""
MAX_LOG_LINES = 100_000
"""Log lines per job."""
MAX_RESULTS = 1000
"""Assets per upload request, and annotations per results request."""
MAX_SERIES = 100
"""Derived series per request."""
MAX_JOB_SERIES = 1000
"""Derived series per job."""

Sha256Hex = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
PluginRef = Annotated[
    str,
    StringConstraints(
        max_length=140, pattern=r"^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+@[1-9][0-9]{0,8}$"
    ),
]
Seq = Annotated[int, Field(ge=0, le=2**63 - 1)]


# --- Bodies -----------------------------------------------------------------------------------


class JobLogLine(ApiModel):
    id: UUID7
    """The object ID bound into the encryption."""
    seq: Seq
    """Increasing per job from 0; a repeated one is ignored."""
    time: AwareDatetime
    content: SignedPayload
    """A job log entry (`urn:ygg:schema:processor:api:job-log-entry:1`), a sealed `job-log`
    small object, signed."""


class JobLogRequest(ApiModel):
    """`urn:ygg:schema:processor:api:job-log-request:1`."""

    lease: UUID7
    entries: Annotated[list[JobLogLine], Field(min_length=1, max_length=MAX_LOG_ENTRIES)]


class UploadAsset(ApiModel):
    id: UUID7
    """Generated by the processor: it is bound into the ciphertext."""
    target: JobTarget
    """The target of the annotation that will reference the asset: one of the job's targets,
    or an object inside one, at the series level or below."""
    size: Annotated[int, Field(ge=0)]
    """Ciphertext bytes."""
    sha256: Sha256Hex
    """SHA-256 of the ciphertext."""
    chunk_size: Annotated[int, Field(ge=1)]
    epoch: Epoch
    sealed_key: SealedKey
    """The asset's random key sealed to the epoch public key."""
    signature: OutputSignature
    """The processor's output signature over the sealed key and the container's header
    (specs/ygg1 §6.2); required, although the contract keeps it optional for 1.0 documents."""
    meta: Annotated[Base64Bytes, byte_length(SMALL_OVERHEAD, MAX_ENC_META_BYTES)] | None = None
    """For an asset of a derived series (contracts 1.28.0): its `entity-meta` small object,
    bound to the series (`target`, one this job created under this lease); the asset is then
    a source asset of that series."""
    meta_signature: OutputSignature | None = None
    """With `meta`: the output signature over it (YGG1 1.8, type `entity-meta`)."""


class UploadRequest(ApiModel):
    """`urn:ygg:schema:processor:api:upload-request:1`."""

    lease: UUID7
    assets: Annotated[list[UploadAsset], Field(min_length=1, max_length=MAX_RESULTS)]


class DerivedSeriesIn(ApiModel):
    id: UUID7
    """Generated by the processor: it is bound into the metadata."""
    output: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")]
    """A `series` output of the descriptor, bound to a modality entry in the manifest."""
    source: uuid.UUID
    """The series it derives from: one of the job's targets or inside one."""
    meta: Annotated[Base64Bytes, byte_length(SMALL_OVERHEAD, MAX_ENC_META_BYTES)]
    """Its `entity-meta` small object, bound to the project, `series` and the source's study
    at revision 0, with `derivedFrom` naming the source, the processor and the job."""
    epoch: Epoch
    sealed_key: SealedKey
    signature: OutputSignature
    """The output signature over `meta` (YGG1 1.8, type `entity-meta`)."""


class SeriesRequest(ApiModel):
    """`urn:ygg:schema:processor:api:series-request:1`."""

    lease: UUID7
    series: Annotated[list[DerivedSeriesIn], Field(min_length=1, max_length=MAX_SERIES)]


class CreatedSeries(ApiModel):
    id: uuid.UUID
    study: uuid.UUID
    modality: str
    plugin: str


class SeriesResponse(ApiModel):
    """`urn:ygg:schema:processor:api:series-response:1`, in request order."""

    series: list[CreatedSeries]


class PutSlot(ApiModel):
    asset: uuid.UUID
    mode: Literal["put"] = "put"
    url: str
    """PUT the whole container here."""
    headers: dict[str, str]
    """Headers the PUT must carry: the URL signs its `Content-Type` and the container's SHA-256
    (`x-amz-checksum-sha256`), besides its length."""
    expires: datetime


class UploadPart(ApiModel):
    number: int
    url: str


class MultipartSlot(ApiModel):
    asset: uuid.UUID
    mode: Literal["multipart"] = "multipart"
    part_size: int
    """Bytes of every part but the last, which holds the rest."""
    parts: list[UploadPart]
    expires: datetime


class UploadResponse(ApiModel):
    """`urn:ygg:schema:processor:api:upload-response:1`: one slot per asset, in order."""

    slots: list[Annotated[PutSlot | MultipartSlot, Field(discriminator="mode")]]


class UploadCompleteRequest(ApiModel):
    """`urn:ygg:schema:processor:api:upload-complete-request:1`."""

    lease: UUID7
    assets: Annotated[list[uuid.UUID], Field(min_length=1, max_length=MAX_RESULTS)]


class ResultPayload(ApiModel):
    """An annotation payload (`urn:ygg:schema:annotation:payload:1`) as a sealed
    `annotation-payload` small object, bound to the annotation ID and revision 1."""

    epoch: Epoch
    sealed_key: SealedKey
    ciphertext: Annotated[Base64Bytes, byte_length(SMALL_OVERHEAD, service.MAX_PAYLOAD_BYTES)]
    signature: OutputSignature
    """The processor's output signature (specs/ygg1 §6.2), required."""


class ResultAnnotation(ApiModel):
    id: UUID7
    """Generated by the processor: it is bound into the ciphertext."""
    task: service.TaskRef
    """A task ref from the lease's `outputs`."""
    type: PluginRef
    target: JobTarget
    method: Literal["automatic", "semi-automatic"] = "automatic"
    parameters_hash: Sha256Hex
    """SHA-256 of the exact plaintext parameter bytes (of the empty string when there are
    none)."""
    derived_from: service.References | None = None
    payload: ResultPayload
    frame: Annotated[int, Field(ge=0)] | None = None
    """The video frame of a mask of one (a labelmap task on a video entry), which the payload's
    selector names too; absent otherwise."""
    assets: Annotated[service.References, Field(min_length=1)] | None = None
    """Completed output assets of this job, requested for this target, that the payload
    references."""


class ResultsRequest(ApiModel):
    """`urn:ygg:schema:processor:api:results-request:1`."""

    lease: UUID7
    annotations: Annotated[list[ResultAnnotation], Field(min_length=1, max_length=MAX_RESULTS)]


class ResultsResponse(ApiModel):
    """`urn:ygg:schema:processor:api:results-response:1`: the stored envelopes, in order."""

    annotations: list[Envelope]


# --- Helpers ----------------------------------------------------------------------------------


def _invalid_output(pointer: str, detail: str) -> ProblemError:
    return ProblemError(
        422,
        "invalid-output",
        detail,
        errors=[InvalidParam(pointer=pointer, detail=detail, code="invalid-output")],
    )


OUTPUT_PROBLEMS = frozenset({"unknown-task", "task-mismatch", "unknown-target", "invalid-asset"})
"""Problems of the shared annotation checks that mean an output outside what the job may
write."""


def _rebased(exc: ProblemError, pointer: str) -> ProblemError:
    """``exc`` of the shared annotation checks (pointers under `/body`) for the result at
    ``pointer``; an output the job may not write is `invalid-output`."""
    errors = [
        InvalidParam(
            pointer=pointer + error.pointer.removeprefix("/body"),
            detail=error.detail,
            code="invalid-output" if exc.slug in OUTPUT_PROBLEMS else error.code,
        )
        for error in exc.errors or []
    ] or None
    if exc.slug in OUTPUT_PROBLEMS:
        return ProblemError(422, "invalid-output", exc.detail, errors=errors)
    return ProblemError(exc.status, exc.slug, exc.detail, headers=exc.headers, errors=errors)


def _inside(job: Job, target: JobTarget, placement: service.Placement) -> bool:
    """Whether ``target`` is one of the job's targets or lies inside one."""
    for item in job.targets:
        kind, target_id = TargetKind(item["kind"]), uuid.UUID(item["id"])
        if kind is target.kind and target_id == target.id:
            return True
        within = {
            TargetKind.PATIENT: placement.patient_id,
            TargetKind.STUDY: placement.study_id,
            TargetKind.SERIES: placement.series_id,
            TargetKind.ASSET: placement.asset_id,
        }.get(kind)
        if within == target_id:
            return True
    return False


async def _output_target(
    db: AsyncSession, project: Project, job: Job, target: JobTarget, pointer: str
) -> service.Placement:
    """Where an output's target lies; it must be live, in the job's site and inside the job."""
    scope = service.Scope(project, job.site_id)
    try:
        placement = await service.locate(db, scope, service.Target(kind=target.kind, id=target.id))
    except ProblemError:
        raise _invalid_output(pointer, "No such target in the job's site.") from None
    if not _inside(job, target, placement):
        raise _invalid_output(pointer, "The target lies outside the job's targets.")
    return placement


async def _job_for_writing(
    db: AsyncSession, caller: Caller, job_id: uuid.UUID, lease: uuid.UUID, *, share: bool = False
) -> tuple[Project, Job]:
    """The project row locked first (as every data write takes it), then the leased job."""
    project = await writable(db, caller, share=share)
    return project, await leased(db, caller, job_id, lease)


async def _audit(
    db: AsyncSession, action: str, caller: Caller, object_id: uuid.UUID, site_id: uuid.UUID | None
) -> None:
    await audit.append(
        db,
        action,
        actor_id=caller.processor.id,
        object_id=object_id,
        project_id=caller.project.id,
        site_id=site_id,
    )


router = APIRouter(prefix="/processors/{processor_id}/jobs/{job_id}", tags=["processor"])


# --- Logs -------------------------------------------------------------------------------------


@router.post("/logs", status_code=204)
async def post_logs(
    job_id: uuid.UUID, body: JobLogRequest, caller: ProcessorCaller, db: Session
) -> Response:
    """Store encrypted progress and log lines; a repeated `seq` is ignored, so retries are
    safe."""
    project, job = await _job_for_writing(db, caller, job_id, body.lease, share=True)
    by_seq: dict[int, JobLogLine] = {}
    for line in body.entries:
        by_seq.setdefault(line.seq, line)
    stored = set(
        await db.scalars(
            select(JobLog.seq).where(JobLog.job_id == job.id, JobLog.seq.in_(list(by_seq)))
        )
    )
    new = [line for seq, line in by_seq.items() if seq not in stored]
    if not new:
        return Response(status_code=204)
    if any(line.content.epoch != project.epoch for line in new):
        raise epoch_mismatch()
    count = await db.scalar(select(func.count()).where(JobLog.job_id == job.id)) or 0
    if count + len(new) > MAX_LOG_LINES:
        raise ProblemError(409, "log-full", f"A job keeps at most {MAX_LOG_LINES} log lines.")
    await db.execute(
        insert(JobLog)
        .values(
            [
                {
                    "job_id": job.id,
                    "seq": line.seq,
                    "id": line.id,
                    "time": line.time,
                    "epoch": line.content.epoch,
                    "sealed_key": line.content.sealed_key,
                    "ciphertext": line.content.ciphertext,
                    "signature": line.content.signature,
                }
                for line in new
            ]
        )
        .on_conflict_do_nothing(index_elements=[JobLog.job_id, JobLog.seq])
    )
    await db.commit()
    return Response(status_code=204)


# --- Derived series ---------------------------------------------------------------------------


async def _own_series(
    db: AsyncSession, job: Job, lease: uuid.UUID, target: JobTarget, pointer: str
) -> Series:
    """A derived series this job created under ``lease``, still pending: where an asset with
    metadata goes."""
    output = await db.get(JobOutput, (job.id, target.id))
    row = await db.get(Series, target.id)
    if (
        target.kind is not TargetKind.SERIES
        or output is None
        or output.kind is not OutputKind.SERIES
        or output.lease_id != lease
        or row is None
        or row.deleted_at is not None
        or not row.pending
    ):
        raise _invalid_output(
            pointer, "Assets with metadata go to a derived series this lease created."
        )
    return row


def _series_outputs(
    descriptor: dict[str, Any], document: Any, entry: dict[str, Any]
) -> dict[str, tuple[str, str]]:
    """The descriptor's `series` outputs the pipeline step binds, with the modality entry
    and plugin of each: only where the entry's plugin is the output's `modality`."""
    plugins = {m["id"]: m["plugin"] for m in (document or {}).get("modalities", [])}
    produced = {
        o["id"]: o["modality"] for o in descriptor.get("outputs", []) if o.get("kind") == "series"
    }
    bound: dict[str, tuple[str, str]] = {}
    for binding in entry.get("outputs", []):
        output, modality = binding["output"], binding.get("modality")
        if (
            modality is not None
            and output in produced
            and plugins.get(modality) == produced[output]
        ):
            bound[output] = (modality, plugins[modality])
    return bound


@router.post("/series")
async def create_series(
    job_id: uuid.UUID, body: SeriesRequest, caller: ProcessorCaller, db: Session
) -> SeriesResponse:
    """Create derived series (architecture §39): each next to its source, in the modality
    entry the manifest binds the output to, pending until the job completes under this lease.
    A repeated identical series is returned as it is."""
    project, job = await _job_for_writing(db, caller, job_id, body.lease)
    processor = caller.processor
    document = await tasks.manifest(db, project.id, project.manifest_version or 0)
    entry = await pipeline.step(db, project, processor.entry_id) or {}
    bound = _series_outputs(processor.descriptor, document, entry)
    created: list[CreatedSeries] = []
    seen: set[uuid.UUID] = set()
    count = (
        await db.scalar(
            select(func.count()).where(
                JobOutput.job_id == job.id, JobOutput.kind == OutputKind.SERIES
            )
        )
        or 0
    )
    for index, item in enumerate(body.series):
        pointer = f"/body/series/{index}"
        if item.id in seen:
            raise _invalid_output(f"{pointer}/id", "Each series appears once per request.")
        seen.add(item.id)
        if item.epoch != project.epoch:
            raise epoch_mismatch()
        if item.output not in bound:
            raise _invalid_output(
                f"{pointer}/output",
                "Not a series output that the manifest binds to a modality entry of its plugin.",
            )
        modality, plugin = bound[item.output]
        source = await _output_target(
            db, project, job, JobTarget(kind=TargetKind.SERIES, id=item.source), f"{pointer}/source"
        )
        source_row = await db.get(Series, item.source)
        if source_row is None or source.study_id is None:
            raise _invalid_output(f"{pointer}/source", "No such series in the job's site.")
        found = await db.get(Series, item.id)
        if found is not None:
            if (
                found.project_id,
                found.job_id,
                found.derived_from_series_id,
                found.enc_meta,
                found.sealed_key,
                found.signature,
                found.deleted_at,
            ) != (
                project.id,
                job.id,
                item.source,
                item.meta,
                item.sealed_key,
                item.signature,
                None,
            ):
                raise ProblemError(409, "id-taken", "Another object uses this ID.")
            created.append(
                CreatedSeries(
                    id=found.id, study=found.study_id, modality=found.modality, plugin=found.plugin
                )
            )
            continue
        if await db.get(Asset, item.id) is not None:
            raise ProblemError(409, "id-taken", "Another object uses this ID.")
        count += 1
        if count > MAX_JOB_SERIES:
            raise ProblemError(
                409, "too-many-series", f"A job writes at most {MAX_JOB_SERIES} derived series."
            )
        row = Series(
            id=item.id,
            project_id=project.id,
            site_id=source_row.site_id,
            study_id=source_row.study_id,
            modality=modality,
            plugin=plugin,
            enc_meta=item.meta,
            epoch=item.epoch,
            key_mode=KeyMode.SEALED,
            sealed_key=item.sealed_key,
            meta_revision=0,
            derived_from_series_id=source_row.id,
            job_id=job.id,
            creator_processor_id=processor.id,
            pending=True,
            signature=item.signature,
            statement_hash=job.statement_hash,
        )
        db.add(row)
        db.add(
            JobOutput(
                job_id=job.id,
                object_id=item.id,
                kind=OutputKind.SERIES,
                target_kind=TargetKind.SERIES,
                target_id=source_row.id,
                lease_id=body.lease,
            )
        )
        await db.flush()
        await _audit(db, audit.AuditAction.SERIES_CREATE, caller, row.id, row.site_id)
        created.append(
            CreatedSeries(id=row.id, study=row.study_id, modality=modality, plugin=plugin)
        )
    if job.status in (JobStatus.CLAIMED, JobStatus.RUNNING):
        job.status = JobStatus.UPLOADING
    await db.commit()
    return SeriesResponse(series=created)


# --- Uploads ----------------------------------------------------------------------------------


def _bad_asset(index: int, member: str, slug: str, detail: str) -> ProblemError:
    pointer = f"/body/assets/{index}/{member}"
    return ProblemError(
        422, slug, detail, errors=[InvalidParam(pointer=pointer, detail=detail, code=slug)]
    )


@router.post("/uploads")
async def request_uploads(
    job_id: uuid.UUID,
    body: UploadRequest,
    caller: ProcessorCaller,
    db: Session,
    storage: AppStorage,
    settings: AppSettings,
) -> UploadResponse:
    """Reserve output assets (or get fresh URLs for pending ones) and the URLs to upload them.

    The quota is checked here and again on completion. The first request moves the job to
    `uploading`."""
    project, job = await _job_for_writing(db, caller, job_id, body.lease)
    max_size = settings.upload_part_size_bytes * assets.MAX_PARTS
    seen: set[uuid.UUID] = set()
    for index, item in enumerate(body.assets):
        if item.id in seen:
            raise _bad_asset(index, "id", "duplicate-id", "Each asset appears once per request.")
        seen.add(item.id)
        if item.epoch != project.epoch:
            raise epoch_mismatch()
        if item.chunk_size != CHUNK_SIZE:
            detail = f"Containers use {CHUNK_SIZE}-byte chunks."
            raise _bad_asset(index, "chunkSize", "invalid-chunk-size", detail)
        if not assets.is_container_length(item.size) or item.size > max_size:
            raise _bad_asset(
                index,
                "size",
                "invalid-size",
                f"Not the size of a YGG1 container of at most {max_size} bytes.",
            )

    used = await assets.storage_used(db, project, complete_only=False)
    rows: list[Asset] = []
    adding = 0
    for index, item in enumerate(body.assets):
        pointer = f"/body/assets/{index}/target"
        if (item.meta is None) != (item.meta_signature is None):
            raise _bad_asset(index, "meta", "validation", "`meta` and `metaSignature` go together.")
        derived: Series | None = None
        if item.meta is not None:
            derived = await _own_series(db, job, body.lease, item.target, pointer)
            series_id: uuid.UUID | None = derived.id
            site_id = derived.site_id
        else:
            placement = await _output_target(db, project, job, item.target, pointer)
            series_id, site_id = placement.series_id, placement.site_id
        if series_id is None:
            raise _invalid_output(
                pointer, "Assets belong to a series: name a series, asset or region target."
            )
        sha256 = bytes.fromhex(item.sha256)
        found = await db.get(Asset, item.id)
        if found is not None:
            output = await db.get(JobOutput, (job.id, item.id))
            if (
                output is None
                or output.kind is not OutputKind.ASSET
                or (output.target_kind, output.target_id) != (item.target.kind, item.target.id)
                or found.deleted_at is not None
                or not assets.mine(found, processor_id=caller.processor.id)
                or (
                    found.series_id,
                    found.size,
                    found.sha256,
                    found.epoch,
                    found.sealed_key,
                    found.signature,
                    found.enc_meta or None,
                    found.meta_signature,
                )
                != (
                    series_id,
                    item.size,
                    sha256,
                    item.epoch,
                    item.sealed_key,
                    item.signature,
                    item.meta,
                    item.meta_signature,
                )
            ):
                raise ProblemError(409, "id-taken", "Another object uses this ID.")
            if found.state is AssetState.COMPLETE:
                raise _bad_asset(index, "id", "already-uploaded", "This asset is complete.")
            found.updated_at = func.now()  # The abandoned-upload sweep counts from here.
            rows.append(found)
            continue
        row = Asset(
            id=item.id,
            project_id=project.id,
            site_id=site_id,
            series_id=series_id,
            object_key=assets.object_key(project.id, item.id),
            size=item.size,
            sha256=sha256,
            chunk_size=item.chunk_size,
            state=AssetState.PENDING,
            # A derived series' content (architecture §39), else a derived asset.
            role=AssetRole.DERIVED if derived is None else AssetRole.SOURCE,
            enc_meta=item.meta or b"",
            epoch=item.epoch,
            key_mode=KeyMode.SEALED,
            sealed_key=item.sealed_key,
            signature=item.signature,
            meta_signature=item.meta_signature,
            statement_hash=job.statement_hash,
            creator_processor_id=caller.processor.id,
        )
        db.add(row)
        db.add(
            JobOutput(
                job_id=job.id,
                object_id=item.id,
                kind=OutputKind.ASSET,
                target_kind=item.target.kind,
                target_id=item.target.id,
                lease_id=body.lease,
            )
        )
        rows.append(row)
        adding += item.size

    if used + adding > project.quota_storage_bytes:
        raise assets.over_quota(project, used, adding)
    for row in rows:
        await assets.prepare_upload(storage, settings, row)
    if job.status in (JobStatus.CLAIMED, JobStatus.RUNNING):
        job.status = JobStatus.UPLOADING
    await db.commit()
    expires = datetime.now(UTC) + timedelta(seconds=settings.s3_presign_expiry_seconds)
    slots: list[PutSlot | MultipartSlot] = []
    for row in rows:
        upload = assets.upload_for(storage, settings, row)
        if isinstance(upload, assets.PutUpload):
            slots.append(
                PutSlot(asset=row.id, url=upload.url, headers=upload.headers, expires=expires)
            )
        else:
            slots.append(
                MultipartSlot(
                    asset=row.id,
                    part_size=upload.part_size,
                    parts=[UploadPart(number=p.number, url=p.url) for p in upload.parts],
                    expires=expires,
                )
            )
    return UploadResponse(slots=slots)


@router.post("/uploads:complete", status_code=204)
async def complete_uploads(
    job_id: uuid.UUID,
    body: UploadCompleteRequest,
    caller: ProcessorCaller,
    db: Session,
    storage: AppStorage,
) -> Response:
    """Confirm uploaded assets: multipart uploads are completed and each object must hold
    exactly the declared bytes (size, then SHA-256); the quota is checked again."""
    project, job = await _job_for_writing(db, caller, job_id, body.lease)
    if len(set(body.assets)) != len(body.assets):
        raise ProblemError(422, "duplicate-id", "Each asset appears once per request.")
    mine = set(
        await db.scalars(
            select(JobOutput.object_id).where(
                JobOutput.job_id == job.id,
                JobOutput.kind == OutputKind.ASSET,
                JobOutput.object_id.in_(body.assets),
            )
        )
    )
    rows = {
        row.id: row
        for row in await db.scalars(
            select(Asset).where(
                Asset.project_id == project.id,
                Asset.id.in_(body.assets),
                Asset.deleted_at.is_(None),
            )
        )
    }
    missing = [
        InvalidParam(
            pointer=f"/body/assets/{index}", detail="No such asset of this job.", code="unknown"
        )
        for index, asset_id in enumerate(body.assets)
        if asset_id not in mine or asset_id not in rows
    ]
    if missing:
        raise ProblemError(422, "unknown-asset", "Some assets are not this job's.", errors=missing)
    for asset_id in body.assets:
        row = rows[asset_id]
        if row.state is AssetState.COMPLETE:
            continue
        if (refusal := await assets.finish_upload(storage, row)) is not None:
            await db.commit()  # Keep the dropped upload ID: a new slot starts afresh.
            raise refusal.problem()
        used = await assets.storage_used(db, project, complete_only=True)
        if used + row.size > project.quota_storage_bytes:
            raise assets.over_quota(project, used, row.size)
        row.state = AssetState.COMPLETE
        row.upload_id = None
        # The content of a derived series counts in it, as an upload's does (§39).
        await assets.count_in_series(db, row, +1)
        await _audit(db, audit.AuditAction.ASSET_UPLOAD, caller, row.id, row.site_id)
    await db.commit()
    return Response(status_code=204)


# --- Results ----------------------------------------------------------------------------------


def _same(
    annotation: Annotation,
    revision: AnnotationRevision,
    item: ResultAnnotation,
    processor: Processor,
    job: Job,
) -> bool:
    """Whether a stored result is what ``item`` posts again."""
    return (
        annotation.author_processor == processor.entry_id
        and revision.job_id == job.id
        and f"{annotation.task_id}@{revision.task_version}" == item.task
        and annotation.type == item.type
        and (annotation.target_kind, annotation.target_id) == (item.target.kind, item.target.id)
        and revision.method.value == item.method
        and revision.parameters_hash == bytes.fromhex(item.parameters_hash)
        and list(revision.derived_from) == (item.derived_from or [])
        and list(revision.assets) == (item.assets or [])
        and annotation.frame == item.frame
        and (revision.payload, revision.epoch, revision.sealed_key, revision.signature)
        == (
            item.payload.ciphertext,
            item.payload.epoch,
            item.payload.sealed_key,
            item.payload.signature,
        )
    )


async def _supersede(
    db: AsyncSession,
    project: Project,
    caller: Caller,
    job: Job,
    task_id: str,
    target: JobTarget,
) -> None:
    """Tombstone the processor's proposals of ``task_id`` on ``target`` that an earlier job of
    the same run (`Job.run_tag`), or this job under an earlier lease, wrote. A job of another
    run (other parameters: another model of an agent, another threshold) writes its proposal
    beside them."""
    candidates = list(
        await db.scalars(
            select(Annotation.id).where(
                Annotation.project_id == project.id,
                Annotation.author_processor == caller.processor.entry_id,
                Annotation.task_id == task_id,
                Annotation.target_kind == target.kind,
                Annotation.target_id == target.id,
                Annotation.deleted_at.is_(None),
                Annotation.status == AnnotationStatus.PROPOSAL,
                Annotation.run == (job.run_tag or b""),
            )
        )
    )
    if not candidates:
        return
    current = set(
        await db.scalars(
            select(JobOutput.object_id).where(
                JobOutput.job_id == job.id,
                JobOutput.lease_id == job.lease_id,
                JobOutput.object_id.in_(candidates),
            )
        )
    )
    doomed = [annotation_id for annotation_id in candidates if annotation_id not in current]
    if not doomed:
        return
    await service.tombstone(db, Annotation.id.in_(doomed))
    for annotation_id in doomed:
        await _audit(db, audit.AuditAction.ANNOTATION_DELETE, caller, annotation_id, job.site_id)


async def _suggest(
    db: AsyncSession,
    project: Project,
    caller: Caller,
    job: Job,
    item: ResultAnnotation,
    pointer: str,
) -> Cover:
    """Stores a box posted to the reserved task `ygg.covers` as a suggestion to cover a part of
    a picture (specs/annotation/covers-v1.md §3): it waits for a person, and is no annotation."""
    if not project.anonymize:
        raise ProblemError(
            409, "anonymize-off", "This project has not turned on anonymizing its pictures."
        )
    if item.task != tasks.COVERS_REF or item.type != tasks.COVERS_TYPE:
        raise _invalid_output(
            f"{pointer}/task", f"Covers are {tasks.COVERS_TYPE} of {tasks.COVERS_REF}."
        )
    if item.assets or item.derived_from or item.frame is not None:
        raise _invalid_output(pointer, "A cover is a box alone: no assets, sources or `frame`.")
    await _output_target(db, project, job, item.target, f"{pointer}/target")
    target = service.Target(kind=item.target.kind, id=item.target.id)
    written = await db.scalars(
        select(JobOutput.object_id).where(
            JobOutput.job_id == job.id, JobOutput.lease_id == job.lease_id
        )
    )
    for gone in await covers.supersede(
        db, project, caller.processor.entry_id, job.run_tag or b"", target, set(written)
    ):
        await covers.record(db, audit.AuditAction.COVER_REPLACE, caller.processor.id, gone)
    try:
        return await covers.insert(
            db,
            service.Scope(project, job.site_id),
            cover_id=item.id,
            target=target,
            payload=service.Payload(
                enc=item.payload.ciphertext,
                epoch=item.payload.epoch,
                key_mode=KeyMode.SEALED,
                sealed_key=item.payload.sealed_key,
                signature=item.payload.signature,
                statement_hash=job.statement_hash,
            ),
            method=Method(item.method),
            derived_from=[],
            processor=caller.processor.entry_id,
            processor_version=str(caller.processor.descriptor["version"]),
            job_id=job.id,
            parameters_hash=bytes.fromhex(item.parameters_hash),
            run=job.run_tag or b"",
        )
    except ProblemError as exc:
        raise _rebased(exc, pointer) from None


@router.post("/results")
async def post_results(
    job_id: uuid.UUID, body: ResultsRequest, caller: ProcessorCaller, db: Session
) -> ResultsResponse:
    """Write annotations. The server sets the provenance, revision 1 and the status: `proposal`,
    or `submitted` when the task takes its processors' outputs as they are. Posting a stored
    annotation again returns it."""
    project, job = await _job_for_writing(db, caller, job_id, body.lease)
    processor = caller.processor
    entry = await pipeline.step(db, project, processor.entry_id)
    if entry is None:
        raise ProblemError(
            409, "not-in-pipeline", "The current pipeline no longer has this processor."
        )
    bound = {binding["task"] for binding in entry.get("outputs", []) if "task" in binding}
    requested = {
        output.object_id: output
        for output in await db.scalars(
            select(JobOutput).where(JobOutput.job_id == job.id, JobOutput.kind == OutputKind.ASSET)
        )
    }
    written: list[uuid.UUID] = []
    for index, item in enumerate(body.annotations):
        pointer = f"/body/annotations/{index}"
        stored = await db.get(Annotation, item.id)
        if stored is not None:
            revision = await db.get(AnnotationRevision, (item.id, 1))
            if (
                stored.project_id != project.id
                or revision is None
                or not _same(stored, revision, item, processor, job)
            ):
                raise ProblemError(409, "id-taken", "Another object uses this ID.")
            written.append(item.id)
            continue
        if item.id in requested:
            raise ProblemError(409, "id-taken", "Another object uses this ID.")
        task_id, _ = tasks.parse_ref(item.task)
        suggested = await db.get(Cover, item.id)
        if suggested is not None:
            first = await db.get(CoverRevision, (item.id, 1))
            if (
                suggested.project_id != project.id
                or first is None
                or first.job_id != job.id
                or first.payload != item.payload.ciphertext
            ):
                raise ProblemError(409, "id-taken", "Another object uses this ID.")
            written.append(item.id)
            continue
        if item.payload.epoch != project.epoch:
            raise epoch_mismatch()
        if task_id not in bound:
            raise _invalid_output(f"{pointer}/task", "The task is not among the lease's outputs.")
        if task_id == tasks.COVERS_TASK:
            cover = await _suggest(db, project, caller, job, item, pointer)
            db.add(
                JobOutput(
                    job_id=job.id,
                    object_id=cover.id,
                    kind=OutputKind.COVER,
                    target_kind=item.target.kind,
                    target_id=item.target.id,
                    lease_id=body.lease,
                )
            )
            await covers.record(db, audit.AuditAction.COVER_SUGGEST, processor.id, cover)
            written.append(cover.id)
            continue
        await _output_target(db, project, job, item.target, f"{pointer}/target")
        for asset_index, asset_id in enumerate(item.assets or []):
            output = requested.get(asset_id)
            if output is None or (output.target_kind, output.target_id) != (
                item.target.kind,
                item.target.id,
            ):
                raise _invalid_output(
                    f"{pointer}/assets/{asset_index}",
                    "Reference only assets this job requested for the result's target.",
                )
            asset = await db.get(Asset, asset_id)
            if (
                asset is None
                or asset.deleted_at is not None
                or asset.state is not AssetState.COMPLETE
            ):
                raise ProblemError(
                    409,
                    "upload-incomplete",
                    "Upload and complete every asset a result references first.",
                    errors=[
                        InvalidParam(
                            pointer=f"{pointer}/assets/{asset_index}",
                            detail="Not uploaded and completed.",
                            code="upload-incomplete",
                        )
                    ],
                )
        await _supersede(db, project, caller, job, task_id, item.target)
        try:
            row = await service.insert_processor_result(
                db,
                project,
                annotation_id=item.id,
                processor=processor.entry_id,
                processor_version=str(processor.descriptor["version"]),
                job_id=job.id,
                parameters_hash=bytes.fromhex(item.parameters_hash),
                run=job.run_tag or b"",
                method=Method.SEMI_AUTOMATIC
                if item.method == "semi-automatic"
                else Method.AUTOMATIC,
                task_ref=item.task,
                type_=item.type,
                target=service.Target(kind=item.target.kind, id=item.target.id),
                payload=service.Payload(
                    enc=item.payload.ciphertext,
                    epoch=item.payload.epoch,
                    key_mode=KeyMode.SEALED,
                    sealed_key=item.payload.sealed_key,
                    signature=item.payload.signature,
                    statement_hash=job.statement_hash,
                ),
                assets=list(item.assets or []),
                derived_from=list(item.derived_from or []),
                site=job.site_id,
                frame=item.frame,
            )
        except ProblemError as exc:
            raise _rebased(exc, pointer) from None
        db.add(
            JobOutput(
                job_id=job.id,
                object_id=row.id,
                kind=OutputKind.ANNOTATION,
                target_kind=item.target.kind,
                target_id=item.target.id,
                lease_id=body.lease,
            )
        )
        await _audit(db, audit.AuditAction.ANNOTATION_CREATE, caller, row.id, row.site_id)
        written.append(row.id)
    await db.commit()
    rows = await db.execute(
        select(Annotation, AnnotationRevision)
        .join(
            AnnotationRevision,
            (AnnotationRevision.annotation_id == Annotation.id)
            & (AnnotationRevision.revision == Annotation.revision),
        )
        .where(Annotation.id.in_(written))
    )
    envelopes = {annotation.id: envelope(annotation, revision) for annotation, revision in rows}
    suggestions = list(await db.scalars(select(Cover).where(Cover.id.in_(written))))
    current = await covers.revisions(db, suggestions)
    envelopes |= {row.id: covers.envelope(row, current[row.id]) for row in suggestions}
    return ResultsResponse(annotations=[envelopes[annotation_id] for annotation_id in written])
