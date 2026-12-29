"""Tables of covers and checked pictures (spec §4 Cover row).

A cover is an annotation in all but its table: a client-made ID, a target, an author, a state,
immutable revisions with a sealed `annotation-payload` (YGG1 §4.1) signed by the member (§6.5) or
the processor (§6.2) that wrote it. The box is in the payload; what is here is plaintext the server
keeps of annotations too. It has no task: its task ref is the reserved `ygg.covers@1`.

They are not rows of `annotations` on purpose. Every reader of that table (progress, agreement,
statistics, the queue, sessions, snapshots, exports, visitors' lists, the retention purge) would
have to leave them out one by one, and the next one written would leak them.
"""

import uuid
from datetime import datetime
from enum import StrEnum

from sqlalchemy import (
    ARRAY,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    LargeBinary,
    String,
    Uuid,
    func,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from ygg_api.annotations.models import Method, TargetKind
from ygg_api.data.models import KeyMode, ScopedRow
from ygg_api.db import Base, enum_column, one_of


class CoverStatus(StrEnum):
    """An annotation envelope's words for the state of a cover (covers-v1 §1)."""

    SUBMITTED = "submitted"
    """A person covered this part: the only ones an export applies."""
    PROPOSAL = "proposal"
    """A processor's suggestion, which waits for a person."""
    ACCEPTED = "accepted"
    """A suggestion a cover was derived from."""
    REJECTED = "rejected"
    """A suggestion a person dismissed."""


class Cover(ScopedRow, Base):
    """A box over a part of a picture: a person's (`submitted`), the only ones an export applies,
    or a processor's suggestion, which waits (`proposal`), was taken by a cover derived from it
    (`accepted`) or was dismissed (`rejected`). Removing one sets `deleted_at`; an export already
    started still reads the revision it was granted."""

    __tablename__ = "covers"
    __table_args__ = (
        one_of("status", CoverStatus),
        CheckConstraint("target_kind IN ('series', 'asset')", name="target_kind"),
        CheckConstraint(
            "(author_user_id IS NULL) <> (author_processor IS NULL)", name="one_author"
        ),
        CheckConstraint("(author_user_id IS NOT NULL) = (status = 'submitted')", name="state"),
        CheckConstraint("revision >= 1", name="revision"),
        ForeignKeyConstraint(
            ["project_id", "site_id", "series_id"],
            ["series.project_id", "series.site_id", "series.id"],
            name="fk_covers_series",
            ondelete="CASCADE",
        ),
        # What is on a picture, and an export's check that every cover is among its inputs.
        Index("ix_covers_series_id", "series_id", postgresql_where=text("deleted_at IS NULL")),
        Index("ix_covers_project_id_id", "project_id", "id"),
    )

    series_id: Mapped[uuid.UUID]
    """The picture: the target itself, or the series the target asset is in."""
    target_kind: Mapped[TargetKind] = mapped_column(enum_column(TargetKind))
    target_id: Mapped[uuid.UUID]
    author_user_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    author_processor: Mapped[str | None] = mapped_column(String(64))
    """The processor's entry ID, for a suggestion."""
    run: Mapped[bytes] = mapped_column(LargeBinary, default=b"", server_default=text("''::bytea"))
    """For a suggestion, its job's run tag, as `Annotation.run`."""
    status: Mapped[CoverStatus] = mapped_column(enum_column(CoverStatus))
    revision: Mapped[int]
    """The newest revision."""


class CoverRevision(Base):
    """One immutable revision of a cover."""

    __tablename__ = "cover_revisions"
    __table_args__ = (
        one_of("method", Method),
        one_of("key_mode", KeyMode),
        CheckConstraint("(key_mode = 'sealed') = (sealed_key IS NOT NULL)", name="sealed_key"),
        CheckConstraint(
            "(key_mode = 'derived') = (signed_by IS NOT NULL AND member_signature IS NOT NULL)",
            name="signed_by_member",
        ),
        CheckConstraint("revision >= 1", name="revision"),
    )

    cover_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("covers.id", ondelete="CASCADE"), primary_key=True
    )
    revision: Mapped[int] = mapped_column(primary_key=True)
    method: Mapped[Method] = mapped_column(enum_column(Method))
    processor_version: Mapped[str | None] = mapped_column(String(64))
    job_id: Mapped[uuid.UUID | None]
    parameters_hash: Mapped[bytes | None] = mapped_column(LargeBinary)
    derived_from: Mapped[list[uuid.UUID]] = mapped_column(ARRAY(Uuid), default=list)
    """The suggestions it takes."""
    payload: Mapped[bytes] = mapped_column(LargeBinary)
    """The `annotation-payload` small object (covers-v1 §2): the box is in it."""
    epoch: Mapped[int]
    key_mode: Mapped[KeyMode] = mapped_column(enum_column(KeyMode))
    sealed_key: Mapped[bytes | None] = mapped_column(LargeBinary)
    signature: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The processor's output signature."""
    statement_hash: Mapped[bytes | None] = mapped_column(LargeBinary)
    signed_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    member_signature: Mapped[bytes | None] = mapped_column(LargeBinary)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class PictureCheck(Base):
    """A person said that nothing else needs hiding in a picture (a series). Without a row it is
    still to check; a file added to the series puts it back there."""

    __tablename__ = "picture_checks"

    series_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("series.id", ondelete="CASCADE"), primary_key=True
    )
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    checked_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
