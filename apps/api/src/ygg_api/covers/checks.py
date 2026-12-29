"""Which series are pictures, and which of them a person has checked.

Imported by the annotations' queue and write check ("checked first"), so it knows only tables.
"""

import functools
import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    ColumnElement,
    and_,
    delete,
    exists,
    false,
    func,
    or_,
    select,
    true,
    update,
)
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from ygg_api import contracts
from ygg_api.covers.models import Cover, PictureCheck
from ygg_api.data.models import Series, Study
from ygg_api.errors import ProblemError
from ygg_api.projects.models import Project

UNSUPPORTED = (
    "Anonymize supports pictures and volumes only. Videos, whole-slide images, 3D surfaces, "
    "signals and forms cannot be covered or checked."
)
"""The detail of 422 `anonymize-unsupported`."""


@functools.cache
def _plugins() -> tuple[frozenset[str], frozenset[str]]:
    """The built-in modalities whose series can be covered: always, and only when their files are
    DICOM. The second also take videos (ultrasound): a DICOM's frames are separate images one
    steps through, an MP4's or WebM's are not."""
    always, dicom = set(), set()
    for ref, descriptor in contracts.modality_descriptors().items():
        spaces = set(descriptor.get("coordinateSpaces", []))
        if "voxel" in spaces or ("pixel" in spaces and "media-time" not in spaces):
            always.add(ref)
        elif "pixel" in spaces and "dicom" in {f["id"] for f in descriptor["formats"]}:
            dicom.add(ref)
    return frozenset(always), frozenset(dicom)


def on_volume(plugin: str) -> bool:
    """Whether the boxes of a built-in modality lie on its volume, not on its files."""
    return "voxel" in contracts.modality_descriptors()[plugin]["coordinateSpaces"]


def can_cover(series: Any = Series) -> ColumnElement[bool]:
    """Whether the Anonymize mode supports a series, as SQL: pictures, and volumes one scrolls
    through. Never null. A plugin this server has no descriptor of is not supported: its viewer
    draws its own pixels. The receipt says whether the files are DICOM (`fileReceipt` names no
    standard)."""
    always, dicom = _plugins()
    return or_(
        series.plugin.in_(always),
        and_(
            series.plugin.in_(dicom),
            func.coalesce(series.deid_receipt.has_key("standard"), false()),
        ),
    )


def is_picture(series: Any = Series) -> ColumnElement[bool]:
    """A live series that can be covered and checked, as SQL."""
    return and_(series.deleted_at.is_(None), series.pending.is_(False), can_cover(series))


def unchecked(
    project_id: uuid.UUID, patient: Any, study: Any = None, series: Any = None
) -> ColumnElement[bool]:
    """Whether a picture in the series, else in the study, else of the patient (values or
    columns; a null one is no limit) is still to check, as SQL."""
    held, visit = aliased(Series), aliased(Study)

    def within(column: Any, value: Any) -> ColumnElement[bool]:
        if value is None:
            return true()
        if isinstance(value, uuid.UUID):
            return column == value  # type: ignore[no-any-return]
        return or_(value.is_(None), column == value)

    return exists().where(
        held.project_id == project_id,
        visit.id == held.study_id,
        visit.patient_id == patient,
        within(held.study_id, study),
        within(held.id, series),
        is_picture(held),
        ~exists().where(PictureCheck.series_id == held.id),
    )


async def require_checked(
    db: AsyncSession,
    project: Project,
    patient_id: uuid.UUID,
    study_id: uuid.UUID | None,
    series_id: uuid.UUID | None,
) -> None:
    """In a project whose pictures are checked first: 409 `not-checked` while one of what an
    annotation is about is not."""
    if not project.check_first:
        return
    if await db.scalar(select(unchecked(project.id, patient_id, study_id, series_id))):
        raise ProblemError(
            409,
            "not-checked",
            "In this project somebody checks each picture for names before it is annotated, and "
            "nobody has checked this one yet.",
        )


async def remove_covers(db: AsyncSession, moment: datetime, *where: Any) -> None:
    """Tombstones the covers of deleted data, with it."""
    await db.execute(
        update(Cover)
        .where(Cover.deleted_at.is_(None), *where)
        .values(deleted_at=moment, updated_at=moment)
    )


async def reopen(db: AsyncSession, series_id: uuid.UUID | None) -> bool:
    """A series got another file, or a box on it changed: whoever checked it did not see that.
    Whether somebody had."""
    gone = await db.scalars(
        delete(PictureCheck)
        .where(PictureCheck.series_id == series_id)
        .returning(PictureCheck.series_id)
    )
    return gone.first() is not None
