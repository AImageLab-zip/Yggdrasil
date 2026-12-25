"""Tables of annotations (spec §4, §6): one row per annotation, one per revision.

An annotation's ID is the UUIDv7 its client generated, because it is bound, with the revision
number, into every revision's encrypted payload (`annotation-payload`, specs/ygg1 §4). The
server stores the envelope's plaintext fields and never opens the payload, which holds the
body and the selector.

- **`annotations`** holds what changes over an annotation's life: its status, current revision
  and tombstone. It repeats its project and site, and the patient, study, series and asset
  its target lies in, with composite foreign keys keeping all of them in one project and site.
  Deleting a row of the hierarchy tombstones the annotations under it the same way.
- **`annotation_revisions`** are append-only: every edit adds one, and a trigger refuses any
  update of a stored revision.

One live annotation per task, target and reader (user or processor): partial unique indexes.
Geometry types are the exception: each of their annotations is one shape, and a reader draws as
many as the target needs (`tasks.SEVERAL`). Masks of video frames carry their `frame`,
which the indexes include (nulls not distinct): one per task, target, reader and frame.

A **consensus** (`consensus` set to its rule) is an annotation an admin derives from
several readers' annotations of one task and target, which its revisions name in
`derived_from`. It is no reader's: the reader indexes leave it out, and a task and target have
at most one live consensus (geometry types again excepted: one per picked shape; a video's masks:
one per frame).

A **correction** (`correction`, spec §6) is a member's annotation of a task with a correction
stage, derived from other members' submitted annotations of the same task and target: the second
stage's work, which the reader indexes count like a reading (one per member, task and target) and
the reader counts leave out.

A **known answer** (`reference`, manifest `knownAnswers`, spec §6) is an admin's annotation of a
task with known answers, the admin not being one of its assignees: a gold item's answer. Like a
reading it takes the admin's one place per task and target; no reader count includes it, and
annotators never see it.

An **imported annotation** (`dataset` set, spec §6, since contracts 1.66.0) is a dataset's own
annotation that a member with `annotations.import` brought in with `ygg annotate` (a ground
truth): submitted, authored by the importing member and named by its dataset (`dataset`), it is
no reading. The reader indexes leave it out and a task, target, dataset and frame have at most
one live imported annotation of the single types; no reader count includes it, and the task's
`importedVisibility` says when annotators see it (`independence`).

A **second reading** (`reading` 2, manifest `repeat`, spec §6) is a reader's second, independent
annotation of a hidden repeat item: the reader index includes `reading`, so the reader keeps one
annotation per task, target and reading. No reader count includes it, and only its author, admins
and members who do not annotate see it. Every other annotation has `reading` 1.

An **annotation session** (`annotation_sessions`, spec §6) is one span of a member's annotation
mode in a project: the revisions they write in it name it (`session_id`). When it ends, the
derived assets only its intermediate revisions referenced are deleted (`annotations.sessions`).
A session its member deleted is flagged `discarded_at`; the revisions that revert its work name it
(`reverts_session_id`).

A member's **deletion** of an annotation (`annotation_deletions`) records the revision it was at,
who deleted it and the annotation session it was deleted in, so deleting or restoring that session
brings the annotation back (`annotations.sessions`).
"""

import uuid
from datetime import datetime
from enum import StrEnum

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    LargeBinary,
    SmallInteger,
    String,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.types import Uuid

from ygg_api.data.models import KeyMode, ScopedRow
from ygg_api.db import Base, IdMixin, TimestampMixin, enum_column, one_of

SINGLE_PREDICATE = "type NOT LIKE 'ygg.geometry.%'"
FIRST_READING = 1
SECOND_READING = 2
"""`Annotation.reading` of a reader's second reading of a hidden repeat item (manifest
`repeat`); every other annotation has `FIRST_READING`."""
"""Annotations of the types a reader has one of per task and target (`tasks.SEVERAL`)."""


class AnnotationStatus(StrEnum):
    """Where an annotation stands now (spec §6): `draft` → `submitted`."""

    DRAFT = "draft"
    SUBMITTED = "submitted"
    PROPOSAL = "proposal"
    """A processor's output waiting for a human to correct it (spec §6)."""


class RevisionStatus(StrEnum):
    """The status a revision was written with: an `AnnotationStatus`, or, for revisions written
    while review existed (before migration 0044), `accepted` (a processor's output of a task that
    accepted its outputs at once). Revisions never change, so the old values stay."""

    DRAFT = "draft"
    SUBMITTED = "submitted"
    ACCEPTED = "accepted"
    REJECTED = "rejected"
    PROPOSAL = "proposal"


def current_status(status: RevisionStatus) -> AnnotationStatus:
    """``status`` as an annotation's status reads now: `accepted` and `rejected`, recorded while
    annotations were reviewed, read as `submitted`."""
    if status.value in _CURRENT:
        return AnnotationStatus(status.value)
    return AnnotationStatus.SUBMITTED


_CURRENT = frozenset(status.value for status in AnnotationStatus)


class TargetKind(StrEnum):
    PATIENT = "patient"
    STUDY = "study"
    SERIES = "series"
    ASSET = "asset"
    ANNOTATION = "annotation"
    """Region-level tasks target the annotations of another task."""


class ConsensusRule(StrEnum):
    """`urn:ygg:schema:common:1#/$defs/consensusRule`."""

    MAJORITY_VOTE = "majority-vote"
    MEDIAN = "median"
    MEAN = "mean"
    STAPLE = "staple"
    ADJUDICATOR = "adjudicator"


class Method(StrEnum):
    MANUAL = "manual"
    SEMI_AUTOMATIC = "semi-automatic"
    AUTOMATIC = "automatic"


def _hierarchy_link(column: str, table: str) -> ForeignKeyConstraint:
    return ForeignKeyConstraint(
        ["project_id", "site_id", column],
        [f"{table}.project_id", f"{table}.site_id", f"{table}.id"],
        name=f"fk_annotations_{column.removesuffix('_id')}",
    )


class Annotation(ScopedRow, Base):
    """An annotation's current state. Its envelope at any revision is this row plus that
    revision (`urn:ygg:schema:annotation:envelope:1`)."""

    __tablename__ = "annotations"
    __table_args__ = (
        one_of("status", AnnotationStatus),
        one_of("target_kind", TargetKind),
        CheckConstraint(
            "(author_user_id IS NULL) <> (author_processor IS NULL)", name="one_author"
        ),
        CheckConstraint("revision >= 1", name="revision"),
        CheckConstraint(
            "(signed_by IS NULL) = (member_signature IS NULL)", name="member_signature"
        ),
        CheckConstraint("signed_by IS NULL OR key_mode = 'derived'", name="signed_by_member"),
        CheckConstraint(
            "consensus IS NULL OR author_user_id IS NOT NULL", name="consensus_by_member"
        ),
        CheckConstraint(
            "NOT correction OR (author_user_id IS NOT NULL AND consensus IS NULL)",
            name="correction_by_member",
        ),
        CheckConstraint(
            "NOT reference OR (author_user_id IS NOT NULL AND consensus IS NULL"
            " AND NOT correction)",
            name="reference_by_member",
        ),
        CheckConstraint(
            "reading = 1 OR (reading = 2 AND author_user_id IS NOT NULL AND consensus IS NULL"
            " AND NOT correction AND NOT reference)",
            name="reading",
        ),
        CheckConstraint(
            "dataset IS NULL OR (author_user_id IS NOT NULL AND consensus IS NULL"
            " AND NOT correction AND NOT reference AND reading = 1)",
            name="imported_by_member",
        ),
        CheckConstraint(
            "(superseded_by IS NULL) = (superseded_at IS NULL)"
            " AND (superseded_by IS NULL OR author_processor IS NOT NULL)",
            name="superseded",
        ),
        one_of("consensus", ConsensusRule),
        CheckConstraint("frame IS NULL OR frame >= 0", name="frame"),
        CheckConstraint(
            "(archived_at IS NULL) = (archived_version IS NULL)"
            " AND (archived_at IS NULL OR deleted_at IS NOT NULL)",
            name="archive",
        ),
        Index(
            "ix_annotations_archived",
            "project_id",
            "archived_at",
            "id",
            postgresql_where=text("archived_at IS NOT NULL"),
        ),
        _hierarchy_link("patient_id", "patients"),
        _hierarchy_link("study_id", "studies"),
        _hierarchy_link("series_id", "series"),
        _hierarchy_link("asset_id", "assets"),
        Index(
            "uq_annotations_user_reader",
            "task_id",
            "target_id",
            "author_user_id",
            "frame",
            "reading",
            postgresql_nulls_not_distinct=True,
            unique=True,
            postgresql_where=text(
                "deleted_at IS NULL AND author_user_id IS NOT NULL AND consensus IS NULL"
                f" AND dataset IS NULL AND {SINGLE_PREDICATE}"
            ),
        ),
        Index(
            "uq_annotations_imported",
            "task_id",
            "target_id",
            "dataset",
            "frame",
            postgresql_nulls_not_distinct=True,
            unique=True,
            postgresql_where=text(
                f"deleted_at IS NULL AND dataset IS NOT NULL AND {SINGLE_PREDICATE}"
            ),
        ),
        Index(
            "uq_annotations_processor_reader",
            "task_id",
            "target_id",
            "author_processor",
            "frame",
            "run",
            postgresql_nulls_not_distinct=True,
            unique=True,
            postgresql_where=text(
                f"deleted_at IS NULL AND author_processor IS NOT NULL AND {SINGLE_PREDICATE}"
            ),
        ),
        Index(
            "uq_annotations_consensus",
            "task_id",
            "target_id",
            "frame",
            postgresql_nulls_not_distinct=True,
            unique=True,
            postgresql_where=text(
                f"deleted_at IS NULL AND consensus IS NOT NULL AND {SINGLE_PREDICATE}"
            ),
        ),
        Index("ix_annotations_project_id_updated_at_id", "project_id", "updated_at", "id"),
        Index("ix_annotations_project_id_task_id", "project_id", "task_id"),
    )

    target_kind: Mapped[TargetKind] = mapped_column(enum_column(TargetKind))
    target_id: Mapped[uuid.UUID] = mapped_column(index=True)
    patient_id: Mapped[uuid.UUID] = mapped_column(index=True)
    """The patient the target belongs to (or is)."""
    study_id: Mapped[uuid.UUID | None] = mapped_column(index=True)
    series_id: Mapped[uuid.UUID | None] = mapped_column(index=True)
    """The series the target belongs to (or is): derived assets are filed under it."""
    asset_id: Mapped[uuid.UUID | None] = mapped_column(index=True)
    task_id: Mapped[str] = mapped_column(String(64))
    """The task's ID; each revision records the manifest version it was made under."""
    type: Mapped[str] = mapped_column(String(140))
    """The annotation type (`ygg.segmentation.labelmap@1`)."""
    author_user_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    author_processor: Mapped[str | None] = mapped_column(String(64))
    """The processor's ID in the manifest, for processor outputs."""
    run: Mapped[bytes] = mapped_column(LargeBinary, default=b"", server_default=text("''::bytea"))
    """For processor outputs, the run tag of the job that wrote them (`Job.run_tag`; empty for a
    job without one, and for members' annotations): a processor has one live annotation of a
    task on a target per run tag, so runs with other parameters stand beside each other."""
    status: Mapped[AnnotationStatus] = mapped_column(enum_column(AnnotationStatus))
    revision: Mapped[int]
    """The newest revision."""
    correction: Mapped[bool] = mapped_column(default=False, server_default=text("false"))
    """A correction of other members' annotations (spec §6), fixed when it is created."""
    reference: Mapped[bool] = mapped_column(default=False, server_default=text("false"))
    """A known answer (spec §6, manifest `knownAnswers`): an admin's annotation of a gold item,
    fixed when it is created."""
    published: Mapped[bool] = mapped_column(default=False, server_default=text("false"))
    """Published to a demo project's visitors by an admin (spec §9): a known answer or a
    reference reading they see, unless it is a draft."""
    dataset: Mapped[str | None] = mapped_column(String(120))
    """For an imported annotation (`ygg annotate`): the name of the dataset it comes from, which
    clients show as its author ("Ground truth: <dataset>"); null for every other annotation.
    Plaintext metadata (spec §4), fixed when it is created."""
    superseded_by: Mapped[str | None] = mapped_column(String(120))
    """For a processor's annotation a dataset's import replaced (`ygg annotate --supersede`): that
    dataset. Clients leave it out, so an image does not show two sets of the same answers; it is
    kept, exported marked, and restored by clearing it (`annotations/supersede`, `restore`)."""
    superseded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When it was superseded, with ``superseded_by``."""
    reading: Mapped[int] = mapped_column(SmallInteger, default=1, server_default=text("1"))
    """2 on a reader's second reading of a hidden repeat item (spec §6, manifest `repeat`), 1
    otherwise; fixed when it is created."""
    consensus: Mapped[str | None] = mapped_column(String(32))
    """For a consensus: the rule it was derived with (`ConsensusRule`); null for a
    reader's annotation."""
    frame: Mapped[int | None]
    """For a mask of one video frame (envelope `frame`): the zero-based frame its
    payload's `pixel` selector names; null otherwise. Fixed for the annotation's life."""
    archived_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When a manifest edit archived it (envelope `archived`). An archived annotation is
    also a tombstone (`deleted_at` set at the same moment), so live queries and the reader
    indexes leave it out; unlike other tombstones it is listed with `archived`, exported and
    never purged while its patient lives."""
    archived_version: Mapped[int | None]
    """The manifest version whose publication archived it, with `archived_at`."""


class AnnotationSession(IdMixin, Base):
    """One span of a member's annotation mode in a project (spec §6, §12): from entering it to
    leaving it, or to 30 minutes without a heartbeat. Its ID is the client's UUIDv7, so a retried
    start finds it. Every column is plaintext metadata (spec §4)."""

    __tablename__ = "annotation_sessions"
    __table_args__ = (
        CheckConstraint("active_seconds >= 0", name="active_seconds"),
        CheckConstraint("items >= 0", name="items"),
        CheckConstraint("ended_at IS NULL OR ended_at >= started_at", name="ended"),
        CheckConstraint("discarded_at IS NULL OR ended_at IS NOT NULL", name="discarded"),
        Index("ix_annotation_sessions_project_id_user_id", "project_id", "user_id", "started_at"),
        # The idle close.
        Index("ix_annotation_sessions_open", "last_seen_at", postgresql_where="ended_at IS NULL"),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    """The latest start or heartbeat; an open session not seen for 30 minutes ends then."""
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    active_seconds: Mapped[int] = mapped_column(default=0)
    """The seconds the member's client counted as active (the page visible, input in the last
    minute), never more than the time since the start."""
    items: Mapped[int] = mapped_column(default=0)
    """How many items its revisions touched (the series, else study, else patient their
    targets lie in), counted when it ends."""
    discarded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When its work was reverted ("Delete this session"); its row stays, flagged."""


class AnnotationDeletion(Base):
    """A member's deletion of an annotation (the route's tombstone, spec §6, §12): the revision
    it was at, who deleted it, when, and the annotation session it was deleted in. An annotation
    deleted in a session can come back (`POST …/undelete`), as a new revision, when that session is
    deleted or an earlier one restored; until the purge removes its tombstone, the derived assets
    its revisions name stay. Every column is plaintext metadata (spec §4)."""

    __tablename__ = "annotation_deletions"

    annotation_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("annotations.id", ondelete="CASCADE"), primary_key=True
    )
    revision: Mapped[int] = mapped_column(primary_key=True)
    """The annotation's revision when it was deleted: bringing it back writes the next one."""
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    session_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("annotation_sessions.id", deferrable=True, initially="DEFERRED"), index=True
    )
    """The member's annotation session it was deleted in; null outside one."""
    deleted_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class AnnotationLogBatch(IdMixin, Base):
    """One batch of a member's process log (spec §12, `settings.processLog`): what their client
    recorded during an annotation session, an `annotation-log` small object (YGG1 1.9) bound to
    the project, the session and `seq`. The ID is the client's (the batch's key is derived from
    it). The server keeps the ciphertext and these plaintext columns (spec §4)."""

    __tablename__ = "annotation_log_batches"
    __table_args__ = (
        UniqueConstraint("session_id", "seq"),
        CheckConstraint("seq BETWEEN 0 AND 4294967295", name="seq"),
        CheckConstraint("epoch >= 1", name="epoch"),
        # Exports list a project's batches in ID order.
        Index("ix_annotation_log_batches_project_id_id", "project_id", "id"),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    session_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("annotation_sessions.id", ondelete="CASCADE")
    )
    seq: Mapped[int] = mapped_column(BigInteger)
    """The batch's place among the session's batches, from 0."""
    epoch: Mapped[int]
    """The epoch of the batch's key."""
    ciphertext: Mapped[bytes] = mapped_column(LargeBinary)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class ProposalOffer(TimestampMixin, Base):
    """Which of a processor's runs annotators are offered proposals of, when an admin chose one.

    A processor run with several sets of parameters leaves a proposal of each on a target.
    Annotators are offered those of one run: this row's, or without a row the run of the
    processor's first result in the project (`annotations.independence`)."""

    __tablename__ = "proposal_offers"

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    entry_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    """The processor entry of the manifest."""
    run: Mapped[bytes] = mapped_column(LargeBinary)
    """The run tag (`Annotation.run`); empty for the results of jobs without one."""
    set_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))


class ProposalDismissal(Base):
    """A member dismissed a processor's proposal (spec §6): it leaves their task panel, and the
    processor's statistics count it as a reader who disagreed. Or they removed ground truth (an
    imported annotation) from their own answer. Plaintext metadata (spec §4); the member brings
    it back by deleting the row."""

    __tablename__ = "proposal_dismissals"
    __table_args__ = (Index("ix_proposal_dismissals_project_id_user_id", "project_id", "user_id"),)

    annotation_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("annotations.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class AnnotationRevision(Base):
    """One immutable revision: the envelope fields that may change, and the encrypted payload."""

    __tablename__ = "annotation_revisions"
    __table_args__ = (
        one_of("status", RevisionStatus),
        one_of("method", Method),
        one_of("key_mode", KeyMode),
        CheckConstraint("(key_mode = 'sealed') = (sealed_key IS NOT NULL)", name="sealed_key"),
        CheckConstraint("revision >= 1", name="revision"),
        # Which revisions reference a derived asset (the purge's orphan check).
        Index("ix_annotation_revisions_assets", "assets", postgresql_using="gin"),
    )

    annotation_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("annotations.id", ondelete="CASCADE"), primary_key=True
    )
    revision: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    task_version: Mapped[int]
    """The manifest version of the task ref (`task@version`)."""
    status: Mapped[RevisionStatus] = mapped_column(enum_column(RevisionStatus))
    """The status the revision was written with."""
    method: Mapped[Method] = mapped_column(enum_column(Method))
    processor_version: Mapped[str | None] = mapped_column(String(64))
    """The processor's registered version, for processor revisions."""
    job_id: Mapped[uuid.UUID | None]
    parameters_hash: Mapped[bytes | None] = mapped_column(LargeBinary)
    derived_from: Mapped[list[uuid.UUID]] = mapped_column(ARRAY(Uuid), default=list)
    """Annotations this revision was derived from, such as an edited proposal."""
    assets: Mapped[list[uuid.UUID]] = mapped_column(ARRAY(Uuid), default=list)
    """The derived assets the body references (their IDs are plaintext, the body is not)."""
    payload: Mapped[bytes] = mapped_column(LargeBinary)
    """The `annotation-payload` small object: body and selector."""
    epoch: Mapped[int]
    key_mode: Mapped[KeyMode] = mapped_column(enum_column(KeyMode))
    sealed_key: Mapped[bytes | None] = mapped_column(LargeBinary)
    signature: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The processor's output signature (YGG1 1.1, specs/ygg1 §6.2; plaintext, spec §4): set for
    processor outputs written since outputs are signed, which members' clients verify before
    trusting them."""
    statement_hash: Mapped[bytes | None] = mapped_column(LargeBinary)
    """For a processor's revision written since YGG1 1.3: the SHA-256 of its job's statement,
    which the version 2 output signature binds (§6.2; plaintext, spec §4)."""
    signed_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    """For a member's revision written since YGG1 1.7: the member who wrote and signed it
    (the author, the admin who migrated it, or the admin who revised a consensus; plaintext,
    spec §4)."""
    member_signature: Mapped[bytes | None] = mapped_column(LargeBinary)
    """With ``signed_by``: their annotation signature (specs/ygg1 §6.5; plaintext, spec §4), which
    the server verified against the log when the revision was written and readers verify again."""
    migrated_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id"))
    """For a revision an admin's client wrote while publishing a manifest version that renamed
    or merged IDs its body names (provenance `migratedBy`): that admin."""
    session_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("annotation_sessions.id", deferrable=True, initially="DEFERRED"), index=True
    )
    """The member's annotation session it was written in (plaintext, spec §4); null for
    processors' revisions, those written outside annotation mode (drafts kept on the device,
    synced later) and those written before sessions existed."""
    reverts_session_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("annotation_sessions.id", deferrable=True, initially="DEFERRED")
    )
    """For a revision that puts back the state from before a session its writer deleted ("Delete
    this session"): that session (plaintext, spec §4). Such revisions, and those of discarded
    sessions, do not stop an earlier session from being deleted too."""
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    """When the revision was written (the envelope's `modified`)."""
