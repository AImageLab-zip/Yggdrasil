"""Which series are pictures, and which of them a person has checked.

Imported by the annotations' queue and write check ("checked first"), so it knows only tables.
"""

import functools
import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import ColumnElement, and_, delete, exists, or_, select, true, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from ygg_api import contracts
from ygg_api.covers.models import Cover, PictureCheck
from ygg_api.data.models import Series, Study
from ygg_api.errors import ProblemError
from ygg_api.projects.models import Project

PICTURE_SPACES = frozenset({"pixel", "voxel", "slide"})


@functools.cache
def spaces(plugin: str) -> frozenset[str] | None:
    """The coordinate spaces of a built-in modality plugin; None for one this server has no
    descriptor of."""
    descriptor = contracts.modality_descriptors().get(plugin)
    return None if descriptor is None else frozenset(descriptor.get("coordinateSpaces", []))


@functools.cache
def _no_pictures() -> tuple[str, ...]:
    """Built-in modalities whose files have no pixels: surfaces, signals, forms."""
    return tuple(
        sorted(
            ref
            for ref, descriptor in contracts.modality_descriptors().items()
            if not PICTURE_SPACES & set(descriptor.get("coordinateSpaces", []))
        )
    )


def is_picture(series: Any = Series) -> ColumnElement[bool]:
    """A live series with pixels, as SQL. A plugin this server does not know counts as one."""
    return and_(
        series.deleted_at.is_(None),
        series.pending.is_(False),
        series.plugin.not_in(_no_pictures()),
    )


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
