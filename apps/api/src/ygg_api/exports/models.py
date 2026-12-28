"""Tables of exports and their inputs (spec §4 Export row, §14; architecture §18).

An export is an asynchronous job an admin's client hands to an export worker (a processor of the
kind `export-worker`): the client lists the exact objects and grants each object's key to the
worker, the worker decrypts and packages them. The server stores the grants and the sealed
parameters without being able to open them, and the plaintext the spec lists: the state, the
lease, the counters and the inputs' IDs with their kind, revision and grant epoch.
"""

import uuid
from datetime import datetime
from enum import StrEnum
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    LargeBinary,
    SmallInteger,
    String,
    false,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from ygg_api.db import Base, IdMixin, TimestampMixin, enum_column, one_of


class ExportStatus(StrEnum):
    DRAFT = "draft"
    """Created; inputs may still be added. Deleted if not started within the draft TTL."""
    QUEUED = "queued"
    CLAIMED = "claimed"
    RUNNING = "running"
    UPLOADING = "uploading"
    READY = "ready"
    """Packaged; downloadable until it expires or is revoked."""
    EXPIRED = "expired"
    REVOKED = "revoked"
    FAILED = "failed"
    """The worker failed it, or its lease expired three times."""
    CANCELLED = "cancelled"


LEASED = frozenset({ExportStatus.CLAIMED, ExportStatus.RUNNING, ExportStatus.UPLOADING})
"""States in which an export worker holds the export's lease."""
UNFINISHED = frozenset({ExportStatus.QUEUED} | LEASED)
"""Started and not yet ready or ended: what `YGG_EXPORT_MAX_ACTIVE` counts."""
FINAL = frozenset(
    {
        ExportStatus.READY,
        ExportStatus.EXPIRED,
        ExportStatus.REVOKED,
        ExportStatus.FAILED,
        ExportStatus.CANCELLED,
    }
)
"""States an admin can no longer cancel (a ready export is revoked instead)."""
ENDED = frozenset(
    {ExportStatus.EXPIRED, ExportStatus.REVOKED, ExportStatus.FAILED, ExportStatus.CANCELLED}
)
"""States whose archive is deleted (by the host's export sweep, or for `worker` by the worker)."""


class Destination(StrEnum):
    HOST = "host"
    """A plain zip in the host's export storage, behind a link."""
    WORKER = "worker"
    """The worker's own storage; the host keeps status, sizes and a sealed location."""


class ExportPurpose(StrEnum):
    """What a release is for, chosen as it is created and never changed (spec §7)."""

    SHARING = "sharing"
    """For people outside the project: its creator stated that they checked the data."""
    INTERNAL = "internal"
    """For the project's own work: not checked, it may contain personal data."""


class ExportInputKind(StrEnum):
    PATIENT = "patient"
    STUDY = "study"
    SERIES = "series"
    ASSET = "asset"
    ANNOTATION = "annotation"
    ANNOTATION_LOG = "annotation-log"
    """A batch of the process log (contracts 1.37.0)."""
    COVER = "cover"
    """A box over a part of a picture, which the worker blacks out (contracts 1.85.0)."""


class ExportCovers(StrEnum):
    """What a release does with the covered parts of its pictures (spec §7)."""

    APPLY = "apply"
    """Black in the archive."""
    LEAVE = "leave"
    """The pictures as they are: internal releases only."""


class Export(IdMixin, TimestampMixin, Base):
    __tablename__ = "exports"
    __table_args__ = (
        one_of("status", ExportStatus),
        one_of("destination", Destination),
        one_of("purpose", ExportPurpose),
        one_of("covers", ExportCovers),
        CheckConstraint("covers <> 'leave' OR purpose = 'internal'", name="covers_left"),
        CheckConstraint("days BETWEEN 1 AND 30", name="days"),
        CheckConstraint(
            "status NOT IN ('claimed', 'running', 'uploading') "
            "OR (lease_id IS NOT NULL AND lease_expires_at IS NOT NULL)",
            name="leased",
        ),
        # Claims: a worker's queued exports, oldest first.
        Index("ix_exports_worker_id_status_id", "worker_id", "status", "id"),
        Index("ix_exports_project_id_id", "project_id", "id"),
        # The draft sweep.
        Index("ix_exports_drafts", "created_at", postgresql_where="status = 'draft'"),
        # The export sweep: what is left to expire, fail or purge.
        Index("ix_exports_unpurged", "status", "id", postgresql_where="purged_at IS NULL"),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    worker_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("processors.id", ondelete="CASCADE"))
    operator_visible: Mapped[bool] = mapped_column(Boolean)
    """Whether the hosting server's worker (`bundled`) decrypts it: the operator can see it."""
    destination: Mapped[Destination] = mapped_column(enum_column(Destination))
    status: Mapped[ExportStatus] = mapped_column(
        enum_column(ExportStatus), default=ExportStatus.DRAFT
    )
    days: Mapped[int]
    """How long the archive is kept once ready, 1 to 30 days."""
    parameters: Mapped[dict[str, Any]] = mapped_column(JSONB)
    """A `GrantedPayload`: a `bound-export-parameters` small object (YGG1 1.2; `export-parameters`
    before) and its key sealed to the worker; opaque to the server."""
    statement: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The export statement the creating admin signed (YGG1 1.3 §6.3; plaintext, spec §4): the
    export's ID, worker, destination, days and the parameters' ID, epoch and hash, which the
    export worker verifies against the signed log. Null for exports created before 1.3, which
    workers refuse."""
    statement_signature: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The admin's Ed25519 signature over `statement`."""
    lease_id: Mapped[uuid.UUID | None]
    """The current (or last) lease; calls with another lease ID are fenced out."""
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    expiries: Mapped[int] = mapped_column(default=0)
    """Leases that expired; the third fails the export."""
    objects_total: Mapped[int] = mapped_column(BigInteger, default=0)
    """Inputs, fixed at start."""
    bytes_total: Mapped[int] = mapped_column(BigInteger, default=0)
    """Ciphertext bytes of the input assets, fixed at start."""
    objects_done: Mapped[int] = mapped_column(BigInteger, default=0)
    bytes_done: Mapped[int] = mapped_column(BigInteger, default=0)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ready_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """`ready_at` plus `days`, fixed when the export becomes ready."""
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    purged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    error: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    """The failure's sealed, signed details (`JobError`: an ID and a `job-log` small object
    bound to the project and the export)."""
    link_hash: Mapped[bytes | None] = mapped_column(LargeBinary, unique=True)
    """SHA-256 of the link token."""
    link: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    """The link token as an `export-link` small object for the project's admins
    (`EncryptedText`, its `id` the export ID)."""
    link_code_hash: Mapped[bytes | None] = mapped_column(LargeBinary)
    """A protected link's code, hashed with the export ID as salt (`links.code_hash`); null for
    a link that works without a code (an owner decision)."""
    title: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    """The release's title as a `project-text` small object for the project's admins
    (`EncryptedText`); null when it has none."""
    purpose: Mapped[ExportPurpose | None] = mapped_column(enum_column(ExportPurpose))
    """Null for exports from before it was asked."""
    data_check: Mapped[int | None] = mapped_column(SmallInteger)
    """The version of the statement that its data was checked for anything identifying a person
    (`projects.sharing`), made by its creator as they created it; null for an internal one, and
    for exports from before it was asked."""
    looked_through: Mapped[bool] = mapped_column(default=False, server_default=false())
    """To share it, its creator chose to look through its pictures in the Anonymize mode rather
    than state that the data is anonymous (spec §7). `pictures_checked` says how far that went."""
    covers: Mapped[ExportCovers | None] = mapped_column(enum_column(ExportCovers))
    """What it does with covered parts; null for exports from before there were any."""
    pictures: Mapped[int | None]
    """The pictures among its inputs when it started, and"""
    pictures_checked: Mapped[int | None]
    """how many of them a person had checked by then. Null before the start, and for exports from
    before pictures were checked."""
    downloads: Mapped[int] = mapped_column(default=0)
    """Requests through the link that were redirected to a part."""
    location: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    """`worker` destination: where the worker stored the archive, a signed `job-log` small
    object bound to the project and the export (`JobError`'s shape); opaque to the server."""
    snapshot_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("snapshots.id", ondelete="SET NULL")
    )
    """The dataset snapshot it packages: its inputs are the snapshot's entries, annotations
    at the snapshot's revisions (which may be older than their current ones)."""


class ExportPart(Base):
    """An archive part (`part-NNNN.zip`): a multipart upload while open, an object once
    complete. A `worker`-destination export lists its parts here too, with no object."""

    __tablename__ = "export_parts"
    __table_args__ = (
        CheckConstraint("number BETWEEN 1 AND 9999", name="number"),
        CheckConstraint(
            "(completed_at IS NULL) = (sha256 IS NULL) AND (completed_at IS NULL) = (size IS NULL)",
            name="completed",
        ),
    )

    export_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("exports.id", ondelete="CASCADE"), primary_key=True
    )
    number: Mapped[int] = mapped_column(primary_key=True)
    object_key: Mapped[str | None] = mapped_column(String(200))
    """`x/{export}/{random}/part-NNNN.zip` in the export bucket (`host` only)."""
    upload_id: Mapped[str | None] = mapped_column(String(1024))
    """The open multipart upload; null once complete (or for `worker`)."""
    lease_id: Mapped[uuid.UUID | None]
    """The lease that opened the upload; another lease starts the part again."""
    size: Mapped[int | None] = mapped_column(BigInteger)
    sha256: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The whole part's SHA-256 as the worker states it (storage verified each chunk's)."""
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ExportChunk(Base):
    """A chunk (multipart part) of an open archive part whose URL was issued: its length and
    SHA-256, which the URL signs, reserved against the export quota until the part completes."""

    __tablename__ = "export_chunks"
    __table_args__ = (
        ForeignKeyConstraint(
            ["export_id", "part"],
            ["export_parts.export_id", "export_parts.number"],
            ondelete="CASCADE",
        ),
    )

    export_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    part: Mapped[int] = mapped_column(primary_key=True)
    chunk: Mapped[int] = mapped_column(primary_key=True)
    size: Mapped[int] = mapped_column(BigInteger)
    sha256: Mapped[bytes] = mapped_column(LargeBinary)


class ExportDownload(Base):
    """One request through an export's link that was redirected to a part: its time and the
    client's coarse network only (spec §4)."""

    __tablename__ = "export_downloads"
    __table_args__ = (Index("ix_export_downloads_export_id_at", "export_id", "at"),)

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    export_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("exports.id", ondelete="CASCADE"))
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    network: Mapped[str | None] = mapped_column(String(64))
    """IPv4 /24 or IPv6 /48, as sessions record it."""


class ExportInput(Base):
    """An object an export packages, with its key granted to the export worker."""

    __tablename__ = "export_inputs"
    __table_args__ = (
        one_of("kind", ExportInputKind),
        CheckConstraint(
            "(kind IN ('annotation', 'cover')) = (revision IS NOT NULL)", name="revision"
        ),
    )

    export_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("exports.id", ondelete="CASCADE"), primary_key=True
    )
    object_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    kind: Mapped[ExportInputKind] = mapped_column(enum_column(ExportInputKind))
    revision: Mapped[int | None]
    """The revision the export reads (annotations and covers only)."""
    epoch: Mapped[int]
    """The epoch of the object's key, which the grant binds."""
    grant: Mapped[bytes] = mapped_column(LargeBinary)
    """The object key HPKE-sealed to the worker (`export-key-grant` since YGG1 1.2)."""


class BundledWorker(Base):
    """The hosting server's export worker, as it last announced itself with the
    instance token: its public keys and descriptor, plaintext (spec §4). One row at most.

    Registrations whose keys are these are `bundled`: the worker acts for them with the instance
    token. A worker that announces other keys (it lost its volume) leaves those registrations
    `stale`: admins register it again."""

    __tablename__ = "bundled_export_worker"
    __table_args__ = (CheckConstraint("id = 1", name="one_row"),)

    id: Mapped[int] = mapped_column(primary_key=True, default=1)
    x25519_public: Mapped[bytes] = mapped_column(LargeBinary)
    ed25519_public: Mapped[bytes] = mapped_column(LargeBinary)
    descriptor: Mapped[dict[str, Any]] = mapped_column(JSONB)
    """The export-worker descriptor it runs with (`urn:ygg:schema:export:worker-descriptor:1`)."""
    descriptor_bytes: Mapped[bytes] = mapped_column(LargeBinary)
    """The descriptor file's exact bytes, which admins register."""
    version: Mapped[str] = mapped_column(String(64))
    """The worker program's version, as it reported it."""
    keys_since: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    """When it first announced these keys."""
    announced_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    """Its latest announcement (each start)."""
    seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When it last asked for work or renewed a lease (at most once per `SEEN_EVERY`):
    the liveness hint admins see."""


# An export may name a dataset snapshot: its table must be mapped wherever exports are.
import ygg_api.snapshots.models  # noqa: E402, F401
