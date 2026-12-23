"""Periodic export housekeeping: lease expiry and stale drafts (architecture §18).

An export worker that stops sending heartbeats loses its lease once ``lease_expires_at``
passes (its calls answer `lease-lost` from then on); ``expire_leases`` then requeues the export
for the next claim, and the third expired lease fails it (`export.fail`, no actor). It runs from
the processors' minute task, next to the jobs' expiry.

A draft not started within ``export_draft_ttl_hours`` is deleted with its inputs and grants,
recorded as `export.cancel` with no actor.
"""

import logging
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs
from ygg_api.exports.models import LEASED, Export, ExportStatus
from ygg_api.exports.sweep import schedule_purge
from ygg_api.settings import Settings, get_settings
from ygg_api.snapshots.models import Snapshot

MAX_EXPIRIES = 3

logger = logging.getLogger(__name__)


async def expire_leases(db: AsyncSession, now: datetime | None = None) -> tuple[int, int]:
    """Requeue or fail every export whose lease expired before ``now``; the caller commits.

    Returns how many exports were requeued and how many failed."""
    moment = now or datetime.now(UTC)
    stale = await db.scalars(
        select(Export)
        .where(Export.status.in_(LEASED), Export.lease_expires_at < moment)
        .order_by(Export.id)
        .with_for_update(skip_locked=True)
    )
    requeued = failed = 0
    for export in stale:
        export.expiries += 1
        if export.expiries >= MAX_EXPIRIES:
            export.status = ExportStatus.FAILED
            await audit.append(
                db,
                audit.AuditAction.EXPORT_FAIL,
                actor_id=None,
                object_id=export.id,
                project_id=export.project_id,
            )
            await schedule_purge(db, export)
            failed += 1
        else:
            export.status = ExportStatus.QUEUED
            requeued += 1
    return requeued, failed


async def delete_stale_drafts(
    db: AsyncSession, settings: Settings, now: datetime | None = None
) -> int:
    """Delete the export drafts and the snapshot drafts older than the draft TTL; the
    caller commits. Returns how many."""
    cutoff = (now or datetime.now(UTC)) - timedelta(hours=settings.export_draft_ttl_hours)
    rows = (
        await db.execute(
            delete(Export)
            .where(Export.status == ExportStatus.DRAFT, Export.created_at < cutoff)
            .returning(Export.id, Export.project_id)
        )
    ).all()
    for export_id, project_id in sorted(rows):
        await audit.append(
            db,
            audit.AuditAction.EXPORT_CANCEL,
            actor_id=None,
            object_id=export_id,
            project_id=project_id,
        )
    # Snapshot drafts not sealed within the same time.
    snapshots = (
        await db.execute(
            delete(Snapshot)
            .where(Snapshot.sealed_at.is_(None), Snapshot.created_at < cutoff)
            .returning(Snapshot.id, Snapshot.project_id)
        )
    ).all()
    for snapshot_id, project_id in sorted(snapshots):
        await audit.append(
            db,
            audit.AuditAction.SNAPSHOT_DELETE,
            actor_id=None,
            object_id=snapshot_id,
            project_id=project_id,
        )
    return len(rows) + len(snapshots)


@jobs.app.periodic(cron="*/15 * * * *")
@jobs.app.task(name="exports.delete_stale_drafts", **jobs.alone("exports.delete_stale_drafts"))
async def delete_stale_drafts_task(timestamp: int) -> None:
    del timestamp
    async with jobs.session() as db:
        deleted = await delete_stale_drafts(db, get_settings())
        await db.commit()
    if deleted:
        logger.info("Stale export drafts deleted", extra={"deleted": deleted})
