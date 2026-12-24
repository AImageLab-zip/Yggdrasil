"""Memberships: invitations, admission with a key wrap, role changes, flags and removal.

Every change to who is a member, or with which keys or role, is an admin-signed log record
(specs/ygg1 §13) appended with ``log.append``; the membership row mirrors the log and points to
the record that last changed it. Flags and site scope are the server's alone and unsigned.

The lifecycle of a membership:

1. An admin posts a signed `invitation`. The server creates the account if needed, adds the
   membership as `invited` (or `awaiting_key` if the account already has identity keys) and
   emails the invitee.
2. The invitee signs in and sets identity keys (``PUT /v1/me/keys``): `awaiting_key`.
3. An admin's client signs a `member-key` record binding those keys and wraps the current epoch
   key to them, in one request: `active`. The same request with a `member-key` record without
   an invitation records a confirmed key change (specs/ygg1 §14.3). In an open project the
   server does both itself, at once and for everyone (``server.admit_waiting``).
4. A removal is signed and, for a member who held keys, submitted with the rotation it requires,
   except in an open project (specs/ygg1 1.11), where the rotation is optional.

Where the two kinds of project differ is decided in ``policy``.
"""

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Query
from pydantic import Field
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs
from ygg_api.auth import ratelimit
from ygg_api.auth.keys import PublicKeys, fingerprint
from ygg_api.auth.models import User
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.auth.users import get_or_create_user, normalize_email, profile_of
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.processors import registration
from ygg_api.processors.models import Processor
from ygg_api.projects import demo, epochs, log, notices, policy, server
from ygg_api.projects.authz import (
    Flag,
    Permission,
    ProjectAccess,
    Role,
    allowed,
    flags_of,
    held_back,
)
from ygg_api.projects.models import (
    KeyWrap,
    Membership,
    MembershipState,
    Project,
    ProjectStatus,
    Site,
)
from ygg_api.projects.notify import send_invitation_email
from ygg_api.projects.routes import MemberFlags
from ygg_api.schema import ApiModel
from yggdrasil_processor.crypto import Record

DAY_SECONDS = 86400
"""The window of the daily invitation limits: a UTC day."""

PENDING = (MembershipState.INVITED, MembershipState.AWAITING_KEY)


class MemberOut(ApiModel):
    user_id: uuid.UUID
    email: str
    given_name: str | None
    """The account's profile names (spec §4), so admins see people rather than addresses; null
    until the account gives its profile."""
    family_name: str | None
    role: str
    state: MembershipState
    flags: MemberFlags
    site_id: uuid.UUID | None
    invitation_id: uuid.UUID | None
    """The invitation that admitted or will admit the member; absent for the creator."""
    record_seq: int | None
    """The signed record that last created or changed the membership."""
    keys: PublicKeys | None
    """The account's current public identity, to sign a `member-key` record and wrap to."""
    needs_confirmation: bool
    """An admin of a server-encrypted project who started over: they wait until another admin (this
    list's reader) or a superadmin says it was them (``policy.needs_confirmation``). Only the list
    of members says it."""
    held_back_since: datetime | None = None
    """An admin whose powers wait for another admin (this list's reader) or a superadmin to say it
    is them: when they turned on the second sign-in step that nothing but their mailbox stands
    behind. `POST …/members/{userId}/confirm` takes it back."""
    created_at: datetime
    updated_at: datetime

    @classmethod
    def of(cls, membership: Membership, user: User, needs_confirmation: bool = False) -> MemberOut:
        flags = flags_of(membership)
        return cls(
            user_id=user.id,
            email=user.email,
            given_name=user.given_name,
            family_name=user.family_name,
            role=membership.role,
            state=membership.state,
            flags=MemberFlags(**{flag.value: flag in flags for flag in Flag}),
            site_id=membership.site_id,
            invitation_id=membership.invitation_id,
            record_seq=membership.record_seq,
            keys=_public_keys(user),
            needs_confirmation=needs_confirmation,
            held_back_since=(
                user.second_step_at
                if membership.state is MembershipState.ACTIVE and held_back(membership, user)
                else None
            ),
            created_at=membership.created_at,
            updated_at=membership.updated_at,
        )


class Invite(ApiModel):
    record: log.SignedRecord
    """The `invitation` record: invitation ID, the invitee's email (normalized) and role."""
    flags: MemberFlags = Field(default_factory=MemberFlags)
    """Per-member flags; all off when absent."""
    site_id: uuid.UUID | None = None


class EpochKeyWrap(ApiModel):
    epoch: int
    """The current epoch, whose private key `key` wraps."""
    key: epochs.SealedKey
    """The epoch's private key sealed to the member's X25519 key (purpose `epoch-key`)."""


class Admission(ApiModel):
    record: log.SignedRecord
    """The `member-key` record binding the account's current public identity."""
    wrap: EpochKeyWrap | None = None
    """The current epoch key wrapped to those keys. Optional in an open project only, where the
    server then makes the wrap from the epoch's escrow (specs/ygg1 1.10)."""


class MemberUpdate(ApiModel):
    """Members present are changed; `siteId` set to null removes the site scope."""

    flags: MemberFlags | None = None
    site_id: uuid.UUID | None = None


class Removal(ApiModel):
    record: log.SignedRecord
    """The `removal` record: a member's user ID or a pending invitation's ID."""
    rotation: epochs.Rotation | None = None
    """The next epoch, signed after the removal; required when a member who held keys leaves."""


class ProjectAdmin(ApiModel):
    email: str
    given_name: str | None
    family_name: str | None
    """The admin's profile names, so that members see who imported an annotation; null until the
    account gives its profile."""
    keys: PublicKeys


class PendingMembership(ApiModel):
    """A project the caller was invited to and cannot open yet."""

    project_id: uuid.UUID
    slug: str
    title: str
    role: str
    state: MembershipState
    updated_at: datetime
    open: bool
    """Whether the server holds the project's key: the client then speaks of access being set
    up, not of keys or safety codes."""
    needs_confirmation: bool
    """In such a project, the caller is an admin who started over: another admin or a superadmin
    has to let them back in (``policy.needs_confirmation``)."""
    admins: list[ProjectAdmin]
    """The project's admins who hold keys: the invitee compares safety codes with one of them
    before that admin shares the project key (specs/ygg1 §15)."""


def _inviter_name(user: User) -> str:
    """How an invitation names the admin who sent it: their name, else their address."""
    profile = profile_of(user)
    return f"{profile.given_name} {profile.family_name}" if profile else user.email


def _public_keys(user: User) -> PublicKeys | None:
    if user.x25519_public is None or user.ed25519_public is None:
        return None
    return PublicKeys(
        user_id=user.id,
        x25519=user.x25519_public,
        ed25519=user.ed25519_public,
        fingerprint=fingerprint(user.x25519_public, user.ed25519_public),
        key_generation=user.key_generation,
    )


def _record(signed: log.SignedRecord, project: Project, signer: User, type_: str) -> Record:
    record = log.decode(signed, project, signer)
    if record.type != type_:
        raise ProblemError(422, "record-rejected", f"Expected a {type_} record.")
    return record


def _role(record: Record) -> Role:
    try:
        return Role(record.str_field("role"))
    except ValueError:
        raise ProblemError(
            422, "unknown-role", f"Roles are {', '.join(Role)}; not {record.str_field('role')}."
        ) from None


async def _check_site(db: AsyncSession, project: Project, site_id: uuid.UUID | None) -> None:
    if site_id is None:
        return
    site = await db.get(Site, site_id)
    if site is None or site.project_id != project.id:
        raise ProblemError(422, "unknown-site", "The project has no such site.")


def _set_flags(membership: Membership, flags: MemberFlags) -> None:
    for flag in Flag:
        setattr(membership, flag.value, getattr(flags, flag.value))


async def _member(
    db: AsyncSession, project: Project, user_id: uuid.UUID, *, lock: bool = False
) -> tuple[Membership, User]:
    """A membership that is not removed, with its user; ``lock`` takes both rows for update
    (and reads them afresh)."""
    query = (
        select(Membership, User)
        .join(User, User.id == Membership.user_id)
        .where(
            Membership.project_id == project.id,
            Membership.user_id == user_id,
            Membership.state != MembershipState.REMOVED,
        )
    )
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    row = (await db.execute(query)).one_or_none()
    if row is None:
        raise ProblemError(404, "not-found", "No such member.")
    membership, user = row
    return membership, user


async def _needs_confirmation(
    db: AsyncSession, project: Project, membership: Membership, user: User
) -> bool:
    """``policy.needs_confirmation`` of someone who waits; the log is read for them only."""
    if membership.state is not MembershipState.AWAITING_KEY or membership.role != Role.ADMIN:
        return False
    state = await log.log_state(db, project.id)
    return state is not None and policy.needs_confirmation(state, user)


async def _out(db: AsyncSession, membership: Membership, user: User) -> MemberOut:
    await db.refresh(membership)
    return MemberOut.of(membership, user)


router = APIRouter(prefix="/projects/{project_id}", tags=["members"])


@router.get("/admins")
async def list_admins(
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ)],
    db: Session,
) -> list[ProjectAdmin]:
    """The project's active admins with keys, for any member: whom to compare a safety code with
    before resetting the trust a log alert stopped (specs/ygg1 §15). The member's app finds each
    admin's keys in the signed log, not here; this names them."""
    rows = await db.scalars(
        select(User)
        .join(Membership, Membership.user_id == User.id)
        .where(
            Membership.project_id == access.project.id,
            Membership.role == Role.ADMIN,
            Membership.state == MembershipState.ACTIVE,
        )
        .order_by(User.email)
    )
    return [
        ProjectAdmin(
            email=admin.email,
            given_name=admin.given_name,
            family_name=admin.family_name,
            keys=keys,
        )
        for admin in rows
        if (keys := _public_keys(admin))
    ]


@router.get("/members")
async def list_members(
    access: Annotated[ProjectAccess, allowed(Permission.USAGE_READ)],
    db: Session,
    state: Annotated[
        MembershipState | None, Query(description="Only memberships in this state.")
    ] = None,
    after: Annotated[uuid.UUID | None, Query(description="Return members after this ID.")] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> list[MemberOut]:
    """The project's memberships by user ID. `state=awaiting_key` lists who waits for a wrap."""
    query = (
        select(Membership, User)
        .join(User, User.id == Membership.user_id)
        .where(Membership.project_id == access.project.id)
        .order_by(Membership.user_id)
        .limit(limit)
    )
    if state is not None:
        query = query.where(Membership.state == state)
    if after is not None:
        query = query.where(Membership.user_id > after)
    rows = (await db.execute(query)).all()
    return [
        MemberOut.of(
            membership, user, await _needs_confirmation(db, access.project, membership, user)
        )
        for membership, user in rows
    ]


@router.post("/invitations", status_code=201)
async def invite(
    body: Invite,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
) -> MemberOut:
    """Invite someone by email with a signed `invitation` record, and email them. In an open
    project the server lets in an invitee who already has keys at once (specs/ygg1 1.16)."""
    project = access.project
    # Each invitation emails an address of the admin's choosing (audit SEC2-19).
    await ratelimit.hit(
        db,
        settings,
        "invite-project",
        str(project.id),
        settings.invitations_per_project_per_day,
        window_seconds=DAY_SECONDS,
    )
    await ratelimit.hit(
        db,
        settings,
        "invite-admin",
        str(auth.user.id),
        settings.invitations_per_admin_per_day,
        window_seconds=DAY_SECONDS,
    )
    record = _record(body.record, project, auth.user, "invitation")
    email = record.str_field("email")
    try:
        normalized = normalize_email(email)
    except ValueError:
        raise ProblemError(422, "email-invalid", "Not an email address.") from None
    if normalized != email:
        raise ProblemError(422, "record-rejected", "Sign the email address in normalized form.")
    state = await log.append(db, project, body.record, record)
    role = _role(record)
    await _check_site(db, project, body.site_id)
    seats = await db.scalar(
        select(func.count())
        .select_from(Membership)
        .where(Membership.project_id == project.id, Membership.state != MembershipState.REMOVED)
    )
    if (seats or 0) >= project.quota_members:
        raise ProblemError(409, "member-quota", f"The project allows {project.quota_members}.")

    user = await get_or_create_user(db, email)
    membership = await db.get(Membership, (project.id, user.id))
    if membership is None:
        membership = Membership(project_id=project.id, user_id=user.id)
        db.add(membership)
    elif membership.state is not MembershipState.REMOVED:
        raise ProblemError(409, "already-member", "This person is already a member or invited.")
    membership.role = role
    membership.state = (
        MembershipState.INVITED if user.x25519_public is None else MembershipState.AWAITING_KEY
    )
    membership.admin_confirmed_at = None
    membership.site_id = body.site_id
    membership.invitation_id = uuid.UUID(record.str_field("invitationId"))
    membership.record_seq = record.seq
    _set_flags(membership, body.flags)
    await demo.end_request(db, project.id, user.id)
    await jobs.defer(
        db,
        send_invitation_email,
        to=email,
        project_title=project.title,
        role=role.value,
        project_id=str(project.id),
        user_id=str(user.id),
        invitation_id=str(membership.invitation_id),
        locale=auth.user.locale,
        inviter=_inviter_name(auth.user),
    )
    await audit.append(
        db,
        audit.AuditAction.MEMBER_INVITE,
        actor_id=auth.user.id,
        object_id=user.id,
        project_id=project.id,
    )
    if membership.state is MembershipState.AWAITING_KEY:
        await db.flush()
        await policy.policy_of(state).admit_waiting(db, settings, project, state, user.id)
    await db.commit()
    return await _out(db, membership, user)


class StepConfirmation(ApiModel):
    since: datetime
    """Their `heldBackSince` as it was shown: a second step turned on after the admin made sure of
    the person is not confirmed by the same press."""


@router.post("/members/{user_id}/confirm")
async def confirm_admin_step(
    user_id: uuid.UUID,
    body: StepConfirmation,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> MemberOut:
    """Say that another admin of the project is who they say, where their second sign-in step was
    turned on with nothing but their mailbox behind it and their time is over (`heldBackSince`; 409
    `nothing-to-confirm` for anybody else): they act as an admin of this project again. Their other
    projects ask their own admins, or a superadmin asks for all."""
    membership, user = await _member(db, access.project, user_id, lock=True)
    if membership.state is not MembershipState.ACTIVE or not held_back(membership, user):
        raise ProblemError(409, "nothing-to-confirm", "This person does not wait for that.")
    if user.second_step_at != body.since:
        raise ProblemError(
            409, "second-step-changed", "They set it up again meanwhile: make sure it was them."
        )
    membership.admin_confirmed_at = datetime.now(UTC)
    await notices.notify_admins(
        db,
        access.project,
        "step-confirmed",
        person=notices.person_name(user),
        except_id=user.id,
    )
    await notices.notify(db, access.project.id, user.id, "step-confirmed-you")
    await audit.append(
        db,
        audit.AuditAction.MEMBER_CONFIRM,
        actor_id=auth.user.id,
        object_id=user.id,
        project_id=access.project.id,
    )
    await db.commit()
    return await _out(db, membership, user)


@router.post("/members/{user_id}/key")
async def admit(
    user_id: uuid.UUID,
    body: Admission,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
) -> MemberOut:
    """Bind a member's keys with a signed `member-key` record and wrap the current epoch key to
    them: admits an invitee, or records a confirmed key change of a member.

    The account row is locked, as an identity reset locks it, so a reset and an admission
    never interleave: a reset that commits first leaves no keys to bind (409
    `no-identity`), and one that waits turns the new membership into `awaiting_key`."""
    project = access.project
    membership, user = await _member(db, project, user_id, lock=True)
    record = _record(body.record, project, auth.user, "member-key")
    if record.str_field("userId") != str(user_id):
        raise ProblemError(422, "record-rejected", "The record names another user.")
    if project.epoch == 0:
        raise ProblemError(409, "project-not-keyed", "Create the project's first epoch first.")
    if user.x25519_public is None:
        raise ProblemError(409, "no-identity", "The invitee has not set up identity keys yet.")
    if body.wrap is not None:
        epochs.check_current(project, body.wrap.epoch)
    elif policy.policy_of(await log.log_state(db, project.id)).admission_needs_wrap:
        raise ProblemError(422, "wrap-required", "Wrap the current epoch key to the member.")
    if (user.x25519_public, user.ed25519_public) != (
        record.bytes_field("x25519"),
        record.bytes_field("ed25519"),
    ):
        raise ProblemError(
            409, "keys-changed", "The record must bind the account's current identity keys."
        )
    invitation_id = record.fields["invitationId"]
    if invitation_id is not None and invitation_id != str(membership.invitation_id):
        raise ProblemError(422, "record-rejected", "The record names another invitation.")
    state = await log.append(db, project, body.record, record)

    if membership.state is not MembershipState.ACTIVE:
        # Let in (an invitee, or a member whose new keys were confirmed): they hear of it.
        await notices.let_in(db, membership)
    membership.state = MembershipState.ACTIVE
    membership.record_seq = record.seq
    if body.wrap is not None:
        await db.merge(
            KeyWrap(
                project_id=project.id, recipient_id=user.id, epoch=project.epoch, key=body.wrap.key
            )
        )
    else:
        await policy.policy_of(state).issue_wrap(db, settings, project, state, user)
    await audit.append(
        db,
        audit.AuditAction.MEMBER_KEY,
        actor_id=auth.user.id,
        object_id=user.id,
        project_id=project.id,
    )
    await epochs.activate_if_ready(db, project, state, auth.user.id)
    await db.commit()
    return await _out(db, membership, user)


@router.post("/members/{user_id}/role")
async def change_role(
    user_id: uuid.UUID,
    body: log.SignedRecord,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> MemberOut:
    """Change a member's role with a signed `role-change` record; to or from `admin` promotes
    or demotes."""
    project = access.project
    membership, user = await _member(db, project, user_id)
    record = _record(body, project, auth.user, "role-change")
    if record.str_field("userId") != str(user_id):
        raise ProblemError(422, "record-rejected", "The record names another user.")
    state = await log.append(db, project, body, record)
    membership.role = _role(record)
    membership.record_seq = record.seq
    await audit.append(
        db,
        audit.AuditAction.MEMBER_ROLE,
        actor_id=auth.user.id,
        object_id=user.id,
        project_id=project.id,
    )
    await epochs.activate_if_ready(db, project, state, auth.user.id)
    await db.commit()
    return await _out(db, membership, user)


@router.patch("/members/{user_id}")
async def update_member(
    user_id: uuid.UUID,
    body: MemberUpdate,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> MemberOut:
    """Change a member's flags or site scope (unsigned: the server enforces them alone)."""
    project = access.project
    membership, user = await _member(db, project, user_id)
    if body.flags is not None:
        _set_flags(membership, body.flags)
    if "site_id" in body.model_fields_set:
        await _check_site(db, project, body.site_id)
        membership.site_id = body.site_id
    await audit.append(
        db,
        audit.AuditAction.MEMBER_UPDATE,
        actor_id=auth.user.id,
        object_id=user.id,
        project_id=project.id,
    )
    await db.commit()
    return await _out(db, membership, user)


@router.post("/removals")
async def remove(
    body: Removal,
    access: Annotated[ProjectAccess, allowed(Permission.MEMBERS_MANAGE, lock=True)],
    auth: CurrentAuth,
    settings: AppSettings,
    db: Session,
) -> MemberOut | registration.ProjectProcessor:
    """Remove a member or a processor, or revoke a pending invitation, with a signed `removal`
    record.

    Removing a member who held keys, or a processor with full-project access, needs the rotation
    in the same request: the removal record first, then the `epoch` record signed on top of it,
    with wraps for the remaining recipients. A removed processor is revoked as well. In an open
    project (the log's `escrow` record, specs/ygg1 1.11) a member's removal may come without one.
    """
    project = access.project
    record = _record(body.record, project, auth.user, "removal")
    subject = uuid.UUID(record.str_field("subjectId"))
    processor = await db.scalar(
        select(Processor).where(Processor.project_id == project.id, Processor.id == subject)
    )
    if processor is not None:
        access.demand(Permission.PROCESSORS_MANAGE)
        return await registration.remove(
            db, settings, project, body.record, record, body.rotation, processor, auth.user
        )
    membership = await db.scalar(
        select(Membership).where(
            Membership.project_id == project.id,
            Membership.state != MembershipState.REMOVED,
            (Membership.user_id == subject)
            | ((Membership.invitation_id == subject) & Membership.state.in_(PENDING)),
        )
    )
    if membership is None:
        raise ProblemError(422, "record-rejected", "No member or pending invitation has this ID.")
    state = await log.append(db, project, body.record, record)
    held_keys = membership.user_id == subject
    if held_keys and body.rotation is None and policy.policy_of(state).removal_rotates:
        raise ProblemError(
            422, "rotation-required", "Removing a member rotates the epoch in the same request."
        )
    if body.rotation is not None:
        await epochs.rotate(db, settings, project, body.rotation, auth.user)
    if membership.state is MembershipState.ACTIVE and membership.user_id != auth.user.id:
        # A member removed by someone else hears of it (not one who leaves, nor an invitation
        # revoked before it was used).
        await notices.notify(db, project.id, membership.user_id, "removed")
    membership.state = MembershipState.REMOVED
    membership.record_seq = record.seq
    await db.execute(
        delete(KeyWrap).where(
            KeyWrap.project_id == project.id, KeyWrap.recipient_id == membership.user_id
        )
    )
    await audit.append(
        db,
        audit.AuditAction.MEMBER_REMOVE if held_keys else audit.AuditAction.INVITATION_REVOKE,
        actor_id=auth.user.id,
        object_id=membership.user_id,
        project_id=project.id,
    )
    await db.commit()
    user = await db.get_one(User, membership.user_id)
    return await _out(db, membership, user)


me_router = APIRouter(prefix="/me/invitations", tags=["me"])


@me_router.get("")
async def list_my_invitations(
    auth: CurrentAuth, settings: AppSettings, db: Session
) -> list[PendingMembership]:
    """Projects the caller was invited to and still waits on: for identity keys (`invited`) or
    for an admin to share the project key (`awaiting_key`). Whoever waits with keys for an open
    project is let in first, by the server (``server.admit_me``), so nobody waits there but an
    admin who started over (`needsConfirmation`)."""
    if await server.admit_me(db, settings, auth.user):
        await db.commit()
    rows = await db.execute(
        select(Membership, Project)
        .join(Project, Project.id == Membership.project_id)
        .where(
            Membership.user_id == auth.user.id,
            Membership.state.in_(PENDING),
            Project.status != ProjectStatus.SUSPENDED,
        )
        .order_by(Project.id)
    )
    pending = list(rows)
    admins: dict[uuid.UUID, list[ProjectAdmin]] = {}
    for project_id, admin in await db.execute(
        select(Membership.project_id, User)
        .join(User, User.id == Membership.user_id)
        .where(
            Membership.project_id.in_([project.id for _, project in pending]),
            Membership.role == Role.ADMIN,
            Membership.state == MembershipState.ACTIVE,
        )
        .order_by(User.email)
    ):
        if keys := _public_keys(admin):
            admins.setdefault(project_id, []).append(
                ProjectAdmin(
                    email=admin.email,
                    given_name=admin.given_name,
                    family_name=admin.family_name,
                    keys=keys,
                )
            )
    return [
        PendingMembership(
            project_id=project.id,
            slug=project.slug,
            title=project.title,
            role=membership.role,
            state=membership.state,
            updated_at=membership.updated_at,
            open=project.open,
            needs_confirmation=await _needs_confirmation(db, project, membership, auth.user),
            admins=admins.get(project.id, []),
        )
        for membership, project in pending
    ]


@me_router.get("/{project_id}/log")
async def invitation_log(
    project_id: uuid.UUID,
    auth: CurrentAuth,
    db: Session,
    after: Annotated[int, Query(ge=0, description="Return records after this `seq`.")] = 0,
    limit: Annotated[int, Query(ge=1, le=1000)] = 1000,
) -> list[log.LogEntry]:
    """The signed log of a project the caller was invited to and still waits on, as members
    read it (``GET /v1/projects/{id}/log``). The invitee's client replays it and pins its root,
    so that the project safety codes it shows for the admins bind that root (specs/ygg1 §15.1,
    review finding G2-H1). Holds only what the log already shows the invitee once admitted."""
    pending = await db.scalar(
        select(Membership.user_id)
        .join(Project, Project.id == Membership.project_id)
        .where(
            Membership.project_id == project_id,
            Membership.user_id == auth.user.id,
            Membership.state.in_(PENDING),
            Project.status != ProjectStatus.SUSPENDED,
        )
    )
    if pending is None:
        raise ProblemError(404, "not-found", "No such invitation.")
    return await log.entries(db, project_id, after, limit)
