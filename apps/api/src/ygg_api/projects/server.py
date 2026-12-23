"""What the server does by itself in a server-encrypted ("open") project (spec §8; specs/ygg1 1.11
and 1.16).

The server is an **admin of the log**: the member whose ID is the project's own, with the keys the
log's `escrow` and `escrow-signer` records name. An admin's app makes it one with two ordinary
records, once and without asking anything (``encryption.make_server_admin``). From then on the
server signs what a member would otherwise wait for: it admits everyone invited, admins included,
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
import uuid
from typing import Any

import procrastinate
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs
from ygg_api.auth.models import User
from ygg_api.errors import ProblemError
from ygg_api.projects import escrow, log, notices, policy
from ygg_api.projects.authz import Role
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.settings import Settings, get_settings
from yggdrasil_processor.crypto import LogState, Record, sign_record

logger = logging.getLogger(__name__)

ADMIT_TASK = "escrow.admit_invitee"

LABEL = "server"
"""What the `invitation` record that makes the server an admin says in place of an email address:
never one, so no person can be taken for the server."""


def _signs(settings: Settings, state: LogState) -> bool:
    """Whether the log's escrow signer is this server's key."""
    signer = escrow.signer_public_key(settings)
    return signer is not None and state.escrow_signer == signer


def is_admin(settings: Settings, state: LogState) -> bool:
    """Whether this server is an admin of the log, and can sign as one."""
    return state.server_is_admin() and _signs(settings, state)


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
    record = Record(
        type=type_,
        project_id=str(project.id),
        seq=state.head_seq + 1,
        previous=state.head_hash,
        signer=str(project.id),
        fields=fields,
    )
    data, signature = sign_record(seed, record)
    signed = log.SignedRecord(record=data, signature=signature, signer=project.id)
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
    if state.escrow is None or not _signs(settings, state) or project.epoch == 0:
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
        if not present:
            membership.can_upload = membership.can_run_processors = False
            membership.site_id = None
    membership.role = Role.ADMIN
    membership.record_seq = state.head_seq
    await db.flush()
    return await admit_waiting(db, settings, project, state, user.id), active
