"""What waits for the caller across their projects (`GET /v1/me/needs`): Home's "Needs you" box in
one request instead of a dozen per project.

Every figure is read from plaintext columns (spec §4) and each is given only where the caller's
role allows it, as the project's own routes would: people waiting for the project key
(`members.manage` and `usage.read`), ready releases nobody downloaded (`data.export`), items
waiting for a consensus (`annotations.consensus`, active projects), the caller's drafts
(`annotations.write`) and the items left in their queue (`annotations.write`, active projects),
within the caller's site scope. Nothing is decrypted.

Which waiting person needs a human confirmation stays the client's to decide, on its verified
log: the server only counts those whose keys are set, so the client reviews only the projects
where someone waits.
"""

import uuid
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.annotations import folders, tasks
from ygg_api.annotations.models import (
    FIRST_READING,
    Annotation,
    AnnotationStatus,
    TargetKind,
)
from ygg_api.annotations.progress import READER, queue_left
from ygg_api.annotations.service import Scope, in_scope
from ygg_api.auth.models import User
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.db import Session
from ygg_api.exports.models import Export, ExportStatus
from ygg_api.projects.authz import Permission, Role, member_permissions
from ygg_api.projects.models import Membership, MembershipState, Project, ProjectStatus
from ygg_api.schema import ApiModel

router = APIRouter(prefix="/me/needs", tags=["me"])

CONSENSUS_ROWS = 5000
"""Annotation rows read per multi-reader task before its consensus count is given up."""
DATA_STATUSES = frozenset({ProjectStatus.ACTIVE, ProjectStatus.READ_ONLY, ProjectStatus.ARCHIVED})
ITEM_KINDS = frozenset({TargetKind.PATIENT, TargetKind.STUDY, TargetKind.SERIES})
"""Targets that are worklist items, which Home opens."""
OPINIONS = frozenset({AnnotationStatus.SUBMITTED, AnnotationStatus.PROPOSAL})


class ProjectNeeds(ApiModel):
    """What waits in one project. A figure the caller's role does not allow is null."""

    project_id: uuid.UUID
    awaiting_key: int | None = None
    """People whose keys are set and who wait for an admin's app to share the project key."""
    ready_releases: int | None = None
    """Ready releases nobody downloaded yet that have not expired."""
    release_expires: datetime | None = None
    """The soonest expiry among them."""
    consensus: int | None = None
    """Items (per video frame) whose readers have all submitted and that have no consensus yet."""
    consensus_item: uuid.UUID | None = None
    """The first of them, when it is a worklist item (a patient, study or series)."""
    drafts: int | None = None
    """The caller's own drafts of the current manifest's tasks."""
    draft_item: uuid.UUID | None = None
    """Where the first of them is, when it is a worklist item."""
    queue: int | None = None
    """Items the caller's queue still offers them over the required tasks (active projects)."""


def _item(kind: TargetKind | None, target_id: uuid.UUID | None) -> uuid.UUID | None:
    return target_id if kind in ITEM_KINDS else None


async def _awaiting_key(db: AsyncSession, project: Project) -> int:
    return int(
        await db.scalar(
            select(func.count())
            .select_from(Membership)
            .join(User, User.id == Membership.user_id)
            .where(
                Membership.project_id == project.id,
                Membership.state == MembershipState.AWAITING_KEY,
                User.x25519_public.is_not(None),
            )
        )
        or 0
    )


async def _releases(
    db: AsyncSession, project: Project, now: datetime
) -> tuple[int, datetime | None]:
    count, soonest = (
        await db.execute(
            select(func.count(), func.min(Export.expires_at)).where(
                Export.project_id == project.id,
                Export.status == ExportStatus.READY,
                Export.downloads == 0,
                (Export.expires_at.is_(None)) | (Export.expires_at > now),
            )
        )
    ).one()
    return int(count or 0), soonest


async def _drafts(
    db: AsyncSession, scope: Scope, user_id: uuid.UUID, task_ids: list[str]
) -> tuple[int, uuid.UUID | None]:
    mine = in_scope(select(Annotation), Annotation, scope).where(
        Annotation.author_user_id == user_id,
        Annotation.status == AnnotationStatus.DRAFT,
        Annotation.consensus.is_(None),
        Annotation.reading == FIRST_READING,
        Annotation.task_id.in_(task_ids),
    )
    count = int(await db.scalar(select(func.count()).select_from(mine.subquery())) or 0)
    first = (
        await db.execute(
            mine.with_only_columns(Annotation.target_kind, Annotation.target_id)
            .order_by(Annotation.id)
            .limit(1)
        )
    ).one_or_none()
    return count, _item(*first) if first else None


async def _consensus(
    db: AsyncSession, scope: Scope, document: tasks.Json | None
) -> tuple[int, uuid.UUID | None]:
    """Items waiting for a consensus over the multi-reader tasks, as the consensus card counts
    them: at least `readers` readers' submitted annotations (on a patient whose folder has names,
    those of each) and no live consensus. Corrections, known answers and second readings are no
    opinions."""
    count, first = 0, None
    names = await folders.names_by_patient(db, scope.project.id)
    shared = any(len(users) > 1 for users in names.values())
    for task in tasks.tasks_of(document).values():
        readers = int(task.get("readers", 1))
        by_folder = names if folders.applies(task) else {}
        if readers < 2 and not (by_folder and shared):
            continue
        rows = (
            await db.execute(
                in_scope(
                    select(
                        Annotation.id,
                        Annotation.target_kind,
                        Annotation.target_id,
                        Annotation.patient_id,
                        Annotation.frame,
                        Annotation.status,
                        Annotation.consensus,
                        Annotation.correction,
                        Annotation.reference,
                        Annotation.reading,
                        READER,
                    ),
                    Annotation,
                    scope,
                )
                .where(Annotation.task_id == task["id"], Annotation.dataset.is_(None))
                .order_by(Annotation.id)
                .limit(CONSENSUS_ROWS + 1)
            )
        ).all()
        if len(rows) > CONSENSUS_ROWS:
            continue
        waiting = _waiting(rows, readers, by_folder)
        count += len(waiting)
        if first is None and waiting:
            first = _item(*waiting[0])
    return count, first


def _waiting(
    rows: Sequence[Any], readers: int, names: Mapping[uuid.UUID, frozenset[uuid.UUID]]
) -> list[tuple[TargetKind, uuid.UUID]]:
    """The targets (per frame) of ``rows`` with enough submitting readers and no consensus, in
    the order of their first opinion."""
    decided: set[tuple[uuid.UUID, int | None]] = set()
    submitted: dict[tuple[uuid.UUID, int | None], set[str]] = {}
    kinds: dict[tuple[uuid.UUID, int | None], TargetKind] = {}
    patients: dict[tuple[uuid.UUID, int | None], uuid.UUID] = {}
    for (
        _id,
        kind,
        target,
        patient,
        frame,
        status,
        consensus,
        correction,
        reference,
        reading,
        reader,
    ) in rows:
        key = (target, frame)
        if consensus is not None:
            decided.add(key)
            continue
        if correction or reference or reading != FIRST_READING or status not in OPINIONS:
            continue
        kinds.setdefault(key, kind)
        patients[key] = patient
        if status == AnnotationStatus.SUBMITTED:
            submitted.setdefault(key, set()).add(reader)

    def enough(key: tuple[uuid.UUID, int | None]) -> bool:
        opinions = submitted.get(key, set())
        named = names.get(patients[key])
        if named is None:
            return 2 <= readers <= len(opinions)
        return len(named) > 1 and {str(user) for user in named} <= opinions

    return [(kinds[key], key[0]) for key in kinds if key not in decided and enough(key)]


@router.get("")
async def list_needs(
    auth: CurrentAuth,
    db: Session,
) -> list[ProjectNeeds]:
    """What waits for the caller in each project they are an active member of (but suspended
    ones), each figure where their role allows it."""
    now = datetime.now(UTC)
    rows = await db.execute(
        select(Project, Membership)
        .join(Membership, Membership.project_id == Project.id)
        .where(
            Membership.user_id == auth.user.id,
            Membership.state == MembershipState.ACTIVE,
            Project.status != ProjectStatus.SUSPENDED,
        )
        .order_by(Project.id)
    )
    result: list[ProjectNeeds] = []
    for project, membership in rows.all():
        held = member_permissions(membership)
        scope = Scope(project, None if membership.role == Role.ADMIN else membership.site_id)
        has_data = project.status in DATA_STATUSES and bool(project.manifest_version)
        needs = ProjectNeeds(project_id=project.id)
        if {Permission.MEMBERS_MANAGE, Permission.USAGE_READ} <= held:
            needs.awaiting_key = await _awaiting_key(db, project)
        if has_data and Permission.DATA_EXPORT in held:
            needs.ready_releases, needs.release_expires = await _releases(db, project, now)
        document = None
        if has_data and (
            Permission.ANNOTATIONS_WRITE in held or Permission.ANNOTATIONS_CONSENSUS in held
        ):
            document = await tasks.manifest(db, project.id, project.manifest_version or 0)
        if (
            project.status is ProjectStatus.ACTIVE
            and has_data
            and Permission.ANNOTATIONS_CONSENSUS in held
        ):
            needs.consensus, needs.consensus_item = await _consensus(db, scope, document)
        if has_data and Permission.ANNOTATIONS_WRITE in held and Permission.DATA_READ in held:
            task_ids = list(tasks.tasks_of(document))
            needs.drafts, needs.draft_item = await _drafts(db, scope, auth.user.id, task_ids)
            if project.status is ProjectStatus.ACTIVE:
                needs.queue = await queue_left(db, project, scope.site, auth.user.id, document)
        result.append(needs)
    return result
