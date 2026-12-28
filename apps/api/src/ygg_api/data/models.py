"""Tables of the data hierarchy: patients, studies, series and assets (spec §4).

Every row's ID is the UUIDv7 its client generated, because the ID is bound into the row's
ciphertext (specs/ygg1 §2). Everything describing a patient or an image is `enc_meta`, a YGG1
small object of type `entity-meta` under the row's object key, which the row's `epoch` and
`key_mode` (and, for `sealed` rows, `sealed_key`) identify. The server never opens it.

Each row repeats its project and site. Composite foreign keys tie a child to its parent's
project *and* site, so site scoping is one indexed filter on any table and a child can never
land in another site than its parent. Deletion sets `deleted_at` (a tombstone); bulk lists
keep returning tombstones to clients syncing with `updated_since`. The purge
(`ygg_api.instance.purge`) deletes a tombstoned asset's object and sets `purged_at`; the rows stay.
"""

import uuid
from datetime import datetime
from enum import StrEnum
from typing import Any

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    LargeBinary,
    String,
    UniqueConstraint,
    false,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from ygg_api.db import Base, TimestampMixin, enum_column, one_of


class KeyMode(StrEnum):
    DERIVED = "derived"
    """Written by a member: the key derives from the epoch secret and the row ID."""
    SEALED = "sealed"
    """Written by a processor: a random key, HPKE-sealed to the epoch public key."""


class AssetState(StrEnum):
    PENDING = "pending"
    """A slot was issued; the bytes are not confirmed yet."""
    COMPLETE = "complete"
    """The object exists with the declared size."""


class AssetRole(StrEnum):
    SOURCE = "source"
    """Uploaded data: counted in its series and listed with it."""
    DERIVED = "derived"
    """Referenced by an annotation body (a labelmap, a processor output): filed under the
    annotation's target series but left out of its counts and listings (architecture §8)."""
    THUMBNAIL = "thumbnail"
    """A small picture of its series made by the uploader's client at ingest: filed under
    the series, left out of its counts and of the source listing (`role=thumbnail` lists them)."""
    EXAMPLE = "example"
    """An example image of a label guideline: the project's, under no patient, series
    or site; the manifest names it. Every member of any site may read it."""
    BANNER = "banner"
    """The project's banner image (spec §4): the project's, under no row or site, like an
    example image; the project row names its current one (`banner_asset_id`). Every member
    (and a demo project's visitors) may read it."""


PROJECT_ROLES = (AssetRole.EXAMPLE, AssetRole.BANNER)
"""Roles of assets that belong to the project rather than to a site's row."""


class ScopedRow(TimestampMixin):
    """A client-identified row of a project and a site that deletion tombstones."""

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    site_id: Mapped[uuid.UUID]
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class SealedColumns:
    """A row's encrypted metadata and what identifies its key."""

    enc_meta: Mapped[bytes] = mapped_column(LargeBinary)
    epoch: Mapped[int]
    key_mode: Mapped[KeyMode] = mapped_column(enum_column(KeyMode))
    sealed_key: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The object key sealed to the epoch public key; set exactly for `sealed` rows."""
    meta_revision: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    """The revision `enc_meta` is bound to (YGG1 1.1, specs/ygg1 §4.1; plaintext, spec §4): 0
    when the row is created, +1 on every rewrite. Readers reject one lower than they verified."""


class EncryptedRow(SealedColumns, ScopedRow):
    """Columns every row of the hierarchy has."""


def _sealed_checks() -> tuple[Any, ...]:
    return (
        one_of("key_mode", KeyMode),
        CheckConstraint("(key_mode = 'sealed') = (sealed_key IS NOT NULL)", name="sealed_key"),
        CheckConstraint("meta_revision BETWEEN 0 AND 4294967295", name="meta_revision"),
    )


def _row_args(table: str, parent: tuple[str, str] | None) -> tuple[Any, ...]:
    """Constraints and indexes shared by the hierarchy's tables.

    ``parent`` is ``(column, table)``: the parent row, which must share the project and site.
    """
    site_link = (
        ForeignKeyConstraint(
            ["project_id", "site_id"], ["sites.project_id", "sites.id"], name=f"fk_{table}_site"
        )
        if parent is None
        else ForeignKeyConstraint(
            ["project_id", "site_id", parent[0]],
            [f"{parent[1]}.project_id", f"{parent[1]}.site_id", f"{parent[1]}.id"],
            name=f"fk_{table}_parent",
        )
    )
    return (
        *_sealed_checks(),
        site_link,
        # Target of the children's composite foreign keys.
        UniqueConstraint("project_id", "site_id", "id", name=f"uq_{table}_project_id_site_id_id"),
        # Bulk lists: by project, in (updated_at, id) order.
        Index(f"ix_{table}_project_id_updated_at_id", "project_id", "updated_at", "id"),
    )


class Folder(SealedColumns, TimestampMixin, Base):
    """A folder of patients (spec §6), of any site. `enc_meta`: its name. Who reads it is in
    `FolderReader`; deleting it leaves its patients in no folder."""

    __tablename__ = "folders"
    __table_args__ = (
        *_sealed_checks(),
        # Target of the patients' composite foreign key.
        UniqueConstraint("project_id", "id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    position: Mapped[int]
    """Its place among the project's folders, from 0."""


class FolderReader(Base):
    """A name on a folder: a member who reads every patient of it. A folder without one is open
    to every reader (`annotations.folders`)."""

    __tablename__ = "folder_readers"

    folder_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("folders.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class Patient(EncryptedRow, Base):
    """A pseudonymous subject. `enc_meta`: pseudonym code, demographics, clinical form values."""

    __tablename__ = "patients"
    __table_args__ = (
        *_row_args("patients", None),
        ForeignKeyConstraint(
            ["project_id", "folder_id"],
            ["folders.project_id", "folders.id"],
            name="fk_patients_folder",
        ),
    )

    folder_id: Mapped[uuid.UUID | None] = mapped_column(index=True)
    """The folder the patient is in; null for none."""

    completion: Mapped[dict[str, bool]] = mapped_column(JSONB, default=dict)
    """Completion flags by name (plaintext, spec §4); `docs/architecture.md` §3 defines them."""


class Study(EncryptedRow, Base):
    """A visit or timepoint. `enc_meta`: shifted date, label, description."""

    __tablename__ = "studies"
    __table_args__ = _row_args("studies", ("patient_id", "patients"))

    patient_id: Mapped[uuid.UUID] = mapped_column(index=True)
    ordinal: Mapped[int]
    """Position among the patient's studies."""


class Series(EncryptedRow, Base):
    """One acquisition of one modality. `enc_meta`: description, acquisition parameters, the
    de-identified DICOM header."""

    __tablename__ = "series"
    __table_args__ = (
        *_row_args("series", ("study_id", "studies")),
        # A derived series (architecture §39) names its source, job and processor; only
        # a derived series is ever pending.
        CheckConstraint(
            "(derived_from_series_id IS NULL) = (job_id IS NULL)"
            " AND (derived_from_series_id IS NULL) = (creator_processor_id IS NULL)"
            " AND (derived_from_series_id IS NOT NULL OR NOT pending)",
            name="derived",
        ),
        # The purge's work list: derived series still pending, by age.
        Index(
            "ix_series_pending",
            "created_at",
            postgresql_where="pending AND deleted_at IS NULL",
        ),
    )

    study_id: Mapped[uuid.UUID] = mapped_column(index=True)
    modality: Mapped[str] = mapped_column(String(64))
    """The manifest's modality entry ID."""
    plugin: Mapped[str] = mapped_column(String(140))
    """The modality plugin and major version (`ygg.volume@1`)."""
    asset_count: Mapped[int] = mapped_column(default=0)
    """Complete source assets that are not deleted."""
    expected_assets: Mapped[int | None]
    """The source assets the uploader's client found for it (plaintext, spec §4): fewer complete
    ones mark an upload that stopped short. Null for a series that states none (derived ones,
    and those uploaded before it existed). A deleted asset lowers it with `asset_count`."""
    total_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    """Their ciphertext bytes."""
    deid_receipt: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    """The de-identification receipt (spec §7): profile, options and tool versions; plaintext.
    Its format is `specs/deid/receipt-v1`."""
    derived_from_series_id: Mapped[uuid.UUID | None] = mapped_column(index=True)
    """For a derived series (architecture §39; plaintext, spec §4): the series a processor
    derived it from, in the same study. Its signed metadata's `derivedFrom` repeats it."""
    job_id: Mapped[uuid.UUID | None]
    """For a derived series: the job that wrote it."""
    creator_processor_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("processors.id", ondelete="CASCADE")
    )
    """For a derived series: the processor that wrote it, whose signature its metadata
    carries."""
    pending: Mapped[bool] = mapped_column(default=False, server_default=false())
    """A derived series whose job has not succeeded under the lease that wrote it: listed to
    nobody. The job's completion makes it ready; the purge removes it otherwise."""
    signature: Mapped[bytes | None] = mapped_column(LargeBinary)
    """For a derived series: the processor's output signature over its metadata (YGG1 1.8,
    type `entity-meta`)."""
    statement_hash: Mapped[bytes | None] = mapped_column(LargeBinary)
    """For a derived series: the SHA-256 of its job's statement, which the signature binds."""
    chained_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When a member's client started the on-upload processors of this derived series
    (chaining, architecture §39); null until then."""

    @property
    def derived(self) -> bool:
        """Whether a processor wrote this series (a derived series)."""
        return self.derived_from_series_id is not None


class Asset(EncryptedRow, Base):
    """One encrypted object in storage: a YGG1 container (specs/ygg1 §3). `enc_meta`: MIME type
    and original structure."""

    __tablename__ = "assets"
    __table_args__ = (
        *_row_args("assets", ("series_id", "series")),
        one_of("state", AssetState),
        one_of("role", AssetRole),
        # The purge's work list: tombstoned assets whose object may still exist.
        Index(
            "ix_assets_unpurged",
            "deleted_at",
            postgresql_where="deleted_at IS NOT NULL AND purged_at IS NULL",
        ),
        # The abandoned-upload sweep's work list: live pending assets by their last slot.
        Index(
            "ix_assets_pending",
            "updated_at",
            postgresql_where="state = 'pending' AND deleted_at IS NULL",
        ),
        CheckConstraint(
            "creator_user_id IS NULL OR creator_processor_id IS NULL", name="one_creator"
        ),
        # An attachment is filed under its target: a series, or a study or patient.
        ForeignKeyConstraint(
            ["project_id", "site_id", "study_id"],
            ["studies.project_id", "studies.site_id", "studies.id"],
            name="fk_assets_study",
        ),
        ForeignKeyConstraint(
            ["project_id", "site_id", "patient_id"],
            ["patients.project_id", "patients.site_id", "patients.id"],
            name="fk_assets_patient",
        ),
        # An example image and a banner are the project's: no parent and no site.
        CheckConstraint(
            "num_nonnulls(series_id, study_id, patient_id) = (CASE WHEN role IN ('example',"
            " 'banner') THEN 0 ELSE 1 END)",
            name="one_parent",
        ),
        CheckConstraint(
            "role IN ('derived', 'example', 'banner') OR series_id IS NOT NULL",
            name="source_in_series",
        ),
        CheckConstraint(
            "(role IN ('example', 'banner')) = (site_id IS NULL)", name="project_asset_no_site"
        ),
    )

    site_id: Mapped[uuid.UUID | None] = mapped_column(nullable=True)  # type: ignore[assignment]
    """The site of the asset's parent; null only for an example image or a banner, which
    belong to the project."""

    series_id: Mapped[uuid.UUID | None] = mapped_column(index=True)
    """The series the asset is filed under; null only for a derived asset filed under a study or
    a patient (an attachment), which `study_id` or `patient_id` names instead."""
    study_id: Mapped[uuid.UUID | None] = mapped_column(index=True)
    patient_id: Mapped[uuid.UUID | None] = mapped_column(index=True)
    object_key: Mapped[str] = mapped_column(String(128), unique=True)
    """`p/{project_id}/a/{asset_id}`."""
    size: Mapped[int] = mapped_column(BigInteger)
    """Ciphertext bytes, as declared at the slot request and checked at completion."""
    sha256: Mapped[bytes] = mapped_column(LargeBinary)
    """The ciphertext's SHA-256 as the uploader declared it. The server never reads the bytes;
    readers check it, and the AEAD authenticates every chunk anyway."""
    chunk_size: Mapped[int]
    state: Mapped[AssetState] = mapped_column(enum_column(AssetState))
    upload_id: Mapped[str | None] = mapped_column(String(1024))
    """The multipart upload of a pending asset at or above the multipart threshold."""
    role: Mapped[AssetRole] = mapped_column(
        enum_column(AssetRole), default=AssetRole.SOURCE, server_default=AssetRole.SOURCE.value
    )
    """`source` (uploaded data), `derived` (referenced by annotations), `thumbnail`, `example`
    or `banner`; plaintext."""
    purged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When the purge deleted the object of this tombstoned asset (and aborted its upload)."""
    creator_user_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    """The member who reserved the asset: only they get its upload URLs and complete
    it. Null for processor outputs and for assets reserved before creators were recorded."""
    creator_processor_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("processors.id", ondelete="CASCADE")
    )
    """The processor whose job reserved the asset, for processor outputs."""
    signature: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The processor's output signature (YGG1 1.1, specs/ygg1 §6.2; plaintext, spec §4): set for
    processor outputs written since outputs are signed, which members' clients verify before
    trusting them."""
    statement_hash: Mapped[bytes | None] = mapped_column(LargeBinary)
    """For a processor's output written since YGG1 1.3: the SHA-256 of the statement of the job
    that wrote it, which the version 2 output signature binds (§6.2; plaintext, spec §4)."""
    meta_signature: Mapped[bytes | None] = mapped_column(LargeBinary)
    """For an asset of a derived series (YGG1 1.8): the processor's output signature over its
    `enc_meta` (type `entity-meta`), besides `signature` over its container header."""

    @property
    def parent_id(self) -> uuid.UUID:
        """The row the asset is filed under, which its `enc_meta` is bound to (specs/ygg1 §4.1):
        its series, or an attachment's study or patient."""
        parent = self.series_id or self.study_id or self.patient_id
        if parent is None and self.role in PROJECT_ROLES:
            return self.project_id  # The project's own.
        if parent is None:  # The `one_parent` check rules it out.
            raise ValueError(f"Asset {self.id} has no parent.")
        return parent
