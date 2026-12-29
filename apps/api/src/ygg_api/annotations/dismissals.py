"""Processor proposals members dismissed, and ground truth they removed (spec §6, §10).

A member who disagrees with a processor's proposal dismisses it: it leaves their task panel, on
every device, and the processor's statistics count the readers who dismissed each proposal. The
proposal itself stays for everyone else.

Ground truth (an imported annotation, or a processor's its task takes as it is, `autoAccept`) is
where readers of the task start: one who deletes a shape of it dismisses it, so it leaves their
image and their list, and submitting does not accept it. Only a reader who may annotate the item
may. Nobody else's view, count or export changes.

- ``GET /v1/projects/{project_id}/proposal-dismissals``: the caller's dismissed proposals.
- ``GET /v1/projects/{project_id}/proposal-dismissals/counts``: per proposal, how many members
  dismissed it (the Statistics page; members who read usage).
- ``PUT /v1/projects/{project_id}/proposal-dismissals/{annotation_id}``: dismiss a proposal, or
  ground truth, the caller sees; ``DELETE`` brings it back.
"""

import uuid
from typing import Annotated

from fastapi import APIRouter, Response
from sqlalchemy import Select, func, select

from ygg_api import audit
from ygg_api.annotations.models import Annotation, AnnotationStatus, ProposalDismissal
from ygg_api.annotations.routes import Annotator, _check_assigned, _current_task, _visible
from ygg_api.annotations.service import Scope, Target, locate
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.schema import ApiModel


class Dismissed(ApiModel):
    annotations: list[uuid.UUID]
    """The caller's dismissed proposals and ground truth, live ones only."""


class DismissalCount(ApiModel):
    annotation: uuid.UUID
    readers: int
    """How many members dismissed the proposal."""


class DismissalCounts(ApiModel):
    counts: list[DismissalCount]


router = APIRouter(prefix="/projects/{project_id}/proposal-dismissals", tags=["annotations"])


def _live(project_id: uuid.UUID) -> Select[ProposalDismissal]:
    return (
        select(ProposalDismissal)
        .join(Annotation, Annotation.id == ProposalDismissal.annotation_id)
        .where(ProposalDismissal.project_id == project_id, Annotation.deleted_at.is_(None))
    )


@router.get("")
async def list_dismissed(access: Annotator, auth: CurrentAuth, db: Session) -> Dismissed:
    """The proposals and the ground truth the caller dismissed."""
    rows = await db.scalars(
        _live(access.project.id).where(ProposalDismissal.user_id == auth.user.id)
    )
    return Dismissed(annotations=[row.annotation_id for row in rows])


@router.get("/counts")
async def dismissal_counts(
    access: Annotated[ProjectAccess, allowed(Permission.USAGE_READ)], db: Session
) -> DismissalCounts:
    """Per proposal, how many members dismissed it (none: not listed)."""
    rows = await db.execute(
        select(ProposalDismissal.annotation_id, func.count())
        .join(Annotation, Annotation.id == ProposalDismissal.annotation_id)
        .where(
            ProposalDismissal.project_id == access.project.id,
            Annotation.deleted_at.is_(None),
        )
        .group_by(ProposalDismissal.annotation_id)
        .order_by(ProposalDismissal.annotation_id)
    )
    return DismissalCounts(
        counts=[DismissalCount(annotation=annotation, readers=n) for annotation, n in rows]
    )


async def _dismissible(
    db: Session, access: ProjectAccess, auth: CurrentAuth, annotation_id: uuid.UUID
) -> Annotation:
    row = await _visible(db, access, auth, annotation_id)
    if row.author_processor is None and row.dataset is None:
        raise ProblemError(
            422,
            "not-a-proposal",
            "Only a processor's annotation or an imported one can be dismissed.",
        )
    if row.status != AnnotationStatus.PROPOSAL:
        # Ground truth: dismissing it changes the caller's own answer, so they must be a reader.
        target = Target(kind=row.target_kind, id=row.target_id)
        await _check_assigned(
            db,
            access,
            await _current_task(db, access, row.task_id),
            target,
            await locate(db, Scope(access.project, access.site_scope), target),
            auth.user.id,
            [],
            row.frame,
        )
    return row


@router.put("/{annotation_id}", status_code=204)
async def dismiss(
    annotation_id: uuid.UUID, access: Annotator, auth: CurrentAuth, db: Session
) -> Response:
    """Dismiss a processor's proposal, or ground truth of a task the caller may annotate, that
    they see; dismissing it again changes nothing."""
    row = await _dismissible(db, access, auth, annotation_id)
    if await db.get(ProposalDismissal, (row.id, auth.user.id)) is None:
        db.add(
            ProposalDismissal(annotation_id=row.id, user_id=auth.user.id, project_id=row.project_id)
        )
        await audit.append(
            db,
            audit.AuditAction.ANNOTATION_DISMISS,
            actor_id=auth.user.id,
            object_id=row.id,
            project_id=row.project_id,
            site_id=row.site_id,
        )
        await db.commit()
    return Response(status_code=204)


@router.delete("/{annotation_id}", status_code=204)
async def bring_back(
    annotation_id: uuid.UUID, access: Annotator, auth: CurrentAuth, db: Session
) -> Response:
    """Bring a dismissed annotation back; one not dismissed changes nothing."""
    row = await _dismissible(db, access, auth, annotation_id)
    held = await db.get(ProposalDismissal, (row.id, auth.user.id))
    if held is not None:
        await db.delete(held)
        await audit.append(
            db,
            audit.AuditAction.ANNOTATION_RESTORE,
            actor_id=auth.user.id,
            object_id=row.id,
            project_id=row.project_id,
            site_id=row.site_id,
        )
        await db.commit()
    return Response(status_code=204)
