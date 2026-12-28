"""Task assignments: the members an admin assigned to a task whose manifest entry says
`assignment: "assigned"`. Only they annotate the task: the queue offers it to them alone, and
the API refuses anyone else's new annotation of it. Each item still takes `readers` of them.
The area to annotate (`tasks.areas_of`) is prepared by whoever runs the study: while nobody is
assigned to such a task, the project's admins draw it.

The table holds plaintext the server already knows (task IDs and member IDs, spec §4). An
assignment outlives a manifest version without the task, and a membership's end: the queue and
the write check read the current manifest and membership.
"""

import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter
from pydantic import Field
from sqlalchemy import DateTime, ForeignKey, String, delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapped, mapped_column

from ygg_api import audit
from ygg_api.annotations import tasks
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.db import Base, Session
from ygg_api.errors import ProblemError
from ygg_api.projects.authz import (
    Permission,
    ProjectAccess,
    Role,
    allowed,
    flags_of,
    permissions_of,
)
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.schema import ApiModel

MAX_ASSIGNEES = 500


class TaskAssignment(Base):
    __tablename__ = "task_assignments"

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    task_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


def assigned_task(task: tasks.Json) -> bool:
    """Whether only assigned members annotate ``task``."""
    return bool(task.get("assignment", "open") == "assigned")


async def assignees(db: AsyncSession, project_id: uuid.UUID, task_id: str) -> set[uuid.UUID]:
    found = await db.scalars(
        select(TaskAssignment.user_id).where(
            TaskAssignment.project_id == project_id, TaskAssignment.task_id == task_id
        )
    )
    return set(found)


async def may_annotate(
    db: AsyncSession, project: Project, task: tasks.Json, user_id: uuid.UUID
) -> bool:
    """Whether ``user_id`` may start annotations of ``task`` (as the current manifest has it)."""
    if not assigned_task(task):
        return True
    assigned = await assignees(db, project.id, task["id"])
    if assigned:
        return user_id in assigned
    document = await tasks.manifest(db, project.id, project.manifest_version or 0)
    if task["id"] not in tasks.areas_of(document):
        return False
    membership = await db.scalar(
        select(Membership).where(
            Membership.project_id == project.id,
            Membership.user_id == user_id,
            Membership.state != MembershipState.REMOVED,
        )
    )
    return membership is not None and membership.role == Role.ADMIN


async def check_annotators(
    db: AsyncSession, project_id: uuid.UUID, user_ids: list[uuid.UUID]
) -> None:
    """Refuses (422 `not-an-annotator`) anyone who is no active or invited member who annotates."""
    if not user_ids:
        return
    members = await db.scalars(
        select(Membership).where(
            Membership.project_id == project_id,
            Membership.user_id.in_(user_ids),
            Membership.state != MembershipState.REMOVED,
        )
    )
    annotating = {
        member.user_id
        for member in members
        if Permission.ANNOTATIONS_WRITE in permissions_of(member.role, flags_of(member))
    }
    if missing := [str(user) for user in user_ids if user not in annotating]:
        raise ProblemError(
            422, "not-an-annotator", f"Not members who annotate: {', '.join(missing)}."
        )


class Assignment(ApiModel):
    task: str
    """The task's ID."""
    user_ids: list[uuid.UUID]


class Assignments(ApiModel):
    items: list[Assignment]
    """Every task with assigned members, by task ID."""


class AssignmentIn(ApiModel):
    user_ids: Annotated[list[uuid.UUID], Field(max_length=MAX_ASSIGNEES)]
    """The members assigned to the task from now on (the list replaces the previous one)."""


router = APIRouter(prefix="/projects/{project_id}/assignments", tags=["annotations"])


async def _list(db: AsyncSession, project_id: uuid.UUID) -> Assignments:
    rows = await db.execute(
        select(TaskAssignment.task_id, TaskAssignment.user_id)
        .where(TaskAssignment.project_id == project_id)
        .order_by(TaskAssignment.task_id, TaskAssignment.created_at, TaskAssignment.user_id)
    )
    by_task: dict[str, list[uuid.UUID]] = {}
    for task_id, user_id in rows:
        by_task.setdefault(task_id, []).append(user_id)
    return Assignments(
        items=[Assignment(task=task, user_ids=users) for task, users in by_task.items()]
    )


@router.get("")
async def list_assignments(
    access: Annotated[ProjectAccess, allowed(Permission.PROJECT_READ)], db: Session
) -> Assignments:
    """The members assigned to each task."""
    return await _list(db, access.project.id)


@router.put("/{task_id}")
async def set_assignment(
    task_id: Annotated[str, Field(max_length=64)],
    body: AssignmentIn,
    access: Annotated[ProjectAccess, allowed(Permission.MANIFEST_EDIT, lock=True)],
    auth: CurrentAuth,
    db: Session,
) -> Assignment:
    """Assign members to a task (the list replaces the previous one; empty clears it). Each must
    be an active or invited member who annotates."""
    project = access.project
    document = await tasks.manifest(db, project.id, project.manifest_version or 0)
    if task_id not in tasks.tasks_of(document):
        raise ProblemError(404, "unknown-task", f"The current manifest has no task {task_id!r}.")
    wanted = list(dict.fromkeys(body.user_ids))
    await check_annotators(db, project.id, wanted)
    current = await assignees(db, project.id, task_id)
    if current != set(wanted):
        await db.execute(
            delete(TaskAssignment).where(
                TaskAssignment.project_id == project.id,
                TaskAssignment.task_id == task_id,
                TaskAssignment.user_id.not_in(wanted),
            )
        )
        for user_id in wanted:
            if user_id not in current:
                db.add(TaskAssignment(project_id=project.id, task_id=task_id, user_id=user_id))
        await audit.append(
            db,
            audit.AuditAction.TASK_ASSIGN,
            actor_id=auth.user.id,
            object_id=None,
            project_id=project.id,
        )
        await db.commit()
    listed = await _list(db, project.id)
    found = next((item for item in listed.items if item.task == task_id), None)
    return found or Assignment(task=task_id, user_ids=[])
