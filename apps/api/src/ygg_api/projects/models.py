"""Tables of projects, sites, memberships, the signed log, manifest versions, key epochs and
project secrets.

Plaintext columns are the ones spec §4 lists. Protocol text, internal notes and site contact
details are `EncryptedText` (specs/common) under the project's keys. Chain entries and wraps
are epoch private keys HPKE-sealed by an admin's client (specs/ygg1 §12); the server never opens
them.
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
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
    false,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.orm import Mapped, mapped_column

from ygg_api.db import Base, IdMixin, TimestampMixin, enum_column, one_of


class ProjectStatus(StrEnum):
    SHELL = "shell"
    """Created; no project keys yet."""
    KEYED = "keyed"
    """Epoch 1 exists; fewer than two admins hold its key."""
    ACTIVE = "active"
    READ_ONLY = "read-only"
    ARCHIVED = "archived"
    SUSPENDED = "suspended"


class Encryption(StrEnum):
    """Who holds a project's key (spec §8): chosen when the project is created, for good."""

    SERVER = "server"
    """Server-encrypted: this server does."""
    E2E = "e2e"
    """End-to-end encrypted: only its members' devices do."""


class MembershipState(StrEnum):
    INVITED = "invited"
    AWAITING_KEY = "awaiting_key"
    ACTIVE = "active"
    REMOVED = "removed"


class Project(IdMixin, TimestampMixin, Base):
    __tablename__ = "projects"
    __table_args__ = (
        one_of("status", ProjectStatus),
        CheckConstraint(
            "resume_status IS NULL OR resume_status IN "
            "('shell', 'keyed', 'active', 'read-only', 'archived')",
            name="resume_status",
        ),
        CheckConstraint(
            "(status = 'suspended') = (resume_status IS NOT NULL)", name="suspension_resumes"
        ),
        CheckConstraint("server_admin_at IS NULL OR open", name="server_admin_only_open"),
        CheckConstraint("anonymize OR NOT check_first", name="check_first"),
        one_of("encryption", Encryption),
        CheckConstraint(
            "epoch = 0 OR open = (encryption = 'server')", name="open_is_server_encrypted"
        ),
    )

    slug: Mapped[str] = mapped_column(String(63), unique=True)
    title: Mapped[str] = mapped_column(String(200))
    summary: Mapped[str] = mapped_column(Text, default="")
    """Public summary, plaintext."""
    status: Mapped[ProjectStatus] = mapped_column(
        enum_column(ProjectStatus), default=ProjectStatus.SHELL
    )
    resume_status: Mapped[ProjectStatus | None] = mapped_column(enum_column(ProjectStatus))
    """While suspended, the status that lifting the suspension restores."""
    quota_storage_bytes: Mapped[int] = mapped_column(BigInteger)
    """Bytes of live assets and live `host` export archives together."""
    quota_members: Mapped[int]
    quota_processors: Mapped[int]
    manifest_version: Mapped[int | None]
    """The latest published manifest version; null before the first."""
    pipeline_version: Mapped[int | None]
    """The latest pipeline version (specs/pipeline/v1, YGG1 1.14); null while the project's
    processors, if any, are still its manifest's entries."""
    epoch: Mapped[int] = mapped_column(default=0)
    """The current key epoch; 0 until the project is keyed."""
    creator_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    """The first admin, who signs the genesis record unless the server does (server-encrypted)."""
    protocol: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    """Full protocol text: `EncryptedText`."""
    notes: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    """Internal notes: `EncryptedText`."""
    encryption: Mapped[Encryption] = mapped_column(enum_column(Encryption))
    """What was chosen for the project when it was created (by a superadmin; always `server` for
    one a person creates on their own). The log says what it is: they agree once it has a key."""
    open: Mapped[bool] = mapped_column(server_default=false(), default=False)
    """Open, not end-to-end encrypted (spec §8): the log's `escrow` record made it so, before the
    first epoch, and nothing makes it end-to-end encrypted again."""
    server_admin_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When the server became an admin of an open project's log (specs/ygg1 1.16), so that nobody
    waits for a person there; null until one of its admins opens the app, and always in an
    end-to-end encrypted project."""
    demo: Mapped[bool] = mapped_column(server_default=false(), default=False)
    """A demo project (spec §9): open, and readable by every demo account without membership,
    which annotates in its browser's memory only. Its admins turn it on and off."""
    anonymize: Mapped[bool] = mapped_column(server_default=false(), default=False)
    """Whether the Workspace has the Anonymize mode (spec §7), in which annotators cover parts of
    the pictures (`ygg_api.covers`). Turned off, every box stays and exports apply it."""
    check_first: Mapped[bool] = mapped_column(server_default=false(), default=False)
    """With `anonymize`: whether a picture must be checked before readers annotate it."""
    public_tasks: Mapped[list[str]] = mapped_column(
        ARRAY(String(64)), default=list, server_default=text("'{}'")
    )
    """The manifest task IDs whose annotations a demo project shows its visitors (spec §9), all
    of them but drafts and second readings; set by its admins."""
    banner_asset_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("assets.id", ondelete="SET NULL", use_alter=True)
    )
    """The project's banner image (spec §4): its newest complete asset of role `banner`, set
    when one is completed and cleared when it is deleted; null for none (clients draw a generated
    one)."""
    automatic_since: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    """The server starts automatic jobs by itself (open projects, ``processors.autorun``) only on
    data that arrived since: the project's creation, or, for a project older than migration 0084,
    that migration, so what was uploaded before is never processed unasked."""
    self_created: Mapped[bool] = mapped_column(server_default=false(), default=False)
    """Created by its first admin on their own (``POST /v1/projects``), which counts against
    that account's project limit; false for a superadmin's, a request's or a command's."""
    brief: Mapped[str | None] = mapped_column(Text)
    """Plaintext history of what was asked for: a request's own project fields, copied at
    approval, or what a superadmin wrote creating the project. Its admins read it to start the
    setup; the server never sends it anywhere."""


class Site(IdMixin, TimestampMixin, Base):
    """A contributing centre of a project."""

    __tablename__ = "sites"
    __table_args__ = (
        UniqueConstraint("project_id", "name"),
        # Target of the (project_id, site_id) foreign keys that keep site scopes in-project.
        UniqueConstraint("project_id", "id", name="uq_sites_project_id_id"),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    name: Mapped[str] = mapped_column(String(200))
    """Display name, plaintext."""
    contact: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    """Contact details: `EncryptedText`."""


class Membership(TimestampMixin, Base):
    """A user's role in a project, with per-member flags and an optional site scope.

    `role` is a permission-bundle name (`ygg_api.projects.authz`), not constrained here, so new
    roles need no schema change.
    """

    __tablename__ = "memberships"
    __table_args__ = (
        one_of("state", MembershipState),
        ForeignKeyConstraint(
            ["project_id", "site_id"],
            ["sites.project_id", "sites.id"],
            name="fk_memberships_site",
        ),
        ForeignKeyConstraint(
            ["project_id", "record_seq"],
            ["signed_log.project_id", "signed_log.seq"],
            name="fk_memberships_log_record",
        ),
        UniqueConstraint("project_id", "invitation_id"),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), primary_key=True, index=True)
    role: Mapped[str] = mapped_column(String(32))
    state: Mapped[MembershipState] = mapped_column(enum_column(MembershipState))
    can_upload: Mapped[bool] = mapped_column(default=False)
    can_run_processors: Mapped[bool] = mapped_column(default=False)
    site_id: Mapped[uuid.UUID | None]
    """Limits the member to one site; admins see every site whatever this says."""
    invitation_id: Mapped[uuid.UUID | None]
    """The `invitation` record's ID that admitted, or will admit, the member; null for the
    project's creator."""
    record_seq: Mapped[int | None]
    """The signed record that last created or changed the membership; null for the creator
    until the genesis record."""
    admin_confirmed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """Unused, as ``users.second_step_proven``, and dropped with it."""


class JoinRequest(Base):
    """A demo account's request to join a demo project it visits (spec §9): its admins see it
    and invite the person as usual, or dismiss it."""

    __tablename__ = "join_requests"

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class ProjectVisit(Base):
    """That a demo account opened a demo project, and when first and last (spec §9): nothing else of
    a visit is kept. Superadmins read totals of it (``instance.demo_accounts``)."""

    __tablename__ = "project_visits"

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    first_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class LogRecord(Base):
    """One record of a project's signed log (specs/ygg1 §13 and §14), stored exactly as received."""

    __tablename__ = "signed_log"
    __table_args__ = (
        # An `escrow-admission` is always the server's (specs/ygg1 1.11). Which other records it
        # signs, as an admin of the log (1.16), is for replay to allow.
        CheckConstraint(
            "type <> 'escrow-admission' OR signer_id IS NULL", name="signer_unless_server"
        ),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    seq: Mapped[int] = mapped_column(primary_key=True)
    type: Mapped[str] = mapped_column(String(32))
    record: Mapped[bytes] = mapped_column(LargeBinary)
    signature: Mapped[bytes] = mapped_column(LargeBinary)
    signer_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    """The signing account; empty for a record the server signs (specs/ygg1 1.11, 1.16)."""
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    @property
    def signer(self) -> uuid.UUID:
        """The record's signer field: the account, or the project ID for the server's records
        (specs/ygg1 §13.1)."""
        return self.signer_id or self.project_id


class ManifestVersion(Base):
    """A published manifest: the exact UTF-8 bytes its `manifest` log record hashes."""

    __tablename__ = "manifest_versions"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "log_seq"],
            ["signed_log.project_id", "signed_log.seq"],
            name="fk_manifest_versions_log_record",
        ),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    version: Mapped[int] = mapped_column(primary_key=True)
    document: Mapped[bytes] = mapped_column(LargeBinary)
    sha256: Mapped[bytes] = mapped_column(LargeBinary)
    log_seq: Mapped[int]
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class PipelineVersion(Base):
    """A published pipeline: the exact UTF-8 bytes its `pipeline` log record hashes."""

    __tablename__ = "pipeline_versions"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "log_seq"],
            ["signed_log.project_id", "signed_log.seq"],
            name="fk_pipeline_versions_log_record",
        ),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    version: Mapped[int] = mapped_column(primary_key=True)
    document: Mapped[bytes] = mapped_column(LargeBinary)
    sha256: Mapped[bytes] = mapped_column(LargeBinary)
    log_seq: Mapped[int]
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class KeyEpoch(Base):
    """A project key epoch (specs/ygg1 §12): the public key its `epoch` record publishes and the
    chain entry that lets holders of this epoch's key open the previous one."""

    __tablename__ = "key_epochs"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "log_seq"],
            ["signed_log.project_id", "signed_log.seq"],
            name="fk_key_epochs_log_record",
        ),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    epoch: Mapped[int] = mapped_column(primary_key=True)
    public_key: Mapped[bytes] = mapped_column(LargeBinary)
    log_seq: Mapped[int]
    """The `epoch` record."""
    chain: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The previous epoch's private key sealed to this epoch's public key; null for epoch 1."""
    escrow: Mapped[bytes | None] = mapped_column(LargeBinary)
    """In an open project, this epoch's private key sealed to the server's escrow key (purpose
    `bound-epoch-key`, specs/ygg1 §12.3)."""
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class KeyWrap(Base):
    """An epoch private key sealed to one recipient: a member, or a processor with full-project
    access (whose ID is its registration ID, so there is no foreign key)."""

    __tablename__ = "key_wraps"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "epoch"],
            ["key_epochs.project_id", "key_epochs.epoch"],
            name="fk_key_wraps_epoch",
            ondelete="CASCADE",
        ),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    recipient_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    epoch: Mapped[int] = mapped_column(primary_key=True)
    key: Mapped[bytes] = mapped_column(LargeBinary)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class ProjectSecret(TimestampMixin, Base):
    """A named secret of a project, encrypted by a member (for example the de-identification
    UID secret): an `EncryptedText` whose ciphertext is a `project-secret` small object."""

    __tablename__ = "project_secrets"

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    name: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[dict[str, Any]] = mapped_column(JSONB)


class SetupDraft(Base):
    """A project's setup draft, kept for its admins (spec §4): the manifest being written, with
    the encrypted-text switch, as one `project-text` small object whose object ID is the
    project's own (specs/ygg1 §4), under the epoch it names. Only admins read or write it; the
    server never opens it. Each write carries the revision it replaces, so two admins never
    overwrite each other unseen."""

    __tablename__ = "setup_drafts"

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    epoch: Mapped[int]
    enc: Mapped[bytes] = mapped_column(LargeBinary)
    revision: Mapped[int]
    updated_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL")
    )
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
