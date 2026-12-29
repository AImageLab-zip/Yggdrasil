"""Who waits to be let in, across the projects the caller manages (`GET /v1/me/admissions`).

An invitee whose keys are set waits in `awaiting_key` until an admin's app wraps the project key
for them (spec §9). The admin's app used to open every managed project on every page to find
them; this summary names them in one request, from plaintext columns only (memberships and the
accounts' public keys, spec §4), so the app opens only the projects where someone waits.

It stays zero-knowledge: the server says who waits, the admin's app still reviews each one's keys
on its verified log and makes the wrap, or leaves a changed key to a person's confirmation.
"""

import uuid

from fastapi import APIRouter
from sqlalchemy import select

from ygg_api.auth import assurance
from ygg_api.auth.models import User
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.db import Session
from ygg_api.projects.authz import STATUS_ALLOWS, Permission, member_permissions
from ygg_api.projects.members import MemberOut
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.schema import ApiModel

router = APIRouter(prefix="/me/admissions", tags=["me"])

WAITING_PER_PROJECT = 100
"""Waiting members listed per project; the rest are listed once these are let in."""


class PendingAdmissions(ApiModel):
    """The people who wait for the project key in one project the caller manages."""

    project_id: uuid.UUID
    members: list[MemberOut]
    """Waiting members whose keys are set, by user ID, at most `WAITING_PER_PROJECT`."""


@router.get("")
async def list_admissions(auth: CurrentAuth, db: Session) -> list[PendingAdmissions]:
    """Projects with a key in which the caller may manage members (`members.manage` and
    `usage.read`, in a status that allows it), each with the people waiting for the project
    key. Projects where nobody waits are left out. None to a session that has yet to pass the
    account's second step: the app lets people in by itself, and may not from there."""
    if not assurance.acts_as_admin(auth.user, auth.session):
        return []
    rows = await db.execute(
        select(Project, Membership)
        .join(Membership, Membership.project_id == Project.id)
        .where(
            Membership.user_id == auth.user.id,
            Membership.state == MembershipState.ACTIVE,
            Project.epoch > 0,
        )
        .order_by(Project.id)
    )
    result: list[PendingAdmissions] = []
    needed = {Permission.MEMBERS_MANAGE, Permission.USAGE_READ}
    for project, membership in rows.all():
        if not needed <= member_permissions(membership):
            continue
        if not needed <= STATUS_ALLOWS[project.status]:
            continue
        waiting = await db.execute(
            select(Membership, User)
            .join(User, User.id == Membership.user_id)
            .where(
                Membership.project_id == project.id,
                Membership.state == MembershipState.AWAITING_KEY,
                User.x25519_public.is_not(None),
            )
            .order_by(Membership.user_id)
            .limit(WAITING_PER_PROJECT)
        )
        members = [MemberOut.of(member, user) for member, user in waiting]
        if members:
            result.append(PendingAdmissions(project_id=project.id, members=members))
    return result
