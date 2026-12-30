"""The append-only, hash-chained audit log (spec §13, architecture §7).

Events form chains: one per project, holding what happens inside it, and one for the instance,
holding what superadmins do. A superadmin action on a project goes into both. Events are
appended in the transaction of the action they record, so both commit or neither does. A
transaction-scoped advisory lock per chain serializes appends.

**Event hash.** Event ``n`` of a chain stores ``prev_hash`` (the hash of event ``n - 1``, or 32
zero bytes for event 1) and ``hash = SHA-256(encoding)``, where::

    encoding = "YGG-AUDIT" ‖ u8(1) ‖ prev_hash ‖ f(chain) ‖ f(u64be(seq)) ‖ f(event id)
               ‖ f(actor) ‖ f(action) ‖ f(object) ‖ f(u64be(time)) ‖ f(reason)
    f(value) = u32be(len(value)) ‖ value

- ``chain`` is the 16-byte project ID, or empty for the instance chain;
- IDs are 16 bytes; a missing actor or object is empty;
- ``action`` is UTF-8; ``time`` is microseconds since 1970-01-01T00:00:00Z;
- ``reason`` is empty, or ``u32be(epoch) ‖ id ‖ enc`` of its `EncryptedText`.

An event with a ``note`` (plaintext, such as a superadmin's reason for a status change) is
encoded as version 2: ``"YGG-AUDIT" ‖ u8(2)``, the same fields, then ``f(note)`` in UTF-8. Events
without one keep version 1, so chains written before notes existed verify unchanged.

Changing any stored field, deleting an event or reordering events breaks the chain;
``verify_chain`` finds the first event where it breaks.

**Site scope** (review finding M10). Events about a site's patients, studies, series,
assets, annotations and jobs also store that site (``site_id``), outside the hash, so the
encoding above stays as it is. A member limited to one site lists only the events of that site
and the project-wide ones; an event of those actions without a site (written before events
recorded their site, about a row that no longer exists) counts as another site's. Admins list
the whole chain.
"""

import hashlib
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from enum import StrEnum
from typing import Annotated, Any, Literal

from fastapi import Query
from sqlalchemy import (
    BigInteger,
    DateTime,
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
    and_,
    or_,
    select,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapped, mapped_column

from ygg_api.db import Base, IdMixin
from ygg_api.schema import ApiModel, Base64Bytes, EncryptedText

HASH_BYTES = 32
GENESIS_HASH = bytes(HASH_BYTES)
_MAGIC = b"YGG-AUDIT\x01"
_MAGIC_NOTE = b"YGG-AUDIT\x02"
MAX_NOTE = 500
"""Characters of an event's plaintext note."""
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


class AuditAction(StrEnum):
    PROJECT_CREATE = "project.create"
    """A project shell was created: by a superadmin (from the console or a request's approval),
    by a command (no actor), or by its first admin on their own (the note begins with `self`).
    The note ends with the encryption chosen, `server` or `e2e`."""
    PROJECT_UPDATE = "project.update"
    PROJECT_GENESIS = "project.genesis"
    PROJECT_EPOCH = "project.epoch"
    PROJECT_ENCRYPTION = "project.encryption"
    """An operator's command changed the encryption chosen for a project that has no key yet (the
    note names it)."""
    PROJECT_OPEN = "project.open"
    PROJECT_ESCROW_SIGNER = "project.escrow-signer"
    """An open project named the server's key that admits its members (specs/ygg1 1.11)."""
    PROJECT_SERVER_ADMIN = "project.server-admin"
    """An admin's app made the server an admin of an open project's log (specs/ygg1 1.16): from
    then on it lets members in, and binds their new keys, by itself (`member.key`, no actor)."""
    PROJECT_DEMO = "project.demo"
    """A project was made a demo project, or stopped being one (spec §9)."""
    PROJECT_PUBLIC_TASKS = "project.public-tasks"
    """The tasks whose annotations a demo project shows its visitors changed (spec §9)."""
    JOIN_REQUEST = "join.request"
    """A demo account asked to join a demo project."""
    JOIN_DISMISS = "join.dismiss"
    """An admin dismissed a request to join."""
    PROJECT_DECLARE = "project.declare"
    PROJECT_QUOTAS = "project.quotas"
    PROJECT_DELETE = "project.delete"
    PROJECT_PURGE = "project.purge"
    PROJECT_END_NOTICE = "project.end-notice"
    """A superadmin emailed the project's admins that it ends on a date."""
    MEMBER_INVITE = "member.invite"
    MEMBER_KEY = "member.key"
    MEMBER_APPOINT = "member.appoint"
    """A superadmin made someone an admin of a server-encrypted project (both chains)."""
    MEMBER_APPOINT_UNDO = "member.appoint-undo"
    """Somebody took such an appointment back with the link of the email about it (both chains; the
    link does not say who)."""
    MEMBER_CONFIRM = "member.confirm"
    """A superadmin let an admin of a server-encrypted project who started over back in (both
    chains)."""
    MEMBER_ROLE = "member.role"
    MEMBER_UPDATE = "member.update"
    MEMBER_REMOVE = "member.remove"
    INVITATION_REVOKE = "invitation.revoke"
    MANIFEST_PUBLISH = "manifest.publish"
    PIPELINE_PUBLISH = "pipeline.publish"
    """An admin published a version of the project's pipeline (YGG1 1.14)."""
    MANIFEST_VOICE_AUDIO = "manifest.voice-audio"
    """A published manifest changed which tasks keep readers' voices (free-text tasks with
    `voice` `transcript-and-audio`), turning it on or off."""
    SITE_CREATE = "site.create"
    SITE_UPDATE = "site.update"
    SITE_DELETE = "site.delete"
    SECRET_UPDATE = "secret.update"  # noqa: S105 (an action name)
    PATIENT_CREATE = "patient.create"
    PATIENT_UPDATE = "patient.update"
    PATIENT_DELETE = "patient.delete"
    PATIENT_MIGRATE = "patient.migrate"
    """A manifest version's publication mapped or archived the patient's clinical form answers:
    the admin's client rewrote its metadata."""
    STUDY_CREATE = "study.create"
    STUDY_UPDATE = "study.update"
    STUDY_DELETE = "study.delete"
    SERIES_CREATE = "series.create"
    SERIES_UPDATE = "series.update"
    SERIES_DELETE = "series.delete"
    SERIES_CHAIN = "series.chain"
    """A member's client started the on-upload processors of a derived series (architecture
    §39)."""
    ASSET_UPLOAD = "asset.upload"
    ASSET_DELETE = "asset.delete"
    EXAMPLE_UPLOAD = "example.upload"
    """An example image of a label guideline was uploaded: the project's, not a site's."""
    EXAMPLE_DELETE = "example.delete"
    BANNER_UPLOAD = "banner.upload"
    """The project's banner image was uploaded, replacing the one before (spec §4)."""
    BANNER_DELETE = "banner.delete"
    ANNOTATION_CREATE = "annotation.create"
    ANNOTATION_IMPORT = "annotation.import"
    """A dataset's own annotation was imported (`ygg annotate`): the importing member is the
    actor, the dataset names it in the annotation (spec §6)."""
    ANNOTATION_SUPERSEDE = "annotation.supersede"
    """A processor's annotations on the targets of a dataset's import were superseded (or, with
    `restore`, brought back): one event per call, its note naming the processor, the dataset and
    the count."""
    ANNOTATION_REVISE = "annotation.revise"
    ANNOTATION_SUBMIT = "annotation.submit"
    ANNOTATION_ACCEPT = "annotation.accept"
    """A reviewer accepted the annotation: kept for the events recorded while annotations were
    reviewed (spec §6 replaced review with correction); nothing records it now."""
    ANNOTATION_REJECT = "annotation.reject"
    """A reviewer rejected the annotation, with the same history as `ANNOTATION_ACCEPT`."""
    ANNOTATION_DELETE = "annotation.delete"
    ANNOTATION_UNDELETE = "annotation.undelete"
    """An annotation deleted in an annotation session came back with a new revision (deleting
    that session, or restoring an earlier one)."""
    ANNOTATION_PUBLISH = "annotation.publish"
    """An admin published an annotation to a demo project's visitors, or withdrew it (spec §9)."""
    ANNOTATION_DISMISS = "annotation.dismiss"
    """A member dismissed a processor's proposal (it leaves their task panel)."""
    ANNOTATION_RESTORE = "annotation.restore"
    """A member brought back a processor's proposal they had dismissed."""
    ANNOTATION_ARCHIVE = "annotation.archive"
    """A manifest version's publication archived the annotation."""
    ANNOTATION_MIGRATE = "annotation.migrate"
    """A manifest version's publication added a revision with IDs mapped."""
    ANNOTATION_SESSION_START = "annotation-session.start"
    """A member entered annotation mode (spec §12)."""
    ANNOTATION_SESSION_END = "annotation-session.end"
    """A member left annotation mode, or their session ended idle (no actor)."""
    ANNOTATION_SESSION_DISCARD = "annotation-session.discard"
    """A member deleted an annotation session of theirs ("Delete this session")."""
    TASK_ASSIGN = "task.assign"
    FOLDER_CREATE = "folder.create"
    FOLDER_UPDATE = "folder.update"
    """A folder was renamed, or the folders reordered (no object, note `order`)."""
    FOLDER_DELETE = "folder.delete"
    FOLDER_READERS = "folder.readers"
    """The names on a folder changed; the note says when one left the project."""
    FOLDER_MOVE = "folder.move"
    """Patients moved into the folder (none: into no folder); the note says how many."""
    COVER_CREATE = "cover.create"
    """A member covered a part of a picture (spec §7)."""
    COVER_REVISE = "cover.revise"
    COVER_REMOVE = "cover.remove"
    """Who drew a box, or an admin, removed it: the part shows again."""
    COVER_SUGGEST = "cover.suggest"
    """A processor suggested covering a part of a picture."""
    COVER_ANSWER = "cover.answer"
    """A suggestion was taken (note `accepted`), or waits again (`proposal`)."""
    COVER_DISMISS = "cover.dismiss"
    COVER_REPLACE = "cover.replace"
    """A later job of the same run replaced a suggestion that waited."""
    PICTURE_CHECK = "picture.check"
    """A member said that nothing else needs hiding in a picture."""
    PICTURE_UNCHECK = "picture.uncheck"
    PROCESSOR_REGISTER = "processor.register"
    PROCESSOR_WRAP = "processor.wrap"
    PROCESSOR_TOKEN = "processor.token"  # noqa: S105 (an action name)
    PROCESSOR_REVOKE = "processor.revoke"
    PROCESSOR_REMOVE = "processor.remove"
    PROCESSOR_CLAIM = "processor.claim"
    """A processor collected its registration's token with a signed claim (the registration is
    the actor), which rotated the token."""
    PROCESSOR_OFFER = "processor.offer"
    """An admin chose which of a processor's runs annotators are offered proposals of."""
    PROCESSOR_PAIRING_CREATE = "processor.pairing-create"
    """An admin made a pairing code for a processor or export worker another institution runs."""
    PROCESSOR_PAIRING_REDEEM = "processor.pairing-redeem"
    """A processor entered a pairing code with its descriptor and public keys (no actor)."""
    PROCESSOR_PAIRING_COMPLETE = "processor.pairing-complete"
    """An admin registered the processor of a pairing and handed it the project's root."""
    PROCESSOR_PAIRING_CANCEL = "processor.pairing-cancel"
    JOB_CREATE = "job.create"
    JOB_GRANT = "job.grant"
    JOB_CANCEL = "job.cancel"
    JOB_CLAIM = "job.claim"
    JOB_COMPLETE = "job.complete"
    JOB_FAIL = "job.fail"
    JOB_REQUEUE = "job.requeue"
    JOB_EXPIRE = "job.expire"
    JOB_SEEN = "job.seen"
    """An admin marked a failed or expired job seen. Past entries only: failed jobs carry no
    warnings since 3 December 2026 (migration 0080), so nothing marks them seen any more."""
    EXPORT_CREATE = "export.create"
    EXPORT_OPERATOR_VISIBLE = "export.operator-visible"
    EXPORT_GRANT = "export.grant"
    EXPORT_CLAIM = "export.claim"
    EXPORT_CANCEL = "export.cancel"
    EXPORT_FAIL = "export.fail"
    EXPORT_READY = "export.ready"
    EXPORT_LINK = "export.link"
    EXPORT_DOWNLOAD = "export.download"
    EXPORT_LINK_CODE_REFUSED = "export.link-code-refused"
    """A wrong code for a protected link (at most once per export, coarse network and hour)."""
    EXPORT_REVOKE = "export.revoke"
    EXPORT_EXPIRE = "export.expire"
    EXPORT_PURGE = "export.purge"
    EXPORT_WORKER_KEYS = "export-worker.keys"
    """The hosting server's export worker announced new keys (instance chain)."""
    SNAPSHOT_CREATE = "snapshot.create"
    """An admin sealed a dataset snapshot."""
    SNAPSHOT_DELETE = "snapshot.delete"
    """An admin deleted a snapshot, or the sweep a draft not sealed within a day (no actor)."""
    USER_IDENTITY_RESET = "user.identity-reset"
    USER_KEYS_RESTORE = "user.keys-restore"
    USER_SECOND_STEP_ON = "user.second-step-on"
    """The account turned its second sign-in step on, or moved it to another authenticator app."""
    USER_SECOND_STEP_PROVEN = "user.second-step-proven"
    """Past entries only: until 24 December 2026 a second step could wait for its owner's keys, or
    an operator who made sure of the person, to confirm it."""
    USER_SECOND_STEP_OFF = "user.second-step-off"
    USER_SECOND_STEP_RESET = "user.second-step-reset"
    """A superadmin, or `ygg-admin` (no actor), took an account's second sign-in step away."""
    USER_RECOVERY_CODE = "user.recovery-code"
    """The account signed in with one of its recovery codes."""
    USER_SUSPEND = "user.suspend"
    USER_REINSTATE = "user.reinstate"
    USER_SUPERADMIN_GRANT = "user.superadmin-grant"
    """A superadmin made another account a superadmin."""
    USER_SUPERADMIN_REVOKE = "user.superadmin-revoke"
    USER_SESSIONS_REVOKE = "user.sessions-revoke"
    """A superadmin ended every session of an account without suspending it."""
    USER_PASSKEY_REMOVE = "user.passkey-remove"
    """Past entries only: until 24 December 2026 accounts could have passkeys, which a superadmin
    could remove."""
    USER_PROJECTS_GRANT = "user.projects-grant"
    """A superadmin let an account create its own projects (the note gives its limit)."""
    USER_PROJECTS_REVOKE = "user.projects-revoke"
    """A superadmin stopped an account creating its own projects."""
    USER_PROJECT_LIMIT = "user.project-limit"
    """A superadmin changed how many projects an account may create (the note: old and new)."""
    USER_PURGE = "user.purge"
    """The retention sweep deleted an unused account (instance chain, no actor). With the note
    `nameless`, records still name it: everything personal is erased and its row stays."""
    USER_PURGE_WARNING = "user.purge-warning"
    """An unused account was emailed that it will be deleted (instance chain, no actor)."""
    USER_DELETE = "user.delete"
    """A superadmin deleted an account that was never used: never signed in, never had keys,
    no membership but revoked invitations; or, without an actor, `ygg-admin delete-account` deleted
    one whose person asked for it, with the note `nameless` as above (instance chain)."""
    PROJECT_REQUEST_APPROVE = "project-request.approve"
    PROJECT_REQUEST_DECLINE = "project-request.decline"
    PROJECT_REQUEST_ASK = "project-request.ask"
    PROJECT_REQUEST_PURGE = "project-request.purge"
    PROCESSOR_CATALOG_ADD = "processor-catalog.add"
    """A superadmin offered a processor in the installation's catalog."""
    PROCESSOR_CATALOG_UPDATE = "processor-catalog.update"
    PROCESSOR_CATALOG_WITHDRAW = "processor-catalog.withdraw"
    PROCESSOR_CATALOG_DELETE = "processor-catalog.delete"
    """A superadmin deleted a withdrawn entry for good."""
    PLUGIN_ADD = "plugin.add"
    """A superadmin added a web plugin to the installation's catalog, disabled."""
    PLUGIN_ENABLE = "plugin.enable"
    PLUGIN_DISABLE = "plugin.disable"
    PLUGIN_REMOVE = "plugin.remove"
    INSTANCE_TERMS_NOTICE = "instance.terms-notice"
    """A superadmin emailed every project's admins that the terms of use change."""
    INSTANCE_UPDATE_EMAIL = "instance.update-email"
    """A superadmin sent an email about updates (the note: to how many people)."""
    INSTANCE_BACKUP = "instance.backup"
    """`ygg-admin backup` completed (no actor); the console's health page reads the last one."""
    MAINTENANCE_SCHEDULED = "maintenance.schedule"
    """A superadmin, or the command line (no actor) for a deploy, scheduled a maintenance
    window."""
    MAINTENANCE_RESCHEDULED = "maintenance.reschedule"
    """A maintenance window moved, or started now."""
    MAINTENANCE_CANCELLED = "maintenance.cancel"
    MAINTENANCE_ENDED = "maintenance.end"
    """A superadmin ended a window that had begun, or whose start had passed ("End now")."""
    MAINTENANCE_MISSED = "maintenance.missed"
    """A scheduled window expired without a deploy beginning it (no actor)."""
    FEEDBACK_CLOSE = "feedback.close"
    """A superadmin closed a piece of feedback (instance chain)."""
    FEEDBACK_REOPEN = "feedback.reopen"
    SETTING_APPLY = "setting.apply"
    """A superadmin set an installation setting in the console (instance chain; the note names
    the group, provider, model and whether the key was replaced or removed, never the key)."""
    SETTING_RESET = "setting.reset"
    """A superadmin made a group of installation settings follow the environment again."""
    SETTING_UNDO = "setting.undo"
    """A superadmin undid the last change of a group of installation settings."""


SITE_SCOPED = ("patient", "study", "series", "asset", "annotation", "job", "cover", "picture")
"""The kinds of objects that lie in one site: what their actions start with."""
SITE_ACTIONS = frozenset(
    action.value for action in AuditAction if action.value.split(".")[0] in SITE_SCOPED
)
"""The actions about a site's objects, which carry its `site_id`."""


def delete_action(role: str, site_id: uuid.UUID | None) -> AuditAction:
    """The action recording an asset's deletion: a project's example image or banner (no site)
    has its own; any other asset is `asset.delete`."""
    if site_id is not None:
        return AuditAction.ASSET_DELETE
    return AuditAction.BANNER_DELETE if role == "banner" else AuditAction.EXAMPLE_DELETE


def status_action(status: str) -> str:
    """The action recording a project's move to ``status``: ``project.read-only``, …"""
    return f"project.{status}"


class AuditEvent(IdMixin, Base):
    __tablename__ = "audit_events"
    __table_args__ = (UniqueConstraint("project_id", "seq", postgresql_nulls_not_distinct=True),)

    project_id: Mapped[uuid.UUID | None]
    """The project's chain, or null for the instance chain. No foreign key: the chain outlives
    the project."""
    seq: Mapped[int] = mapped_column(BigInteger)
    actor_id: Mapped[uuid.UUID | None]
    action: Mapped[str] = mapped_column(String(64))
    object_id: Mapped[uuid.UUID | None]
    site_id: Mapped[uuid.UUID | None]
    """The site of the object, for events about a site's objects (`SITE_ACTIONS`) in a project
    chain; not hashed. No foreign key: the chain outlives the site."""
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    reason: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    """An `EncryptedText` under the project's keys (project chain only)."""
    note: Mapped[str | None] = mapped_column(Text)
    """Plaintext a superadmin wrote, such as the reason for a status change (spec §4); in both
    chains, hashed (encoding version 2)."""
    prev_hash: Mapped[bytes] = mapped_column(LargeBinary)
    hash: Mapped[bytes] = mapped_column(LargeBinary)


def _field(value: bytes) -> bytes:
    return len(value).to_bytes(4, "big") + value


def _id(value: uuid.UUID | None) -> bytes:
    return value.bytes if value is not None else b""


def _reason(reason: dict[str, Any] | None) -> bytes:
    if reason is None:
        return b""
    parsed = EncryptedText.model_validate(reason)
    return parsed.epoch.to_bytes(4, "big") + parsed.id.bytes + parsed.enc


def event_hash(event: AuditEvent) -> bytes:
    """The hash of ``event`` from its stored fields (encoding in the module docstring)."""
    micros = (event.occurred_at - _EPOCH) // timedelta(microseconds=1)
    encoding = b"".join(
        (
            _MAGIC if event.note is None else _MAGIC_NOTE,
            event.prev_hash,
            _field(_id(event.project_id)),
            _field(event.seq.to_bytes(8, "big")),
            _field(event.id.bytes),
            _field(_id(event.actor_id)),
            _field(event.action.encode("utf-8")),
            _field(_id(event.object_id)),
            _field(micros.to_bytes(8, "big")),
            _field(_reason(event.reason)),
            b"" if event.note is None else _field(event.note.encode("utf-8")),
        )
    )
    return hashlib.sha256(encoding).digest()


def in_chain(project_id: uuid.UUID | None) -> Any:
    # Not IS NOT DISTINCT FROM, which cannot use the (project_id, seq) index.
    if project_id is None:
        return AuditEvent.project_id.is_(None)
    return AuditEvent.project_id == project_id


async def _append_to(
    db: AsyncSession,
    project_id: uuid.UUID | None,
    action: str,
    actor_id: uuid.UUID | None,
    object_id: uuid.UUID | None,
    occurred_at: datetime,
    reason: dict[str, Any] | None,
    site_id: uuid.UUID | None = None,
    note: str | None = None,
) -> AuditEvent:
    chain = f"ygg.audit:{project_id or 'instance'}"
    await db.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(:chain, 0))"), {"chain": chain}
    )
    last = (
        await db.execute(
            select(AuditEvent.seq, AuditEvent.hash)
            .where(in_chain(project_id))
            .order_by(AuditEvent.seq.desc())
            .limit(1)
        )
    ).one_or_none()
    seq, prev_hash = (last[0] + 1, last[1]) if last else (1, GENESIS_HASH)
    event = AuditEvent(
        id=uuid.uuid7(),
        project_id=project_id,
        seq=seq,
        actor_id=actor_id,
        action=action,
        object_id=object_id,
        site_id=site_id,
        occurred_at=occurred_at,
        reason=reason,
        note=note,
        prev_hash=prev_hash,
    )
    event.hash = event_hash(event)
    db.add(event)
    await db.flush()
    return event


async def append(
    db: AsyncSession,
    action: str,
    *,
    actor_id: uuid.UUID | None,
    object_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    instance: bool = False,
    reason: EncryptedText | None = None,
    site_id: uuid.UUID | None = None,
    note: str | None = None,
) -> None:
    """Record an event in the project's chain, the instance chain (``instance``), or both.

    Call it inside the action's transaction; the caller commits. ``reason`` goes only to the
    project chain, whose keys encrypt it, and so does ``site_id``: the site of the object, which
    events about a site's objects (`SITE_ACTIONS`) must name. ``note`` is plaintext (spec §4)
    and goes to both chains.
    """
    if project_id is None and not instance:
        raise ValueError("An audit event needs a project chain, the instance chain, or both")
    if reason is not None and project_id is None:
        raise ValueError("Only project events carry an encrypted reason")
    if project_id is not None and (action in SITE_ACTIONS) != (site_id is not None):
        raise ValueError(f"A project's {action} event names a site exactly for a site's objects")
    occurred_at = datetime.now(UTC)
    if project_id is not None:
        stored = reason.model_dump(mode="json") if reason else None
        await _append_to(
            db, project_id, action, actor_id, object_id, occurred_at, stored, site_id, note
        )
    if instance:
        await _append_to(db, None, action, actor_id, object_id, occurred_at, None, note=note)


@dataclass(frozen=True)
class ChainCheck:
    events: int
    """Events checked before the first break (all of them when the chain is intact)."""
    broken_at: int | None
    """``seq`` of the first event that does not verify, or None."""

    @property
    def valid(self) -> bool:
        return self.broken_at is None


async def verify_chain(db: AsyncSession, project_id: uuid.UUID | None = None) -> ChainCheck:
    """Recompute a chain from its first event: sequence, links and hashes."""
    events = await db.stream_scalars(
        select(AuditEvent)
        .where(in_chain(project_id))
        .order_by(AuditEvent.seq)
        .execution_options(yield_per=1000)
    )
    previous, count = GENESIS_HASH, 0
    async for event in events:
        expected_seq = count + 1
        if (
            event.seq != expected_seq
            or event.prev_hash != previous
            or event.hash != event_hash(event)
        ):
            return ChainCheck(events=count, broken_at=expected_seq)
        previous, count = event.hash, expected_seq
    return ChainCheck(events=count, broken_at=None)


class AuditEventOut(ApiModel):
    """One audit event, with the hashes that chain it.

    `hash` is SHA-256 over `prev_hash` and the event's fields (encoding in `ygg_api/audit.py`).
    """

    id: uuid.UUID
    seq: int
    actor_id: uuid.UUID | None
    action: str
    object_id: uuid.UUID | None
    occurred_at: datetime
    reason: EncryptedText | None
    note: str | None = None
    """Plaintext a superadmin wrote, such as the reason for a status change."""
    prev_hash: Base64Bytes
    hash: Base64Bytes

    @classmethod
    def of(cls, event: AuditEvent) -> AuditEventOut:
        return cls(
            id=event.id,
            seq=event.seq,
            actor_id=event.actor_id,
            action=event.action,
            object_id=event.object_id,
            occurred_at=event.occurred_at,
            reason=EncryptedText.model_validate(event.reason) if event.reason else None,
            note=event.note,
            prev_hash=event.prev_hash,
            hash=event.hash,
        )


AfterSeq = Annotated[int, Query(ge=0, description="Return events after this `seq`.")]
Limit = Annotated[int, Query(ge=1, le=1000)]


def in_site(site_id: uuid.UUID) -> Any:
    """Events a member limited to ``site_id`` may see: that site's, and the project-wide ones."""
    return or_(
        AuditEvent.site_id == site_id,
        and_(AuditEvent.site_id.is_(None), AuditEvent.action.not_in(SITE_ACTIONS)),
    )


Order = Annotated[
    Literal["asc", "desc"],
    Query(description="`asc`: oldest first, after `after`; `desc`: newest first, before `before`."),
]
BeforeSeq = Annotated[
    int | None,
    Query(ge=1, description="With `order=desc`: return events before this `seq`."),
]


async def list_chain(
    db: AsyncSession,
    project_id: uuid.UUID | None,
    after: int,
    limit: int,
    site_scope: uuid.UUID | None = None,
    *,
    order: Literal["asc", "desc"] = "asc",
    before: int | None = None,
    actions: Sequence[str] = (),
) -> list[AuditEventOut]:
    """A page of the chain, ascending after ``after`` or descending before ``before`` (from the
    head when absent); with ``site_scope``, only the events that site's members see; with
    ``actions``, only those actions."""
    query = select(AuditEvent).where(in_chain(project_id))
    if site_scope is not None:
        query = query.where(in_site(site_scope))
    if actions:
        query = query.where(AuditEvent.action.in_(actions))
    if order == "asc":
        query = query.where(AuditEvent.seq > after).order_by(AuditEvent.seq)
    else:
        if before is not None:
            query = query.where(AuditEvent.seq < before)
        query = query.order_by(AuditEvent.seq.desc())
    events = await db.scalars(query.limit(limit))
    return [AuditEventOut.of(event) for event in events]
