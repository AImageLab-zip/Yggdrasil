"""The routes of the Anonymize mode (spec §7, `specs/annotation/covers-v1.md`): boxes over parts
of pictures, processors' suggestions, and which pictures somebody has checked.

- ``GET /v1/projects/{project_id}/covers``: covers and suggestions with their sealed boxes, for
  every member who reads data, whatever the setting: a covered part stays black.
- ``POST …/covers``, ``POST …/covers/{id}/revisions``, ``DELETE …/covers/{id}``: draw, move,
  remove. Every annotator draws, in any folder; a box is moved by who drew it, and removed by them
  or an admin.
- ``PUT|DELETE …/covers/{id}/dismissed``: answer a suggestion. Taking one is drawing a cover that
  names it in ``derivedFrom``.
- ``GET …/covers/pictures``, ``PUT|DELETE …/covers/pictures/{series_id}/checked``: each picture is
  to check, or checked, by whom and when.
  Checking names the files that were on screen; a box moved or removed later, or a file added, puts
  the picture back to check.
- ``GET …/covers/progress``: checked pictures and patients per folder.

The mode is for pictures and for volumes one scrolls through (`covers.checks.can_cover`; owner, 29
December 2026). Videos, whole-slide images, surfaces, signals, forms and a catalogue plugin's data
are in none of these lists and counts, and covering or checking one is refused (422
`anonymize-unsupported`).

Writes need the project to have turned the mode on (`projects.anonymize`; 409 `anonymize-off`), but
for removing a box. A demo project takes none (409 `project-demo`): its visitors download the
pictures as they are, so a box would hide nothing from them.
"""

import hashlib
import uuid
from collections import Counter
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Query, Response
from pydantic import Field, StringConstraints
from sqlalchemy import func, select, tuple_

from ygg_api import audit
from ygg_api.annotations import service as annotations
from ygg_api.annotations.models import Method
from ygg_api.annotations.routes import Provenance
from ygg_api.annotations.service import MemberSignature, Payload, Scope, Target
from ygg_api.annotations.tasks import COVERS_REF, COVERS_TYPE
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.covers import service
from ygg_api.covers.checks import UNSUPPORTED, can_cover, is_picture, reopen
from ygg_api.covers.models import Cover, CoverRevision, CoverStatus, PictureCheck
from ygg_api.data.models import Asset, AssetRole, AssetState, Patient, Series, Study
from ygg_api.data.rows import Cursor, Limit, UpdatedSince, page, scoped
from ygg_api.db import Session, locked_now
from ygg_api.errors import ProblemError
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.projects.epochs import check_current
from ygg_api.schema import UUID7, ApiModel, Base64Bytes, byte_length
from yggdrasil_processor.crypto import SMALL_OVERHEAD

Reader = Annotated[ProjectAccess, allowed(Permission.DATA_READ)]
Annotator = Annotated[ProjectAccess, allowed(Permission.ANNOTATIONS_WRITE, lock=True)]


MAX_COVER_BYTES = 2**16


# --- Bodies -------------------------------------------------------------------------------------


class CoverPayload(ApiModel):
    """A cover's sealed box: an annotation revision's payload (covers-v1 §2), signed by the member
    (YGG1 §6.5) for the task ref `ygg.covers@1`."""

    enc: Annotated[Base64Bytes, byte_length(SMALL_OVERHEAD, MAX_COVER_BYTES)]
    epoch: Annotated[int, Field(ge=1)]
    signed_by: MemberSignature

    def payload(self) -> Payload:
        return Payload(enc=self.enc, epoch=self.epoch, signed_by=self.signed_by)


Taken = Annotated[list[uuid.UUID], Field(max_length=100)]


class CoverIn(ApiModel):
    id: UUID7
    target: Target
    """The picture's file, or a volume's series."""
    payload: CoverPayload
    derived_from: Taken = Field(default_factory=list)
    """The suggestions it takes: they stop waiting."""


class CoverRevisionIn(ApiModel):
    revision: Annotated[int, Field(ge=2)]
    """The current one + 1."""
    payload: CoverPayload
    derived_from: Taken = Field(default_factory=list)
    """As in the revision before."""


class CoverOut(ApiModel):
    """A cover or a suggestion at its current revision, in an annotation envelope's words."""

    id: uuid.UUID
    site_id: uuid.UUID
    series_id: uuid.UUID
    task: str
    type: str
    target: Target
    status: CoverStatus
    """`submitted`: covered by a person. A processor's: `proposal` waits, `accepted` was taken,
    `rejected` was dismissed."""
    revision: int
    provenance: Provenance
    created: datetime
    modified: datetime
    payload: Payload
    updated_at: datetime
    deleted_at: datetime | None
    """Set on removed ones, which only lists with `updatedSince` return."""

    @classmethod
    def of(cls, row: Cover, revision: CoverRevision) -> CoverOut:
        return cls(
            id=row.id,
            site_id=row.site_id,
            series_id=row.series_id,
            task=COVERS_REF,
            type=COVERS_TYPE,
            target=Target(kind=row.target_kind, id=row.target_id),
            status=row.status,
            revision=revision.revision,
            provenance=service.provenance(row, revision),
            created=row.created_at.astimezone(UTC),
            modified=revision.created_at.astimezone(UTC),
            payload=service.payload_of(revision),
            updated_at=row.updated_at,
            deleted_at=row.deleted_at,
        )


class CoverPage(ApiModel):
    items: list[CoverOut]
    next: str | None


class Checked(ApiModel):
    by: uuid.UUID
    at: datetime


class Picture(ApiModel):
    """A series the mode supports, and what has been done to anonymize it."""

    series_id: uuid.UUID
    study_id: uuid.UUID
    patient_id: uuid.UUID
    folder_id: uuid.UUID | None
    checked: Checked | None
    """Who said that nothing else needs hiding, and when; null: to check."""
    covers: int
    """Parts people covered."""
    suggestions: int
    """Processors' boxes that wait for a person."""


class PicturePage(ApiModel):
    items: list[Picture]
    """Patient by patient, in the worklist's order."""
    next: uuid.UUID | None
    """Pass as `after` for the next page; null on the last."""


class Checks(ApiModel):
    pictures: int
    pictures_checked: int
    patients: int
    """Patients with a picture."""
    patients_checked: int
    """Those whose pictures are all checked."""


class FolderChecks(Checks):
    folder_id: uuid.UUID | None
    """Null: the patients in no folder."""


class CheckProgress(ApiModel):
    total: Checks
    folders: list[FolderChecks]
    """Folders (and no folder) that hold a picture the caller may see."""


router = APIRouter(prefix="/projects/{project_id}/covers", tags=["covers"])


# --- Helpers ------------------------------------------------------------------------------------


def _scope(access: ProjectAccess) -> Scope:
    return Scope(access.project, access.site_scope)


def _on(access: ProjectAccess) -> None:
    if access.project.demo:
        raise ProblemError(
            409,
            "project-demo",
            "Visitors of a demo project get the pictures as they are: a box would hide nothing.",
        )
    if not access.project.anonymize:
        raise ProblemError(
            409, "anonymize-off", "This project has not turned on anonymizing its pictures."
        )


async def _cover(db: Session, access: ProjectAccess, cover_id: uuid.UUID) -> Cover:
    row = await db.scalar(scoped(Cover, access).where(Cover.id == cover_id))
    if row is None or row.deleted_at is not None:
        raise ProblemError(404, "not-found", "No such cover.")
    return row


async def _out(db: Session, row: Cover) -> CoverOut:
    return CoverOut.of(row, await db.get_one(CoverRevision, (row.id, row.revision)))


async def _signed(
    db: Session,
    access: ProjectAccess,
    auth: CurrentAuth,
    cover_id: uuid.UUID,
    revision: int,
    target: Target,
    derived_from: list[uuid.UUID],
    payload: Payload,
) -> None:
    await annotations.check_member_signature(
        db,
        access.project,
        writer=auth.user.id,
        author=auth.user.id,
        annotation_id=cover_id,
        revision=revision,
        target=target,
        task_ref=COVERS_REF,
        consensus=None,
        derived_from=derived_from,
        payload=payload,
    )


async def _reopen(db: Session, auth: CurrentAuth, row: Cover) -> None:
    """Whoever checked the picture saw it with the box as it was."""
    if await reopen(db, row.series_id):
        await audit.append(
            db,
            audit.AuditAction.PICTURE_UNCHECK,
            actor_id=auth.user.id,
            object_id=row.series_id,
            project_id=row.project_id,
            site_id=row.site_id,
        )


async def _answer(db: Session, auth: CurrentAuth, rows: list[Cover], status: CoverStatus) -> None:
    """Gives suggestions their state; each is audited."""
    for row in rows:
        if row.status is not status:
            row.status = status
            action = (
                audit.AuditAction.COVER_DISMISS
                if status is CoverStatus.REJECTED
                else audit.AuditAction.COVER_ANSWER
            )
            await service.record(db, action, auth.user.id, row, status.value)


async def _suggestions(
    db: Session, access: ProjectAccess, series_id: uuid.UUID, ids: list[uuid.UUID]
) -> list[Cover]:
    if len(set(ids)) != len(ids):
        raise service.problem("/body/derivedFrom", "duplicate-id", "Name each suggestion once.")
    rows = list(
        await db.scalars(
            scoped(Cover, access).where(
                Cover.id.in_(ids),
                Cover.series_id == series_id,
                Cover.deleted_at.is_(None),
                Cover.author_processor.is_not(None),
            )
        )
    )
    if len(rows) != len(ids):
        raise service.problem(
            "/body/derivedFrom", "unknown-suggestion", "No such suggestion on this picture."
        )
    return rows


# --- Covers -------------------------------------------------------------------------------------


@router.get("")
async def list_covers(
    access: Reader,
    db: Session,
    updated_since: UpdatedSince,
    series_id: Annotated[uuid.UUID | None, Query(alias="seriesId")] = None,
    cursor: Cursor = None,
    limit: Limit = 500,
) -> CoverPage:
    """Covers and suggestions, of the project or of one picture, in `(updatedAt, id)` order."""
    query = scoped(Cover, access)
    if series_id is not None:
        query = query.where(Cover.series_id == series_id)
    rows, next_ = await page(db, query, Cover, updated_since, cursor, limit)
    current = await service.revisions(db, rows)
    return CoverPage(items=[CoverOut.of(row, current[row.id]) for row in rows], next=next_)


@router.post("", status_code=201, responses={200: {"description": "Already created"}})
async def create_cover(
    body: CoverIn, response: Response, access: Annotator, auth: CurrentAuth, db: Session
) -> CoverOut:
    """Cover a part of a picture; a retry returns it (200). It says nothing about the rest of the
    picture, which stays as it was, to check or checked."""
    _on(access)
    payload = body.payload.payload()
    found = await db.get(Cover, body.id)
    if found is not None:
        first = await db.get(CoverRevision, (found.id, 1))
        if (
            found.project_id != access.project.id
            or found.author_user_id != auth.user.id
            or found.deleted_at is not None
            or (found.target_kind, found.target_id) != (body.target.kind, body.target.id)
            or first is None
            or first.payload != payload.enc
        ):
            raise ProblemError(409, "id-taken", "Another object uses this ID.")
        response.status_code = 200
        return await _out(db, found)
    row = await service.insert(
        db,
        _scope(access),
        cover_id=body.id,
        target=body.target,
        payload=payload,
        method=Method.SEMI_AUTOMATIC if body.derived_from else Method.MANUAL,
        derived_from=body.derived_from,
        user_id=auth.user.id,
    )
    taken = await _suggestions(db, access, row.series_id, body.derived_from)
    await _signed(db, access, auth, body.id, 1, body.target, body.derived_from, payload)
    await _answer(db, auth, taken, CoverStatus.ACCEPTED)
    await service.record(db, audit.AuditAction.COVER_CREATE, auth.user.id, row)
    await db.commit()
    await db.refresh(row)
    return await _out(db, row)


@router.post(
    "/{cover_id}/revisions", status_code=201, responses={200: {"description": "Already added"}}
)
async def revise_cover(
    cover_id: uuid.UUID,
    body: CoverRevisionIn,
    response: Response,
    access: Annotator,
    auth: CurrentAuth,
    db: Session,
) -> CoverOut:
    """Move or resize a box, or change the slices or frames it holds for. Only who drew it. A
    picture somebody checked is to check again: a part they saw covered may show now."""
    _on(access)
    row = await _cover(db, access, cover_id)
    if row.author_user_id != auth.user.id:
        raise ProblemError(403, "not-author", "Only who drew a box moves it.")
    payload = body.payload.payload()
    current = await db.get_one(CoverRevision, (row.id, row.revision))
    if body.revision == row.revision and current.payload == payload.enc:
        response.status_code = 200
        return CoverOut.of(row, current)
    if body.revision != row.revision + 1:
        raise ProblemError(
            409, "revision-conflict", f"The box is at revision {row.revision}: read it again."
        )
    if sorted(body.derived_from) != sorted(current.derived_from):
        raise service.problem(
            "/body/derivedFrom", "derived-from-changed", "Name the suggestions it already takes."
        )
    check_current(access.project, payload.epoch)
    target = Target(kind=row.target_kind, id=row.target_id)
    await service.place(db, _scope(access), target)
    await _signed(db, access, auth, row.id, body.revision, target, body.derived_from, payload)
    db.add(service.revision_of(row, body.revision, payload, current.method, body.derived_from))
    row.revision = body.revision
    await service.record(db, audit.AuditAction.COVER_REVISE, auth.user.id, row)
    await _reopen(db, auth, row)
    await db.commit()
    await db.refresh(row)
    return await _out(db, row)


@router.delete("/{cover_id}", status_code=204)
async def remove_cover(
    cover_id: uuid.UUID, access: Annotator, auth: CurrentAuth, db: Session
) -> Response:
    """Remove a box: who drew it, or an admin. The suggestions it took wait again, and so does the
    picture, when somebody had checked it."""
    access.confirmed()
    row = await _cover(db, access, cover_id)
    if row.author_user_id is None:
        raise ProblemError(409, "is-suggestion", "Dismiss a suggestion instead.")
    if row.author_user_id != auth.user.id:
        access.demand(Permission.MEMBERS_MANAGE)
    current = await db.get_one(CoverRevision, (row.id, row.revision))
    row.deleted_at = await locked_now(db)
    await db.flush()
    others = (
        select(func.unnest(CoverRevision.derived_from))
        .join(Cover, Cover.id == CoverRevision.cover_id)
        .where(Cover.series_id == row.series_id, Cover.deleted_at.is_(None))
    )
    again = await db.scalars(
        select(Cover).where(
            Cover.id.in_(current.derived_from),
            Cover.id.not_in(others),
            Cover.status == CoverStatus.ACCEPTED,
            Cover.deleted_at.is_(None),
        )
    )
    await _answer(db, auth, list(again), CoverStatus.PROPOSAL)
    await service.record(db, audit.AuditAction.COVER_REMOVE, auth.user.id, row)
    await _reopen(db, auth, row)
    await db.commit()
    return Response(status_code=204)


async def _dismissal(
    db: Session, access: ProjectAccess, auth: CurrentAuth, cover_id: uuid.UUID, dismissed: bool
) -> CoverOut:
    access.confirmed()
    _on(access)
    row = await _cover(db, access, cover_id)
    if row.author_processor is None:
        raise ProblemError(409, "not-a-suggestion", "Remove a box a person drew instead.")
    if row.status is CoverStatus.ACCEPTED:
        raise ProblemError(409, "suggestion-taken", "A box covers it: remove that box first.")
    status = CoverStatus.REJECTED if dismissed else CoverStatus.PROPOSAL
    await _answer(db, auth, [row], status)
    await db.commit()
    await db.refresh(row)
    return await _out(db, row)


@router.put("/{cover_id}/dismissed")
async def dismiss_suggestion(
    cover_id: uuid.UUID, access: Annotator, auth: CurrentAuth, db: Session
) -> CoverOut:
    """Say that a processor's box hides nothing that needs it, for everybody."""
    return await _dismissal(db, access, auth, cover_id, True)


@router.delete("/{cover_id}/dismissed")
async def restore_suggestion(
    cover_id: uuid.UUID, access: Annotator, auth: CurrentAuth, db: Session
) -> CoverOut:
    """Let a dismissed suggestion wait again."""
    return await _dismissal(db, access, auth, cover_id, False)


# --- Pictures -----------------------------------------------------------------------------------


@router.get("/pictures")
async def list_pictures(
    access: Reader,
    db: Session,
    state: Annotated[
        Literal["to-check", "checked"] | None, Query(description="Only pictures in this state.")
    ] = None,
    folder_id: Annotated[uuid.UUID | None, Query(alias="folderId")] = None,
    patient_id: Annotated[uuid.UUID | None, Query(alias="patientId")] = None,
    after: Annotated[
        uuid.UUID | None,
        Query(description="Pictures after this one (a series ID), in any state."),
    ] = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 500,
) -> PicturePage:
    """The pictures the caller may see, patient by patient, each to check or checked. With
    `state=to-check`, `after` and `limit=1` it answers the next one to look at."""
    order = (Study.patient_id, Study.ordinal, Study.id, Series.id)
    query = (
        select(Series.id, Study.id, Study.patient_id, Patient.folder_id, PictureCheck)
        .join(Study, Study.id == Series.study_id)
        .join(Patient, Patient.id == Study.patient_id)
        .outerjoin(PictureCheck, PictureCheck.series_id == Series.id)
        .where(Series.project_id == access.project.id, is_picture())
    )
    if access.site_scope is not None:
        query = query.where(Series.site_id == access.site_scope)
    if state is not None:
        checked = PictureCheck.series_id.is_not(None)
        query = query.where(checked if state == "checked" else ~checked)
    if folder_id is not None:
        query = query.where(Patient.folder_id == folder_id)
    if patient_id is not None:
        query = query.where(Patient.id == patient_id)
    if after is not None:
        place = (
            await db.execute(
                select(*order)
                .join(Study, Study.id == Series.study_id)
                .where(Series.id == after, Series.project_id == access.project.id)
            )
        ).one_or_none()
        if place is None:
            raise ProblemError(422, "unknown-picture", "`after` is no picture of this project.")
        query = query.where(tuple_(*order) > tuple_(*place))
    rows = (await db.execute(query.order_by(*order).limit(limit + 1))).all()
    more, rows = len(rows) > limit, rows[:limit]
    counts: Counter[tuple[uuid.UUID, CoverStatus]] = Counter()
    for series_id, status, number in await db.execute(
        select(Cover.series_id, Cover.status, func.count())
        .where(Cover.series_id.in_([row[0] for row in rows]), Cover.deleted_at.is_(None))
        .group_by(Cover.series_id, Cover.status)
    ):
        counts[series_id, status] = number
    return PicturePage(
        items=[
            Picture(
                series_id=series,
                study_id=study,
                patient_id=patient,
                folder_id=folder,
                checked=None
                if check is None
                else Checked(by=check.checked_by, at=check.checked_at.astimezone(UTC)),
                covers=counts[series, CoverStatus.SUBMITTED],
                suggestions=counts[series, CoverStatus.PROPOSAL],
            )
            for series, study, patient, folder, check in rows
        ],
        next=rows[-1][0] if more else None,
    )


@router.get("/progress")
async def check_progress(access: Reader, db: Session) -> CheckProgress:
    """How many pictures and patients are checked, in all and per folder."""
    query = (
        select(
            Patient.id,
            Patient.folder_id,
            func.count(Series.id),
            func.count(PictureCheck.series_id),
        )
        .join(Study, Study.patient_id == Patient.id)
        .join(Series, Series.study_id == Study.id)
        .outerjoin(PictureCheck, PictureCheck.series_id == Series.id)
        .where(Patient.project_id == access.project.id, is_picture())
        .group_by(Patient.id, Patient.folder_id)
    )
    if access.site_scope is not None:
        query = query.where(Series.site_id == access.site_scope)
    held: dict[uuid.UUID | None, Counter[str]] = {}
    total: Counter[str] = Counter()
    for _, folder, pictures, checked in await db.execute(query):
        for counts in (held.setdefault(folder, Counter()), total):
            counts["pictures"] += pictures
            counts["pictures_checked"] += checked
            counts["patients"] += 1
            counts["patients_checked"] += checked == pictures

    def of(counts: Counter[str]) -> dict[str, int]:
        return {name: counts[name] for name in Checks.model_fields}

    return CheckProgress(
        total=Checks(**of(total)),
        folders=[
            FolderChecks(folder_id=folder, **of(counts))
            for folder, counts in sorted(held.items(), key=lambda item: str(item[0]))
        ],
    )


async def _picture(db: Session, access: ProjectAccess, series_id: uuid.UUID) -> Series:
    found = await db.execute(
        scoped(Series, access)
        .add_columns(can_cover())
        .where(Series.id == series_id, Series.deleted_at.is_(None))
        .with_for_update()
    )
    row = found.one_or_none()
    if row is None:
        raise ProblemError(404, "not-found", "No such picture.")
    series: Series = row[0]
    if not row[1]:
        raise ProblemError(422, "anonymize-unsupported", UNSUPPORTED)
    return series


class CheckIn(ApiModel):
    files: Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
    """What the caller had on screen: SHA-256, lowercase hexadecimal, over the IDs (16 bytes each)
    of the picture's source files, in ID order. A client sends it only once they are shown."""


async def _files(db: Session, series_id: uuid.UUID) -> str:
    """The digest of the source files the picture has now (`CheckIn.files`)."""
    ids = await db.scalars(
        select(Asset.id).where(
            Asset.series_id == series_id,
            Asset.role == AssetRole.SOURCE,
            Asset.state == AssetState.COMPLETE,
            Asset.deleted_at.is_(None),
        )
    )
    return hashlib.sha256(b"".join(sorted(asset.bytes for asset in ids))).hexdigest()


@router.put("/pictures/{series_id}/checked")
async def check_picture(
    series_id: uuid.UUID, body: CheckIn, access: Annotator, auth: CurrentAuth, db: Session
) -> Checked:
    """ "Nothing else to hide": the picture is checked, by the caller, now. One already checked
    keeps who checked it first. 409 `picture-changed` when the files the caller saw are not those
    it has: nobody checks what they did not see."""
    access.confirmed()
    _on(access)
    row = await _picture(db, access, series_id)
    if body.files != await _files(db, row.id):
        raise ProblemError(
            409,
            "picture-changed",
            "This picture has other files now than the ones that were on screen. Open it again.",
        )
    check = await db.get(PictureCheck, row.id)
    if check is None:
        check = PictureCheck(
            series_id=row.id,
            project_id=row.project_id,
            checked_by=auth.user.id,
            checked_at=await locked_now(db),
        )
        db.add(check)
        await audit.append(
            db,
            audit.AuditAction.PICTURE_CHECK,
            actor_id=auth.user.id,
            object_id=row.id,
            project_id=row.project_id,
            site_id=row.site_id,
        )
        await db.commit()
    return Checked(by=check.checked_by, at=check.checked_at.astimezone(UTC))


@router.delete("/pictures/{series_id}/checked", status_code=204)
async def uncheck_picture(
    series_id: uuid.UUID, access: Annotator, auth: CurrentAuth, db: Session
) -> Response:
    """Put a picture back to check."""
    access.confirmed()
    _on(access)
    row = await _picture(db, access, series_id)
    check = await db.get(PictureCheck, row.id)
    if check is not None:
        await db.delete(check)
        await audit.append(
            db,
            audit.AuditAction.PICTURE_UNCHECK,
            actor_id=auth.user.id,
            object_id=row.id,
            project_id=row.project_id,
            site_id=row.site_id,
        )
        await db.commit()
    return Response(status_code=204)
