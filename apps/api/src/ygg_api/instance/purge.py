"""Purges: what is deleted from object storage, and when (spec §13, architecture §8, §9).

**After crypto-shredding** a project (`actions.delete_project`), its rows and keys are gone and
`purge_project` deletes every object under its prefixes `p/{project_id}/` and
`exports/{project_id}/` (its export archives, architecture §18) and aborts its multipart uploads.
It runs once right away and once more after a presigned upload URL issued before the deletion
has expired, so a PUT that was still in flight leaves nothing behind.

**The reconciler** (`reconcile_storage`, daily) catches what those two runs missed: a
purge job that gave up after its attempts, or one lost with a restored queue. It lists the
project prefixes in the bucket and purges each that belongs to a project this instance deleted
(a `project.delete` event in the instance chain) once upload URLs issued before the deletion
have expired, recording `project.purge` in the instance chain. Prefixes of projects this
database never knew (another installation sharing the bucket, a database restored from before
the project existed) are only reported in the log: nothing here proves they are garbage.

**The sweep** (`purge_sweep`, every 15 minutes) keeps storage in line with the rows:

- complete derived assets that no revision of a live annotation references (a superseded
  processor result, a labelmap save that never became a revision) are tombstoned once a day old
  and no unfinished job wrote them, under each project's row lock;
- pending assets whose last upload URLs were issued more than `pending_asset_ttl_seconds` ago
  (a day by default) are abandoned uploads: they are tombstoned, which frees their quota;
- the objects of tombstoned assets are deleted (their multipart uploads aborted) once any upload
  URL issued for them has expired, and the rows get `purged_at`; the rows stay as tombstones for
  clients that sync with `updatedSince`;
- multipart uploads under `p/` started more than a day ago are aborted, as the bucket's
  lifecycle rule does on storage that honours it, and their assets forget them, so asking for
  the slot again starts a new upload;
- Procrastinate's finished job rows older than three days are deleted.

**Stalled jobs** (`recover_jobs`, every minute): jobs a worker left running when it stopped without
finishing them (a deploy's restart kills the worker once its grace period is over) are queued again
when their task retries and attempts remain, and marked failed otherwise, so that no row stays
`doing` for ever, holding the lock its next run waits for (a periodic task simply runs at its next
tick).

Nothing here lists or deletes under `exports/` except `purge_project`: export archives have their
own sweep (`exports.sweep`).
"""

import logging
import uuid
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from itertools import batched

from procrastinate import App, JobContext, RetryStrategy
from procrastinate.jobs import Status
from sqlalchemy import Select, exists, func, select, update
from sqlalchemy.engine import Row
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs
from ygg_api.annotations.service import referenced_assets
from ygg_api.audit import AuditEvent
from ygg_api.data.models import Asset, AssetRole, AssetState, Series
from ygg_api.db import locked_now
from ygg_api.exports.sweep import project_exports_prefix
from ygg_api.processors.models import FINAL, Job, JobOutput, OutputKind
from ygg_api.projects.models import Project
from ygg_api.settings import Settings, get_settings
from ygg_api.storage import Storage

ORPHAN_AFTER = timedelta(days=1)
"""How old an unreferenced derived asset must be before the sweep tombstones it: its upload,
completion and the revision naming it normally follow each other within seconds."""
STALE_UPLOAD_AFTER = timedelta(days=1)
STALE_SERIES_AFTER = timedelta(days=1)
"""A derived series still pending this long after it was written, whose job ended or moved
to another lease, is tombstoned (architecture §39)."""
"""Multipart uploads older than this are aborted (the bucket lifecycle rule's age)."""
URL_MARGIN = timedelta(minutes=1)
PURGE_BATCH = 500
JOB_RETENTION_HOURS = 72
"""Finished background jobs are kept this long (failures included) for health reports."""
STALLED_AFTER = 60
"""Seconds without a heartbeat (one every 10) after which a worker is taken for gone."""
OBJECT_PREFIX = "p/"

logger = logging.getLogger(__name__)


def project_prefix(project_id: uuid.UUID) -> str:
    return f"{OBJECT_PREFIX}{project_id}/"


def upload_grace(settings: Settings) -> timedelta:
    """How long after the last upload URL was issued its PUT may still arrive."""
    return timedelta(seconds=settings.s3_presign_expiry_seconds) + URL_MARGIN


def _now() -> datetime:
    return datetime.now(UTC)


# --- Deleted projects -------------------------------------------------------------------------


@dataclass(frozen=True)
class ProjectPurge:
    objects: int
    uploads: int
    """Multipart uploads aborted."""


async def purge_project(db: AsyncSession, storage: Storage, project_id: uuid.UUID) -> ProjectPurge:
    """Delete the objects and multipart uploads of a deleted project: its assets (``p/{id}/``)
    and its export archives (``exports/{id}/``, whose rows went with the project).

    Refuses (and changes nothing) while a project with this ID still exists.
    """
    if await db.get(Project, project_id) is not None:
        raise RuntimeError(f"Project {project_id} still exists; only deleted projects are purged")
    objects = aborted = 0
    for prefix in (project_prefix(project_id), project_exports_prefix(project_id)):
        uploads = await storage.list_multipart_uploads(prefix)
        for upload in uploads:
            await storage.abort_multipart_upload(upload["Key"], upload["UploadId"])
        aborted += len(uploads)
        objects += await storage.delete_prefix(prefix)
    return ProjectPurge(objects=objects, uploads=aborted)


@jobs.app.task(
    name="instance.purge_project",
    queue=jobs.PURGE_QUEUE,
    retry=RetryStrategy(max_attempts=20, wait=60),
)
async def purge_project_task(project_id: str) -> None:
    target = uuid.UUID(project_id)
    async with jobs.session() as db:
        purged = await purge_project(db, Storage.from_settings(get_settings()), target)
    logger.info(
        "Deleted project purged",
        extra={"project_id": project_id, "objects": purged.objects, "uploads": purged.uploads},
    )


def _project_of(prefix: str) -> uuid.UUID | None:
    """The project ID of a prefix ``p/{project_id}/``, or None for anything else."""
    head, _, rest = prefix.removeprefix(OBJECT_PREFIX).partition("/")
    if rest or not prefix.startswith(OBJECT_PREFIX):
        return None
    try:
        return uuid.UUID(head)
    except ValueError:
        return None


async def reconcile_prefixes(
    db: AsyncSession,
    storage: Storage,
    now: datetime | None = None,
    prefix: str = OBJECT_PREFIX,
    *,
    grace: timedelta | None = None,
) -> int:
    """Purge the leftovers of projects this instance deleted, under ``prefix`` (the projects'
    root, or a narrower start of their keys), once ``grace`` (the upload URL lifetime and a
    minute) has passed since the deletion. Each purge that found something is recorded as
    `project.purge` in the instance chain. Returns how many projects were purged."""
    moment = now or _now()
    wait = grace if grace is not None else upload_grace(get_settings())
    found = {
        project_id
        for listed in await storage.list_prefixes(prefix)
        if (project_id := _project_of(listed)) is not None
    }
    if not found:
        return 0
    live = set(await db.scalars(select(Project.id).where(Project.id.in_(found))))
    deletions: dict[uuid.UUID | None, datetime] = {
        object_id: deleted_at
        for object_id, deleted_at in (
            await db.execute(
                select(AuditEvent.object_id, func.max(AuditEvent.occurred_at))
                .where(
                    AuditEvent.project_id.is_(None),
                    AuditEvent.action == audit.AuditAction.PROJECT_DELETE,
                    AuditEvent.object_id.in_(found - live),
                )
                .group_by(AuditEvent.object_id)
            )
        ).all()
    }
    await db.commit()
    unknown = found - live - set(deletions)
    if unknown:
        logger.warning(
            "Storage holds prefixes of projects this database never had; left in place",
            extra={"prefixes": len(unknown)},
        )
    purged = 0
    for project_id, deleted_at in sorted(deletions.items(), key=lambda item: str(item[0])):
        if project_id is None or deleted_at > moment - wait:
            continue
        result = await purge_project(db, storage, project_id)
        if not (result.objects or result.uploads):
            continue
        await audit.append(
            db, audit.AuditAction.PROJECT_PURGE, actor_id=None, object_id=project_id, instance=True
        )
        await db.commit()
        purged += 1
        logger.info(
            "Leftovers of a deleted project purged",
            extra={
                "project_id": str(project_id),
                "objects": result.objects,
                "uploads": result.uploads,
            },
        )
    return purged


@jobs.app.periodic(cron="23 4 * * *")
@jobs.app.task(
    name="instance.reconcile_storage",
    queue=jobs.PURGE_QUEUE,
    **jobs.alone("instance.reconcile_storage"),
)
async def reconcile_storage(timestamp: int) -> None:
    del timestamp  # the scheduled time; ages are relative to now
    settings = get_settings()
    async with jobs.session() as db:
        await reconcile_prefixes(db, Storage.from_settings(settings), grace=upload_grace(settings))


# --- Sweep ------------------------------------------------------------------------------------


def orphans(
    moment: datetime, among: Sequence[uuid.UUID] | None = None
) -> Select[uuid.UUID, uuid.UUID]:
    """The ID and project of each complete derived asset older than `ORPHAN_AFTER` at ``moment``
    that no revision of a live annotation references and no unfinished job wrote; with ``among``,
    only of those assets."""
    named = referenced_assets(among)
    query = select(Asset.id, Asset.project_id).where(
        Asset.role == AssetRole.DERIVED,
        # Complete ones only: a pending upload is the abandoned-upload rule's, which
        # goes by when its URLs were last issued, so an old slot its creator re-issues is kept.
        Asset.state == AssetState.COMPLETE,
        Asset.deleted_at.is_(None),
        Asset.created_at < moment - ORPHAN_AFTER,
        ~exists().where(named.c.id == Asset.id),
        ~exists().where(
            JobOutput.object_id == Asset.id,
            JobOutput.kind == OutputKind.ASSET,
            Job.id == JobOutput.job_id,
            Job.status.not_in(FINAL),
        ),
    )
    return query if among is None else query.where(Asset.id.in_(among))


async def tombstone_orphans(db: AsyncSession, now: datetime | None = None) -> int:
    """Tombstone the assets `orphans` finds, committing after each batch of a project's. Each is
    audited `asset.delete` with no actor.

    The candidates are found without a lock. Each project's are checked again, by the same
    conditions, and tombstoned under its row lock, which annotation writes hold too, so a
    revision that names an asset while the sweep runs either commits first (the asset is
    then referenced and kept) or waits and then finds the asset deleted (unconfirmed item 5 of
    the review)."""
    moment = now or _now()
    candidates: dict[uuid.UUID, list[uuid.UUID]] = defaultdict(list)
    for asset_id, project_id in (await db.execute(orphans(moment))).all():
        candidates[project_id].append(asset_id)
    await db.commit()
    tombstoned = 0
    for project_id in sorted(candidates):
        for batch in batched(candidates[project_id], PURGE_BATCH, strict=False):
            # The lock first; the check, a statement of its own, then sees every revision
            # committed before it.
            locked = await db.scalar(
                select(Project.id).where(Project.id == project_id).with_for_update()
            )
            if locked is None:
                await db.rollback()
                break
            stamp = now if now is not None else await locked_now(db)
            still = orphans(moment, batch).with_only_columns(Asset.id)
            rows = (
                await db.execute(
                    update(Asset)
                    .where(Asset.id.in_(still.scalar_subquery()))
                    .values(deleted_at=stamp)
                    .returning(Asset.id, Asset.project_id, Asset.site_id, Asset.role)
                )
            ).all()
            await _audit_deletions(db, rows)
            await db.commit()
            tombstoned += len(rows)
    return tombstoned


async def tombstone_abandoned(
    db: AsyncSession, settings: Settings, now: datetime | None = None
) -> int:
    """Tombstone pending assets whose last upload URLs were issued (`updated_at`) more than
    `pending_asset_ttl_seconds` ago: every URL has expired, so nothing completes them any more,
    and the quota they hold is freed. The purge then deletes their objects and aborts their
    uploads. Each is audited `asset.delete` with no actor; the caller commits."""
    moment = now or _now()
    cutoff = moment - timedelta(seconds=settings.pending_asset_ttl_seconds)
    rows = (
        await db.execute(
            update(Asset)
            .where(
                Asset.state == AssetState.PENDING,
                Asset.deleted_at.is_(None),
                Asset.updated_at < cutoff,
            )
            .values(deleted_at=moment, updated_at=func.now())
            .returning(Asset.id, Asset.project_id, Asset.site_id, Asset.role)
        )
    ).all()
    await _audit_deletions(db, rows)
    return len(rows)


async def tombstone_stale_series(db: AsyncSession, now: datetime | None = None) -> int:
    """Tombstone derived series still pending `STALE_SERIES_AFTER` after they were written
    whose job did not succeed under the lease that wrote them (it failed, was cancelled or
    expired, or lost that lease), with their assets: nothing makes them ready any more. Each
    is audited `series.delete` with no actor; the caller commits."""
    moment = now or _now()
    stale = (
        select(Series.id)
        .join(JobOutput, JobOutput.object_id == Series.id)
        .join(Job, Job.id == JobOutput.job_id)
        .where(
            Series.pending.is_(True),
            Series.deleted_at.is_(None),
            Series.created_at < moment - STALE_SERIES_AFTER,
            JobOutput.kind == OutputKind.SERIES,
            (Job.status.in_(FINAL)) | (Job.lease_id != JobOutput.lease_id),
        )
    )
    rows = (
        await db.execute(
            update(Series)
            .where(Series.id.in_(stale))
            .values(deleted_at=moment, updated_at=func.now())
            .returning(Series.id, Series.project_id, Series.site_id)
        )
    ).all()
    if rows:
        await db.execute(
            update(Asset)
            .where(Asset.series_id.in_([row[0] for row in rows]), Asset.deleted_at.is_(None))
            .values(deleted_at=moment, updated_at=func.now())
        )
    for series_id, project_id, site_id in sorted(rows, key=lambda row: (row[1], row[0])):
        await audit.append(
            db,
            audit.AuditAction.SERIES_DELETE,
            actor_id=None,
            object_id=series_id,
            project_id=project_id,
            site_id=site_id,
        )
    return len(rows)


async def _audit_deletions(
    db: AsyncSession, rows: Sequence[Row[uuid.UUID, uuid.UUID, uuid.UUID | None, AssetRole]]
) -> None:
    for asset_id, project_id, site_id, role in sorted(rows, key=lambda row: (row[1], row[0])):
        await audit.append(
            db,
            # An example image or a banner is the project's, not a site's.
            audit.delete_action(role, site_id),
            actor_id=None,
            object_id=asset_id,
            project_id=project_id,
            site_id=site_id,
        )


async def purge_assets(
    db: AsyncSession, storage: Storage, grace: timedelta, now: datetime | None = None
) -> int:
    """Delete the objects of assets tombstoned more than ``grace`` ago and mark them purged,
    committing after each batch. Returns how many were purged."""
    moment = now or _now()
    purged = 0
    while True:
        batch = list(
            await db.scalars(
                select(Asset)
                .where(
                    Asset.deleted_at.is_not(None),
                    Asset.purged_at.is_(None),
                    Asset.deleted_at < moment - grace,
                )
                .order_by(Asset.deleted_at, Asset.id)
                .limit(PURGE_BATCH)
                .with_for_update(skip_locked=True)
            )
        )
        if not batch:
            return purged
        for row in batch:
            if row.upload_id is not None:
                await storage.abort_multipart_upload(row.object_key, row.upload_id)
        await storage.delete_many([row.object_key for row in batch])
        for row in batch:
            row.purged_at, row.upload_id = moment, None
        await db.commit()
        purged += len(batch)


async def abort_stale_uploads(
    db: AsyncSession, storage: Storage, now: datetime | None = None, prefix: str = OBJECT_PREFIX
) -> int:
    """Abort the multipart uploads under ``prefix`` (the projects') started before
    `STALE_UPLOAD_AFTER`, and clear them from their pending assets, committing after each: the
    creator's next slot request starts a new upload (review finding L6)."""
    cutoff = (now or _now()) - STALE_UPLOAD_AFTER
    aborted = 0
    for upload in await storage.list_multipart_uploads(prefix):
        if upload["Initiated"] < cutoff:
            await storage.abort_multipart_upload(upload["Key"], upload["UploadId"])
            await db.execute(
                update(Asset)
                .where(Asset.object_key == upload["Key"], Asset.upload_id == upload["UploadId"])
                .values(upload_id=None)
            )
            await db.commit()
            aborted += 1
    return aborted


async def recover_stalled_jobs(app: App) -> tuple[int, int]:
    """Jobs of workers that stopped sending heartbeats while running them: each is queued again
    when its task retries and has attempts left (a task without a queueing lock, so that it
    cannot clash with a newer copy), and marked failed otherwise. Returns (retried, failed)."""
    retried = failed = 0
    for job in await app.job_manager.get_stalled_jobs(seconds_since_heartbeat=STALLED_AFTER):
        if job.id is None:  # a row read from the table always has one
            continue
        task = app.tasks.get(job.task_name)
        retry = (
            task.get_retry_exception(RuntimeError("the worker stopped"), job)
            if task is not None and job.queueing_lock is None
            else None
        )
        if retry is not None:
            decision = retry.retry_decision
            await app.job_manager.retry_job(
                job,
                retry_at=decision.retry_at,
                priority=decision.priority,
                queue=decision.queue,
                lock=decision.lock,
            )
            retried += 1
        else:
            await app.job_manager.finish_job_by_id_async(
                job.id, status=Status.FAILED, delete_job=False
            )
            failed += 1
    if retried or failed:
        logger.warning("Stalled jobs recovered", extra={"retried": retried, "failed": failed})
    return retried, failed


@jobs.app.periodic(cron="* * * * *")
@jobs.app.task(
    name="instance.recover_jobs", queueing_lock="instance.recover_jobs", pass_context=True
)
async def recover_jobs(context: JobContext, timestamp: int) -> None:
    """`recover_stalled_jobs`, every minute. It takes no `lock`: a job left running holds its
    own, so whatever frees the others must never wait for one."""
    del timestamp
    await recover_stalled_jobs(context.app)


@jobs.app.periodic(cron="*/15 * * * *")
@jobs.app.task(
    name="instance.purge_sweep",
    queue=jobs.PURGE_QUEUE,
    pass_context=True,
    **jobs.alone("instance.purge_sweep"),
)
async def purge_sweep(context: JobContext, timestamp: int) -> None:
    del timestamp  # the scheduled time; ages are relative to now
    settings = get_settings()
    storage = Storage.from_settings(settings)
    async with jobs.session() as db:
        orphans = await tombstone_orphans(db)
        abandoned = await tombstone_abandoned(db, settings)
        stale_series = await tombstone_stale_series(db)
        await db.commit()
        purged = await purge_assets(db, storage, upload_grace(settings))
        aborted = await abort_stale_uploads(db, storage)
    await context.app.job_manager.delete_old_jobs(
        nb_hours=JOB_RETENTION_HOURS,
        include_failed=True,
        include_cancelled=True,
        include_aborted=True,
    )
    if orphans or abandoned or stale_series or purged or aborted:
        logger.info(
            "Purge sweep",
            extra={
                "orphans": orphans,
                "abandoned": abandoned,
                "stale_series": stale_series,
                "purged": purged,
                "uploads_aborted": aborted,
            },
        )
