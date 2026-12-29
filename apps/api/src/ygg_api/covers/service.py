"""Covers as the routes, the processor API and exports share them."""

import uuid
from datetime import UTC
from typing import Any, Literal

from sqlalchemy import and_, func, or_, select, tuple_, update
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.annotations import service as annotations
from ygg_api.annotations.models import AnnotationStatus, Method, TargetKind
from ygg_api.annotations.routes import ProcessorActor, Provenance, UserActor
from ygg_api.annotations.service import Payload, Placement, Scope, Target
from ygg_api.annotations.tasks import COVERS_REF, COVERS_TYPE
from ygg_api.covers.checks import spaces
from ygg_api.covers.models import Cover, CoverRevision, CoverStatus
from ygg_api.data.models import Asset, AssetRole, AssetState, Series
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.processors.api import (
    Envelope,
    GrantedKey,
    KeyAccess,
)
from ygg_api.projects.epochs import check_current
from ygg_api.projects.models import Project
from ygg_api.schema import ApiModel, Base64Bytes

MAX_COVERS = 1000
"""Live covers and suggestions on one picture."""


def problem(pointer: str, slug: str, detail: str, status: int = 422) -> ProblemError:
    return ProblemError(
        status, slug, detail, errors=[InvalidParam(pointer=pointer, detail=detail, code=slug)]
    )


async def place(db: AsyncSession, scope: Scope, target: Target) -> tuple[Placement, uuid.UUID]:
    """Where a cover's target lies, and its series: a picture's file, or a volume's series
    (covers-v1 §2)."""
    if target.kind not in (TargetKind.SERIES, TargetKind.ASSET):
        raise problem("/body/target/kind", "not-a-picture", "Cover a part of a picture.")
    placement = await annotations.locate(db, scope, target)
    if placement.series_id is None:
        raise RuntimeError("a series or an asset without its series")
    series = await db.get_one(Series, placement.series_id)
    known = spaces(series.plugin)
    if known is not None and "slide" not in known:
        wanted = (
            TargetKind.SERIES
            if "voxel" in known
            else TargetKind.ASSET
            if "pixel" in known
            else None
        )
        if wanted is None:
            raise problem("/body/target", "not-a-picture", "This series has no pictures.")
        if target.kind is not wanted:
            raise problem(
                "/body/target/kind",
                "not-a-picture",
                f"A box on this series names its {wanted.value}.",
            )
    return placement, series.id


async def insert(
    db: AsyncSession,
    scope: Scope,
    *,
    cover_id: uuid.UUID,
    target: Target,
    payload: Payload,
    method: Method,
    derived_from: list[uuid.UUID],
    user_id: uuid.UUID | None = None,
    processor: str | None = None,
    processor_version: str | None = None,
    job_id: uuid.UUID | None = None,
    parameters_hash: bytes | None = None,
    run: bytes = b"",
) -> Cover:
    """Checks and adds a member's cover, or a processor's suggestion; flushed, not committed.
    The caller has checked that the ID is new, and signatures."""
    check_current(scope.project, payload.epoch)
    placement, series_id = await place(db, scope, target)
    held = await db.scalars(
        select(Cover.id)
        .where(Cover.series_id == series_id, Cover.deleted_at.is_(None))
        .limit(MAX_COVERS)
    )
    if len(held.all()) >= MAX_COVERS:
        raise ProblemError(409, "too-many-covers", f"A picture takes {MAX_COVERS} boxes at most.")
    row = Cover(
        id=cover_id,
        project_id=scope.project.id,
        site_id=placement.site_id,
        series_id=series_id,
        target_kind=target.kind,
        target_id=target.id,
        author_user_id=user_id,
        author_processor=processor,
        run=run,
        status=CoverStatus.PROPOSAL if user_id is None else CoverStatus.SUBMITTED,
        revision=1,
    )
    db.add(row)
    await db.flush()
    db.add(
        revision_of(
            row,
            1,
            payload,
            method,
            derived_from,
            processor_version=processor_version,
            job_id=job_id,
            parameters_hash=parameters_hash,
        )
    )
    await db.flush()
    return row


def revision_of(
    row: Cover,
    number: int,
    payload: Payload,
    method: Method,
    derived_from: list[uuid.UUID],
    **extra: Any,
) -> CoverRevision:
    return CoverRevision(
        cover_id=row.id,
        revision=number,
        method=method,
        derived_from=derived_from,
        payload=payload.enc,
        epoch=payload.epoch,
        key_mode=payload.key_mode,
        sealed_key=payload.sealed_key,
        signature=payload.signature,
        statement_hash=payload.statement_hash,
        signed_by=payload.signed_by.user if payload.signed_by else None,
        member_signature=payload.signed_by.signature if payload.signed_by else None,
        **extra,
    )


async def supersede(
    db: AsyncSession,
    project: Project,
    entry_id: str,
    run: bytes,
    target: Target,
    keep: set[uuid.UUID],
) -> list[Cover]:
    """Removes the suggestions still waiting on ``target`` that an earlier job of the same run
    wrote (covers-v1 §3), but ``keep``; those a person answered stay."""
    return list(
        await db.scalars(
            update(Cover)
            .where(
                Cover.project_id == project.id,
                Cover.author_processor == entry_id,
                Cover.run == run,
                Cover.target_kind == target.kind,
                Cover.target_id == target.id,
                Cover.status == CoverStatus.PROPOSAL,
                Cover.deleted_at.is_(None),
                Cover.id.not_in(keep),
            )
            .values(deleted_at=func.clock_timestamp())
            .returning(Cover)
        )
    )


# --- Output -------------------------------------------------------------------------------------


def provenance(row: Cover, revision: CoverRevision) -> Provenance:
    actor: UserActor | ProcessorActor
    if row.author_user_id is not None:
        actor = UserActor(id=row.author_user_id)
    else:
        actor = ProcessorActor(
            id=str(row.author_processor), version=str(revision.processor_version)
        )
    return Provenance(
        actor=actor,
        method=revision.method,
        job=revision.job_id,
        parameters_hash=revision.parameters_hash.hex() if revision.parameters_hash else None,
        derived_from=list(revision.derived_from) or None,
    )


def payload_of(revision: CoverRevision) -> Payload:
    return Payload(
        enc=revision.payload,
        epoch=revision.epoch,
        key_mode=revision.key_mode,
        sealed_key=revision.sealed_key,
        signature=revision.signature,
        statement_hash=revision.statement_hash,
        signed_by=annotations.MemberSignature(
            user=revision.signed_by, signature=revision.member_signature
        )
        if revision.signed_by is not None and revision.member_signature is not None
        else None,
    )


def envelope(row: Cover, revision: CoverRevision) -> Envelope:
    """The annotation envelope of a cover's revision (covers-v1 §1)."""
    return Envelope(
        id=row.id,
        task=COVERS_REF,
        type=COVERS_TYPE,
        target=Target(kind=row.target_kind, id=row.target_id),
        provenance=provenance(row, revision),
        # As it was posted: a suggestion's answer is no matter of its processor's.
        status=AnnotationStatus.PROPOSAL
        if row.author_user_id is None
        else AnnotationStatus.SUBMITTED,
        revision=revision.revision,
        created=row.created_at.astimezone(UTC),
        modified=revision.created_at.astimezone(UTC),
    )


async def revisions(db: AsyncSession, rows: list[Cover]) -> dict[uuid.UUID, CoverRevision]:
    """The current revision of each."""
    if not rows:
        return {}
    keys = [(row.id, row.revision) for row in rows]
    found = await db.scalars(
        select(CoverRevision).where(
            tuple_(CoverRevision.cover_id, CoverRevision.revision).in_(keys)
        )
    )
    return {revision.cover_id: revision for revision in found}


# --- Exports ------------------------------------------------------------------------------------


class CoverObject(ApiModel):
    """A cover among an export's inputs (contracts 1.85.0): the lease schema's `CoverObject`."""

    kind: Literal["cover"] = "cover"
    envelope: Envelope
    payload: Base64Bytes
    key: KeyAccess
    signed_by: annotations.MemberSignature


def applied(project_id: uuid.UUID) -> Any:
    """The covers an export applies: people's, live."""
    return and_(
        Cover.project_id == project_id,
        Cover.status == CoverStatus.SUBMITTED,
        Cover.deleted_at.is_(None),
    )


def on_assets(assets: Any) -> Any:
    """Covers on the source files whose IDs ``assets`` selects, their own or their volume's."""
    series = select(Asset.series_id).where(
        Asset.id.in_(assets), Asset.role == AssetRole.SOURCE, Asset.state == AssetState.COMPLETE
    )
    return or_(
        and_(Cover.target_kind == TargetKind.ASSET, Cover.target_id.in_(assets)),
        and_(Cover.target_kind == TargetKind.SERIES, Cover.target_id.in_(series)),
    )


async def locate(
    db: AsyncSession, project_id: uuid.UUID, ids: list[uuid.UUID]
) -> dict[uuid.UUID, tuple[int, int]]:
    """The epoch of each cover's key and its current revision."""
    rows = await db.execute(
        select(Cover.id, CoverRevision.epoch, Cover.revision)
        .join(
            CoverRevision,
            and_(CoverRevision.cover_id == Cover.id, CoverRevision.revision == Cover.revision),
        )
        .where(applied(project_id), Cover.id.in_(ids))
    )
    return {cover_id: (epoch, revision) for cover_id, epoch, revision in rows}


async def export_objects(
    db: AsyncSession, project_id: uuid.UUID, given: dict[uuid.UUID, Any]
) -> list[CoverObject]:
    """The covers among an export's inputs, each at the revision it was granted at, even when
    somebody removed or moved it since the export started."""
    if not given:
        return []
    rows = await db.execute(
        select(Cover, CoverRevision)
        .join(CoverRevision, CoverRevision.cover_id == Cover.id)
        .where(
            Cover.project_id == project_id,
            tuple_(CoverRevision.cover_id, CoverRevision.revision).in_(
                [(item.object_id, item.revision) for item in given.values()]
            ),
        )
        .order_by(Cover.id)
    )
    return [
        CoverObject(
            envelope=envelope(row, revision),
            payload=revision.payload,
            key=GrantedKey(epoch=given[row.id].epoch, grant=given[row.id].grant),
            signed_by=annotations.MemberSignature(
                user=revision.signed_by, signature=revision.member_signature
            ),
        )
        for row, revision in rows
        if revision.signed_by is not None and revision.member_signature is not None
    ]


async def record(
    db: AsyncSession, action: str, actor: uuid.UUID, row: Cover, note: str | None = None
) -> None:
    await audit.append(
        db,
        action,
        actor_id=actor,
        object_id=row.id,
        project_id=row.project_id,
        site_id=row.site_id,
        note=note,
    )
