"""Project authorization: one check, ``require``, for every project route (architecture §7).

A member's permissions are their role's bundle (spec §2) plus what their per-member flags add.
The project's status then gates them: read-only and not-yet-active projects refuse data writes,
archived ones allow only reads, suspended ones nothing. Last, an admin whose second sign-in step
is on passes it in this session before they change what only an admin may (``ADMIN_ACTS``; 403
`second-step-required`): signed in with an emailed code alone they see what they always see, and
annotate. Site-scoped members act only on their site; admins see every site. Superadmins are not
members, so ``require`` refuses them unless a project admin made them one.

A demo account visits a demo project without being a member (spec §9): only routes that opt in
with ``visitors=True`` let it in, with a `visitor` place that is never stored and reads only
(`VISITOR_PERMISSIONS`); every other route answers it as a non-member.
"""

import uuid
from dataclasses import dataclass
from enum import StrEnum
from typing import Any

from fastapi import Depends, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth import assurance
from ygg_api.auth.models import AccountTier, User
from ygg_api.auth.sessions import Auth, CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.projects.models import Membership, MembershipState, Project, ProjectStatus


class Permission(StrEnum):
    PROJECT_READ = "project.read"
    """See the project, its sites, signed log and manifests."""
    AUDIT_READ = "audit.read"
    """See the audit chain, and other readers' annotation sessions and drafts (admins)."""
    USAGE_READ = "usage.read"
    """See usage metadata: storage, counts, activity, members."""
    DATA_READ = "data.read"
    """Decrypt and view images and annotations (receive key wraps)."""
    MANIFEST_EDIT = "manifest.edit"
    """Edit the manifest and the project's settings: public fields, encrypted texts, sites."""
    MEMBERS_MANAGE = "members.manage"
    """Invite, remove and change roles of members; sign log records."""
    DATA_UPLOAD = "data.upload"
    ANNOTATIONS_WRITE = "annotations.write"
    ANNOTATIONS_CONSENSUS = "annotations.consensus"
    """Record and revise a consensus of readers' annotations, an adjudicator's pick included
    (admins; spec §6)."""
    ANNOTATIONS_IMPORT = "annotations.import"
    """Bring in a dataset's own annotations as imported annotations (`ygg annotate`, admins;
    spec §6)."""
    PROCESSORS_MANAGE = "processors.manage"
    """Authorize processors."""
    JOBS_RUN = "jobs.run"
    DATA_EXPORT = "data.export"
    """Create, list and cancel exports, and register export workers (admins only; spec §14)."""


class Role(StrEnum):
    ADMIN = "admin"
    ANNOTATOR = "annotator"
    VIEWER = "viewer"


class Flag(StrEnum):
    """Per-member flags; the values are `Membership` column names."""

    CAN_UPLOAD = "can_upload"
    CAN_RUN_PROCESSORS = "can_run_processors"


ROLE_PERMISSIONS: dict[Role, frozenset[Permission]] = {
    Role.ADMIN: frozenset(Permission),
    Role.ANNOTATOR: frozenset(
        {Permission.PROJECT_READ, Permission.DATA_READ, Permission.ANNOTATIONS_WRITE}
    ),
    Role.VIEWER: frozenset({Permission.PROJECT_READ, Permission.DATA_READ}),
}

FLAG_PERMISSIONS: dict[tuple[Role, Flag], Permission] = {
    (Role.ANNOTATOR, Flag.CAN_UPLOAD): Permission.DATA_UPLOAD,
    (Role.ANNOTATOR, Flag.CAN_RUN_PROCESSORS): Permission.JOBS_RUN,
}
"""What a flag adds to a role. A flag on any other role adds nothing."""

READS = frozenset(
    {Permission.PROJECT_READ, Permission.AUDIT_READ, Permission.USAGE_READ, Permission.DATA_READ}
)
EXPORTS = frozenset({Permission.DATA_EXPORT})
"""Exports read data out of a project with keys: allowed while it is `active`, `read-only` or
`archived` (how data leaves an archived project), never before it is active or while suspended
(architecture §18)."""
DATA_WRITES = frozenset(
    {
        Permission.DATA_UPLOAD,
        Permission.ANNOTATIONS_WRITE,
        Permission.ANNOTATIONS_CONSENSUS,
        Permission.ANNOTATIONS_IMPORT,
        Permission.JOBS_RUN,
    }
)
ADMIN_WRITES = frozenset(Permission) - READS - DATA_WRITES - EXPORTS
ADMIN_ACTS = ADMIN_WRITES | EXPORTS | {Permission.DATA_UPLOAD, Permission.ANNOTATIONS_IMPORT}
"""What an admin's mailbox alone must not change (``auth.assurance``); looking at it is not asked
about, since the project's own keys, which a mailbox does not open, guard all but names and numbers.
Uploading is one because it deletes patients too. An admin's own annotations, consensus and jobs are
not: they are the day's work, and take the account's keys. What there takes no key (deleting an
annotation, saying that a picture is checked) asks by itself (``ProjectAccess.confirmed``)."""

STATUS_ALLOWS: dict[ProjectStatus, frozenset[Permission]] = {
    ProjectStatus.SHELL: READS | ADMIN_WRITES,
    ProjectStatus.KEYED: READS | ADMIN_WRITES,
    ProjectStatus.ACTIVE: frozenset(Permission),
    ProjectStatus.READ_ONLY: READS | ADMIN_WRITES | EXPORTS,
    ProjectStatus.ARCHIVED: READS | EXPORTS,
    ProjectStatus.SUSPENDED: frozenset(),
}
"""What each status lets members do at all, whatever their role."""


VISITOR = "visitor"
"""The place of a demo account in a demo project it is not a member of: not a `Role`, so no one
can be invited as one, and never stored."""
VISITOR_PERMISSIONS = frozenset({Permission.PROJECT_READ, Permission.DATA_READ})
"""What a visitor may do on the routes that let visitors in: read the project and its images."""
VISITOR_STATUSES = frozenset(
    {ProjectStatus.ACTIVE, ProjectStatus.READ_ONLY, ProjectStatus.ARCHIVED}
)
"""The statuses in which a demo project is shown to visitors."""


def permissions_of(role: str, flags: set[Flag]) -> frozenset[Permission]:
    """The permissions of ``role`` (an unknown role has none) with ``flags`` set."""
    if role == VISITOR:
        return VISITOR_PERMISSIONS
    try:
        bundle = Role(role)
    except ValueError:
        return frozenset()
    added = {FLAG_PERMISSIONS[bundle, flag] for flag in flags if (bundle, flag) in FLAG_PERMISSIONS}
    return ROLE_PERMISSIONS[bundle] | added


def member_permissions(membership: Membership) -> frozenset[Permission]:
    return permissions_of(membership.role, flags_of(membership))


def flags_of(membership: Membership) -> set[Flag]:
    return {flag for flag in Flag if getattr(membership, flag.value)}


@dataclass(frozen=True)
class ProjectAccess:
    """What ``require`` established: the project, the caller's membership and permissions."""

    project: Project
    membership: Membership
    permissions: frozenset[Permission]
    second_step_first: bool = False
    """An admin about to change something in a session that has yet to pass their second step."""

    @property
    def visitor(self) -> bool:
        """A demo account visiting a demo project: the membership is a stand-in, never stored."""
        return self.membership.role == VISITOR

    @property
    def site_scope(self) -> uuid.UUID | None:
        """The only site the caller may act on, or None for every site."""
        return None if self.membership.role == Role.ADMIN else self.membership.site_id

    def check_site(self, site_id: uuid.UUID) -> None:
        if self.site_scope is not None and self.site_scope != site_id:
            raise ProblemError(403, "site-scope", "Your membership is limited to another site.")

    def demand(self, permission: Permission) -> None:
        """Check one more permission, as ``require`` checks its own: role, then status, then the
        second step."""
        if permission not in self.permissions:
            raise ProblemError(403, "forbidden", f"Your role does not allow {permission.value}.")
        if permission not in STATUS_ALLOWS[self.project.status]:
            raise ProblemError(
                409,
                "project-status",
                f"The project is {self.project.status.value}; this is not allowed.",
            )
        if permission in ADMIN_ACTS:
            self.confirmed()

    def confirmed(self) -> None:
        """Refuse an admin who has yet to pass their second step in this session: for a change that
        no key of theirs signs, which their mailbox alone could make."""
        if self.second_step_first:
            raise assurance.step_required()


async def require(
    db: AsyncSession,
    auth: Auth,
    permission: Permission,
    project_id: uuid.UUID,
    site_id: uuid.UUID | None = None,
    *,
    lock: bool = False,
    visitors: bool = False,
    changes: bool = True,
) -> ProjectAccess:
    """Check that the session's user may use ``permission`` in the project (and on ``site_id``).

    Non-members get 404, as if the project did not exist. ``lock`` takes the project row
    ``FOR UPDATE`` for the rest of the transaction, serializing writes that depend on it.
    With ``visitors``, a demo account also gets in to a demo project it is not a member of, as
    a visitor (`visitor_access`). ``changes``: the caller may change something, so an admin's acts
    ask for the second step.
    """
    query = (
        select(Project, Membership)
        .join(Membership, Membership.project_id == Project.id)
        .where(
            Project.id == project_id,
            Membership.user_id == auth.user.id,
            Membership.state == MembershipState.ACTIVE,
        )
    )
    if lock:
        query = query.with_for_update(of=Project)
    row = (await db.execute(query)).one_or_none()
    if row is None:
        if visitors and (access := await visitor_access(db, auth.user, project_id)) is not None:
            access.demand(permission)
            return access
        raise ProblemError(404, "not-found", "No such project.")
    project, membership = row
    access = ProjectAccess(
        project,
        membership,
        member_permissions(membership),
        second_step_first=changes
        and membership.role == Role.ADMIN
        and not assurance.acts_as_admin(auth.user, auth.session),
    )
    access.demand(permission)
    if site_id is not None:
        access.check_site(site_id)
    return access


async def visitor_access(
    db: AsyncSession, user: User, project_id: uuid.UUID
) -> ProjectAccess | None:
    """A demo account's visit to a demo project (open, and active, read-only or archived), or
    None. The caller has checked that the user is not an active member."""
    if user.tier is not AccountTier.DEMO:
        return None
    project = await db.scalar(
        select(Project).where(
            Project.id == project_id,
            Project.demo.is_(True),
            Project.open.is_(True),
            Project.status.in_(VISITOR_STATUSES),
        )
    )
    if project is None:
        return None
    return ProjectAccess(project, visitor_membership(project, user), VISITOR_PERMISSIONS)


def visitor_membership(project: Project, user: User) -> Membership:
    """The stand-in membership of a visitor: transient, never added to a session."""
    return Membership(
        project_id=project.id,
        user_id=user.id,
        role=VISITOR,
        state=MembershipState.ACTIVE,
        can_upload=False,
        can_run_processors=False,
        site_id=None,
    )


def allowed(permission: Permission, *, lock: bool = False, visitors: bool = False) -> Any:
    """``require`` as a route dependency on the ``project_id`` path parameter:
    ``access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT)]``. ``visitors`` lets
    demo accounts visiting a demo project in too (read routes only)."""
    if visitors and permission not in VISITOR_PERMISSIONS:
        raise ValueError(f"visitors never get {permission.value}")

    async def dependency(
        project_id: uuid.UUID, auth: CurrentAuth, db: Session, request: Request
    ) -> ProjectAccess:
        return await require(
            db,
            auth,
            permission,
            project_id,
            lock=lock,
            visitors=visitors,
            changes=request.method != "GET",
        )

    return Depends(dependency)
