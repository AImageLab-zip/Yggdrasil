"""Whether the API and the job worker hold the key that open projects name (spec §8, §13).

An open project's log names the server's escrow key (``YGG_OPEN_PROJECTS_KEY``). The API and the
job worker are separate containers and each reads it: without it the API cannot give members the
project key, and the worker starts no automatic processor (`processors.autorun`). The worker says
which key it holds when it starts (`announce`); the console's health report compares.
"""

import logging
from typing import Literal

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.instance.models import JobWorker
from ygg_api.projects import escrow
from ygg_api.projects.models import LogRecord, Project
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import decode_record

logger = logging.getLogger(__name__)

Held = Literal["ok", "missing"]


class ProjectKeysHealth(ApiModel):
    """Whether the server holds the key of its open projects (server-managed keys)."""

    status: Held
    """`missing` when `api` or `worker` is."""
    api: Held
    """`missing`: a project names a key the API does not hold, so it cannot let members in."""
    worker: Held
    """`missing`: the job worker holds another key than the API's or a project's, or none, so
    automatic processors do not start by themselves."""
    projects: int
    """Open projects whose key the API or the worker does not hold."""


async def announce(db: AsyncSession, settings: Settings) -> None:
    """Record which key this job worker holds; it commits."""
    held = escrow.public_key(settings)
    await db.execute(
        insert(JobWorker)
        .values(id=1, escrow_public=held)
        .on_conflict_do_update(
            index_elements=[JobWorker.id],
            set_={"escrow_public": held, "started_at": func.now()},
        )
    )
    await db.commit()


async def check(db: AsyncSession, settings: Settings) -> ProjectKeysHealth:
    """Compare the keys that open projects' logs name with the API's and the worker's."""
    records = await db.scalars(
        select(LogRecord.record)
        .join(Project, Project.id == LogRecord.project_id)
        .where(LogRecord.type == "escrow", Project.open.is_(True))
    )
    named = [decode_record(record).bytes_field("x25519") for record in records]
    api = escrow.public_key(settings)
    worker = await db.scalar(select(JobWorker.escrow_public).where(JobWorker.id == 1))
    api_holds = all(key == api for key in named)
    worker_holds = worker == api and all(key == worker for key in named)
    return ProjectKeysHealth(
        status="ok" if api_holds and worker_holds else "missing",
        api="ok" if api_holds else "missing",
        worker="ok" if worker_holds else "missing",
        projects=sum(key != api or key != worker for key in named),
    )
