"""Tables of processors, jobs and job inputs (spec §4, §10).

A processor row mirrors its admin-signed `processor` log record (specs/ygg1 §13.3): the
registration ID the admin's client chose is the row's ID, and the record commits to the
manifest entry, the descriptor's hash, both public keys and the access mode. The descriptor is
plaintext, like the manifest: it describes a program, not patients. The bearer token is stored
as its SHA-256 only.

A job lists what it runs on (targets) and every object it may read (inputs). For per-job access
each input carries the object key its triggering client sealed to the processor (a grant); the
server stores grants and parameters without being able to open them.

What a job writes is recorded as its outputs: each derived asset with the target it was
requested for, and each result annotation. Its log lines are sealed `job-log` small objects.
"""

import hashlib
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
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from ygg_api.annotations.models import TargetKind
from ygg_api.db import Base, IdMixin, TimestampMixin, enum_column, one_of


class ProcessorAccess(StrEnum):
    PER_JOB = "per-job"
    """Receives only the keys of each job's inputs, granted by the triggering client."""
    FULL_PROJECT = "full-project"
    """Receives epoch key wraps like a member."""


class ProcessorKind(StrEnum):
    PROCESSOR = "processor"
    """Runs jobs and writes annotations (spec §10)."""
    EXPORT_WORKER = "export-worker"
    """Packages exports (spec §14, architecture §18); never receives jobs."""


class Deployment(StrEnum):
    BUNDLED = "bundled"
    """The hosting server's export worker: the operator can see what it packages."""
    EXTERNAL = "external"
    """Run by the project's institution or another party, with keys the host never holds."""


class ProcessorStatus(StrEnum):
    ACTIVE = "active"
    REVOKED = "revoked"
    """Its token was revoked or it was removed from the log; final."""


class JobStatus(StrEnum):
    QUEUED = "queued"
    CLAIMED = "claimed"
    RUNNING = "running"
    UPLOADING = "uploading"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    EXPIRED = "expired"
    """Its lease expired three times."""
    CANCELLED = "cancelled"


LEASED = frozenset({JobStatus.CLAIMED, JobStatus.RUNNING, JobStatus.UPLOADING})
"""States in which a processor holds the job's lease."""
FINAL = frozenset({JobStatus.SUCCEEDED, JobStatus.FAILED, JobStatus.EXPIRED, JobStatus.CANCELLED})
FAILURES = frozenset({JobStatus.FAILED, JobStatus.EXPIRED})
"""States the failed-job warnings count until an admin marks the job seen."""


class InputKind(StrEnum):
    PATIENT = "patient"
    STUDY = "study"
    SERIES = "series"
    ASSET = "asset"
    ANNOTATION = "annotation"


class OutputKind(StrEnum):
    ASSET = "asset"
    ANNOTATION = "annotation"
    SERIES = "series"
    """A derived series (architecture §39)."""
    COVER = "cover"
    """A suggestion to cover a part of a picture (specs/annotation/covers-v1.md)."""


class JobTrigger(StrEnum):
    """What started a job (contracts 1.28.0)."""

    MANUAL = "manual"
    ON_UPLOAD = "on-upload"
    """A client's on-upload trigger, after an upload or for a derived series: one job per
    processor and target."""


class Processor(TimestampMixin, Base):
    __tablename__ = "processors"
    __table_args__ = (
        one_of("access", ProcessorAccess),
        one_of("status", ProcessorStatus),
        one_of("kind", ProcessorKind),
        one_of("deployment", Deployment),
        CheckConstraint(
            "kind = 'processor' OR (access = 'per-job' AND entry_id = 'export')",
            name="export_worker_per_job",
        ),
        ForeignKeyConstraint(
            ["project_id", "log_seq"],
            ["signed_log.project_id", "signed_log.seq"],
            name="fk_processors_log_record",
        ),
        CheckConstraint("status = 'active' OR token_hash IS NULL", name="revoked_without_token"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    """The registration ID of the `processor` record."""
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    kind: Mapped[ProcessorKind] = mapped_column(
        enum_column(ProcessorKind), default=ProcessorKind.PROCESSOR, server_default="processor"
    )
    deployment: Mapped[Deployment] = mapped_column(
        enum_column(Deployment), default=Deployment.EXTERNAL, server_default="external"
    )
    entry_id: Mapped[str] = mapped_column(String(64))
    """The processor entry of the manifest; the fixed local ID `export` for export workers."""
    descriptor: Mapped[dict[str, Any]] = mapped_column(JSONB)
    """The processor descriptor (`urn:ygg:schema:processor:descriptor:1`), or for an export
    worker its export-worker descriptor (`urn:ygg:schema:export:worker-descriptor:1`);
    plaintext."""
    descriptor_bytes: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    """The descriptor file's exact bytes, plaintext, when the registration carried them."""
    descriptor_sha256: Mapped[bytes] = mapped_column(LargeBinary)
    """The hash of the exact descriptor bytes, as the signed record states it."""
    x25519_public: Mapped[bytes] = mapped_column(LargeBinary)
    ed25519_public: Mapped[bytes] = mapped_column(LargeBinary, index=True)
    """Its Ed25519 key, which signs its outputs and its claims (`POST /v1/processors/claims`)."""
    access: Mapped[ProcessorAccess] = mapped_column(enum_column(ProcessorAccess))
    status: Mapped[ProcessorStatus] = mapped_column(
        enum_column(ProcessorStatus), default=ProcessorStatus.ACTIVE
    )
    token_hash: Mapped[bytes | None] = mapped_column(LargeBinary, unique=True)
    """SHA-256 of the current bearer token; null once revoked."""
    log_seq: Mapped[int]
    """The `processor` record in the signed log."""
    created_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When the processor last reached the server with its token or a signed claim (stamped at
    most once a minute): members see whether anything picks up its jobs. Plaintext (spec §4)."""


class Job(IdMixin, TimestampMixin, Base):
    __tablename__ = "jobs"
    __table_args__ = (
        one_of("status", JobStatus),
        CheckConstraint(
            "status NOT IN ('claimed', 'running', 'uploading') "
            "OR (lease_id IS NOT NULL AND lease_expires_at IS NOT NULL)",
            name="leased",
        ),
        ForeignKeyConstraint(
            ["project_id", "site_id"], ["sites.project_id", "sites.id"], name="fk_jobs_site"
        ),
        # Claims: a processor's queued jobs, oldest first.
        Index("ix_jobs_processor_id_status_id", "processor_id", "status", "id"),
        one_of("trigger", JobTrigger),
        CheckConstraint(
            "(trigger = 'on-upload') = (trigger_target_id IS NOT NULL)", name="trigger_target"
        ),
        # One on-upload job per processor and target (architecture §39).
        Index(
            "uq_jobs_on_upload",
            "processor_id",
            "trigger_target_id",
            unique=True,
            postgresql_where="trigger = 'on-upload'",
        ),
        Index("ix_jobs_project_id_id", "project_id", "id"),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    processor_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("processors.id", ondelete="CASCADE"))
    created_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    """The member who started it; null for a job the server started itself in an open project
    (YGG1 1.14), whose statement the escrow signer signs."""
    site_id: Mapped[uuid.UUID]
    """The site every target lies in: site-scoped members see their site's jobs only."""
    status: Mapped[JobStatus] = mapped_column(enum_column(JobStatus), default=JobStatus.QUEUED)
    targets: Mapped[list[dict[str, str]]] = mapped_column(JSONB)
    """What the job runs on: `Target`s (kind and ID) at the descriptor's input level."""
    parameters: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    """The parameters as a `GrantedPayload` (a `bound-job-parameters` small object, YGG1 1.2, or
    `job-parameters` before, and its key sealed to the processor); opaque to the server."""
    lease_id: Mapped[uuid.UUID | None]
    """The current (or last) lease; calls with another lease ID are fenced out."""
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    expiries: Mapped[int] = mapped_column(default=0)
    """Leases that expired; the third makes the job `expired`."""
    error: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    """The failure's sealed details (`JobError`: an ID and a `job-log` small object)."""
    statement: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The job statement the triggering member signed (YGG1 1.3 §6.3; plaintext, spec §4): the
    job's ID, processor, targets, parameters and grants, which the processor verifies against the
    signed log. Null for jobs created before 1.3, which processors refuse."""
    statement_signature: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The member's Ed25519 signature over `statement`."""
    session: Mapped[bool] = mapped_column(default=False, server_default="false")
    """An interactive session (`specs/processor/api-v1.md` §6): a job its creator keeps
    open while the processor answers their prompts over the relayed WebSockets. It never
    requeues: an expired lease cancels it."""
    session_member_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When the member's socket connected (sessions only): once, since messages do not resume."""
    session_processor_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When the processor's socket connected (sessions only): once."""
    session_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When the member's socket last recorded itself: first once it listens for the processor's
    frames (which wait for it), then every few seconds while connected. A
    queued session whose member has been away for the idle time is cancelled, and the processor's
    socket ends a session whose member's socket stopped recording itself."""
    session_ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When the session ended (either socket closed, idle, signed out, cancelled)."""
    trigger: Mapped[JobTrigger] = mapped_column(
        enum_column(JobTrigger), default=JobTrigger.MANUAL, server_default=JobTrigger.MANUAL.value
    )
    """What started it (plaintext, spec §4)."""
    trigger_target_id: Mapped[uuid.UUID | None]
    """An on-upload job's one target, unique per processor (architecture §39)."""

    run_tag: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The run tag the triggering client gave (contracts 1.54.0): the same for jobs of one
    processor with the same parameters, opaque to the server (an HMAC under a key of the
    project's members). The job's results carry it (`Annotation.run`)."""

    @property
    def statement_hash(self) -> bytes | None:
        """`H(statement)`, which the processor's version 2 output signatures bind (§6.2)."""
        return None if self.statement is None else hashlib.sha256(self.statement).digest()


class JobInput(Base):
    """An object a job may read, with the key its triggering client granted (per-job access)."""

    __tablename__ = "job_inputs"
    __table_args__ = (
        one_of("kind", InputKind),
        CheckConstraint('(epoch IS NULL) = ("grant" IS NULL)', name="grant_epoch"),
    )

    job_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True
    )
    object_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    kind: Mapped[InputKind] = mapped_column(enum_column(InputKind))
    revision: Mapped[int | None]
    """The annotation revision the job reads (annotations only)."""
    epoch: Mapped[int | None]
    """The epoch of the object's key, which the grant binds (per-job access)."""
    grant: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The object key HPKE-sealed to the processor (`object-key-grant`); null for full-project
    access, which derives or opens keys itself."""


class JobOutput(Base):
    """An object a job wrote: a derived asset (with the target the processor requested it for,
    which results referencing it must name) or a result annotation."""

    __tablename__ = "job_outputs"
    __table_args__ = (one_of("kind", OutputKind), one_of("target_kind", TargetKind))

    job_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True
    )
    object_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    kind: Mapped[OutputKind] = mapped_column(enum_column(OutputKind))
    target_kind: Mapped[TargetKind] = mapped_column(enum_column(TargetKind))
    target_id: Mapped[uuid.UUID]
    lease_id: Mapped[uuid.UUID]
    """The lease it was written under: a later run of the same job (after a lost lease)
    supersedes the unreviewed results of an earlier one."""
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class JobLog(Base):
    """A log line of a job: a sealed `job-log` small object (spec §4: ciphertext only)."""

    __tablename__ = "job_logs"

    job_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True
    )
    seq: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    """Increasing per job, chosen by the processor; a repeated one is ignored."""
    id: Mapped[uuid.UUID]
    """The object ID bound into the ciphertext."""
    time: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    """When the processor wrote the line, as it states it."""
    epoch: Mapped[int]
    sealed_key: Mapped[bytes] = mapped_column(LargeBinary)
    """The line's random key sealed to the epoch public key."""
    ciphertext: Mapped[bytes] = mapped_column(LargeBinary)
    signature: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The processor's output signature (YGG1 1.1, specs/ygg1 §6.2; plaintext, spec §4): set for
    processor outputs written since outputs are signed, which members' clients verify before
    trusting them."""
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class CatalogEntry(IdMixin, TimestampMixin, Base):
    """An entry of the installation's processor catalog (spec §10): a processor descriptor
    a superadmin offers to every project of the installation, with an optional container image
    and a note on who runs it. Plaintext instance metadata (spec §4): it describes a program,
    never patients. A project adds an entry's descriptor to its manifest and registers the
    processor itself, signed in an admin's browser, like any other; for an entry that names the
    public keys of the processor the installation runs, the admin's browser registers it when
    the manifest is published (owner decision of 4 November 2026).

    Withdrawn entries are kept (projects that registered one keep their own copy of its
    descriptor) and are no longer offered."""

    __tablename__ = "processor_catalog"
    __table_args__ = (
        # One offer per descriptor file and scope: every project, or one project (1.63.0).
        Index(
            "uq_processor_catalog_offered_sha256",
            "descriptor_sha256",
            "project_id",
            unique=True,
            postgresql_where="withdrawn_at IS NULL",
            postgresql_nulls_not_distinct=True,
        ),
        CheckConstraint("(x25519_public IS NULL) = (ed25519_public IS NULL)", name="keys_together"),
    )

    descriptor: Mapped[dict[str, Any]] = mapped_column(JSONB)
    """The processor descriptor (`urn:ygg:schema:processor:descriptor:1`) the bytes parse to."""
    descriptor_bytes: Mapped[bytes] = mapped_column(LargeBinary)
    """The descriptor file's exact bytes, which projects pick and registrations hash."""
    descriptor_sha256: Mapped[bytes] = mapped_column(LargeBinary)
    image: Mapped[str | None] = mapped_column(String(500))
    """A container image reference pinned by digest (`name@sha256:…`), when the entry names one."""
    note: Mapped[str | None] = mapped_column(String(2000))
    """Who runs it and how to get it, in the superadmin's words."""
    created_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL")
    )
    """The superadmin who added it; null once that account is deleted."""
    withdrawn_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    x25519_public: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The public X25519 key of the processor this installation runs for the entry, with
    ``ed25519_public``; both null for a descriptor others run."""
    ed25519_public: Mapped[bytes | None] = mapped_column(LargeBinary)
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE")
    )
    """Offered to this project only (a project-specific processor, which a superadmin adds);
    null for every project of the installation."""
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When the processor holding the entry's keys last asked for its registrations, whether or
    not a project has any: the console says whether it runs before a project uses it."""


class ProcessorClaimTime(Base):
    """The time of the last claim the server accepted for a processor key (specs/ygg1 §6.6): a
    claim must be later, so none is accepted twice. Plaintext: a public key and a time."""

    __tablename__ = "processor_claims"

    ed25519_public: Mapped[bytes] = mapped_column(LargeBinary, primary_key=True)
    last_time: Mapped[int] = mapped_column(BigInteger)
    """The claim's ``time``, in milliseconds since the Unix epoch."""


class ProcessorPairing(IdMixin, Base):
    """A pairing code an admin made for a processor or export worker that another institution
    runs (`processors.pairings`, architecture §12): the operator enters the code in the
    processor's command line, which hands the server its descriptor and public keys; the admin's
    browser registers it from those (the usual signed `processor` record) and adds the project's
    root; the processor then collects its token and that root with a signed claim. Plaintext
    metadata (spec §4): the code is stored only as a keyed hash, and the row is deleted once it
    expires."""

    __tablename__ = "processor_pairings"
    __table_args__ = (
        one_of("kind", ProcessorKind),
        CheckConstraint("(x25519_public IS NULL) = (ed25519_public IS NULL)", name="keys_together"),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    kind: Mapped[ProcessorKind] = mapped_column(enum_column(ProcessorKind))
    code_hash: Mapped[bytes] = mapped_column(LargeBinary, unique=True)
    """HMAC-SHA256 of the normalized code under the server's pepper; the code itself is shown
    once, to the admin who made it."""
    created_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL")
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    """Until the code is entered, when it stops working; after, when the pairing ends."""
    redeemed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When the processor entered the code (it works once)."""
    descriptor_bytes: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The descriptor file's exact bytes the processor sent with the code."""
    x25519_public: Mapped[bytes | None] = mapped_column(LargeBinary)
    ed25519_public: Mapped[bytes | None] = mapped_column(LargeBinary)
    processor_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("processors.id", ondelete="CASCADE")
    )
    """The registration the admin made from it."""
    root: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The project's root as the admin's browser verified it, handed to the processor."""
    collected_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When the processor last collected its token."""
