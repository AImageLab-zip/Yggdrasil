"""Patients, studies and series: create, update, tombstone and bulk-list them.

Clients create rows with the UUIDv7 they encrypted under; a retried create returns the row the
first attempt made. Writes need `data.upload` on an `active` project, lock the project row (so
the epoch they were encrypted under cannot rotate meanwhile), take a site-scoped member only to
their own site, and are audited. Reads need `data.read`.
"""

import json
import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Response
from pydantic import AfterValidator, Field, StringConstraints
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, contracts
from ygg_api.annotations import service as annotations
from ygg_api.annotations import tasks
from ygg_api.annotations.models import Annotation
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.covers.checks import remove_covers
from ygg_api.covers.models import Cover
from ygg_api.data.models import Asset, EncryptedRow, Folder, Patient, Series, Study
from ygg_api.data.rows import (
    Cursor,
    EncMeta,
    Limit,
    RowOut,
    UpdatedSince,
    existing,
    get_visible,
    page,
    parent_of,
    scoped,
)
from ygg_api.db import Session, locked_now
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.processors.schema import is_none
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.projects.models import Site
from ygg_api.schema import UUID7, ApiModel, Base64Bytes

# Patterns of `localId` and `pluginRef` in specs/common.
LocalId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")]
PluginRef = Annotated[
    str,
    StringConstraints(
        max_length=140, pattern=r"^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+@[1-9][0-9]{0,8}$"
    ),
]
Completion = Annotated[dict[LocalId, bool], Field(max_length=64)]
"""Completion flags by name."""
MAX_RECEIPT_BYTES = 16 * 1024
MAX_EXPECTED_ASSETS = 1_000_000


def _receipt(receipt: dict[str, Any]) -> dict[str, Any]:
    if len(json.dumps(receipt, separators=(",", ":"))) > MAX_RECEIPT_BYTES:
        raise ValueError(f"A receipt holds at most {MAX_RECEIPT_BYTES} bytes of JSON")
    found = contracts.validator(contracts.DEID_RECEIPT).iter_errors(receipt)
    if error := min(found, key=lambda e: [str(p) for p in e.absolute_path], default=None):
        at = "".join(f"/{part}" for part in error.absolute_path)
        raise ValueError(f"Not a deid/receipt-v1 receipt: {error.message} (at '{at}')")
    return receipt


Receipt = Annotated[dict[str, Any], AfterValidator(_receipt)]
"""A de-identification receipt (spec §7, `specs/deid/receipt-v1`), stored as plaintext."""

Reader = Annotated[ProjectAccess, allowed(Permission.DATA_READ, visitors=True)]
"""Members who read data, and visitors of a demo project (spec §9), who see only its images."""
Writer = Annotated[ProjectAccess, allowed(Permission.DATA_UPLOAD, lock=True)]


# --- Bodies -----------------------------------------------------------------------------------


class PatientIn(ApiModel):
    id: UUID7
    site_id: uuid.UUID
    enc_meta: EncMeta
    """Pseudonym code, demographics, clinical form values."""
    completion: Completion = Field(default_factory=dict)
    folder_id: uuid.UUID | None = None
    """The folder it goes into, of this project; null for none. Later moves are
    `POST …/folders/move`'s."""


class PatientUpdate(ApiModel):
    """Members present are replaced."""

    enc_meta: EncMeta | None = None
    completion: Completion | None = None


class PatientOut(RowOut):
    completion: dict[str, bool]
    folder_id: Annotated[uuid.UUID | None, Field(exclude_if=is_none)] = None
    """The folder it is in; absent for none, and for a demo project's visitors."""

    @classmethod
    def of(cls, row: Patient, access: ProjectAccess) -> PatientOut:
        return cls(
            **cls.fields(row),
            completion=row.completion,
            folder_id=None if access.visitor else row.folder_id,
        )


class StudyIn(ApiModel):
    id: UUID7
    patient_id: uuid.UUID
    ordinal: Annotated[int, Field(ge=0, le=2**31 - 1)]
    enc_meta: EncMeta
    """Shifted date, label, description."""


class StudyUpdate(ApiModel):
    enc_meta: EncMeta | None = None
    ordinal: Annotated[int, Field(ge=0, le=2**31 - 1)] | None = None


class StudyOut(RowOut):
    patient_id: uuid.UUID
    ordinal: int

    @classmethod
    def of(cls, row: Study) -> StudyOut:
        return cls(**cls.fields(row), patient_id=row.patient_id, ordinal=row.ordinal)


class SeriesIn(ApiModel):
    id: UUID7
    study_id: uuid.UUID
    modality: LocalId
    """An entry ID of the current manifest's modalities."""
    plugin: PluginRef
    """That entry's plugin and major version."""
    enc_meta: EncMeta
    """Description, acquisition parameters, the de-identified header."""
    deid_receipt: Receipt | None = None
    expected_assets: Annotated[int, Field(ge=1, le=MAX_EXPECTED_ASSETS)] | None = None
    """The source assets the upload will write: until that many are complete, the series is
    an incomplete upload, marked as such and left out of the reader's queue."""


class SeriesUpdate(ApiModel):
    enc_meta: EncMeta | None = None
    deid_receipt: Receipt | None = None
    expected_assets: Annotated[int, Field(ge=1, le=MAX_EXPECTED_ASSETS)] | None = None
    """Lowers the source assets the upload expects, never raises it: the uploader's client
    found byte-identical files in the series, which it stores once."""


class SeriesOut(RowOut):
    study_id: uuid.UUID
    modality: str
    plugin: str
    asset_count: int
    """Complete assets."""
    total_bytes: int
    """Their ciphertext bytes."""
    expected_assets: Annotated[int | None, Field(exclude_if=is_none)] = None
    """The source assets its upload stated; more than `assetCount`: an incomplete upload."""
    deid_receipt: dict[str, Any] | None
    derived_from: Annotated[uuid.UUID | None, Field(exclude_if=is_none)] = None
    """For a derived series (architecture §39): its source series, which its signed
    metadata's `derivedFrom` must repeat."""
    job: Annotated[uuid.UUID | None, Field(exclude_if=is_none)] = None
    """For a derived series: the job that wrote it."""
    processor: Annotated[uuid.UUID | None, Field(exclude_if=is_none)] = None
    """For a derived series: the registration ID of the processor that wrote it."""
    signature: Annotated[Base64Bytes | None, Field(exclude_if=is_none)] = None
    """For a derived series: the processor's output signature over `encMeta` (YGG1 1.8,
    type `entity-meta`), which members' clients verify before they open it."""
    statement_hash: Annotated[Base64Bytes | None, Field(exclude_if=is_none)] = None
    """For a derived series: the SHA-256 of its job's statement, which the signature binds."""
    chained_at: Annotated[datetime | None, Field(exclude_if=is_none)] = None
    """For a derived series: when its on-upload processors were started."""

    @classmethod
    def of(cls, row: Series) -> SeriesOut:
        return cls(
            **cls.fields(row),
            study_id=row.study_id,
            modality=row.modality,
            plugin=row.plugin,
            asset_count=row.asset_count,
            total_bytes=row.total_bytes,
            expected_assets=row.expected_assets,
            deid_receipt=row.deid_receipt,
            derived_from=row.derived_from_series_id,
            job=row.job_id,
            processor=row.creator_processor_id,
            signature=row.signature,
            statement_hash=row.statement_hash,
            chained_at=row.chained_at,
        )


class PatientPage(ApiModel):
    items: list[PatientOut]
    next: str | None
    """Cursor of the next page; null on the last."""


class StudyPage(ApiModel):
    items: list[StudyOut]
    next: str | None


class SeriesPage(ApiModel):
    items: list[SeriesOut]
    next: str | None


# --- Helpers ----------------------------------------------------------------------------------


async def _record(
    db: AsyncSession, action: audit.AuditAction, auth: CurrentAuth, row: EncryptedRow
) -> None:
    await audit.append(
        db,
        action,
        actor_id=auth.user.id,
        object_id=row.id,
        project_id=row.project_id,
        site_id=row.site_id,
    )


async def _created[R: EncryptedRow](
    db: AsyncSession,
    response: Response,
    row: R,
    action: audit.AuditAction,
    auth: CurrentAuth,
) -> R:
    db.add(row)
    await db.flush()
    await _record(db, action, auth, row)
    await db.commit()
    await db.refresh(row)
    response.status_code = 201
    return row


async def _tombstone(
    db: AsyncSession, model: type[EncryptedRow], moment: datetime, *where: Any
) -> None:
    """Tombstone the live rows matching ``where`` at ``moment``: a `locked_now` time, taken
    after the project lock, so the purge never deletes an object while an upload URL issued
    before the deletion took effect still works."""
    await db.execute(
        update(model)
        .where(model.deleted_at.is_(None), *where)
        .values(deleted_at=moment, updated_at=moment)
    )


def _studies_of(patient_id: uuid.UUID) -> Any:
    return select(Study.id).where(Study.patient_id == patient_id).scalar_subquery()


def derived_series() -> ProblemError:
    return ProblemError(
        409,
        "derived-series",
        "A processor wrote this series: its metadata and source assets are its own; delete it "
        "instead.",
    )


async def derivatives(db: AsyncSession, series_ids: list[uuid.UUID]) -> list[Series]:
    """The live series derived from ``series_ids``, and from those in turn (architecture §39),
    pending ones included."""
    found: list[Series] = []
    frontier, seen = list(series_ids), set(series_ids)
    while frontier:
        rows = list(
            await db.scalars(
                select(Series).where(
                    Series.derived_from_series_id.in_(frontier), Series.deleted_at.is_(None)
                )
            )
        )
        rows = [row for row in rows if row.id not in seen]
        seen.update(row.id for row in rows)
        found += rows
        frontier = [row.id for row in rows]
    return found


def _series_of_studies(study_ids: Any) -> Any:
    return select(Series.id).where(Series.study_id.in_(study_ids)).scalar_subquery()


async def _check_entry(db: AsyncSession, access: ProjectAccess, modality: str, plugin: str) -> None:
    """A series' modality names an entry of the current manifest, and its plugin that entry's."""
    project = access.project
    document = await tasks.manifest(db, project.id, project.manifest_version or 0)
    entries = {entry["id"]: entry for entry in (document or {}).get("modalities", [])}
    entry = entries.get(modality)
    if entry is None:
        detail = "The current manifest has no such modality entry."
        raise ProblemError(
            422,
            "unknown-modality",
            detail,
            errors=[InvalidParam(pointer="/body/modality", detail=detail, code="unknown-modality")],
        )
    if entry["plugin"] != plugin:
        detail = f"Modality entry {modality!r} uses {entry['plugin']}."
        raise ProblemError(
            422,
            "plugin-mismatch",
            detail,
            errors=[InvalidParam(pointer="/body/plugin", detail=detail, code="plugin-mismatch")],
        )


router = APIRouter(prefix="/projects/{project_id}", tags=["data"])


# --- Patients ---------------------------------------------------------------------------------


@router.post("/patients", status_code=201, responses={200: {"description": "Already created"}})
async def create_patient(
    body: PatientIn, response: Response, access: Writer, auth: CurrentAuth, db: Session
) -> PatientOut:
    """Create a patient in a site; a retry with the same ID returns the first one (200)."""
    # The site first: another site's ID gets the answer a new ID there gets.
    access.check_site(body.site_id)
    if found := await existing(db, Patient, access, body.id, site_id=body.site_id):
        response.status_code = 200
        return PatientOut.of(found, access)
    site = await db.get(Site, body.site_id)
    if site is None or site.project_id != access.project.id:
        raise ProblemError(422, "unknown-site", "The project has no such site.")
    if body.folder_id is not None:
        folder = await db.get(Folder, body.folder_id)
        if folder is None or folder.project_id != access.project.id:
            raise ProblemError(422, "unknown-folder", "The project has no such folder.")
    row = Patient(
        id=body.id,
        project_id=access.project.id,
        site_id=body.site_id,
        completion=body.completion,
        folder_id=body.folder_id,
    )
    body.enc_meta.store(row, access.project)
    created = await _created(db, response, row, audit.AuditAction.PATIENT_CREATE, auth)
    return PatientOut.of(created, access)


@router.get("/patients")
async def list_patients(
    access: Reader,
    db: Session,
    updated_since: UpdatedSince,
    cursor: Cursor = None,
    limit: Limit = 500,
) -> PatientPage:
    """The patients the caller may see, in `(updatedAt, id)` order."""
    rows, next_ = await page(db, scoped(Patient, access), Patient, updated_since, cursor, limit)
    return PatientPage(items=[PatientOut.of(row, access) for row in rows], next=next_)


@router.get("/patients/{patient_id}")
async def get_patient(patient_id: uuid.UUID, access: Reader, db: Session) -> PatientOut:
    return PatientOut.of(await get_visible(db, Patient, access, patient_id, what="patient"), access)


@router.patch("/patients/{patient_id}")
async def update_patient(
    patient_id: uuid.UUID, body: PatientUpdate, access: Writer, auth: CurrentAuth, db: Session
) -> PatientOut:
    row = await get_visible(db, Patient, access, patient_id, what="patient")
    if body.enc_meta is not None:
        body.enc_meta.store(row, access.project)
    if body.completion is not None:
        row.completion = body.completion
    await _record(db, audit.AuditAction.PATIENT_UPDATE, auth, row)
    await db.commit()
    await db.refresh(row)
    return PatientOut.of(row, access)


@router.delete("/patients/{patient_id}", status_code=204)
async def delete_patient(
    patient_id: uuid.UUID, access: Writer, auth: CurrentAuth, db: Session
) -> Response:
    """Tombstone a patient with its studies, series, assets and annotations."""
    row = await get_visible(db, Patient, access, patient_id, what="patient")
    studies = _studies_of(row.id)
    moment = await locked_now(db)
    await _tombstone(
        db,
        Asset,
        moment,
        Asset.series_id.in_(_series_of_studies(studies))
        | Asset.study_id.in_(studies)
        | (Asset.patient_id == row.id),
    )
    await _tombstone(db, Series, moment, Series.study_id.in_(studies))
    await _tombstone(db, Study, moment, Study.patient_id == row.id)
    await _tombstone(db, Patient, moment, Patient.id == row.id)
    await annotations.tombstone(db, Annotation.patient_id == row.id, at=moment)
    await remove_covers(db, moment, Cover.series_id.in_(_series_of_studies(studies)))
    await _record(db, audit.AuditAction.PATIENT_DELETE, auth, row)
    await db.commit()
    return Response(status_code=204)


# --- Studies ----------------------------------------------------------------------------------


@router.post("/studies", status_code=201, responses={200: {"description": "Already created"}})
async def create_study(
    body: StudyIn, response: Response, access: Writer, auth: CurrentAuth, db: Session
) -> StudyOut:
    """Create a study of a patient; a retry with the same ID returns the first one (200)."""
    if found := await existing(db, Study, access, body.id, patient_id=body.patient_id):
        response.status_code = 200
        return StudyOut.of(found)
    patient = await parent_of(db, Patient, access, body.patient_id, what="patient")
    row = Study(
        id=body.id,
        project_id=patient.project_id,
        site_id=patient.site_id,
        patient_id=patient.id,
        ordinal=body.ordinal,
    )
    body.enc_meta.store(row, access.project)
    return StudyOut.of(await _created(db, response, row, audit.AuditAction.STUDY_CREATE, auth))


@router.get("/studies")
async def list_studies(
    access: Reader,
    db: Session,
    updated_since: UpdatedSince,
    patient_id: Annotated[uuid.UUID | None, Query(alias="patientId")] = None,
    cursor: Cursor = None,
    limit: Limit = 500,
) -> StudyPage:
    """The studies the caller may see (of one patient with `patientId`)."""
    query = scoped(Study, access)
    if patient_id is not None:
        query = query.where(Study.patient_id == patient_id)
    rows, next_ = await page(db, query, Study, updated_since, cursor, limit)
    return StudyPage(items=[StudyOut.of(row) for row in rows], next=next_)


@router.get("/studies/{study_id}")
async def get_study(study_id: uuid.UUID, access: Reader, db: Session) -> StudyOut:
    return StudyOut.of(await get_visible(db, Study, access, study_id, what="study"))


@router.patch("/studies/{study_id}")
async def update_study(
    study_id: uuid.UUID, body: StudyUpdate, access: Writer, auth: CurrentAuth, db: Session
) -> StudyOut:
    row = await get_visible(db, Study, access, study_id, what="study")
    if body.enc_meta is not None:
        body.enc_meta.store(row, access.project)
    if body.ordinal is not None:
        row.ordinal = body.ordinal
    await _record(db, audit.AuditAction.STUDY_UPDATE, auth, row)
    await db.commit()
    await db.refresh(row)
    return StudyOut.of(row)


@router.delete("/studies/{study_id}", status_code=204)
async def delete_study(
    study_id: uuid.UUID, access: Writer, auth: CurrentAuth, db: Session
) -> Response:
    """Tombstone a study with its series, assets and annotations."""
    row = await get_visible(db, Study, access, study_id, what="study")
    series = select(Series.id).where(Series.study_id == row.id).scalar_subquery()
    moment = await locked_now(db)
    await _tombstone(db, Asset, moment, Asset.series_id.in_(series) | (Asset.study_id == row.id))
    await _tombstone(db, Series, moment, Series.study_id == row.id)
    await _tombstone(db, Study, moment, Study.id == row.id)
    await annotations.tombstone(db, Annotation.study_id == row.id, at=moment)
    await remove_covers(db, moment, Cover.series_id.in_(series))
    await _record(db, audit.AuditAction.STUDY_DELETE, auth, row)
    await db.commit()
    return Response(status_code=204)


# --- Series -----------------------------------------------------------------------------------


@router.post("/series", status_code=201, responses={200: {"description": "Already created"}})
async def create_series(
    body: SeriesIn, response: Response, access: Writer, auth: CurrentAuth, db: Session
) -> SeriesOut:
    """Create a series in a study; a retry with the same ID returns the first one (200)."""
    if found := await existing(db, Series, access, body.id, study_id=body.study_id):
        response.status_code = 200
        return SeriesOut.of(found)
    study = await parent_of(db, Study, access, body.study_id, what="study")
    await _check_entry(db, access, body.modality, body.plugin)
    row = Series(
        id=body.id,
        project_id=study.project_id,
        site_id=study.site_id,
        study_id=study.id,
        modality=body.modality,
        plugin=body.plugin,
        deid_receipt=body.deid_receipt,
        expected_assets=body.expected_assets,
    )
    body.enc_meta.store(row, access.project)
    return SeriesOut.of(await _created(db, response, row, audit.AuditAction.SERIES_CREATE, auth))


@router.get("/series")
async def list_series(
    access: Reader,
    db: Session,
    updated_since: UpdatedSince,
    study_id: Annotated[uuid.UUID | None, Query(alias="studyId")] = None,
    chain: Annotated[
        Literal["pending"] | None,
        Query(
            description="`pending`: only derived series whose on-upload processors were not "
            "started yet (architecture §39)."
        ),
    ] = None,
    cursor: Cursor = None,
    limit: Limit = 500,
) -> SeriesPage:
    """The series the caller may see (of one study with `studyId`)."""
    query = scoped(Series, access)
    if study_id is not None:
        query = query.where(Series.study_id == study_id)
    if chain == "pending":
        query = query.where(Series.derived_from_series_id.is_not(None), Series.chained_at.is_(None))
    rows, next_ = await page(db, query, Series, updated_since, cursor, limit)
    return SeriesPage(items=[SeriesOut.of(row) for row in rows], next=next_)


@router.get("/series/{series_id}")
async def get_series(series_id: uuid.UUID, access: Reader, db: Session) -> SeriesOut:
    return SeriesOut.of(await get_visible(db, Series, access, series_id, what="series"))


@router.patch("/series/{series_id}")
async def update_series(
    series_id: uuid.UUID, body: SeriesUpdate, access: Writer, auth: CurrentAuth, db: Session
) -> SeriesOut:
    row = await get_visible(db, Series, access, series_id, what="series")
    if row.derived:
        raise derived_series()
    if body.enc_meta is not None:
        body.enc_meta.store(row, access.project)
    if "deid_receipt" in body.model_fields_set:
        row.deid_receipt = body.deid_receipt
    if body.expected_assets is not None and body.expected_assets != row.expected_assets:
        if row.expected_assets is None or body.expected_assets > row.expected_assets:
            raise ProblemError(
                422,
                "expected-assets",
                "The expected asset count can only be lowered, on a series that states one.",
            )
        row.expected_assets = body.expected_assets
    await _record(db, audit.AuditAction.SERIES_UPDATE, auth, row)
    await db.commit()
    await db.refresh(row)
    return SeriesOut.of(row)


@router.delete("/series/{series_id}", status_code=204)
async def delete_series(
    series_id: uuid.UUID, access: Writer, auth: CurrentAuth, db: Session
) -> Response:
    """Tombstone a series with its assets and annotations, and the series derived from it
    (and from those) with theirs: a derivative of deleted data goes with it (§39)."""
    row = await get_visible(db, Series, access, series_id, what="series")
    moment = await locked_now(db)
    gone = [row, *await derivatives(db, [row.id])]
    ids = [series.id for series in gone]
    await _tombstone(db, Asset, moment, Asset.series_id.in_(ids))
    await _tombstone(db, Series, moment, Series.id.in_(ids))
    await annotations.tombstone(db, Annotation.series_id.in_(ids), at=moment)
    await remove_covers(db, moment, Cover.series_id.in_(ids))
    for series in gone:
        await _record(db, audit.AuditAction.SERIES_DELETE, auth, series)
    await db.commit()
    return Response(status_code=204)


@router.post("/series/{series_id}/chained")
async def chain_series(
    series_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.JOBS_RUN, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> SeriesOut:
    """Record that the caller's client started the on-upload processors of a derived series
    (chaining, architecture §39), which then leaves `chain=pending` listings; repeating it
    changes nothing."""
    row = await get_visible(db, Series, access, series_id, what="series")
    if not row.derived:
        raise ProblemError(409, "not-derived", "Only a derived series is chained.")
    if row.chained_at is None:
        row.chained_at = await locked_now(db)
        await _record(db, audit.AuditAction.SERIES_CHAIN, auth, row)
        await db.commit()
        await db.refresh(row)
    return SeriesOut.of(row)
