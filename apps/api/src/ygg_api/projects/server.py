"""What the server does by itself in a server-encrypted ("open") project (spec §8; specs/ygg1 1.11
and 1.16).

The server is an **admin of the log**: the member whose ID is the project's own, with the keys the
log's `escrow` and `escrow-signer` records name. An admin's app makes it one with two ordinary
records, once and without asking anything (``encryption.make_server_admin``), or the server
founded the project itself (``found``), as every project created since. From then on the server
signs what a member would otherwise wait for: it admits everyone invited, admins included,
binds the new keys of a member who started over (an admin's once a person confirmed that it was
them, ``policy.needs_confirmation``), and appoints an admin for a superadmin (``appoint``).

A project whose admins have not opened the app since still has only the `escrow-signer`: there the
server admits invitees who are not admins, with `escrow-admission` records, and the rest waits for
that one visit.

None of it can happen in an end-to-end encrypted project, whatever this server's columns or code
say: replay (the API's own in ``log.append``, every client's and every processor's) refuses the
server as a member, and any record it signs, in a log without an `escrow` record, and a keyed log
can never gain one.
"""

import logging
import secrets
import uuid
from datetime import UTC, datetime
from typing import Any

import procrastinate
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs
from ygg_api.annotations import folders
from ygg_api.auth.models import User
from ygg_api.errors import ProblemError
from ygg_api.projects import escrow, log, notices, policy, status
from ygg_api.projects.authz import Role
from ygg_api.projects.models import (
    KeyEpoch,
    KeyWrap,
    Membership,
    MembershipState,
    Project,
    ProjectStatus,
)
from ygg_api.settings import Settings, get_settings
from yggdrasil_processor.crypto import (
    LogState,
    Record,
    public_key_of,
    record_hash,
    seal_key,
    sign_record,
)

logger = logging.getLogger(__name__)

ADMIT_TASK = "escrow.admit_invitee"

LABEL = "server"
"""What the `invitation` record that makes the server an admin says in place of an email address:
never one, so no person can be taken for the server."""


def signs(settings: Settings, state: LogState) -> bool:
    """Whether the log's escrow signer is this server's key."""
    signer = escrow.signer_public_key(settings)
    return signer is not None and state.escrow_signer == signer


def is_admin(settings: Settings, state: LogState) -> bool:
    """Whether this server is an admin of the log, and can sign as one."""
    return state.server_is_admin() and signs(settings, state)


def _record(
    seed: bytes, project: Project, seq: int, previous: bytes, type_: str, fields: dict[str, Any]
) -> tuple[log.SignedRecord, Record]:
    record = Record(
        type=type_,
        project_id=str(project.id),
        seq=seq,
        previous=previous,
        signer=str(project.id),
        fields=fields,
    )
    data, signature = sign_record(seed, record)
    return log.SignedRecord(record=data, signature=signature, signer=project.id), record


async def _sign(
    db: AsyncSession,
    settings: Settings,
    project: Project,
    state: LogState,
    type_: str,
    **fields: Any,
) -> LogState:
    """Append a record the server signs on the head of ``state``. Replay decides whether the log
    allows it. The caller holds the project row lock and commits."""
    seed = escrow.signer_seed(settings)
    if seed is None:  # pragma: no cover - the callers checked the log against this server's key
        raise ProblemError(409, "escrow-key-missing", "The server holds no signing key.")
    signed, record = _record(seed, project, state.head_seq + 1, state.head_hash, type_, fields)
    return await log.append(db, project, signed, record)


async def _bind(
    db: AsyncSession,
    settings: Settings,
    project: Project,
    state: LogState,
    membership: Membership,
    user: User,
    *,
    confirmed: bool,
) -> LogState | None:
    """The log with ``user``'s current keys bound to their membership; None if the server may not
    bind them there (yet)."""
    if user.x25519_public is None or user.ed25519_public is None:
        return None
    keys = {"x25519": user.x25519_public, "ed25519": user.ed25519_public}
    member = state.members.get(str(user.id))
    if member is not None:
        if (member.x25519, member.ed25519) == (user.x25519_public, user.ed25519_public):
            return state
        if not is_admin(settings, state):
            return None
        if policy.needs_confirmation(state, user) and not confirmed:
            return None
        return await _sign(
            db,
            settings,
            project,
            state,
            "member-key",
            userId=str(user.id),
            invitationId=None,
            **keys,
        )
    invitation_id = str(membership.invitation_id)
    invitation = state.invitations.get(invitation_id)
    if invitation is None or invitation.status != "pending":
        return None
    if is_admin(settings, state):
        type_ = "member-key"
    elif invitation.role != Role.ADMIN:
        type_ = "escrow-admission"
    else:
        return None
    return await _sign(
        db, settings, project, state, type_, userId=str(user.id), invitationId=invitation_id, **keys
    )


async def admit_waiting(
    db: AsyncSession,
    settings: Settings,
    project: Project,
    state: LogState,
    user_id: uuid.UUID | None = None,
    *,
    confirmed: bool = False,
) -> LogState:
    """Let in the members who wait with keys (``user_id``: only that one): their keys are bound in
    the log, the current epoch key is wrapped to them from the escrow. As an admin of the log the
    server lets in everyone but an admin who started over, who waits until a person has
    ``confirmed`` that it was them (``policy.needs_confirmation``); before that, only invitees who
    are not admins (specs/ygg1 1.11).
    Those who waited for a while are emailed (``notices.let_in``). The caller holds the project row
    lock (as ``log.append`` needs) and commits. Returns the state after the records."""
    if state.escrow is None or not signs(settings, state) or project.epoch == 0:
        return state
    query = (
        select(Membership, User)
        .join(User, User.id == Membership.user_id)
        .where(
            Membership.project_id == project.id,
            Membership.state == MembershipState.AWAITING_KEY,
        )
        .order_by(Membership.user_id)
        # As an admin's admission does: an identity reset waits, or leaves no keys to bind.
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if user_id is not None:
        query = query.where(Membership.user_id == user_id)
    for membership, user in (await db.execute(query)).all():
        after = await _bind(db, settings, project, state, membership, user, confirmed=confirmed)
        if after is None:
            continue
        if not confirmed:  # That has an email of its own.
            await notices.let_in(db, membership)
        if after.head_seq != state.head_seq:
            membership.record_seq = after.head_seq
        state = after
        membership.state = MembershipState.ACTIVE
        await escrow.issue_wrap(db, settings, project, state, user)
        await audit.append(
            db,
            audit.AuditAction.MEMBER_KEY,
            actor_id=None,
            object_id=user.id,
            project_id=project.id,
        )
    return state


async def admit_me(db: AsyncSession, settings: Settings, user: User) -> bool:
    """Let ``user`` in to every open project where they wait with keys (``admit_waiting``), each
    project locked in ID order. The person's own requests call it, so they get in at their next
    request whatever became of the job ``admit_invitee`` (it once ran in a worker without the
    escrow key and admitted nobody). True when it let them in somewhere; the caller commits."""
    if escrow.signer_seed(settings) is None or user.x25519_public is None:
        return False
    project_ids = list(
        await db.scalars(
            select(Membership.project_id)
            .join(Project, Project.id == Membership.project_id)
            .where(
                Membership.user_id == user.id,
                Membership.state == MembershipState.AWAITING_KEY,
                Project.open.is_(True),
                Project.epoch > 0,
            )
            .order_by(Membership.project_id)
        )
    )
    admitted = False
    for project_id in project_ids:
        project = await db.scalar(select(Project).where(Project.id == project_id).with_for_update())
        if project is None:
            continue
        state = await log.log_state(db, project.id)
        if state is None:
            continue
        await admit_waiting(db, settings, project, state, user.id)
        membership = await db.get(Membership, (project.id, user.id))
        admitted = admitted or (
            membership is not None and membership.state is MembershipState.ACTIVE
        )
    return admitted


async def defer_admission(db: AsyncSession, user_id: uuid.UUID) -> None:
    """Queue ``admit_invitee`` for every open project where ``user_id`` waits (in the caller's
    transaction): it retries what a lock or a race leaves waiting after ``admit_me``."""
    for project_id in await db.scalars(
        select(Project.id)
        .join(Membership, Membership.project_id == Project.id)
        .where(
            Membership.user_id == user_id,
            Membership.state == MembershipState.AWAITING_KEY,
            Project.open.is_(True),
        )
        .order_by(Project.id)
    ):
        await jobs.defer(db, admit_invitee, project_id=str(project_id), user_id=str(user_id))


@jobs.app.task(name=ADMIT_TASK, retry=procrastinate.RetryStrategy(max_attempts=4, wait=15))
async def admit_invitee(project_id: str, user_id: str) -> None:
    """Let in a member of an open project who just set up keys (``admit_waiting``)."""
    if escrow.signer_seed(get_settings()) is None:
        # Not silently: a worker without YGG_OPEN_PROJECTS_KEY admits nobody (the invitee is
        # still admitted at their next request, by the API, ``admit_me``).
        logger.warning("no YGG_OPEN_PROJECTS_KEY in the worker: invitee %s not admitted", user_id)
        return
    async with jobs.session() as db:
        project = await db.scalar(
            select(Project).where(Project.id == uuid.UUID(project_id)).with_for_update()
        )
        if project is None:
            return
        state = await log.log_state(db, project.id)
        if state is not None:
            await admit_waiting(db, get_settings(), project, state, uuid.UUID(user_id))
        await db.commit()


async def share_with_processors(
    db: AsyncSession, settings: Settings, project: Project, state: LogState
) -> None:
    """Give the project key to the full-access processors of an open project that lack it."""
    for processor_id in await escrow.share_with_processors(db, settings, project, state):
        await audit.append(
            db,
            audit.AuditAction.PROCESSOR_WRAP,
            actor_id=None,
            object_id=processor_id,
            project_id=project.id,
        )


async def _invite_admin(
    db: AsyncSession,
    settings: Settings,
    project: Project,
    state: LogState,
    membership: Membership,
    user: User,
) -> LogState:
    """Invite ``user`` as admin with a record the server signs; ``admit_waiting`` then lets them
    in, if they have keys."""
    membership.invitation_id = uuid.uuid7()
    state = await _sign(
        db,
        settings,
        project,
        state,
        "invitation",
        invitationId=str(membership.invitation_id),
        email=user.email,
        role=Role.ADMIN.value,
    )
    membership.state = (
        MembershipState.INVITED if user.x25519_public is None else MembershipState.AWAITING_KEY
    )
    membership.record_seq = state.head_seq
    return state


async def found(
    db: AsyncSession, settings: Settings, project: Project, membership: Membership, admin: User
) -> None:
    """Set up a new server-encrypted project: the server starts its log as its first admin, makes
    its key, and invites ``admin``, who is in now if they have keys, else as soon as they do. The
    project is active at once. 409 `open-projects-off` when this server holds no key for it. The
    caller created ``project`` and ``membership`` in this transaction, and commits."""
    escrow_key, seed = escrow.public_key(settings), escrow.signer_seed(settings)
    signer = escrow.signer_public_key(settings)
    if escrow_key is None or seed is None or signer is None:
        raise ProblemError(
            409,
            "open-projects-off",
            "This server holds no key for server-encrypted projects (YGG_OPEN_PROJECTS_KEY).",
        )
    records: list[tuple[log.SignedRecord, Record]] = []
    previous = bytes(32)
    first: tuple[tuple[str, dict[str, Any]], ...] = (
        ("genesis", {"x25519": escrow_key, "ed25519": signer}),
        ("escrow", {"x25519": escrow_key}),
        ("escrow-signer", {"ed25519": signer}),
    )
    for seq, (type_, fields) in enumerate(first, start=1):
        signed, record = _record(seed, project, seq, previous, type_, fields)
        records.append((signed, record))
        previous = record_hash(signed.record)
    state = await log.append_all(db, project, records)
    project.open = True
    project.server_admin_at = datetime.now(UTC)

    private_key = secrets.token_bytes(32)
    public_key = public_key_of(private_key)
    state = await _sign(db, settings, project, state, "epoch", epoch=1, publicKey=public_key)
    db.add(
        KeyEpoch(
            project_id=project.id,
            epoch=1,
            public_key=public_key,
            log_seq=state.head_seq,
            chain=None,
            escrow=seal_key(
                escrow_key,
                private_key,
                purpose="bound-epoch-key",
                subject_id=str(project.id),
                epoch=1,
                root=state.root,
            ),
        )
    )
    project.epoch = 1
    for action in (
        audit.AuditAction.PROJECT_GENESIS,
        audit.AuditAction.PROJECT_OPEN,
        audit.AuditAction.PROJECT_SERVER_ADMIN,
        audit.AuditAction.PROJECT_EPOCH,
    ):
        await audit.append(db, action, actor_id=None, object_id=project.id, project_id=project.id)
    for reached in (ProjectStatus.KEYED, ProjectStatus.ACTIVE):
        await status.set_status(db, project, reached, actor_id=None, instance=False)
    state = await _invite_admin(db, settings, project, state, membership, admin)
    await db.flush()
    await admit_waiting(db, settings, project, state, admin.id)


async def appoint(
    db: AsyncSession, settings: Settings, project: Project, state: LogState, user: User
) -> tuple[LogState, bool]:
    """Make ``user`` an admin of the project, for a superadmin: a member gets the role, anyone
    else is invited as admin and let in, now if they have keys, else as soon as they do. Returns
    the state, and whether they could open the project already. The caller holds the project row
    lock, audits, emails and commits."""
    if not is_admin(settings, state):
        raise ProblemError(
            409,
            "server-not-admin",
            "One of the project's admins has to open Yggdrasil once before the server can "
            "appoint another.",
        )
    membership = await db.get(Membership, (project.id, user.id), with_for_update=True)
    if membership is None:
        membership = Membership(
            project_id=project.id,
            user_id=user.id,
            role=Role.ADMIN,
            state=MembershipState.INVITED,
        )
        db.add(membership)
        present = active = False
    else:
        present = membership.state is not MembershipState.REMOVED
        active = membership.state is MembershipState.ACTIVE
    if present and membership.role == Role.ADMIN:
        raise ProblemError(409, "already-admin", "This person is an admin of the project already.")
    member = state.members.get(str(user.id))
    if member is not None:
        state = await _sign(
            db, settings, project, state, "role-change", userId=str(user.id), role=Role.ADMIN.value
        )
    else:
        if present:
            # Invited with another role: that invitation gives way to one as admin.
            state = await _sign(
                db, settings, project, state, "removal", subjectId=str(membership.invitation_id)
            )
        state = await _invite_admin(db, settings, project, state, membership, user)
        if not present:
            membership.can_upload = membership.can_run_processors = False
            membership.site_id = None
    membership.role = Role.ADMIN
    membership.record_seq = state.head_seq
    await db.flush()
    return await admit_waiting(db, settings, project, state, user.id), active


async def take_back(
    db: AsyncSession,
    settings: Settings,
    project: Project,
    state: LogState,
    user: User,
    was: str | None,
) -> bool:
    """Undo ``appoint``: ``user`` gets the role ``was`` again, or leaves the project. False when
    they are no admin of it any more. The caller holds the project row lock, audits and commits."""
    membership = await db.get(Membership, (project.id, user.id), with_for_update=True)
    if (
        membership is None
        or membership.role != Role.ADMIN
        or membership.state is MembershipState.REMOVED
        or not is_admin(settings, state)
    ):
        return False
    if was is not None and str(user.id) in state.members:
        state = await _sign(
            db, settings, project, state, "role-change", userId=str(user.id), role=was
        )
        membership.role = was
        membership.record_seq = state.head_seq
        await folders.take_off(db, membership, actor_id=None)
        return True
    if membership.state is MembershipState.ACTIVE:
        await notices.notify(db, project.id, user.id, "removed")
    await remove(db, settings, project, state, membership)
    return True


async def remove(
    db: AsyncSession,
    settings: Settings,
    project: Project,
    state: LogState,
    membership: Membership,
) -> None:
    """Take a member, or who waits to be one, out of the project with a `removal` record the server
    signs. The caller checked that the server is an admin (``is_admin``), holds the project row
    lock, audits and commits."""
    bound = str(membership.user_id) in state.members
    subject = membership.user_id if bound else membership.invitation_id
    state = await _sign(db, settings, project, state, "removal", subjectId=str(subject))
    membership.state = MembershipState.REMOVED
    membership.record_seq = state.head_seq
    await db.execute(
        delete(KeyWrap).where(
            KeyWrap.project_id == project.id, KeyWrap.recipient_id == membership.user_id
        )
    )
    await folders.take_off(db, membership, actor_id=None)
