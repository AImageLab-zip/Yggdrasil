"""Superadmin actions on a project (spec §13): quotas, status, and deletion by crypto-shredding.

Every action locks the project row, so it serializes with the data writes that check status,
epoch and quotas under the same lock, and is audited in the project's chain and the instance's.

**Deletion is crypto-shredding.** One transaction deletes the project row, and with it (foreign
keys cascade) every key wrap and epoch chain entry, every row's sealed key and encrypted
metadata, annotation payloads, job parameters, grants and logs, the encrypted project texts and
site contacts, the project secrets, the signed log and the memberships. Without the wraps no
one can open the epoch keys any more, so the objects left in storage are unreadable at once;
`purge.purge_project` then deletes them in the background (and the daily reconciler,
`purge.reconcile_storage`, whatever a purge that gave up left). The same transaction deletes the
project's invitation emails still queued or kept in the job table. The audit chains
stay: events have no foreign key, and their encrypted reasons are now ciphertext nobody can
open.
"""

import uuid
from typing import Annotated

from fastapi import APIRouter, Query, Response
from pydantic import Field
from sqlalchemy import delete, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs
from ygg_api.auth import assurance
from ygg_api.auth.models import User, UserStatus
from ygg_api.auth.sessions import AppSettings, Superadmin
from ygg_api.auth.users import Email, get_or_create_user
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.instance import purge
from ygg_api.instance.usage import AdminProject, admin_project
from ygg_api.projects import appointments, log, notices, policy, status
from ygg_api.projects.authz import Role
from ygg_api.projects.models import Membership, MembershipState, Project, ProjectStatus
from ygg_api.projects.notify import INVITATION_TASK, send_invitation_email
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings

router = APIRouter(prefix="/admin/projects", tags=["admin"])

S = ProjectStatus
SETTABLE = frozenset({S.READ_ONLY, S.ARCHIVED, S.SUSPENDED})
"""Statuses a superadmin may set directly. `active` only ends read-only; resuming a suspended
project restores the status it had, whatever that was."""


async def _locked(db: AsyncSession, project_id: uuid.UUID) -> Project:
    project = await db.scalar(select(Project).where(Project.id == project_id).with_for_update())
    if project is None:
        raise ProblemError(404, "not-found", "No such project.")
    return project


class QuotasUpdate(ApiModel):
    """Members present are changed. A quota below the current usage refuses new writes only."""

    storage_bytes: Annotated[int | None, Field(ge=0)] = None
    members: Annotated[int | None, Field(ge=1)] = None
    processors: Annotated[int | None, Field(ge=0)] = None


@router.patch("/{project_id}/quotas")
async def update_quotas(
    project_id: uuid.UUID, body: QuotasUpdate, auth: Superadmin, db: Session
) -> AdminProject:
    """Change a project's storage (assets and export archives), member and processor quotas."""
    project = await _locked(db, project_id)
    if body.storage_bytes is not None:
        project.quota_storage_bytes = body.storage_bytes
    if body.members is not None:
        project.quota_members = body.members
    if body.processors is not None:
        project.quota_processors = body.processors
    await audit.append(
        db,
        audit.AuditAction.PROJECT_QUOTAS,
        actor_id=auth.user.id,
        object_id=project.id,
        project_id=project.id,
        instance=True,
    )
    await db.commit()
    return await admin_project(db, project_id)


class StatusChange(ApiModel):
    status: ProjectStatus
    """`read-only`, `archived` or `suspended`; `active` for a read-only project; for a
    suspended one, the status it had before (`resumeStatus`); for an archive of a project that
    was never active, the status it had (`restoreStatus`: `shell` or `keyed`)."""
    reason: Annotated[str | None, Field(max_length=audit.MAX_NOTE)] = None
    """Why, optional: kept in both audit chains (plaintext) and quoted in the admins' email
    on a suspension or an archive."""


@router.post("/{project_id}/status")
async def change_status(
    project_id: uuid.UUID, body: StatusChange, auth: Superadmin, db: Session
) -> AdminProject:
    """Set a project read-only, archive it, suspend it, or resume it.

    Read-only projects keep every read and admin write but refuse data writes; archived ones
    allow reads only; suspended ones nothing (architecture §7).
    """
    project = await _locked(db, project_id)
    to = body.status
    reason = " ".join((body.reason or "").split()) or None
    resuming = project.status is S.SUSPENDED and to is project.resume_status
    restoring = (
        project.status is S.ARCHIVED
        and to in (S.SHELL, S.KEYED)
        and to is status.restore_status(project)
        and not await status.ever_active(db, [project.id])
    )
    if not (
        resuming
        or restoring
        or to in SETTABLE
        or (to is S.ACTIVE and project.status is S.READ_ONLY)
    ):
        raise ProblemError(
            409,
            "status-transition",
            f"A superadmin cannot make a {project.status.value} project {to.value}.",
        )
    # `shell → keyed → active` stay the keys' (architecture §4): an archive goes back to
    # read-only, and from there to active, only if the project was active before.
    if (
        to is S.READ_ONLY
        and project.status is S.ARCHIVED
        and not await status.ever_active(db, [project.id])
    ):
        raise ProblemError(
            409,
            "status-transition",
            "This project was never active: it goes back to the status it had before.",
        )
    await status.set_status(db, project, to, actor_id=auth.user.id, instance=True, note=reason)
    if to in (S.SUSPENDED, S.ARCHIVED):
        kind: notices.Kind = "suspended" if to is S.SUSPENDED else "archived"
        await notices.notify_admins(db, project, kind, reason=reason)
    await db.commit()
    return await admin_project(db, project_id)


class Appointment(ApiModel):
    email: Email
    """Who becomes an admin: a member, or anyone else, whose account is created if needed."""


@router.post("/{project_id}/admins")
async def appoint_admin(
    project_id: uuid.UUID, body: Appointment, auth: Superadmin, settings: AppSettings, db: Session
) -> AdminProject:
    """Make someone an admin of a server-encrypted project, without its admins (owner decision of 23
    December 2026): for a project whose admins left or cannot be reached. The server signs it in the
    project's log; both audit chains name the superadmin. Every superadmin and every admin of the
    project gets an email with a button that takes it back (``projects.appointments``), and the
    person one that says so. Never in an end-to-end encrypted project (409 `project-not-open`), and
    in an open one only once the server is an admin of its log (409 `server-not-admin`)."""
    project = await _locked(db, project_id)
    if project.status is S.SUSPENDED:
        raise ProblemError(409, "project-status", "The project is suspended.")
    state = await log.log_state(db, project.id)
    user = await get_or_create_user(db, body.email)
    before = await db.get(Membership, (project.id, user.id))
    was = before.role if before and before.state is MembershipState.ACTIVE else None
    if user.status is not UserStatus.ACTIVE:
        raise ProblemError(409, "account-suspended", "This account is suspended.")
    active = await policy.policy_of(state).appoint(db, settings, project, state, user)
    await appointments.announce(db, project, user, was=was)
    if active:
        await notices.notify(db, project.id, user.id, "appointed-you")
    else:
        await jobs.defer(
            db,
            send_invitation_email,
            to=user.email,
            project_title=project.title,
            role=Role.ADMIN.value,
            project_id=str(project.id),
            user_id=str(user.id),
            first_admin="appointed",
        )
    await audit.append(
        db,
        audit.AuditAction.MEMBER_APPOINT,
        actor_id=auth.user.id,
        object_id=user.id,
        project_id=project.id,
        instance=True,
    )
    await db.commit()
    return await admin_project(db, project_id)


async def confirm_member(
    db: AsyncSession,
    settings: Settings,
    project: Project,
    user: User,
    *,
    key_generation: int | None,
    actor_id: uuid.UUID | None,
) -> None:
    """Let back in an admin who started over (``policy.needs_confirmation``), audit it in both
    chains and email the person and the project's other admins. With ``key_generation``, only while
    their keys are the ones the superadmin was shown. The caller locks ``project`` and commits."""
    if key_generation is not None and key_generation != user.key_generation:
        raise ProblemError(
            409, "keys-changed", "They started over again meanwhile: make sure it was them."
        )
    state = await log.log_state(db, project.id)
    if state is None:
        raise ProblemError(409, "nothing-to-confirm", "This person does not wait for that.")
    await policy.policy_of(state).confirm(db, settings, project, state, user)
    # An operator made sure of the person, not of one project: their other ones take the keys too.
    user.keys_vouched = True
    await notices.notify_admins(
        db, project, "confirmed", person=notices.person_name(user), except_id=user.id
    )
    await notices.notify(db, project.id, user.id, "confirmed-you")
    await audit.append(
        db,
        audit.AuditAction.MEMBER_CONFIRM,
        actor_id=actor_id,
        object_id=user.id,
        project_id=project.id,
        instance=True,
    )


class Confirmation(ApiModel):
    key_generation: int
    """Their `keyGeneration` as the Console showed it: someone who starts over again after the
    superadmin made sure of the person is not let in by the same press."""


@router.post("/{project_id}/members/{user_id}/confirm")
async def confirm_admin(
    project_id: uuid.UUID,
    user_id: uuid.UUID,
    body: Confirmation,
    auth: Superadmin,
    settings: AppSettings,
    db: Session,
) -> AdminProject:
    """Let an admin of a server-encrypted project who started over back in, once the superadmin
    made sure it was them: an email code was all it took to start over, since their second sign-in
    step was not on (``policy.needs_confirmation``). The superadmin confirms their own second step
    first (403 `second-step-required`). Never for oneself (409 `own-account`: another
    superadmin, or `ygg-admin confirm-admin`), nor in an end-to-end encrypted project (409
    `project-not-open`)."""
    if user_id == auth.user.id:
        raise ProblemError(409, "own-account", "Another superadmin has to let you back in.")
    assurance.require_fresh(auth.user, auth.session)
    project = await _locked(db, project_id)
    if project.status is S.SUSPENDED:
        raise ProblemError(409, "project-status", "The project is suspended.")
    user = await db.scalar(select(User).where(User.id == user_id).with_for_update())
    if user is None:
        raise ProblemError(404, "not-found", "No such account.")
    await confirm_member(
        db,
        settings,
        project,
        user,
        key_generation=body.key_generation,
        actor_id=auth.user.id,
    )
    await db.commit()
    return await admin_project(db, project_id)


@router.delete("/{project_id}", status_code=204)
async def delete_project(
    project_id: uuid.UUID,
    auth: Superadmin,
    db: Session,
    settings: AppSettings,
    confirm: Annotated[str, Query(description="The project's slug, typed by the superadmin.")],
) -> Response:
    """Delete a project by crypto-shredding: its keys and rows go at once, in one transaction;
    a background job then purges its objects from storage."""
    project = await _locked(db, project_id)
    if confirm != project.slug:
        raise ProblemError(422, "confirmation-mismatch", "`confirm` must be the project's slug.")
    await audit.append(
        db,
        audit.AuditAction.PROJECT_DELETE,
        actor_id=auth.user.id,
        object_id=project.id,
        project_id=project.id,
        instance=True,
    )
    await db.execute(delete(Project).where(Project.id == project.id))
    # Its queued emails go too: nothing announces a project that no longer exists, and
    # the finished ones would keep addresses and the title in the queue for days. A job being
    # sent right now finds the project gone and sends nothing.
    await db.execute(
        text(
            "DELETE FROM procrastinate_jobs WHERE task_name = :task"
            " AND args->>'project_id' = :project AND status <> 'doing'"
        ),
        {"task": INVITATION_TASK, "project": str(project.id)},
    )
    await jobs.defer(db, purge.purge_project_task, project_id=str(project_id))
    await jobs.defer(
        db,
        purge.purge_project_task,
        delay_seconds=int(purge.upload_grace(settings).total_seconds()),
        project_id=str(project_id),
    )
    await db.commit()
    return Response(status_code=204)
