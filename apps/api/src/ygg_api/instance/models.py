"""Instance tables: project requests (spec §11 step 1, §13, §16) and maintenance windows.

A project request is what someone asks of the hosting operator, not project data: superadmins
read it to decide, so it is plaintext (spec §4 lists its columns). It never holds patient data.
A maintenance window is the operator's announcement of a deploy (`instance.maintenance`), also
plaintext. Feedback is what a signed-in user suggests or reports from the app (the rail's
Feedback entry, `instance.feedback`): plaintext by design, the dialog says so. Installation
settings (`instance.installation`) are what a superadmin set in the console: the LLM endpoint, in
place of the environment's, its API key sealed by the server, and the dictation processor.
"""

import uuid
from datetime import datetime
from enum import StrEnum
from typing import Any

from sqlalchemy import (
    ARRAY,
    CheckConstraint,
    DateTime,
    ForeignKey,
    LargeBinary,
    SmallInteger,
    String,
    Text,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from ygg_api.db import Base, IdMixin, TimestampMixin, enum_column, one_of


class RequestStatus(StrEnum):
    PENDING = "pending"
    DETAILS_REQUESTED = "details-requested"
    APPROVED = "approved"
    DECLINED = "declined"


class EthicsStatus(StrEnum):
    APPROVED = "approved"
    PENDING = "pending"
    NOT_REQUIRED = "not-required"


class Support(StrEnum):
    HOSTED = "hosted"
    ON_PREM = "on-prem"


class ProjectRequest(IdMixin, TimestampMixin, Base):
    """A request for a hosted project, or for on-prem support, from a verified address."""

    __tablename__ = "project_requests"
    __table_args__ = (
        one_of("status", RequestStatus),
        one_of("ethics", EthicsStatus),
        one_of("support", Support),
    )

    email: Mapped[str] = mapped_column(String(254), index=True)
    """The requester's address, verified by an email code; approval makes it the first admin."""
    requester_name: Mapped[str] = mapped_column(String(200))
    institution: Mapped[str] = mapped_column(String(200))
    project_title: Mapped[str] = mapped_column(String(200))
    summary: Mapped[str] = mapped_column(Text)
    modalities: Mapped[list[str]] = mapped_column(ARRAY(String(100)))
    data_volume: Mapped[str] = mapped_column(String(200))
    annotators: Mapped[int]
    ethics: Mapped[EthicsStatus] = mapped_column(enum_column(EthicsStatus))
    duration: Mapped[str] = mapped_column(String(200))
    support: Mapped[Support] = mapped_column(enum_column(Support))
    status: Mapped[RequestStatus] = mapped_column(
        enum_column(RequestStatus), default=RequestStatus.PENDING, index=True
    )
    handled_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL")
    )
    """The superadmin who last approved, declined or asked for details."""
    handled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    reply: Mapped[str | None] = mapped_column(Text)
    """The latest message emailed to the requester (asking for details, or declining)."""
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("projects.id", ondelete="SET NULL")
    )
    """The shell that approval created; null again if the project is deleted."""
    locale: Mapped[str | None] = mapped_column(String(8))
    """The language of the form it was sent from: the requester's emails use it."""


class MaintenanceState(StrEnum):
    SCHEDULED = "scheduled"
    IN_PROGRESS = "in-progress"
    DONE = "done"
    FAILED = "failed"
    CANCELLED = "cancelled"
    MISSED = "missed"
    """Scheduled, but no deploy began it before its expected end (plus a grace period)."""


class MaintenanceWindow(IdMixin, TimestampMixin, Base):
    """A time the operator takes the instance down for maintenance (a deploy), announced to
    users ahead. At most one is open (scheduled or in progress) at a time."""

    __tablename__ = "maintenance_windows"
    __table_args__ = (
        one_of("state", MaintenanceState),
        CheckConstraint("duration_minutes BETWEEN 1 AND 240", name="duration_minutes"),
    )

    starts_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    duration_minutes: Mapped[int]
    """How long users should expect the instance to be unavailable (an estimate)."""
    state: Mapped[MaintenanceState] = mapped_column(
        enum_column(MaintenanceState), default=MaintenanceState.SCHEDULED, index=True
    )
    reason: Mapped[str] = mapped_column(String(500), default="")
    """For operators (for example the commit a deploy updates to); never shown to users."""
    note: Mapped[str] = mapped_column(String(280), default="", server_default="")
    """The operator's public note, shown to users in the banner (empty for none)."""
    began_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL")
    )
    """The superadmin who scheduled it; null when the command line (the deploy) did."""


class RequestMessageKind(StrEnum):
    ASK = "ask"
    APPROVE = "approve"
    DECLINE = "decline"


class ProjectRequestMessage(IdMixin, Base):
    """One step of a project request's history: a superadmin asked for details, approved or
    declined it, with the message emailed to the requester (none for an approval, or a decline
    sent without one). Plaintext like the request itself (spec §4)."""

    __tablename__ = "project_request_messages"
    __table_args__ = (one_of("kind", RequestMessageKind),)

    request_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("project_requests.id", ondelete="CASCADE"), index=True
    )
    kind: Mapped[RequestMessageKind] = mapped_column(enum_column(RequestMessageKind))
    message: Mapped[str | None] = mapped_column(Text)
    """What the requester was emailed; null when nothing but the decision was sent."""
    author_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    """The superadmin who acted; null once that account is deleted."""
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class FeedbackKind(StrEnum):
    IDEA = "idea"
    PROBLEM = "problem"
    QUESTION = "question"


class FeedbackStatus(StrEnum):
    OPEN = "open"
    CLOSED = "closed"


class Feedback(IdMixin, TimestampMixin, Base):
    """A change a user suggests, or a problem they report, from the app's Feedback entry; the
    superadmins' inbox in the console. Plaintext: never patient data."""

    __tablename__ = "feedback"
    __table_args__ = (
        one_of("kind", FeedbackKind),
        one_of("status", FeedbackStatus),
        CheckConstraint("char_length(text) BETWEEN 1 AND 4000", name="text_length"),
        CheckConstraint("char_length(expected) <= 2000", name="expected_length"),
    )

    user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    """Who sent it; null once the account is deleted (the context keeps the name)."""
    kind: Mapped[FeedbackKind] = mapped_column(enum_column(FeedbackKind))
    text: Mapped[str] = mapped_column(Text)
    expected: Mapped[str | None] = mapped_column(Text)
    """For a problem: what the sender expected to happen instead (optional)."""
    context: Mapped[dict[str, Any]] = mapped_column(JSONB)
    """Where it was sent from: the page (route and path, never a query string), the page title,
    the app's version, locale, browser and viewport, the project's slug and title on a project
    page, and the sender's name and email as the account had them then."""
    status: Mapped[FeedbackStatus] = mapped_column(
        enum_column(FeedbackStatus), default=FeedbackStatus.OPEN, index=True
    )
    github_issue_url: Mapped[str | None] = mapped_column(String(500))
    """The GitHub issue a superadmin opened from it, pasted back."""


DICTATION = "dictation"
"""The setting naming the catalog entry that is the installation's dictation processor."""


class InstanceSetting(Base):
    """A group of installation settings a superadmin set in the console, taking precedence over
    the environment (`instance.installation`): one row per group (`llm`, `dictation`), applied as
    a whole, so an endpoint and its key always change together.

    `value` null: the group is not set here (the environment, or the default, applies); a row
    keeps the last change for one Undo (`previous`). `secret` is the group's API key sealed with
    AES-256-GCM under a key derived from `YGG_AUTH_PEPPER` (`installation.seal`); it is never
    returned, only whether it is set and its last four characters."""

    __tablename__ = "instance_settings"

    name: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    """The group's values (no secret); null when it is not set here."""
    secret: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The sealed API key: nonce (12 bytes) then ciphertext and tag."""
    previous: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    """The state before the last change, for one Undo: `value`, the sealed `secret` (base64)
    and who set it when; null when the last change cannot be undone (it replaced or removed
    the key, or was itself an Undo)."""
    updated_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL")
    )
    """The superadmin who last changed it; null once that account is deleted."""
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


VISITS_SINCE = "demo-visits"
"""The setting that says since when visits to demo projects are recorded (``since``, ISO 8601):
migration 0096 wrote it, and nobody changes it."""


class UpdateEmail(IdMixin, Base):
    """An email about updates that a superadmin wrote (``instance.update_emails``): one sending of
    a text to the people they picked, or a text they only tested. The same text sent to other people
    later is another row; who each was for is in ``update_email_recipients``."""

    __tablename__ = "update_emails"

    subject: Mapped[str] = mapped_column(String(200))
    text: Mapped[str] = mapped_column(Text)
    subject_it: Mapped[str | None] = mapped_column(String(200))
    text_it: Mapped[str | None] = mapped_column(Text)
    tested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When a superadmin had it sent to themselves; null for one sent to people."""
    sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When it was sent to people; null for a test."""
    sent_by: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    recipients: Mapped[int | None]
    """How many people it was for when it was sent."""
    delivered: Mapped[int] = mapped_column(server_default="0", default=0)
    """How many emails have gone out so far. Counted here: recipients go with their accounts."""


class UpdateEmailRecipient(Base):
    """That an email about updates was for an account, so that nobody gets the same text twice.
    Deleted with the account."""

    __tablename__ = "update_email_recipients"

    email_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("update_emails.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    """When their email went out; null until then, and for good when they stopped the emails first
    or the mail server refused it."""


class JobWorker(Base):
    """What the job worker (`ygg-worker`) keeps about itself: which escrow key it held when it
    last started, so that the console can say when it is not the one open projects name
    (`instance.project_keys`), and what it told the superadmins about the disk. One row at
    most."""

    __tablename__ = "job_worker"
    __table_args__ = (CheckConstraint("id = 1", name="one_row"),)

    id: Mapped[int] = mapped_column(primary_key=True, default=1)
    escrow_public: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The public key of its ``YGG_OPEN_PROJECTS_KEY``; null when it has none."""
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    disk_warned: Mapped[int | None] = mapped_column(SmallInteger)
    """The percentage of free disk space (`instance.disk`) below which the superadmins last got
    an email; null once the disk recovered."""
