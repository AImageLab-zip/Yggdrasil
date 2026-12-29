"""Project, site and project-audit routes.

On-prem, a superadmin creates a project shell for its first admin (the request flow is
``ygg_api.instance.requests``). An account a superadmin allowed to (``may_create_projects``)
creates its own, up to its limit (``POST /v1/projects``).
That admin is the project's creator, the signer of its genesis record and of its first key epoch.
Memberships and keys are in ``members`` and ``epochs``.
"""

import unicodedata
import uuid
from datetime import datetime
from typing import Annotated, Any, Self

from fastapi import APIRouter, Query, Response
from pydantic import AfterValidator, Field, StringConstraints, model_validator
from sqlalchemy import exists, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs
from ygg_api.auth import assurance, ratelimit
from ygg_api.auth.models import AccountTier, User
from ygg_api.auth.sessions import AppSettings, CurrentAuth, Superadmin
from ygg_api.auth.users import Email, get_or_create_user, projects_created
from ygg_api.covers.models import Cover, CoverStatus
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.projects import epochs, policy, server
from ygg_api.projects.authz import (
    VISITOR,
    VISITOR_STATUSES,
    Flag,
    Permission,
    ProjectAccess,
    Role,
    allowed,
    flags_of,
    permissions_of,
    visitor_membership,
)
from ygg_api.projects.models import (
    Encryption,
    JoinRequest,
    Membership,
    MembershipState,
    Project,
    ProjectStatus,
    Site,
)
from ygg_api.projects.notify import send_invitation_email
from ygg_api.schema import ApiModel, EncryptedText
from ygg_api.settings import Settings

GIB = 2**30

Slug = Annotated[str, Field(pattern=r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")]
Title = Annotated[str, Field(min_length=1, max_length=200)]
Summary = Annotated[str, Field(max_length=2000)]
Brief = Annotated[str, StringConstraints(strip_whitespace=True, max_length=20_000)]
SiteName = Annotated[str, Field(min_length=1, max_length=200)]


class Quotas(ApiModel):
    storage_bytes: Annotated[int, Field(ge=0)] = 100 * GIB
    members: Annotated[int, Field(ge=1)] = 50
    processors: Annotated[int, Field(ge=0)] = 5

    @classmethod
    def of(cls, project: Project) -> Quotas:
        return cls(
            storage_bytes=project.quota_storage_bytes,
            members=project.quota_members,
            processors=project.quota_processors,
        )


class MemberFlags(ApiModel):
    can_upload: bool = False
    can_run_processors: bool = False


class MyMembership(ApiModel):
    """The caller's place in the project."""

    role: str
    site_id: uuid.UUID | None
    flags: MemberFlags
    permissions: list[Permission]
    """What the role and flags allow, before the project's status gates them."""

    @classmethod
    def of(cls, membership: Membership) -> MyMembership:
        flags = flags_of(membership)
        return cls(
            role=membership.role,
            site_id=membership.site_id,
            flags=MemberFlags(**{flag.value: flag in flags for flag in Flag}),
            permissions=sorted(permissions_of(membership.role, flags)),
        )


class StatusChange(ApiModel):
    since: datetime
    note: str | None


OPERATOR_STATUSES = frozenset(
    {ProjectStatus.SUSPENDED, ProjectStatus.READ_ONLY, ProjectStatus.ARCHIVED}
)


async def _status_changes(
    db: AsyncSession, projects: list[Project]
) -> dict[uuid.UUID, StatusChange]:
    """The latest move of each of ``projects`` that is suspended, read-only or archived to its
    status, read from its chain: the operator's date and note, which its members are shown."""
    wanted = {
        p.id: audit.status_action(p.status.value) for p in projects if p.status in OPERATOR_STATUSES
    }
    if not wanted:
        return {}
    rows = await db.execute(
        select(
            audit.AuditEvent.project_id,
            audit.AuditEvent.action,
            audit.AuditEvent.occurred_at,
            audit.AuditEvent.note,
        )
        .where(
            audit.AuditEvent.project_id.in_(list(wanted)),
            audit.AuditEvent.action.in_(set(wanted.values())),
        )
        .order_by(audit.AuditEvent.project_id, audit.AuditEvent.action, audit.AuditEvent.seq.desc())
        .distinct(audit.AuditEvent.project_id, audit.AuditEvent.action)
    )
    found: dict[uuid.UUID, StatusChange] = {}
    for project_id, action, occurred_at, note in rows:
        if project_id is not None and wanted.get(project_id) == action and project_id not in found:
            found[project_id] = StatusChange(since=occurred_at, note=note)
    return found


class ProjectOut(ApiModel):
    id: uuid.UUID
    slug: str
    title: str
    summary: str
    status: ProjectStatus
    quotas: Quotas
    manifest_version: int | None
    pipeline_version: int | None = None
    """The latest pipeline version (YGG1 1.14); null while the project's processors, if any,
    are still its manifest's entries."""
    epoch: int
    """The current key epoch; 0 until the project is keyed."""
    encryption: Encryption
    """What was chosen when the project was created. The verified log says what it is (`open`)."""
    open: bool
    """Open, not end-to-end encrypted: the server holds the project key (spec §8). Clients take
    it from the log they verify, not from here, before wrapping any key to the server."""
    server_admin: bool
    """Whether the server is an admin of the project's log (specs/ygg1 1.16), so that nobody
    waits for a person: false in an end-to-end encrypted project, and in an open one until an
    admin's app opens it once. That app checks its verified log, not this."""
    demo: bool
    """A demo project (spec §9): every demo account may view it without being a member."""
    public_tasks: list[str]
    """The manifest task IDs whose annotations a demo project shows its visitors (spec §9)."""
    anonymize: bool
    """Whether annotators have the Anonymize mode (spec §7), to cover parts of the pictures."""
    check_first: bool
    """Whether a picture must be checked in that mode before it is annotated."""
    covered: bool | None = None
    """Whether some picture has a covered part: with the mode off and none, clients need not ask
    for boxes before they show a picture. Null where it was not looked up (`GET …/projects/{id}`
    does): ask."""
    banner_asset_id: uuid.UUID | None
    """The project's banner image (spec §4): an encrypted asset of role `banner`, the project's;
    null for none, when clients draw a generated one."""
    protocol: EncryptedText | None
    notes: EncryptedText | None
    created_at: datetime
    updated_at: datetime
    membership: MyMembership | None
    """Absent for a superadmin who is not a member. A demo account visiting a demo project has
    the role `visitor`, which reads only."""
    brief: str | None = None
    """For the project's admins: plaintext history of what was asked for (a request's own
    project fields, or what a superadmin wrote creating it), to start the setup from; null when
    there is none, and for everyone else."""
    join_requested_at: datetime | None = None
    """For a visitor: when it asked to join, if it did and no admin has answered yet."""
    status_change: StatusChange | None = None
    """For a member of a suspended, read-only or archived project: when the operator set that
    status, and their note, if any (from the latest status event of the project's chain)."""

    @classmethod
    def of(
        cls,
        project: Project,
        membership: Membership | None,
        join_requested_at: datetime | None = None,
    ) -> ProjectOut:
        visiting = membership is not None and membership.role == VISITOR
        return cls(
            id=project.id,
            slug=project.slug,
            title=project.title,
            summary=project.summary,
            status=project.status,
            quotas=Quotas.of(project),
            manifest_version=project.manifest_version,
            pipeline_version=project.pipeline_version,
            epoch=project.epoch,
            encryption=project.encryption,
            open=project.open,
            server_admin=project.server_admin_at is not None,
            demo=project.demo,
            public_tasks=list(project.public_tasks),
            anonymize=project.anonymize,
            check_first=project.check_first,
            banner_asset_id=project.banner_asset_id,
            protocol=_text(project.protocol),
            # Internal notes are members' only.
            notes=None if visiting else _text(project.notes),
            created_at=project.created_at,
            updated_at=project.updated_at,
            membership=MyMembership.of(membership) if membership else None,
            brief=(
                project.brief if membership is not None and membership.role == Role.ADMIN else None
            ),
            join_requested_at=join_requested_at,
        )


def _text(stored: dict[str, Any] | None) -> EncryptedText | None:
    return EncryptedText.model_validate(stored) if stored is not None else None


def _store(text: EncryptedText | None, project: Project) -> dict[str, Any] | None:
    """Ciphertext to store; it must use the current epoch."""
    if text is None:
        return None
    epochs.check_current(project, text.epoch)
    return text.model_dump(mode="json")


# --- Superadmin: create a shell ---------------------------------------------------------------


class CreateProject(ApiModel):
    slug: Slug
    """Unique URL name: lowercase letters, digits and inner hyphens."""
    title: Title
    summary: Summary = ""
    admin_email: Email
    """The first admin. Created as an account if needed."""
    encryption: Encryption
    """Who holds the project's key, for good (spec §8). `server`: this server, which sets the
    project up at once (409 `open-projects-off` when it holds no key for such projects). `e2e`:
    only the members' devices; the first admin's app makes the key."""
    quotas: Quotas = Field(default_factory=Quotas)
    brief: Brief | None = None
    """What was asked for, as plain text, which the project's admins read to start the setup
    (a request's approval copies the request's own project fields here). Never sent anywhere."""


admin_router = APIRouter(prefix="/admin/projects", tags=["admin"])

SELF_CREATED = "self"
"""In the note of a `project.create` event, before the encryption chosen: its first admin created
the project on their own."""


async def create_shell(
    db: AsyncSession,
    settings: Settings,
    body: CreateProject,
    *,
    actor_id: uuid.UUID | None,
    request_locale: str | None = None,
    from_request: bool = False,
    self_created: bool = False,
) -> Project:
    """Create a project with `adminEmail` as its first admin: a server-encrypted one is set up and
    active at once (``server.found``), an end-to-end encrypted one is a shell until the first
    admin's app makes its key. Queues their email (the
    first admin's text: set the project up; ``from_request``: their request was approved, in the
    request form's language ``request_locale``); the caller commits. ``actor_id`` is the
    superadmin, or None for an operator's command. ``self_created``: the first admin creates it
    on their own (``actor_id`` is theirs): no email, and the audit event's note says `self`."""
    admin = await get_or_create_user(db, body.admin_email)
    project = Project(
        id=uuid.uuid7(),
        slug=body.slug,
        title=body.title,
        summary=body.summary,
        quota_storage_bytes=body.quotas.storage_bytes,
        quota_members=body.quotas.members,
        quota_processors=body.quotas.processors,
        encryption=body.encryption,
        creator_id=admin.id,
        self_created=self_created,
        brief=body.brief or None,
    )
    db.add(project)
    try:
        await db.flush()
    except IntegrityError:
        raise ProblemError(409, "slug-taken", "Another project uses this slug.") from None
    membership = Membership(
        project_id=project.id, user_id=admin.id, role=Role.ADMIN, state=MembershipState.ACTIVE
    )
    db.add(membership)
    if not self_created:
        await jobs.defer(
            db,
            send_invitation_email,
            to=admin.email,
            project_title=project.title,
            role=Role.ADMIN.value,
            project_id=str(project.id),
            user_id=str(admin.id),
            locale=request_locale,
            first_admin="request" if from_request else "created",
        )
    await audit.append(
        db,
        audit.AuditAction.PROJECT_CREATE,
        actor_id=actor_id,
        object_id=project.id,
        project_id=project.id,
        instance=True,
        note=f"{SELF_CREATED}, {body.encryption}" if self_created else body.encryption.value,
    )
    if body.encryption is Encryption.SERVER:
        await server.found(db, settings, project, membership, admin)
    return project


@admin_router.post("", status_code=201)
async def create_project(
    body: CreateProject, auth: Superadmin, settings: AppSettings, db: Session
) -> ProjectOut:
    """Create a project with the encryption the superadmin chose, make `adminEmail` its first
    admin and email them."""
    project = await create_shell(db, settings, body, actor_id=auth.user.id)
    await db.commit()
    await db.refresh(project)
    return ProjectOut.of(project, None)


# --- Members: projects ------------------------------------------------------------------------

router = APIRouter(prefix="/projects", tags=["projects"])


# --- An account creates its own project -------------------------------------------------------

SLUG_MAX = 63
PROJECTS_PER_DAY = 20
"""Projects one account may create on its own per day, whatever its limit (a runaway client)."""
DAY = 86_400

_BIDI = dict.fromkeys(map(ord, "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069"))


def _without_bidi(value: str) -> str:
    stripped = value.translate(_BIDI).strip()
    if not stripped:
        raise ValueError("The text is empty without its direction controls.")
    return stripped


OwnTitle = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=200),
    AfterValidator(_without_bidi),
]
OwnSummary = Annotated[str, StringConstraints(strip_whitespace=True, max_length=2000)]


def slugify(title: str) -> str:
    """A slug from a title, as the console suggests one (``slugify`` in
    ``apps/web/src/admin/data.ts``): lowercase ASCII letters and digits joined by single hyphens,
    accents dropped; empty when nothing of the title is left."""
    plain = "".join(
        c for c in unicodedata.normalize("NFKD", title) if not unicodedata.combining(c)
    ).lower()
    joined = "".join(c if ("a" <= c <= "z" or "0" <= c <= "9") else "-" for c in plain)
    while "--" in joined:
        joined = joined.replace("--", "-")
    return joined[:SLUG_MAX].strip("-")


async def free_slug(db: AsyncSession, title: str) -> str:
    """The title's slug, or, when another project has it, the first free ``<slug>-2``, ``-3``…
    (``project`` for a title with no letter or digit in a-z, 0-9)."""
    base = slugify(title) or "project"
    taken = set(
        await db.scalars(
            select(Project.slug).where(
                Project.slug.startswith(base[: SLUG_MAX - 4], autoescape=True)
            )
        )
    )
    if base not in taken:
        return base
    for n in range(2, 10_000):
        suffix = f"-{n}"
        candidate = base[: SLUG_MAX - len(suffix)].rstrip("-") + suffix
        if candidate not in taken:
            return candidate
    return f"{base[: SLUG_MAX - 33]}-{uuid.uuid4().hex}"  # pragma: no cover


class OwnProject(ApiModel):
    title: OwnTitle
    summary: OwnSummary = ""
    """Public summary, which members see; it can be written later in the setup."""
    encryption: Encryption = Encryption.SERVER
    """Always `server` but for a superadmin, who may choose (403 `encryption-choice`)."""


@router.post("", status_code=201)
async def create_own_project(
    body: OwnProject, auth: CurrentAuth, db: Session, settings: AppSettings
) -> ProjectOut:
    """Create a server-encrypted project with the caller as its first admin, for an account a
    superadmin allowed to (403 `not-allowed-to-create`), while it has fewer than its limit of
    such projects (409 `project-limit-reached`; superadmins have none). The slug comes from the
    title (a number is added when another project has it) and the quotas are the installation's
    defaults; the instance chain records `project.create` with a note that begins with `self`."""
    assurance.require_passed(auth.user, auth.session)
    user = await db.scalar(select(User).where(User.id == auth.user.id).with_for_update())
    if user is None:  # pragma: no cover - the session's account exists
        raise ProblemError(401, "unauthenticated", "Sign in again.")
    superadmin = user.is_superadmin
    if not superadmin and (not user.may_create_projects or user.tier is AccountTier.DEMO):
        raise ProblemError(
            403,
            "not-allowed-to-create",
            "This account may not create projects; request one, or ask a superadmin.",
        )
    if body.encryption is not Encryption.SERVER and not superadmin:
        raise ProblemError(
            403,
            "encryption-choice",
            "Projects people create themselves are server-encrypted; ask a superadmin for an "
            "end-to-end encrypted one.",
        )
    await ratelimit.hit(
        db, settings, "own-project", str(user.id), PROJECTS_PER_DAY, window_seconds=DAY
    )
    if not superadmin and await projects_created(db, user.id) >= user.project_limit:
        await db.commit()  # The attempt counts.
        raise ProblemError(
            409,
            "project-limit-reached",
            f"This account may create {user.project_limit} projects and has created them all; "
            "ask a superadmin for more.",
        )
    project = await create_shell(
        db,
        settings,
        CreateProject(
            slug=await free_slug(db, body.title),
            title=body.title,
            summary=body.summary,
            admin_email=user.email,
            encryption=body.encryption,
        ),
        actor_id=user.id,
        self_created=True,
    )
    await db.commit()
    await db.refresh(project)
    membership = await db.get(Membership, (project.id, user.id))
    return ProjectOut.of(project, membership)


@router.get("")
async def list_projects(
    auth: CurrentAuth,
    db: Session,
    after: Annotated[uuid.UUID | None, Query(description="Return projects after this ID.")] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> list[ProjectOut]:
    """Projects the caller is an active member of, by ID; for a demo account, also the demo
    projects it may visit (spec §9), with the role `visitor`."""
    query = (
        select(Project, Membership)
        .join(Membership, Membership.project_id == Project.id)
        .where(Membership.user_id == auth.user.id, Membership.state == MembershipState.ACTIVE)
        .order_by(Project.id)
        .limit(limit)
    )
    if after is not None:
        query = query.where(Project.id > after)
    found = [(project, membership) for project, membership in await db.execute(query)]
    if auth.user.tier is AccountTier.DEMO:
        found += await _visits(db, auth.user, after, limit)
        found = sorted(found, key=lambda pair: pair[0].id)[:limit]
    requested = await _join_requests(db, auth.user, [p.id for p, m in found if m.role == VISITOR])
    changes = await _status_changes(db, [p for p, m in found if m.role != VISITOR])
    return [
        ProjectOut.of(p, m, requested.get(p.id)).model_copy(
            update={"status_change": changes.get(p.id)}
        )
        for p, m in found
    ]


async def _visits(
    db: AsyncSession, user: User, after: uuid.UUID | None, limit: int
) -> list[tuple[Project, Membership]]:
    """The demo projects a demo account may visit and is not an active member of."""
    member = select(Membership.project_id).where(
        Membership.user_id == user.id, Membership.state == MembershipState.ACTIVE
    )
    query = (
        select(Project)
        .where(
            Project.demo.is_(True),
            Project.open.is_(True),
            Project.status.in_(VISITOR_STATUSES),
            Project.id.not_in(member),
        )
        .order_by(Project.id)
        .limit(limit)
    )
    if after is not None:
        query = query.where(Project.id > after)
    return [(project, visitor_membership(project, user)) for project in await db.scalars(query)]


async def _join_requests(
    db: AsyncSession, user: User, project_ids: list[uuid.UUID]
) -> dict[uuid.UUID, datetime]:
    if not project_ids:
        return {}
    rows = await db.execute(
        select(JoinRequest.project_id, JoinRequest.created_at).where(
            JoinRequest.user_id == user.id, JoinRequest.project_id.in_(project_ids)
        )
    )
    return {project_id: created_at for project_id, created_at in rows}


@router.get("/{project_id}")
async def get_project(
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ, visitors=True)],
    auth: CurrentAuth,
    db: Session,
) -> ProjectOut:
    requested = await _join_requests(db, auth.user, [access.project.id]) if access.visitor else {}
    out = ProjectOut.of(access.project, access.membership, requested.get(access.project.id))
    if access.visitor:
        # A project with covered parts is no demo (`demo.set_demo`).
        return out.model_copy(update={"covered": False})
    changes = await _status_changes(db, [access.project])
    covered = await db.scalar(
        select(
            exists().where(
                Cover.project_id == access.project.id,
                Cover.status == CoverStatus.SUBMITTED,
                Cover.deleted_at.is_(None),
            )
        )
    )
    return out.model_copy(
        update={"status_change": changes.get(access.project.id), "covered": bool(covered)}
    )


class UpdateProject(ApiModel):
    """Members present are changed; `protocol` or `notes` set to null are removed."""

    title: Title | None = None
    summary: Summary | None = None
    protocol: EncryptedText | None = None
    notes: EncryptedText | None = None
    anonymize: bool | None = None
    """Turns the Anonymize mode on or off (spec §7). Boxes drawn stay, and exports apply them."""
    check_first: bool | None = None
    """With the mode on: readers get a picture only once somebody checked it."""

    @model_validator(mode="after")
    def _plain_fields_not_null(self) -> Self:
        for name in ("title", "summary", "anonymize", "check_first"):
            if name in self.model_fields_set and getattr(self, name) is None:
                raise ValueError(f"{name} cannot be null")
        return self


def _set_anonymize(project: Project, body: UpdateProject) -> None:
    anonymize = project.anonymize if body.anonymize is None else body.anonymize
    if anonymize and not project.anonymize and project.demo:
        raise ProblemError(
            409,
            "project-demo",
            "Visitors of a demo project get the pictures as they are: covering them would hide "
            "nothing.",
        )
    if body.check_first and not anonymize:
        raise ProblemError(
            422, "anonymize-off", "Pictures can be checked first only with the Anonymize mode on."
        )
    # Turning the mode off ends "checked first": nobody could check a picture any more.
    first = project.check_first if body.check_first is None else body.check_first
    project.anonymize, project.check_first = anonymize, first and anonymize


@router.patch("/{project_id}")
async def update_project(
    body: UpdateProject,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> ProjectOut:
    """Change the public fields and the encrypted protocol text and notes."""
    project = access.project
    changed = body.model_fields_set
    if "title" in changed and body.title is not None:
        project.title = body.title
    if "summary" in changed and body.summary is not None:
        project.summary = body.summary
    if "anonymize" in changed or "check_first" in changed:
        _set_anonymize(project, body)
    if "protocol" in changed:
        project.protocol = _store(body.protocol, project)
    if "notes" in changed:
        project.notes = _store(body.notes, project)
    await audit.append(
        db,
        audit.AuditAction.PROJECT_UPDATE,
        actor_id=auth.user.id,
        object_id=project.id,
        project_id=project.id,
    )
    await db.commit()
    await db.refresh(project)
    return ProjectOut.of(project, access.membership)


class Declarations(ApiModel):
    """What an app from before 28 December 2026 declares for its project (``declare``)."""

    anonymization: bool | None = None
    """Ignored: apps from before 24 December 2026 send it (spec §7)."""
    unrecoverable_data: bool = False
    """The data cannot be recovered by anyone if every admin loses access (spec §8): required in
    an end-to-end encrypted project (422 `declaration-required`), not true in another."""


@router.post("/{project_id}/declarations", status_code=204, deprecated=True)
async def declare(
    body: Declarations,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT)],
    auth: CurrentAuth,
    db: Session,
) -> Response:
    """Record the admin's declaration as a `project.declare` audit event. The app no longer calls
    this: a page open since before 28 December 2026 waits for it before it makes the project's
    key. Events from before 24 December 2026 also stated that only anonymized data is
    distributed."""
    if policy.declares_loss(access.project) and not body.unrecoverable_data:
        raise ProblemError(
            422,
            "declaration-required",
            "Declare that the data of an end-to-end encrypted project is lost if every admin "
            "loses access.",
        )
    await audit.append(
        db,
        audit.AuditAction.PROJECT_DECLARE,
        actor_id=auth.user.id,
        object_id=access.project.id,
        project_id=access.project.id,
    )
    await db.commit()
    return Response(status_code=204)


@router.get("/{project_id}/audit")
async def list_project_events(
    access: Annotated[ProjectAccess, allowed(Permission.AUDIT_READ)],
    db: Session,
    order: audit.Order = "asc",
    after: audit.AfterSeq = 0,
    before: audit.BeforeSeq = None,
    action: Annotated[
        list[audit.AuditAction] | None, Query(max_length=20, description="Only these actions.")
    ] = None,
    limit: audit.Limit = 100,
) -> list[audit.AuditEventOut]:
    """The project's audit chain, oldest first (or newest first with `order=desc`): who did what
    and when, for the project's admins only."""
    return await audit.list_chain(
        db,
        access.project.id,
        after,
        limit,
        access.site_scope,
        order=order,
        before=before,
        actions=[a.value for a in action or ()],
    )


# --- Sites ------------------------------------------------------------------------------------


class SiteIn(ApiModel):
    name: SiteName
    contact: EncryptedText | None = None


class SiteUpdate(ApiModel):
    """Members present are changed; `contact` set to null is removed."""

    name: SiteName | None = None
    contact: EncryptedText | None = None


class SiteOut(SiteIn):
    id: uuid.UUID
    created_at: datetime
    updated_at: datetime

    @classmethod
    def of(cls, site: Site) -> SiteOut:
        return cls(
            id=site.id,
            name=site.name,
            contact=_text(site.contact),
            created_at=site.created_at,
            updated_at=site.updated_at,
        )


async def _site(db: Session, project: Project, site_id: uuid.UUID) -> Site:
    site = await db.get(Site, site_id)
    if site is None or site.project_id != project.id:
        raise ProblemError(404, "not-found", "No such site.")
    return site


async def _flush_site(db: Session) -> None:
    try:
        await db.flush()
    except IntegrityError:
        raise ProblemError(409, "site-name-taken", "Another site has this name.") from None


@router.get("/{project_id}/sites")
async def list_sites(
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ, visitors=True)],
    db: Session,
) -> list[SiteOut]:
    """The project's sites; a visitor of a demo project gets their names only, without the
    contact details (spec §9)."""
    sites = await db.scalars(
        select(Site).where(Site.project_id == access.project.id).order_by(Site.id)
    )
    shown = [SiteOut.of(site) for site in sites]
    if access.visitor:
        return [site.model_copy(update={"contact": None}) for site in shown]
    return shown


@router.post("/{project_id}/sites", status_code=201)
async def create_site(
    body: SiteIn,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> SiteOut:
    project = access.project
    site = Site(
        id=uuid.uuid7(),
        project_id=project.id,
        name=body.name,
        contact=_store(body.contact, project),
    )
    db.add(site)
    await _flush_site(db)
    await audit.append(
        db,
        audit.AuditAction.SITE_CREATE,
        actor_id=auth.user.id,
        object_id=site.id,
        project_id=project.id,
    )
    await db.commit()
    await db.refresh(site)
    return SiteOut.of(site)


@router.patch("/{project_id}/sites/{site_id}")
async def update_site(
    site_id: uuid.UUID,
    body: SiteUpdate,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> SiteOut:
    project = access.project
    site = await _site(db, project, site_id)
    if body.name is not None:
        site.name = body.name
    if "contact" in body.model_fields_set:
        site.contact = _store(body.contact, project)
    await _flush_site(db)
    await audit.append(
        db,
        audit.AuditAction.SITE_UPDATE,
        actor_id=auth.user.id,
        object_id=site.id,
        project_id=project.id,
    )
    await db.commit()
    await db.refresh(site)
    return SiteOut.of(site)


@router.delete("/{project_id}/sites/{site_id}", status_code=204)
async def delete_site(
    site_id: uuid.UUID,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> Response:
    """Delete a site that no member or data refers to."""
    project = access.project
    site = await _site(db, project, site_id)
    await db.delete(site)
    try:
        await db.flush()
    except IntegrityError:
        raise ProblemError(
            409, "site-in-use", "Members or data still refer to this site."
        ) from None
    await audit.append(
        db,
        audit.AuditAction.SITE_DELETE,
        actor_id=auth.user.id,
        object_id=site_id,
        project_id=project.id,
    )
    await db.commit()
    return Response(status_code=204)
