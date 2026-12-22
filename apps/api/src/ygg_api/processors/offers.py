"""Which of a processor's runs annotators are offered proposals of.

A processor that is run with several sets of job parameters (an agent with several models)
keeps a proposal of each on a target: of each run, the jobs with one run tag (`Job.run_tag`,
which the triggering client computes from the parameters). Annotators are offered those of one
run per processor entry: the one an admin chose here, else the processor's first in the project
(``annotations.independence.offered_run``). A member also sees the proposals of the jobs they
started themselves. Admins, statistics and exports read every run.

- ``GET /v1/projects/{project_id}/proposal-runs``: per processor entry of the manifest, its
  runs (the run tag, the newest job of it that wrote, its live proposals, when it first
  wrote), the default and the admin's choice.
- ``PUT /v1/projects/{project_id}/proposal-runs/{entry}``: choose a run, or null for the default.

The parameters themselves are sealed in the jobs: a member reads a run's through its job.
"""

import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter
from pydantic import StringConstraints
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.annotations.models import (
    Annotation,
    AnnotationRevision,
    AnnotationStatus,
    ProposalOffer,
)
from ygg_api.auth.sessions import CurrentAuth
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.processors import pipeline
from ygg_api.projects.authz import Permission, ProjectAccess, allowed
from ygg_api.projects.models import Project
from ygg_api.schema import ApiModel

RunTag = Annotated[str, StringConstraints(pattern=r"^([0-9a-f]{64})?$")]
"""A run tag in hex; empty for the results of jobs without one."""


class ProposalRun(ApiModel):
    run: RunTag
    job: uuid.UUID | None
    """The newest job of the run that wrote a result: its sealed parameters are the run's."""
    proposals: int
    """The run's live proposals."""
    first_at: datetime


class ProcessorRuns(ApiModel):
    entry: str
    """The processor entry of the manifest."""
    offered: RunTag | None
    """The run an admin chose; null for the default."""
    default: RunTag | None
    """The run the processor first wrote a result with; null while it has written nothing."""
    runs: list[ProposalRun]


class ProposalRuns(ApiModel):
    processors: list[ProcessorRuns]


class OfferRequest(ApiModel):
    run: RunTag | None


async def _entries(db: AsyncSession, project: Project) -> list[str]:
    return [str(entry["id"]) for entry in await pipeline.steps(db, project)]


async def _runs(db: AsyncSession, project: Project, entry: str) -> ProcessorRuns:
    live = (Annotation.deleted_at.is_(None)) & (Annotation.status == AnnotationStatus.PROPOSAL)
    rows = (
        await db.execute(
            select(
                Annotation.run,
                func.count().filter(live),
                func.min(Annotation.created_at),
            )
            .where(
                Annotation.project_id == project.id,
                Annotation.author_processor == entry,
            )
            .group_by(Annotation.run)
            .order_by(func.min(Annotation.created_at), Annotation.run)
        )
    ).all()
    runs = []
    for run, proposals, first_at in rows:
        job = await db.scalar(
            select(AnnotationRevision.job_id)
            .join(Annotation, Annotation.id == AnnotationRevision.annotation_id)
            .where(
                Annotation.project_id == project.id,
                Annotation.author_processor == entry,
                Annotation.run == run,
                AnnotationRevision.revision == 1,
                AnnotationRevision.job_id.is_not(None),
            )
            .order_by(Annotation.created_at.desc(), Annotation.id.desc())
            .limit(1)
        )
        runs.append(
            ProposalRun(
                run=run.hex(),
                job=job,
                proposals=proposals,
                first_at=first_at,
            )
        )
    # The default as annotators' visibility computes it: by creation time, then ID.
    first = await db.scalar(
        select(Annotation.run)
        .where(
            Annotation.project_id == project.id,
            Annotation.author_processor == entry,
        )
        .order_by(Annotation.created_at, Annotation.id)
        .limit(1)
    )
    chosen = await db.get(ProposalOffer, (project.id, entry))
    return ProcessorRuns(
        entry=entry,
        offered=chosen.run.hex() if chosen is not None else None,
        default=first.hex() if first is not None else None,
        runs=runs,
    )


router = APIRouter(prefix="/projects/{project_id}/proposal-runs", tags=["processors"])


@router.get("")
async def list_proposal_runs(
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE)], db: Session
) -> ProposalRuns:
    """The runs of each processor entry of the manifest, and which one annotators are offered."""
    project = access.project
    return ProposalRuns(
        processors=[await _runs(db, project, entry) for entry in await _entries(db, project)]
    )


@router.put("/{entry}")
async def offer_proposal_run(
    entry: str,
    body: OfferRequest,
    access: Annotated[ProjectAccess, allowed(Permission.PROCESSORS_MANAGE)],
    auth: CurrentAuth,
    db: Session,
) -> ProcessorRuns:
    """Choose the run annotators are offered proposals of; null returns to the default."""
    project = access.project
    if entry not in await _entries(db, project):
        raise ProblemError(404, "not-found", "The manifest has no such processor entry.")
    chosen = await db.get(ProposalOffer, (project.id, entry))
    if body.run is None:
        if chosen is not None:
            await db.delete(chosen)
    else:
        wanted = bytes.fromhex(body.run)
        known = await db.scalar(
            select(func.count()).where(
                Annotation.project_id == project.id,
                Annotation.author_processor == entry,
                Annotation.run == wanted,
            )
        )
        if not known:
            raise ProblemError(422, "unknown-run", "The processor wrote no result of this run.")
        if chosen is None:
            db.add(
                ProposalOffer(
                    project_id=project.id,
                    entry_id=entry,
                    run=wanted,
                    set_by=auth.user.id,
                )
            )
        else:
            chosen.run = wanted
            chosen.set_by = auth.user.id
    await audit.append(
        db, audit.AuditAction.PROCESSOR_OFFER, actor_id=auth.user.id, project_id=project.id
    )
    await db.commit()
    return await _runs(db, project, entry)
