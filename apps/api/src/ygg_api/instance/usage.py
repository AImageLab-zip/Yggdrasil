"""Usage metadata of every project for the superadmin console (spec §13).

The projects table (`GET /v1/admin/projects`) and a project's detail (`GET …/{id}`) are built
from plaintext columns only: sizes, counts, statuses and times. Superadmins see them for every
project without being members; the routes never return encrypted fields.
"""

import uuid
from collections.abc import Collection, Sequence
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query
from sqlalchemy import (
    Date,
    ScalarSelect,
    Select,
    Subquery,
    and_,
    case,
    cast,
    exists,
    func,
    or_,
    select,
)
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.annotations import tasks as manifest_tasks
from ygg_api.annotations.models import Annotation
from ygg_api.annotations.progress import Progress, progress
from ygg_api.audit import AuditAction, AuditEvent
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.models import User
from ygg_api.auth.sessions import Superadmin
from ygg_api.data.models import Asset, AssetRole, Patient, Series, Study
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.exports.models import Destination, Export, ExportChunk, ExportPart
from ygg_api.processors.models import (
    Deployment,
    Job,
    JobStatus,
    Processor,
    ProcessorAccess,
    ProcessorKind,
    ProcessorStatus,
)
from ygg_api.projects import log, policy
from ygg_api.projects.authz import Role
from ygg_api.projects.models import (
    Encryption,
    KeyWrap,
    Membership,
    MembershipState,
    Project,
    ProjectStatus,
    Site,
)
from ygg_api.projects.routes import MemberFlags, Quotas
from ygg_api.projects.status import ever_active, restore_status
from ygg_api.schema import ApiModel

router = APIRouter(prefix="/admin/projects", tags=["admin"])

PENDING_MEMBERS = (MembershipState.INVITED, MembershipState.AWAITING_KEY)
RECENT_JOBS = 50
ACTIVE_WINDOWS = (7, 30)
"""Days over which a project's active users are counted."""


def _now() -> datetime:
    return datetime.now(UTC)


# --- Projects table ---------------------------------------------------------------------------


class ProjectUsage(ApiModel):
    storage_bytes: int
    """Ciphertext bytes of the live assets, pending ones included, plus the bytes of live
    export archives on the host (complete parts and reserved chunks): what the storage quota
    counts."""
    patients: int
    studies: int
    series: int
    annotations: int
    """Live annotations, of every status."""
    members: int
    """Active memberships."""
    pending_members: int
    """Invited, or waiting for a key."""
    processors: int
    """Active processors."""
    last_activity_at: datetime | None
    """The time of the project's latest audit event."""


class RecoveryState(ApiModel):
    mode: Literal["re-share"]
    """How members who lose their keys get access back (spec §8): at launch every project is
    "re-share only" (an admin re-wraps the project key to the member's new identity)."""
    admins_with_key: int
    """Active admins holding a wrap of the current epoch. At 0, nobody can re-share and the
    data cannot be recovered."""


class AdminProject(ApiModel):
    """A project as the superadmin console shows it: plaintext fields and usage only."""

    id: uuid.UUID
    slug: str
    title: str
    summary: str
    status: ProjectStatus
    resume_status: ProjectStatus | None
    """While suspended, the status that resuming restores."""
    was_active: bool
    """Whether the project was ever active (its chain records it): an archived project goes back
    to read-only only then."""
    restore_status: ProjectStatus | None
    """For an archive of a project that was never active, the status restoring it gives back
    (`shell` or `keyed`)."""
    quotas: Quotas
    manifest_version: int | None
    epoch: int
    encryption: Encryption
    """What was chosen when the project was created."""
    open: bool
    """Open, not end-to-end encrypted (spec §8)."""
    server_admin: bool
    """Whether the server is an admin of an open project's log (specs/ygg1 1.16); until then its
    members still wait for an admin in some cases, and a superadmin cannot appoint one."""
    demo: bool
    """A demo project, which every demo account may view (spec §9)."""
    creator_id: uuid.UUID
    created_at: datetime
    updated_at: datetime
    usage: ProjectUsage
    recovery: RecoveryState


class AdminProjectPage(ApiModel):
    """One page of the projects table."""

    items: list[AdminProject]
    total: int
    """Projects matching the filters, on every page."""


SortKey = Literal[
    "title",
    "slug",
    "created",
    "status",
    "storage",
    "patients",
    "studies",
    "series",
    "annotations",
    "members",
    "lastActivity",
    "recovery",
]

STATUS_ORDER = list(ProjectStatus)
"""The table sorts statuses in their lifecycle order (shell first), not alphabetically."""


# Each usage figure is one aggregate over its table, grouped by project. `ids` limits it to some
# projects (the page shown); without it, it covers every project (to sort the table by it).
Scope = Collection[uuid.UUID] | None


def _grouped(column: Any, value: Any, scope: Scope, *where: Any) -> Subquery:
    query = select(column.label("project_id"), value.label("value")).where(*where)
    if scope is not None:
        query = query.where(column.in_(scope))
    return query.group_by(column).subquery()


def _count(model: Any, scope: Scope, *where: Any) -> Subquery:
    return _grouped(model.project_id, func.count(), scope, *where)


def _storage_parts(scope: Scope) -> list[Subquery]:
    """Live assets' bytes, plus live host export archives' complete parts and reserved chunks
    (``exports.quota``): what the storage quota counts."""
    live = (
        Export.destination == Destination.HOST,
        Export.purged_at.is_(None),
    )
    parts = (
        select(Export.project_id.label("project_id"), func.sum(ExportPart.size).label("value"))
        .join(Export, Export.id == ExportPart.export_id)
        .where(*live, ExportPart.completed_at.is_not(None))
    )
    chunks = (
        select(Export.project_id.label("project_id"), func.sum(ExportChunk.size).label("value"))
        .join(Export, Export.id == ExportChunk.export_id)
        .where(*live)
    )
    if scope is not None:
        parts = parts.where(Export.project_id.in_(scope))
        chunks = chunks.where(Export.project_id.in_(scope))
    return [
        _grouped(Asset.project_id, func.sum(Asset.size), scope, Asset.deleted_at.is_(None)),
        parts.group_by(Export.project_id).subquery(),
        chunks.group_by(Export.project_id).subquery(),
    ]


async def storage_used(db: AsyncSession) -> int:
    """Every project's storage use together (what the storage quotas count)."""
    total = 0
    for part in _storage_parts(None):
        total += int(await db.scalar(select(func.coalesce(func.sum(part.c.value), 0))) or 0)
    return total


def _admins_with_key(scope: Scope) -> Subquery:
    query = (
        select(Membership.project_id.label("project_id"), func.count().label("value"))
        .join(Project, Project.id == Membership.project_id)
        .join(
            KeyWrap,
            and_(
                KeyWrap.project_id == Membership.project_id,
                KeyWrap.recipient_id == Membership.user_id,
                KeyWrap.epoch == Project.epoch,
            ),
        )
        .where(Membership.role == Role.ADMIN, Membership.state == MembershipState.ACTIVE)
    )
    if scope is not None:
        query = query.where(Membership.project_id.in_(scope))
    return query.group_by(Membership.project_id).subquery()


def _last_activity() -> ScalarSelect[datetime]:
    """The project's latest audit event: one index probe per project (`(project_id, seq)`),
    cheaper than an aggregate over a long chain."""
    return (
        select(AuditEvent.occurred_at)
        .where(AuditEvent.project_id == Project.id)
        .order_by(AuditEvent.seq.desc())
        .limit(1)
        .correlate(Project)
        .scalar_subquery()
    )


def _metrics(scope: Scope) -> dict[str, list[Subquery]]:
    """The aggregates behind each figure, by name (several are summed: storage)."""
    return {
        "storage": _storage_parts(scope),
        "patients": [_count(Patient, scope, Patient.deleted_at.is_(None))],
        "studies": [_count(Study, scope, Study.deleted_at.is_(None))],
        "series": [_count(Series, scope, Series.deleted_at.is_(None))],
        "annotations": [_count(Annotation, scope, Annotation.deleted_at.is_(None))],
        "members": [_count(Membership, scope, Membership.state == MembershipState.ACTIVE)],
        "pending": [_count(Membership, scope, Membership.state.in_(PENDING_MEMBERS))],
        "processors": [
            _count(
                Processor,
                scope,
                Processor.status == ProcessorStatus.ACTIVE,
                Processor.kind == ProcessorKind.PROCESSOR,
            )
        ],
        "recovery": [_admins_with_key(scope)],
    }


def _joined(query: Select[Any], parts: list[Subquery]) -> tuple[Select[Any], Any]:
    """``query`` left-joined to ``parts``, and the sum of their values (0 where none)."""
    total: Any = None
    for part in parts:
        query = query.outerjoin(part, part.c.project_id == Project.id)
        value = func.coalesce(part.c.value, 0)
        total = value if total is None else total + value
    return query, total


FIGURES = (
    "storage",
    "patients",
    "studies",
    "series",
    "annotations",
    "members",
    "pending",
    "processors",
)


def _project_out(
    project: Project, figures: dict[str, Any], last: datetime | None, was_active: bool
) -> AdminProject:
    return AdminProject(
        id=project.id,
        slug=project.slug,
        title=project.title,
        summary=project.summary,
        status=project.status,
        resume_status=project.resume_status,
        was_active=was_active,
        restore_status=(
            restore_status(project)
            if project.status is ProjectStatus.ARCHIVED and not was_active
            else None
        ),
        quotas=Quotas.of(project),
        manifest_version=project.manifest_version,
        epoch=project.epoch,
        encryption=project.encryption,
        open=project.open,
        server_admin=project.server_admin_at is not None,
        demo=project.demo,
        creator_id=project.creator_id,
        created_at=project.created_at,
        updated_at=project.updated_at,
        usage=ProjectUsage(
            storage_bytes=int(figures["storage"]),
            patients=figures["patients"],
            studies=figures["studies"],
            series=figures["series"],
            annotations=figures["annotations"],
            members=figures["members"],
            pending_members=figures["pending"],
            processors=figures["processors"],
            last_activity_at=last,
        ),
        recovery=RecoveryState(mode="re-share", admins_with_key=figures["recovery"]),
    )


async def admin_projects(db: AsyncSession, ids: Sequence[uuid.UUID]) -> list[AdminProject]:
    """The projects ``ids`` with their usage, in that order, from one query: each figure is an
    aggregate over its table limited to these projects."""
    if not ids:
        return []
    names = [*FIGURES, "recovery"]
    query: Select[Any] = select(Project)
    columns: list[Any] = []
    metrics = _metrics(ids)
    for name in names:
        query, value = _joined(query, metrics[name])
        columns.append(value)
    rows = await db.execute(
        query.add_columns(*columns, _last_activity()).where(Project.id.in_(ids))
    )
    ever = await ever_active(db, ids)
    found = {
        row[0].id: _project_out(
            row[0], dict(zip(names, row[1:-1], strict=True)), row[-1], row[0].id in ever
        )
        for row in rows
    }
    return [found[i] for i in ids if i in found]


async def admin_project(db: AsyncSession, project_id: uuid.UUID) -> AdminProject:
    found = await admin_projects(db, [project_id])
    if not found:
        raise ProblemError(404, "not-found", "No such project.")
    return found[0]


def _sort_column(key: SortKey, query: Select[Any]) -> tuple[Select[Any], Any]:
    """The column the table sorts by, joining its aggregate (over every project) to ``query``
    when it is a usage figure."""
    match key:
        case "title":
            return query, func.lower(Project.title)
        case "slug":
            return query, Project.slug
        case "created":
            return query, Project.created_at
        case "status":
            return query, case(
                *((Project.status == status, rank) for rank, status in enumerate(STATUS_ORDER)),
                else_=len(STATUS_ORDER),
            )
        case "lastActivity":
            return query, _last_activity()
        case _:
            return _joined(query, _metrics(None)[key])


@router.get("")
async def list_admin_projects(
    _: Superadmin,
    db: Session,
    q: Annotated[
        str | None,
        Query(max_length=200, description="Only projects whose title or slug contains this text."),
    ] = None,
    status: Annotated[list[ProjectStatus] | None, Query(description="Only these statuses.")] = None,
    ids: Annotated[
        list[uuid.UUID] | None, Query(max_length=200, description="Only these projects.")
    ] = None,
    sort: Annotated[SortKey, Query(description="The column to sort by.")] = "title",
    order: Annotated[Literal["asc", "desc"], Query()] = "asc",
    offset: Annotated[int, Query(ge=0, le=1_000_000)] = 0,
    limit: Annotated[int, Query(ge=1, le=500)] = 50,
) -> AdminProjectPage:
    """A page of the projects table with usage, sorted on the server (ties by slug).

    Pages are by offset: the table sorts by figures that change, so there is no stable key to
    page after. Sorting by a figure aggregates that one over every project; the page's other
    figures are aggregated over its projects only."""
    where: list[Any] = []
    if q and q.strip():
        needle = q.strip()
        where.append(
            or_(
                Project.title.icontains(needle, autoescape=True),
                Project.slug.contains(needle.lower(), autoescape=True),
            )
        )
    if status:
        where.append(Project.status.in_(status))
    if ids:
        where.append(Project.id.in_(ids))
    total = await db.scalar(select(func.count()).select_from(Project).where(*where)) or 0
    query, column = _sort_column(sort, select(Project.id).where(*where))
    direction = column.desc() if order == "desc" else column.asc()
    page = list(
        await db.scalars(
            query.order_by(direction.nulls_last(), Project.slug).offset(offset).limit(limit)
        )
    )
    return AdminProjectPage(items=await admin_projects(db, page), total=total)


# --- Project detail ---------------------------------------------------------------------------


class StorageShare(ApiModel):
    """Live assets of one modality entry and role."""

    modality: str
    """The manifest's modality entry ID; empty for attachments of studies and patients."""
    plugin: str
    role: AssetRole
    assets: int
    bytes: int


class ActivityDay(ApiModel):
    """What happened in the project on one day (UTC), from its audit chain."""

    date: date
    uploads: int
    """Assets uploaded (`asset.upload`), derived ones included."""
    annotations: int
    """Annotations created (`annotation.create`)."""


class ActiveUsers(ApiModel):
    days: int
    seen: int
    """Active members who signed in or refreshed a session in the window."""
    contributed: int
    """Active members who changed something in the project in the window (an event of its
    audit chain names them)."""


class AdminMember(ApiModel):
    user_id: uuid.UUID
    email: str
    display_name: str | None = None
    """The account's given and family names, when it gave them."""
    role: str
    state: MembershipState
    needs_confirmation: bool
    """An admin of a server-encrypted project who started over and waits for a superadmin (`POST
    …/members/{id}/confirm`) or another of its admins to say it was them."""
    second_step_unproven: datetime | None = None
    """When their second sign-in step was turned on, while nothing but the mailbox stands behind it:
    letting them back in does not confirm it (`POST /v1/admin/users/{id}/second-step/confirm`)."""
    key_generation: int
    """How many identities the account has had: what a confirmation names."""
    flags: MemberFlags
    site_id: uuid.UUID | None
    joined_at: datetime
    last_sign_in_at: datetime | None
    last_seen_at: datetime | None
    """The latest refresh of any of the account's sessions."""


class JobCounts(ApiModel):
    queued: int = 0
    claimed: int = 0
    running: int = 0
    uploading: int = 0
    succeeded: int = 0
    failed: int = 0
    expired: int = 0
    cancelled: int = 0


class AdminProcessor(ApiModel):
    id: uuid.UUID
    entry_id: str
    name: str | None
    """The descriptor's `name`."""
    version: str | None
    """The descriptor's `version`."""
    access: ProcessorAccess
    kind: ProcessorKind
    """A processor, or an export worker (which packages exports and runs no jobs)."""
    deployment: Deployment
    status: ProcessorStatus
    created_at: datetime
    revoked_at: datetime | None
    jobs: JobCounts
    """Every job of the processor, by status."""
    last_job_at: datetime | None


class AdminJob(ApiModel):
    id: uuid.UUID
    processor_id: uuid.UUID
    status: JobStatus
    site_id: uuid.UUID
    created_at: datetime
    updated_at: datetime
    expiries: int


class TaskName(ApiModel):
    id: str
    """The task's ID in the current manifest."""
    name: str | None
    """The task's plaintext name; null when the project encrypts its manifest's names (spec §4:
    descriptive manifest text may be encrypted), and the console shows the ID instead."""


class AdminSite(ApiModel):
    """A site by its plaintext display name (spec §4); its contact details stay encrypted."""

    id: uuid.UUID
    name: str


class AdminProjectDetail(AdminProject):
    storage_by_modality: list[StorageShare]
    activity: list[ActivityDay]
    """Days with uploads or new annotations, oldest first; days without are left out."""
    active_users: list[ActiveUsers]
    """Over the last 7 and 30 days."""
    tasks: Progress
    """Completion per task of the current manifest, over every site."""
    task_names: list[TaskName]
    """The current manifest's tasks, in its order, with their names when plaintext."""
    sites: list[AdminSite]
    """The project's sites, by name, for the members' and jobs' site columns."""
    members: list[AdminMember]
    """Members that were not removed, by joining time."""
    processors: list[AdminProcessor]
    recent_jobs: list[AdminJob]
    """The project's latest jobs, newest first."""


async def _storage(db: AsyncSession, project_id: uuid.UUID) -> list[StorageShare]:
    # Attachments of studies and patients have no series: modality and plugin "".
    modality, plugin = func.coalesce(Series.modality, ""), func.coalesce(Series.plugin, "")
    rows = await db.execute(
        select(modality, plugin, Asset.role, func.count(), func.sum(Asset.size))
        .outerjoin(Series, Series.id == Asset.series_id)
        .where(Asset.project_id == project_id, Asset.deleted_at.is_(None))
        .group_by(modality, plugin, Asset.role)
        .order_by(modality, plugin, Asset.role)
    )
    return [
        StorageShare(modality=modality, plugin=plugin, role=role, assets=count, bytes=int(total))
        for modality, plugin, role, count, total in rows
    ]


async def _activity(db: AsyncSession, project_id: uuid.UUID, days: int) -> list[ActivityDay]:
    day = cast(func.timezone("UTC", AuditEvent.occurred_at), Date)
    start = datetime.combine(_now().date() - timedelta(days=days - 1), datetime.min.time(), UTC)
    rows = await db.execute(
        select(
            day,
            func.count().filter(AuditEvent.action == AuditAction.ASSET_UPLOAD),
            func.count().filter(AuditEvent.action == AuditAction.ANNOTATION_CREATE),
        )
        .where(
            AuditEvent.project_id == project_id,
            AuditEvent.occurred_at >= start,
            AuditEvent.action.in_((AuditAction.ASSET_UPLOAD, AuditAction.ANNOTATION_CREATE)),
        )
        .group_by(day)
        .order_by(day)
    )
    return [
        ActivityDay(date=moment, uploads=uploads, annotations=annotations)
        for moment, uploads, annotations in rows
    ]


async def _active_users(db: AsyncSession, project_id: uuid.UUID, days: int) -> ActiveUsers:
    cutoff = _now() - timedelta(days=days)
    member = and_(Membership.project_id == project_id, Membership.state == MembershipState.ACTIVE)
    seen = await db.scalar(
        select(func.count())
        .select_from(Membership)
        .join(User, User.id == Membership.user_id)
        .where(
            member,
            or_(
                User.last_sign_in_at >= cutoff,
                exists().where(SessionRow.user_id == User.id, SessionRow.last_seen_at >= cutoff),
            ),
        )
    )
    contributed = await db.scalar(
        select(func.count(func.distinct(AuditEvent.actor_id)))
        .join(Membership, Membership.user_id == AuditEvent.actor_id)
        .where(member, AuditEvent.project_id == project_id, AuditEvent.occurred_at >= cutoff)
    )
    return ActiveUsers(days=days, seen=seen or 0, contributed=contributed or 0)


async def _members(db: AsyncSession, project_id: uuid.UUID) -> list[AdminMember]:
    last_seen = (
        select(func.max(SessionRow.last_seen_at))
        .where(SessionRow.user_id == User.id)
        .correlate(User)
        .scalar_subquery()
    )
    rows = await db.execute(
        select(Membership, User, last_seen)
        .join(User, User.id == Membership.user_id)
        .where(Membership.project_id == project_id, Membership.state != MembershipState.REMOVED)
        .order_by(Membership.created_at, Membership.user_id)
    )
    state = await log.log_state(db, project_id)
    return [
        AdminMember(
            user_id=membership.user_id,
            email=user.email,
            display_name=" ".join(filter(None, (user.given_name, user.family_name))) or None,
            role=membership.role,
            state=membership.state,
            needs_confirmation=membership.state is MembershipState.AWAITING_KEY
            and state is not None
            and policy.needs_confirmation(state, user),
            second_step_unproven=None if user.second_step_proven else user.second_step_at,
            key_generation=user.key_generation,
            flags=MemberFlags(
                can_upload=membership.can_upload,
                can_run_processors=membership.can_run_processors,
            ),
            site_id=membership.site_id,
            joined_at=membership.created_at,
            last_sign_in_at=user.last_sign_in_at,
            last_seen_at=seen,
        )
        for membership, user, seen in rows
    ]


def _text(value: object) -> str | None:
    return value if isinstance(value, str) else None


async def _processors(db: AsyncSession, project_id: uuid.UUID) -> list[AdminProcessor]:
    counts: dict[uuid.UUID, dict[str, int]] = {}
    last: dict[uuid.UUID, datetime] = {}
    for processor_id, status, count, newest in await db.execute(
        select(Job.processor_id, Job.status, func.count(), func.max(Job.created_at))
        .where(Job.project_id == project_id)
        .group_by(Job.processor_id, Job.status)
    ):
        counts.setdefault(processor_id, {})[status.value] = count
        last[processor_id] = max(newest, last.get(processor_id, newest))
    processors = await db.scalars(
        select(Processor).where(Processor.project_id == project_id).order_by(Processor.created_at)
    )
    return [
        AdminProcessor(
            id=processor.id,
            entry_id=processor.entry_id,
            name=_text(processor.descriptor.get("name")),
            version=_text(processor.descriptor.get("version")),
            access=processor.access,
            kind=processor.kind,
            deployment=processor.deployment,
            status=processor.status,
            created_at=processor.created_at,
            revoked_at=processor.revoked_at,
            jobs=JobCounts(**counts.get(processor.id, {})),
            last_job_at=last.get(processor.id),
        )
        for processor in processors
    ]


async def _task_names(db: AsyncSession, project: Project) -> list[TaskName]:
    document = await manifest_tasks.manifest(db, project.id, project.manifest_version or 0)
    return [
        TaskName(id=task_id, name=task["name"] if isinstance(task.get("name"), str) else None)
        for task_id, task in manifest_tasks.tasks_of(document).items()
    ]


async def _sites(db: AsyncSession, project_id: uuid.UUID) -> list[AdminSite]:
    rows = await db.execute(
        select(Site.id, Site.name).where(Site.project_id == project_id).order_by(Site.name, Site.id)
    )
    return [AdminSite(id=site_id, name=name) for site_id, name in rows]


async def _recent_jobs(db: AsyncSession, project_id: uuid.UUID) -> list[AdminJob]:
    jobs = await db.scalars(
        select(Job).where(Job.project_id == project_id).order_by(Job.id.desc()).limit(RECENT_JOBS)
    )
    return [
        AdminJob(
            id=job.id,
            processor_id=job.processor_id,
            status=job.status,
            site_id=job.site_id,
            created_at=job.created_at,
            updated_at=job.updated_at,
            expiries=job.expiries,
        )
        for job in jobs
    ]


@router.get("/{project_id}")
async def get_admin_project(
    project_id: uuid.UUID,
    _: Superadmin,
    db: Session,
    days: Annotated[
        int, Query(ge=1, le=366, description="Days of activity to return, today included.")
    ] = 90,
) -> AdminProjectDetail:
    """A project's usage in detail: storage by modality, activity over time, active users,
    task completion, members with their last sign-in, and processors with their jobs."""
    project = await db.get(Project, project_id)
    if project is None:
        raise ProblemError(404, "not-found", "No such project.")
    summary = await admin_project(db, project_id)
    return AdminProjectDetail(
        **dict(summary),
        storage_by_modality=await _storage(db, project_id),
        activity=await _activity(db, project_id, days),
        active_users=[await _active_users(db, project_id, window) for window in ACTIVE_WINDOWS],
        tasks=await progress(db, project, None, None),
        task_names=await _task_names(db, project),
        sites=await _sites(db, project_id),
        members=await _members(db, project_id),
        processors=await _processors(db, project_id),
        recent_jobs=await _recent_jobs(db, project_id),
    )
