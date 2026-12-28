"""What the hierarchy's routes share: the encrypted metadata of a row, site-scoped lookups and
bulk lists.

**Site scoping.** Every query goes through ``scoped``: a member limited to a site sees only rows
of that site, and rows of other sites answer 404 as if they did not exist.

**Bulk lists** page in ``(updated_at, id)`` order with an opaque cursor. Without
``updatedSince`` they return live rows; with it, every row changed at or after that time,
tombstones included, so a client can keep its decrypted index in sync (for as long as the
instance keeps tombstones: ``sync_horizon``). ``updated_at`` is the
writing transaction's start time, so a transaction that commits late can carry an older time
than rows already listed: clients should ask again from a minute before the newest
``updatedAt`` they saw, and deduplicate by ID.
"""

import base64
import binascii
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, Self

from fastapi import Depends, Query, Request
from pydantic import Field, model_validator
from sqlalchemy import Select, exists, or_, select, tuple_
from sqlalchemy.dialects.postgresql import array
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from ygg_api.data.models import (
    Asset,
    AssetRole,
    EncryptedRow,
    KeyMode,
    ScopedRow,
    SealedColumns,
    Series,
)
from ygg_api.errors import InvalidParam, ProblemError
from ygg_api.projects.authz import ProjectAccess
from ygg_api.projects.epochs import SealedKey, check_current
from ygg_api.projects.models import Project
from ygg_api.schema import ApiModel, Base64Bytes, byte_length
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import SMALL_OVERHEAD

MAX_ENC_META_BYTES = 256 * 1024
MAX_REVISION = 2**32 - 1


class EncMeta(ApiModel):
    """A row's encrypted metadata: a YGG1 small object of type `entity-meta` whose object ID is
    the row's ID, under the key that `epoch` and `keyMode` identify (specs/ygg1 §2, §4). Since
    YGG1 1.1 it is bound to the project, the row's kind and parent, and `revision`."""

    enc: Annotated[Base64Bytes, byte_length(SMALL_OVERHEAD, MAX_ENC_META_BYTES)]
    epoch: Annotated[int, Field(ge=1)]
    key_mode: KeyMode = KeyMode.DERIVED
    sealed_key: SealedKey | None = None
    """The object key sealed to the epoch public key (purpose `object-key`); exactly for
    `sealed` rows."""
    revision: Annotated[int, Field(ge=0, le=MAX_REVISION)]
    """The row's metadata revision, bound into `enc` (specs/ygg1 §4.1): 0 when the row is
    created, the stored revision + 1 on every rewrite (409 `stale-revision` otherwise)."""

    @model_validator(mode="after")
    def _sealed_key_iff_sealed(self) -> Self:
        if (self.key_mode is KeyMode.SEALED) != (self.sealed_key is not None):
            raise ValueError("sealedKey is required for, and only for, the sealed key mode")
        return self

    @classmethod
    def of(cls, row: SealedColumns) -> EncMeta:
        return cls(
            enc=row.enc_meta,
            epoch=row.epoch,
            key_mode=row.key_mode,
            sealed_key=row.sealed_key,
            revision=row.meta_revision,
        )

    def store(
        self, row: SealedColumns, project: Project, *, pointer: str = "/body/encMeta"
    ) -> None:
        """Write a member's metadata onto ``row``, new (``row.enc_meta`` unset) or existing.

        Members derive their keys (422 `invalid-key-mode` for `sealed`, specs/ygg1 §2.3), use
        the current epoch (409 `stale-epoch`, architecture §4.2) and the next revision: 0 for a
        new row, the stored one + 1 for a rewrite (409 `stale-revision`). Sending the stored
        revision with the stored bytes again (a retry whose answer was lost) changes nothing.
        """
        if self.key_mode is not KeyMode.DERIVED:
            detail = "Members derive metadata keys from the epoch secret."
            raise ProblemError(
                422,
                "invalid-key-mode",
                detail,
                errors=[
                    InvalidParam(
                        pointer=f"{pointer}/keyMode", detail=detail, code="invalid-key-mode"
                    )
                ],
            )
        check_current(project, self.epoch)
        new = row.enc_meta is None
        if not new and self.revision == row.meta_revision and self.enc == row.enc_meta:
            return
        expected = 0 if new else row.meta_revision + 1
        if self.revision != expected:
            raise ProblemError(
                409,
                "stale-revision",
                f"The metadata changed meanwhile: seal revision {expected} of what is stored now.",
                errors=[
                    InvalidParam(
                        pointer=f"{pointer}/revision",
                        detail=f"Use revision {expected}.",
                        code="stale-revision",
                    )
                ],
            )
        row.enc_meta = self.enc
        row.epoch = self.epoch
        row.key_mode = self.key_mode
        row.sealed_key = self.sealed_key
        row.meta_revision = self.revision


class RowOut(ApiModel):
    id: uuid.UUID
    site_id: uuid.UUID
    enc_meta: EncMeta
    created_at: datetime
    updated_at: datetime
    deleted_at: datetime | None
    """Set on tombstones, which only lists with `updatedSince` return."""

    @classmethod
    def fields(cls, row: EncryptedRow, meta: type[EncMeta] = EncMeta) -> dict[str, Any]:
        return {
            "id": row.id,
            "site_id": row.site_id,
            "enc_meta": meta.of(row),
            "created_at": row.created_at,
            "updated_at": row.updated_at,
            "deleted_at": row.deleted_at,
        }


def scoped[R: ScopedRow](model: type[R], access: ProjectAccess) -> Select[R]:
    """Rows of the project that the caller's site scope lets them see. A pending derived
    series (architecture §39: its job has not succeeded yet), and the assets in it, are
    nobody's to see."""
    query = select(model).where(model.project_id == access.project.id)
    if access.site_scope is not None:
        query = query.where(model.site_id == access.site_scope)
    if model is Series:
        query = query.where(Series.pending.is_(False))
    elif model is Asset:
        query = query.where(not_in_pending_series())
        if access.visitor:
            query = query.where(visitor_assets(access.project))
    return query


def visitor_assets(project: Project) -> Any:
    """What a visitor of a demo project may read of its assets (spec §9): the images members
    uploaded and processors' derived series hold, and the `derived` assets (masks) that the
    current revision of an annotation it is shown names (`annotations.published`), no other."""
    # Imported here: the annotation tables build on this module's.
    from ygg_api.annotations import published
    from ygg_api.annotations.models import Annotation, AnnotationRevision

    shown = exists().where(
        Annotation.project_id == project.id,
        Annotation.deleted_at.is_(None),
        AnnotationRevision.annotation_id == Annotation.id,
        AnnotationRevision.revision == Annotation.revision,
        AnnotationRevision.assets.contains(array([Asset.id])),
        published.shown(project),
    )
    return (Asset.role != AssetRole.DERIVED) | shown


def not_in_pending_series() -> Any:
    """Assets outside any pending derived series."""
    # An alias, so a query that already joins the asset's series still correlates on the asset.
    held = aliased(Series)
    return or_(
        Asset.series_id.is_(None),
        ~exists().where(held.id == Asset.series_id, held.pending.is_(True)),
    )


async def visible[R: ScopedRow](
    db: AsyncSession, model: type[R], access: ProjectAccess, row_id: uuid.UUID
) -> R | None:
    """A live row the caller may see, or None."""
    return await db.scalar(
        scoped(model, access).where(model.id == row_id, model.deleted_at.is_(None))
    )


async def get_visible[R: ScopedRow](
    db: AsyncSession, model: type[R], access: ProjectAccess, row_id: uuid.UUID, *, what: str
) -> R:
    row = await visible(db, model, access, row_id)
    if row is None:
        raise ProblemError(404, "not-found", f"No such {what}.")
    return row


async def parent_of[R: ScopedRow](
    db: AsyncSession, model: type[R], access: ProjectAccess, row_id: uuid.UUID, *, what: str
) -> R:
    """The live parent a new row names in its body (422 if the caller cannot see it)."""
    row = await visible(db, model, access, row_id)
    if row is None:
        raise ProblemError(422, f"unknown-{what}", f"No such {what} in this project.")
    return row


async def existing[R: ScopedRow](
    db: AsyncSession, model: type[R], access: ProjectAccess, row_id: uuid.UUID, **same: Any
) -> R | None:
    """The row a retried create already made, or None if the ID is new.

    Creates are idempotent: an ID that exists in the caller's project and site scope with the
    same ``same`` columns returns that row. Any other use of the ID is a conflict, answered
    alike whatever project or site holds it (unconfirmed item 10 of the review), so the
    answer confirms only that an ID the caller already knows is taken: IDs are client-chosen
    UUIDv7s, which nobody guesses.
    """
    row = await db.get(model, row_id)
    if row is None:
        return None
    if (
        row.project_id != access.project.id
        or (access.site_scope is not None and row.site_id != access.site_scope)
        or row.deleted_at is not None
        or any(getattr(row, name) != value for name, value in same.items())
    ):
        raise ProblemError(409, "id-taken", "Another object uses this ID.")
    return row


# --- Bulk lists -------------------------------------------------------------------------------


def sync_horizon(settings: Settings, now: datetime | None = None) -> datetime | None:
    """The earliest ``updatedSince`` a list still answers, or None when deleted rows are kept
    for good. Tombstones are deleted ``tombstone_retention_days`` after the deletion
    (``instance.retention``); a client that last synced before the horizon a day later could
    have missed one, so it must list everything again (410 ``sync-expired``)."""
    if settings.tombstone_retention_days is None:
        return None
    return (now or datetime.now(UTC)) - timedelta(days=settings.tombstone_retention_days - 1)


def _updated_since(
    request: Request,
    updated_since: Annotated[
        datetime | None,
        Query(
            alias="updatedSince",
            description="Rows changed at or after this time, tombstones included. Older than "
            "the instance's sync horizon (deleted rows are kept for a limited time): 410 "
            "`sync-expired`; list everything again without it.",
        ),
    ] = None,
) -> datetime | None:
    if updated_since is None:
        return None
    if updated_since.tzinfo is None:
        updated_since = updated_since.replace(tzinfo=UTC)
    horizon = sync_horizon(request.app.state.settings)
    if horizon is not None and updated_since < horizon:
        raise ProblemError(
            410,
            "sync-expired",
            "Deleted rows from before this time are no longer kept: list everything again, "
            "without updatedSince.",
        )
    return updated_since


UpdatedSince = Annotated[datetime | None, Depends(_updated_since)]
Cursor = Annotated[
    str | None, Query(description="`next` of the previous page, to continue from it.")
]
Limit = Annotated[int, Query(ge=1, le=1000)]


def encode_cursor(row: ScopedRow) -> str:
    raw = f"{row.updated_at.isoformat()}|{row.id}".encode()
    return base64.urlsafe_b64encode(raw).decode("ascii")


def decode_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    try:
        stamp, row_id = base64.urlsafe_b64decode(cursor.encode("ascii")).decode().split("|")
        updated_at = datetime.fromisoformat(stamp)
        if updated_at.tzinfo is None:
            raise ValueError("naive time")
        return updated_at, uuid.UUID(row_id)
    except ValueError, UnicodeError, binascii.Error:
        raise ProblemError(422, "invalid-cursor", "Pass `next` from a previous page.") from None


async def page[R: ScopedRow](
    db: AsyncSession,
    query: Select[R],
    model: type[R],
    updated_since: datetime | None,
    cursor: str | None,
    limit: int,
) -> tuple[list[R], str | None]:
    """One page of ``query`` (a ``scoped`` select) and the cursor of the next, if any."""
    if updated_since is None:
        query = query.where(model.deleted_at.is_(None))
    else:
        if updated_since.tzinfo is None:
            updated_since = updated_since.replace(tzinfo=UTC)
        query = query.where(model.updated_at >= updated_since)
    if cursor is not None:
        query = query.where(tuple_(model.updated_at, model.id) > tuple_(*decode_cursor(cursor)))
    rows = list(await db.scalars(query.order_by(model.updated_at, model.id).limit(limit + 1)))
    if len(rows) > limit:
        return rows[:limit], encode_cursor(rows[limit - 1])
    return rows, None
