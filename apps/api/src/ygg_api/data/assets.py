"""Assets: encrypted objects that clients move to and from storage with presigned URLs.

The API never sees an asset's bytes. An upload is:

1. **Slots** (`POST …/assets`): a batch of assets, each with its ciphertext size and SHA-256 and
   its `enc_meta`. The server checks the epoch and the storage quota (bytes of every live asset,
   pending ones included), records the assets as `pending` with their creator and answers per
   asset with a presigned PUT, or, at or above the multipart threshold, a multipart upload with
   one presigned URL per part. Asking again for a pending asset re-issues its URLs, to its
   creator only (others get `id-taken`, as for any ID in use), and starts a new multipart
   upload if storage dropped the old one.
2. **Transfer** straight to storage, under `p/{project_id}/a/{asset_id}`. The URLs sign the
   length of what they store, and a single PUT also its SHA-256, so storage refuses any
   other bytes and a URL can never replace a completed object.
3. **Completion** (`POST …/assets/{id}/complete`, by the creator): the server completes a
   multipart upload from ListParts, checks the object's size with HEAD and its SHA-256 (the
   checksum storage verified on a single PUT; for multipart uploads, it reads the object), checks
   the quota again, and marks the asset `complete`. An object of the wrong size
   (`size-mismatch`) or digest (`checksum-mismatch`) is deleted (or its upload aborted), so the
   client can ask for a slot again and re-upload.

Downloads are presigned GET URLs with a short lifetime; they serve HTTP Range requests, so
viewers fetch only the chunks they need (specs/ygg1 §3).

Processors upload their outputs through the processor API (``processors.outputs``), which
reuses the slot, completion and quota helpers here; their assets are `derived`, `sealed` and
carry no `enc_meta` (it is empty).

**Roles.** `source` assets are uploaded data (`data.upload`); `derived` ones hold dense
annotation data such as labelmaps (`annotations.write`, architecture §8). Derived assets are
filed under the series of the annotation that will reference them, and are left out of that
series' `assetCount`, `totalBytes` and asset lists: clients reach them through the annotation.
They share the upload, completion, quota, download and deletion paths.

**Thumbnails and example images**. A `thumbnail` is a series' small picture, made by the
uploader's client at ingest (`data.upload`): filed under the series, left out of its counts and
of the default listing (`role=thumbnail` lists them). An `example` is an example image of a
label guideline (`manifest.edit`): it belongs to the project, with no parent row and no site, so
every member of any site reads it (`role=example` lists them); the manifest names it. A
`banner` is the project's banner image (`manifest.edit`), the project's as an example image is:
completing one makes it the project's (`bannerAssetId`) and tombstones the one before, and
deleting it leaves the project without one.

**Deleting a derived asset** (review finding M7): one that a revision of a live
annotation names is in use (409 `asset-in-use`), whoever asks; otherwise only the member who
reserved it, or an admin (`members.manage`, or `processors.manage` for a processor's output),
deletes it.
"""

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Annotated, Literal, Self

from botocore.exceptions import ClientError
from fastapi import APIRouter, Query, Response
from pydantic import Field, model_validator
from sqlalchemy import Select, exists, func, or_, select, update
from sqlalchemy.dialects.postgresql import array
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.annotations import independence
from ygg_api.annotations import service as annotations
from ygg_api.annotations.models import Annotation, AnnotationRevision, RevisionStatus
from ygg_api.auth import ratelimit
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.covers.checks import remove_covers, reopen
from ygg_api.covers.models import Cover
from ygg_api.data.models import (
    PROJECT_ROLES,
    Asset,
    AssetRole,
    AssetState,
    Patient,
    Series,
    Study,
)
from ygg_api.data.routes import Reader, derived_series
from ygg_api.data.rows import (
    Cursor,
    EncMeta,
    Limit,
    RowOut,
    UpdatedSince,
    existing,
    not_in_pending_series,
    page,
    scoped,
    visitor_assets,
)
from ygg_api.db import Session, locked_now
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.exports import quota as export_quota
from ygg_api.processors.schema import is_none
from ygg_api.projects.authz import Permission, ProjectAccess, require
from ygg_api.projects.epochs import check_current
from ygg_api.projects.models import Project
from ygg_api.schema import UUID7, ApiModel, Base64Bytes, byte_length
from ygg_api.settings import Settings
from ygg_api.storage import AppStorage, Storage, is_no_such_upload, put_headers, stored_sha256
from yggdrasil_processor.crypto import CHUNK_SIZE, HEADER_BYTES, TAG_BYTES

if TYPE_CHECKING:
    from mypy_boto3_s3.type_defs import PartTypeDef

MAX_PARTS = 10_000
"""S3's limit on the parts of one multipart upload."""
MAX_BATCH = 1000
ROLE_PERMISSIONS = {
    AssetRole.SOURCE: Permission.DATA_UPLOAD,
    AssetRole.DERIVED: Permission.ANNOTATIONS_WRITE,
    AssetRole.THUMBNAIL: Permission.DATA_UPLOAD,
    AssetRole.EXAMPLE: Permission.MANIFEST_EDIT,
    AssetRole.BANNER: Permission.MANIFEST_EDIT,
}
"""What writing an asset of each role takes."""


def object_key(project_id: uuid.UUID, asset_id: uuid.UUID) -> str:
    """Storage keys carry no meaning (architecture §8)."""
    return f"p/{project_id}/a/{asset_id}"


def is_container_length(size: int) -> bool:
    """Whether a YGG1 container (specs/ygg1 §3) can be ``size`` bytes long: a header, then
    full chunks and a final chunk that is non-empty unless it is the only one."""
    sealed_chunk = CHUNK_SIZE + TAG_BYTES
    full, rest = divmod(size - HEADER_BYTES, sealed_chunk)
    if size - HEADER_BYTES < TAG_BYTES:
        return False
    return (rest == 0 and full >= 1) or rest > TAG_BYTES or (rest == TAG_BYTES and full == 0)


# --- Bodies -----------------------------------------------------------------------------------


class AssetIn(ApiModel):
    id: UUID7
    series_id: uuid.UUID | None = None
    """The series the asset is filed under. A derived asset whose annotation is about a study or
    a patient (an attachment) names `studyId` or `patientId` instead: exactly one."""
    study_id: uuid.UUID | None = None
    patient_id: uuid.UUID | None = None
    size: Annotated[int, Field(ge=HEADER_BYTES + TAG_BYTES)]
    """Ciphertext bytes: the whole YGG1 container."""
    sha256: Annotated[Base64Bytes, byte_length(32, 32)]
    """SHA-256 of the ciphertext."""
    chunk_size: Literal[65536] = 65536
    enc_meta: EncMeta
    """MIME type and original structure."""
    role: AssetRole = Field(default_factory=lambda: AssetRole.SOURCE)
    """`source` (the default) for uploaded data; `derived` for data an annotation body will
    reference, filed under its target series (or its target study or patient); `thumbnail` for
    a series' thumbnail, filed under it; `example` for an example image of a label guideline
    and `banner` for the project's banner image, filed under no row."""

    @model_validator(mode="after")
    def _one_parent(self) -> Self:
        parents = sum(
            parent is not None for parent in (self.series_id, self.study_id, self.patient_id)
        )
        if self.role in PROJECT_ROLES:
            if parents != 0:
                raise ValueError("Example images and banners name no parent.")
            return self
        if parents != 1:
            raise ValueError("Name exactly one of seriesId, studyId and patientId.")
        if self.series_id is None and self.role is not AssetRole.DERIVED:
            raise ValueError("Source assets and thumbnails belong to a series.")
        return self


class SlotRequest(ApiModel):
    assets: Annotated[list[AssetIn], Field(min_length=1, max_length=MAX_BATCH)]


class PutUpload(ApiModel):
    method: Literal["put"] = "put"
    url: str
    """PUT the whole container here."""
    headers: dict[str, str]
    """Headers the PUT must carry: the URL signs its `Content-Type` and the container's SHA-256
    (`x-amz-checksum-sha256`), besides its length."""


class PartUrl(ApiModel):
    number: int
    url: str


class MultipartUpload(ApiModel):
    method: Literal["multipart"] = "multipart"
    part_size: int
    """Bytes of every part but the last, which holds the rest."""
    parts: list[PartUrl]
    """PUT part `number` to its URL, in any order; keep nothing from the responses. Each URL
    signs its part's length."""


class Slot(ApiModel):
    id: uuid.UUID
    upload: Annotated[PutUpload | MultipartUpload, Field(discriminator="method")]


class Slots(ApiModel):
    expires_at: datetime
    """When the URLs stop working; ask again for fresh ones."""
    slots: list[Slot]


class StoredAssetMeta(EncMeta):
    """An asset's encrypted metadata as stored; `enc` is empty for assets a processor wrote,
    since the processor API carries none (the referencing annotation's body describes them)."""

    enc: Base64Bytes


class AssetOut(RowOut):
    site_id: uuid.UUID | None  # type: ignore[assignment]
    """The site of the asset's parent; null for an example image or a banner."""
    enc_meta: StoredAssetMeta
    series_id: uuid.UUID | None
    """The series the asset is filed under; null for an attachment of a study or a patient."""
    study_id: uuid.UUID | None
    """An attachment's study, when it is filed under one."""
    patient_id: uuid.UUID | None
    """An attachment's patient, when it is filed under one."""
    size: int
    sha256: Base64Bytes
    chunk_size: int
    state: AssetState
    role: AssetRole
    signature: Base64Bytes | None
    """The processor's output signature over the sealed key and the container's header
    (specs/ygg1 §6.2) for a processor's output; null for members' assets (and for processor
    outputs from before outputs were signed, which clients show as unverifiable)."""
    statement_hash: Base64Bytes | None
    """For a processor's output written since YGG1 1.3: the SHA-256 of the statement of the job
    that wrote it, which its signature (version 2, specs/ygg1 §6.2) binds."""
    meta_signature: Annotated[Base64Bytes | None, Field(exclude_if=is_none)] = None
    """For an asset of a derived series (YGG1 1.8, architecture §39): the processor's output
    signature over `encMeta` (type `entity-meta`), under the same sealed key."""

    @classmethod
    def of(cls, row: Asset) -> AssetOut:
        return cls(
            **cls.fields(row, StoredAssetMeta),
            series_id=row.series_id,
            study_id=row.study_id,
            patient_id=row.patient_id,
            size=row.size,
            sha256=row.sha256,
            chunk_size=row.chunk_size,
            state=row.state,
            role=row.role,
            signature=row.signature,
            statement_hash=row.statement_hash,
            meta_signature=row.meta_signature,
        )


ListedRole = Literal["source", "thumbnail", "example"]
"""The roles `GET …/assets` lists; derived assets are reached through annotations."""


class AssetPage(ApiModel):
    items: list[AssetOut]
    next: str | None


class DownloadRequest(ApiModel):
    ids: Annotated[list[uuid.UUID], Field(min_length=1, max_length=MAX_BATCH)]


class Download(ApiModel):
    id: uuid.UUID
    url: str
    """GET the container, or byte ranges of it, here."""


class Downloads(ApiModel):
    expires_at: datetime
    downloads: list[Download]


# --- Helpers ----------------------------------------------------------------------------------


async def storage_used(db: AsyncSession, project: Project, *, complete_only: bool) -> int:
    """What the storage quota counts: ciphertext bytes of the project's live assets (or of its
    complete ones), plus its live export archives on the host, reservations included (one
    quota for both; architecture §18)."""
    assets = select(func.coalesce(func.sum(Asset.size), 0)).where(
        Asset.project_id == project.id, Asset.deleted_at.is_(None)
    )
    if complete_only:
        assets = assets.where(Asset.state == AssetState.COMPLETE)
    total = assets.scalar_subquery() + export_quota.used_bytes(project.id)
    return int(await db.scalar(select(total)) or 0)


def over_quota(project: Project, used: int, adding: int) -> ProblemError:
    return ProblemError(
        409,
        "quota-exceeded",
        f"The project stores {used} of {project.quota_storage_bytes} bytes; "
        f"{adding} more do not fit.",
    )


def upload_for(storage: Storage, settings: Settings, row: Asset) -> PutUpload | MultipartUpload:
    """Fresh URLs for a pending asset, each bound to the bytes it may store."""
    if row.upload_id is None:
        return PutUpload(
            url=storage.presign_put(row.object_key, row.size, row.sha256),
            headers=put_headers(row.sha256),
        )
    part_size = settings.upload_part_size_bytes
    count = -(-row.size // part_size)
    return MultipartUpload(
        part_size=part_size,
        parts=[
            PartUrl(
                number=number,
                url=storage.presign_upload_part(
                    row.object_key,
                    row.upload_id,
                    number,
                    min(part_size, row.size - (number - 1) * part_size),
                ),
            )
            for number in range(1, count + 1)
        ],
    )


async def prepare_upload(storage: Storage, settings: Settings, row: Asset) -> None:
    """Give a pending asset at or above the multipart threshold a live multipart upload.

    A re-issued slot whose upload storage no longer has (the purge's stale-upload sweep or the
    bucket's lifecycle rule aborted it) gets a new one; its parts must be uploaded again."""
    if row.size < settings.upload_multipart_threshold_bytes:
        return
    if row.upload_id is not None:
        try:
            await storage.list_parts(row.object_key, row.upload_id)
            return
        except ClientError as exc:
            if not is_no_such_upload(exc):
                raise
        row.upload_id = None
    if row.upload_id is None:
        row.upload_id = await storage.create_multipart_upload(row.object_key)


def mine(
    row: Asset, *, user_id: uuid.UUID | None = None, processor_id: uuid.UUID | None = None
) -> bool:
    """Whether the caller reserved this asset (review finding L5)."""
    if user_id is not None:
        return row.creator_user_id == user_id
    return processor_id is not None and row.creator_processor_id == processor_id


def _bad(index: int, member: str, slug: str, detail: str) -> ProblemError:
    pointer = f"/body/assets/{index}/{member}"
    return ProblemError(
        422, slug, detail, errors=[InvalidParam(pointer=pointer, detail=detail, code=slug)]
    )


@dataclass(frozen=True)
class Refusal:
    """Why completion refused the stored object (after dropping it)."""

    status: int
    slug: Literal["size-mismatch", "checksum-mismatch"]
    detail: str

    def problem(self) -> ProblemError:
        return ProblemError(self.status, self.slug, self.detail)


async def finish_upload(storage: Storage, row: Asset) -> Refusal | None:
    """Complete the object of a pending asset. Returns why its size or SHA-256 is wrong, after
    deleting it, or None when the object holds exactly the declared bytes."""
    multipart = row.upload_id is not None
    if row.upload_id is not None:
        try:
            parts: list[PartTypeDef] | None = await storage.list_parts(
                row.object_key, row.upload_id
            )
        except ClientError as exc:
            if not is_no_such_upload(exc):
                raise
            parts = None  # Completed by an earlier attempt that did not commit.
        if parts is not None:
            numbers = [part["PartNumber"] for part in parts]
            uploaded = sum(part["Size"] for part in parts)
            if uploaded > row.size:
                await storage.abort_multipart_upload(row.object_key, row.upload_id)
                row.upload_id = None
                detail = f"The parts hold {uploaded} bytes; the slot declared {row.size}."
                return Refusal(422, "size-mismatch", detail)
            if uploaded < row.size or numbers != list(range(1, len(parts) + 1)):
                raise ProblemError(409, "upload-incomplete", "Upload every part before completing.")
            await storage.complete_multipart_upload(
                row.object_key,
                row.upload_id,
                [{"ETag": part["ETag"], "PartNumber": part["PartNumber"]} for part in parts],
            )
    head = await storage.head(row.object_key)
    if head is None:
        raise ProblemError(409, "upload-incomplete", "Upload the bytes before completing.")
    if head["ContentLength"] != row.size:
        await storage.delete(row.object_key)
        row.upload_id = None
        detail = f"The object holds {head['ContentLength']} bytes; the slot declared {row.size}."
        return Refusal(422, "size-mismatch", detail)
    # A single PUT carried the signed checksum, which storage verified against the body; a
    # multipart object (or one written some other way) is read and hashed here.
    digest = None if multipart else stored_sha256(head)
    if digest is None:
        digest = await storage.sha256(row.object_key)
    if digest != row.sha256:
        await storage.delete(row.object_key)
        row.upload_id = None
        return Refusal(409, "checksum-mismatch", "The object's SHA-256 is not the slot's.")
    return None


async def count_in_series(db: AsyncSession, row: Asset, sign: int) -> None:
    """Count a complete asset in (or out of) its series, unless it is derived."""
    if row.role is not AssetRole.SOURCE:
        return
    if sign > 0:
        await reopen(db, row.series_id)
    await db.execute(
        update(Series)
        .where(Series.id == row.series_id)
        .values(
            asset_count=Series.asset_count + sign,
            # A deleted asset is no longer expected either (null stays null).
            **({"expected_assets": Series.expected_assets - 1} if sign < 0 else {}),
            total_bytes=Series.total_bytes + sign * row.size,
            updated_at=func.now(),
        )
    )


async def readable(db: AsyncSession, access: ProjectAccess) -> Select[Asset]:
    """Assets of the project the caller may read: its site scope's, and the project's example
    images and banners, which belong to no site.

    Derived assets (masks) follow the annotations that name them: a member who does not see
    every annotation (independent reading, withheld AI help, `independence.visible_to`) reads
    their own and those a revision of an annotation they may see names, as the annotation routes
    would show them (audit SEC-07), never through another reader's earlier draft revision
    (SEC-15). Visitors already get the stricter `visitor_assets`."""
    query = select(Asset).where(Asset.project_id == access.project.id, not_in_pending_series())
    if access.site_scope is not None:
        query = query.where(or_(Asset.site_id == access.site_scope, Asset.role.in_(PROJECT_ROLES)))
    if access.visitor:
        return query.where(visitor_assets(access.project))
    user_id = access.membership.user_id
    shown = await independence.visible_to(db, access, user_id)
    if shown is not None:
        named = exists().where(
            Annotation.project_id == access.project.id,
            Annotation.deleted_at.is_(None),
            AnnotationRevision.annotation_id == Annotation.id,
            AnnotationRevision.assets.contains(array([Asset.id])),
            or_(
                AnnotationRevision.status != RevisionStatus.DRAFT,
                AnnotationRevision.revision == Annotation.revision,
                Annotation.author_user_id == user_id,
            ),
            shown,
        )
        query = query.where(
            or_(Asset.role != AssetRole.DERIVED, Asset.creator_user_id == user_id, named)
        )
    return query


async def _writing(
    db: AsyncSession, auth: CurrentAuth, project_id: uuid.UUID, asset_id: uuid.UUID
) -> tuple[ProjectAccess, Asset]:
    """The project row locked and a live asset the caller may write, given its role."""
    access = await require(db, auth.user, Permission.DATA_READ, project_id, lock=True)
    if not access.permissions & set(ROLE_PERMISSIONS.values()):
        raise ProblemError(403, "forbidden", "Your role does not allow writing assets.")
    row = await _readable_row(db, access, asset_id)
    access.demand(ROLE_PERMISSIONS[row.role])
    return access, row


async def _readable_row(db: AsyncSession, access: ProjectAccess, asset_id: uuid.UUID) -> Asset:
    query = await readable(db, access)
    row = await db.scalar(query.where(Asset.id == asset_id, Asset.deleted_at.is_(None)))
    if row is None:
        raise ProblemError(404, "not-found", "No such asset.")
    return row


router = APIRouter(prefix="/projects/{project_id}/assets", tags=["data"])


# --- Upload -----------------------------------------------------------------------------------


@router.post("", status_code=201)
async def request_slots(
    body: SlotRequest,
    project_id: uuid.UUID,
    auth: CurrentAuth,
    db: Session,
    storage: AppStorage,
    settings: AppSettings,
) -> Slots:
    """Reserve assets and get the URLs to upload them (or fresh URLs for pending ones the caller
    reserved).

    Source assets need `data.upload`, derived ones `annotations.write`."""
    first, *others = sorted({asset.role for asset in body.assets})
    access = await require(db, auth.user, ROLE_PERMISSIONS[first], project_id, lock=True)
    for role in others:
        access.demand(ROLE_PERMISSIONS[role])
    project = access.project
    max_size = settings.upload_part_size_bytes * MAX_PARTS
    seen: set[uuid.UUID] = set()
    for index, asset in enumerate(body.assets):
        if asset.id in seen:
            raise _bad(index, "id", "duplicate-id", "Each asset appears once per request.")
        seen.add(asset.id)
        if not is_container_length(asset.size) or asset.size > max_size:
            raise _bad(
                index,
                "size",
                "invalid-size",
                f"Not the size of a YGG1 container of at most {max_size} bytes.",
            )
        check_current(project, asset.enc_meta.epoch)

    parents: dict[uuid.UUID, Series | Study | Patient] = {}
    models: tuple[type[Series] | type[Study] | type[Patient], ...] = (Series, Study, Patient)
    for model, ids in zip(
        models,
        (
            {asset.series_id for asset in body.assets},
            {asset.study_id for asset in body.assets},
            {asset.patient_id for asset in body.assets},
        ),
        strict=True,
    ):
        wanted = [id_ for id_ in ids if id_ is not None]
        if wanted:
            found_parents = await db.scalars(
                scoped(model, access).where(model.id.in_(wanted), model.deleted_at.is_(None))
            )
            for found_parent in found_parents:
                parents[found_parent.id] = found_parent
    used = await storage_used(db, project, complete_only=False)
    rows: list[Asset] = []
    adding = 0
    for index, asset in enumerate(body.assets):
        site_id: uuid.UUID | None = None
        if asset.role not in PROJECT_ROLES:  # An example image or a banner has no parent.
            member, kind, parent_id = (
                ("seriesId", Series, asset.series_id)
                if asset.series_id is not None
                else ("studyId", Study, asset.study_id)
                if asset.study_id is not None
                else ("patientId", Patient, asset.patient_id)
            )
            parent = parents.get(parent_id) if parent_id is not None else None
            if parent is None or not isinstance(parent, kind):
                what = {"seriesId": "series", "studyId": "study", "patientId": "patient"}[member]
                raise _bad(index, member, f"unknown-{what}", f"No such {what} in this project.")
            # A derived series' content is its processor's (architecture §39); members file
            # only their annotations' derived assets (masks) under it.
            if (
                isinstance(parent, Series)
                and parent.derived
                and asset.role is not AssetRole.DERIVED
            ):
                raise derived_series()
            site_id = parent.site_id
        found = await existing(
            db,
            Asset,
            access,
            asset.id,
            series_id=asset.series_id,
            study_id=asset.study_id,
            patient_id=asset.patient_id,
            size=asset.size,
            sha256=asset.sha256,
            role=asset.role,
        )
        if found is not None:
            if found.state is AssetState.COMPLETE:
                raise _bad(index, "id", "already-uploaded", "This asset is complete.")
            if not mine(found, user_id=auth.user.id):
                # Someone else's pending upload: the same answer as any ID in use.
                raise ProblemError(409, "id-taken", "Another object uses this ID.")
            # The last slot's time: the abandoned-upload sweep counts from it.
            found.updated_at = func.now()
            rows.append(found)
            continue
        row = Asset(
            id=asset.id,
            project_id=project.id,
            site_id=site_id,
            series_id=asset.series_id,
            study_id=asset.study_id,
            patient_id=asset.patient_id,
            object_key=object_key(project.id, asset.id),
            size=asset.size,
            sha256=asset.sha256,
            chunk_size=asset.chunk_size,
            state=AssetState.PENDING,
            role=asset.role,
            creator_user_id=auth.user.id,
        )
        asset.enc_meta.store(row, project, pointer=f"/body/assets/{index}/encMeta")
        db.add(row)
        rows.append(row)
        adding += asset.size

    if used + adding > project.quota_storage_bytes:
        raise over_quota(project, used, adding)
    for row in rows:
        await prepare_upload(storage, settings, row)
    await db.commit()
    expires_at = datetime.now(UTC) + timedelta(seconds=settings.s3_presign_expiry_seconds)
    return Slots(
        expires_at=expires_at,
        slots=[Slot(id=row.id, upload=upload_for(storage, settings, row)) for row in rows],
    )


@router.post("/{asset_id}/complete")
async def complete_asset(
    asset_id: uuid.UUID,
    project_id: uuid.UUID,
    auth: CurrentAuth,
    db: Session,
    storage: AppStorage,
) -> AssetOut:
    """Confirm an upload: the object must hold exactly the declared bytes. Only the member who
    reserved the asset completes it."""
    access, row = await _writing(db, auth, project_id, asset_id)
    if row.state is AssetState.COMPLETE:
        return AssetOut.of(row)
    if not mine(row, user_id=auth.user.id):
        raise ProblemError(403, "forbidden", "Only the member who reserved this asset uploads it.")
    if (refusal := await finish_upload(storage, row)) is not None:
        await db.commit()  # Keep the dropped upload ID: a new slot starts afresh.
        raise refusal.problem()
    used = await storage_used(db, access.project, complete_only=True)
    if used + row.size > access.project.quota_storage_bytes:
        raise over_quota(access.project, used, row.size)
    row.state = AssetState.COMPLETE
    row.upload_id = None
    await count_in_series(db, row, +1)
    if row.role is AssetRole.BANNER:
        await _replace_banner(db, access.project, row, actor_id=auth.user.id)
    await audit.append(
        db,
        UPLOAD_ACTIONS.get(row.role, audit.AuditAction.ASSET_UPLOAD),
        actor_id=auth.user.id,
        object_id=row.id,
        project_id=row.project_id,
        site_id=row.site_id,
    )
    await db.commit()
    await db.refresh(row)
    return AssetOut.of(row)


UPLOAD_ACTIONS = {
    AssetRole.EXAMPLE: audit.AuditAction.EXAMPLE_UPLOAD,
    AssetRole.BANNER: audit.AuditAction.BANNER_UPLOAD,
}


async def _replace_banner(
    db: AsyncSession, project: Project, row: Asset, *, actor_id: uuid.UUID
) -> None:
    """Make the completed banner `row` the project's, tombstoning the one it replaces (its
    object stays until the purge). The caller holds the project row's lock."""
    previous = project.banner_asset_id
    project.banner_asset_id = row.id
    if previous is None or previous == row.id:
        return
    replaced = await db.scalar(
        select(Asset).where(
            Asset.id == previous, Asset.project_id == project.id, Asset.deleted_at.is_(None)
        )
    )
    if replaced is None:
        return
    replaced.deleted_at = await locked_now(db)
    await audit.append(
        db,
        audit.AuditAction.BANNER_DELETE,
        actor_id=actor_id,
        object_id=replaced.id,
        project_id=project.id,
        site_id=None,
    )


# --- Read -------------------------------------------------------------------------------------


@router.get("")
async def list_assets(
    access: Reader,
    db: Session,
    updated_since: UpdatedSince,
    series_id: Annotated[uuid.UUID | None, Query(alias="seriesId")] = None,
    role: Annotated[ListedRole, Query()] = "source",
    cursor: Cursor = None,
    limit: Limit = 500,
) -> AssetPage:
    """The source assets the caller may see (of one series with `seriesId`), pending ones
    included; with `role`, the series' thumbnails or the project's example images
    instead. Derived assets are reached through the annotations that reference them."""
    query = (await readable(db, access)).where(Asset.role == AssetRole(role))
    if series_id is not None:
        query = query.where(Asset.series_id == series_id)
    rows, next_ = await page(db, query, Asset, updated_since, cursor, limit)
    return AssetPage(items=[AssetOut.of(row) for row in rows], next=next_)


DAY_SECONDS = 86400
"""The window of a visitor's download limit: a UTC day."""


@router.post("/downloads")
async def download_assets(
    body: DownloadRequest,
    access: Reader,
    db: Session,
    storage: AppStorage,
    settings: AppSettings,
) -> Downloads:
    """Short-lived URLs to GET complete assets; they accept `Range` headers.

    A visitor of a demo project gets at most `YGG_DEMO_DOWNLOADS_PER_DAY` asset URLs a UTC day
    (429 `rate-limited` past it)."""
    rows = {
        row.id: row
        for row in await db.scalars(
            (await readable(db, access)).where(
                Asset.id.in_(body.ids),
                Asset.deleted_at.is_(None),
                Asset.state == AssetState.COMPLETE,
            )
        )
    }
    missing = [
        InvalidParam(pointer=f"/body/ids/{index}", detail="No such complete asset.", code="unknown")
        for index, asset_id in enumerate(body.ids)
        if asset_id not in rows
    ]
    if missing:
        raise ProblemError(422, "unknown-asset", "Some assets are not available.", errors=missing)
    if access.visitor:
        await ratelimit.hit(
            db,
            settings,
            "demo-downloads",
            str(access.membership.user_id),
            settings.demo_downloads_per_day,
            window_seconds=DAY_SECONDS,
            amount=len(body.ids),
        )
        await db.commit()
    ttl = settings.download_url_ttl_seconds
    return Downloads(
        expires_at=datetime.now(UTC) + timedelta(seconds=ttl),
        downloads=[
            Download(
                id=asset_id, url=storage.presign_get(rows[asset_id].object_key, expires_in=ttl)
            )
            for asset_id in body.ids
        ],
    )


@router.get("/{asset_id}")
async def get_asset(asset_id: uuid.UUID, access: Reader, db: Session) -> AssetOut:
    return AssetOut.of(await _readable_row(db, access, asset_id))


@router.delete("/{asset_id}", status_code=204)
async def delete_asset(
    asset_id: uuid.UUID, project_id: uuid.UUID, auth: CurrentAuth, db: Session
) -> Response:
    """Tombstone an asset, with the annotations of a source asset. Its object stays in storage
    until the purge.

    A derived asset that a revision of a live annotation names cannot be deleted
    (`asset-in-use`); another one only by the member who reserved it or an admin."""
    access, row = await _writing(db, auth, project_id, asset_id)
    if row.role is AssetRole.DERIVED:
        if await db.scalar(select(annotations.referenced(row.id))):
            raise ProblemError(
                409, "asset-in-use", "An annotation references this asset; delete it first."
            )
        if not mine(row, user_id=auth.user.id):
            # Someone else's: an admin's call, as removing a member or a processor is.
            access.demand(
                Permission.MEMBERS_MANAGE
                if row.creator_processor_id is None
                else Permission.PROCESSORS_MANAGE
            )
    if row.state is AssetState.COMPLETE:
        await count_in_series(db, row, -1)
    # Taken after the project lock, so the purge waits for URLs issued while this waited.
    row.deleted_at = await locked_now(db)
    await annotations.tombstone(db, Annotation.asset_id == row.id, at=row.deleted_at)
    await remove_covers(db, row.deleted_at, Cover.target_id == row.id)
    if access.project.banner_asset_id == row.id:
        access.project.banner_asset_id = None
    await audit.append(
        db,
        audit.delete_action(row.role, row.site_id),
        actor_id=auth.user.id,
        object_id=row.id,
        project_id=row.project_id,
        site_id=row.site_id,
    )
    await db.commit()
    return Response(status_code=204)
