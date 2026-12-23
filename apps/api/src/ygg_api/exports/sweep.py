"""Deleting export archives: the purge of one export and the export sweep (architecture §18).

Export archives are plaintext, so they must not outlive their export. Their objects live in the
asset bucket under the prefix ``exports/``, at ``exports/{project id}/{export id}/``, which nothing
else writes; nothing here lists or deletes a key outside ``exports/``:

- **Purge of one export** (`purge_export`, a job deferred in the same transaction as the change
  that ends the export: revocation, cancellation, failure): aborts the export's multipart uploads,
  deletes its objects and, once storage holds nothing under its prefix, sets `purged_at` (audited
  `export.purge`, no actor). Repeating it is harmless.
- **The sweep** (`exports.sweep`, every 15 minutes; `ygg-admin sweep-exports` runs it at once):
  ready exports past `expires_at` become `expired` (`export.expire`); started exports not ready
  within `export_build_timeout_hours` fail (`export.fail`); ready `host` exports whose archive
  storage no longer holds (an instance restored from a backup, which leaves ``exports/`` out)
  become `expired` too (`end_lost`), so their links stop; every ended `host` export not yet
  purged is purged; and ``exports/`` is reconciled (`reconcile`).

The bucket may be shared by several databases (the API tests, the E2E suite and the development
app all use the development bucket), so the reconciliation deletes only what this database proves
dead, or what no export of any database can still own: an object or upload under ``exports/`` goes
if its export is a row of this database that is already purged, or if it is older than the longest
an export can live (`orphan_age`: the build timeout plus 30 days plus a day, the same age as the
lifecycle backstop). A key's export is matched by its project and export ID together: export IDs
are the client's, so another database may hold the same ID (review finding R1-L10). Anything
else that no live export of this database owns is another database's, or not yet expired, and
stays. A deleted project's exports go with its other objects
(`instance.purge.purge_project` deletes ``exports/{project id}/`` too).

A `worker`-destination export keeps nothing on the host: its worker deletes its copy and confirms
it (`…:purged`), which sets `purged_at`.
"""

import logging
import re
import uuid
from datetime import UTC, datetime, timedelta

from procrastinate import RetryStrategy
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit, jobs
from ygg_api.exports.models import (
    ENDED,
    UNFINISHED,
    Destination,
    Export,
    ExportChunk,
    ExportPart,
    ExportStatus,
)
from ygg_api.settings import Settings, get_settings
from ygg_api.storage import EXPORT_MAX_DAYS, EXPORT_PREFIX, Storage

EXPORT_KEY = re.compile(r"^exports/([0-9a-f-]{36})/([0-9a-f-]{36})/")

logger = logging.getLogger(__name__)


def project_exports_prefix(project_id: uuid.UUID) -> str:
    """Where a project's export archives live in the bucket."""
    return f"{EXPORT_PREFIX}{project_id}/"


def export_prefix(export: Export) -> str:
    return f"{project_exports_prefix(export.project_id)}{export.id}/"


def orphan_age(settings: Settings) -> timedelta:
    """The longest an export's objects can be needed: built within the build timeout, kept at
    most 30 days once ready; a day more for clocks and the sweep's period."""
    return timedelta(hours=settings.export_build_timeout_hours, days=EXPORT_MAX_DAYS + 1)


def _now() -> datetime:
    return datetime.now(UTC)


async def schedule_purge(db: AsyncSession, export: Export) -> None:
    """Delete the export's stored archive once the caller's transaction commits (`host` only;
    the sweep catches it if the job is lost)."""
    if export.destination is Destination.HOST:
        await jobs.defer(db, purge_export_task, export_id=str(export.id))


async def _empty(storage: Storage, prefix: str) -> bool:
    return not await storage.list_keys(prefix) and not await storage.list_multipart_uploads(prefix)


async def purge_export(db: AsyncSession, storage: Storage, export_id: uuid.UUID) -> bool:
    """Delete an ended `host` export's objects and uploads and mark it purged. Returns whether
    it is purged now. Exports that have not ended, or that are gone, keep their objects (the
    reconciliation removes those of deleted rows)."""
    export = await db.scalar(select(Export).where(Export.id == export_id).with_for_update())
    if export is None or export.status not in ENDED or export.destination is not Destination.HOST:
        await db.rollback()
        return False
    if export.purged_at is not None:
        await db.rollback()
        return True
    prefix = export_prefix(export)
    for upload in await storage.list_multipart_uploads(prefix):
        await storage.abort_multipart_upload(upload["Key"], upload["UploadId"])
    await storage.delete_prefix(prefix)
    if not await _empty(storage, prefix):
        await db.rollback()
        return False
    await db.execute(delete(ExportChunk).where(ExportChunk.export_id == export_id))
    await db.execute(
        delete(ExportPart).where(
            ExportPart.export_id == export_id, ExportPart.completed_at.is_(None)
        )
    )
    export.purged_at = _now()
    await audit.append(
        db,
        audit.AuditAction.EXPORT_PURGE,
        actor_id=None,
        object_id=export.id,
        project_id=export.project_id,
    )
    await db.commit()
    return True


@jobs.app.task(
    name="exports.purge_export",
    queue=jobs.PURGE_QUEUE,
    retry=RetryStrategy(max_attempts=10, wait=60),
)
async def purge_export_task(export_id: str) -> None:
    async with jobs.session() as db:
        purged = await purge_export(db, Storage.from_settings(get_settings()), uuid.UUID(export_id))
    logger.info("Export purge", extra={"export_id": export_id, "purged": purged})


async def expire_ready(db: AsyncSession, now: datetime | None = None) -> int:
    """Ready exports past their expiry become `expired` (the link already answers 410); the
    caller commits and purges them."""
    moment = now or _now()
    rows = list(
        await db.scalars(
            select(Export)
            .where(Export.status == ExportStatus.READY, Export.expires_at <= moment)
            .order_by(Export.id)
            .with_for_update(skip_locked=True)
        )
    )
    for export in rows:
        export.status = ExportStatus.EXPIRED
        await audit.append(
            db,
            audit.AuditAction.EXPORT_EXPIRE,
            actor_id=None,
            object_id=export.id,
            project_id=export.project_id,
        )
    return len(rows)


async def end_lost(db: AsyncSession, storage: Storage) -> int:
    """Ready `host` exports with a completed part whose object storage no longer holds become
    `expired` (`export.expire`, no actor); the caller commits and purges them. That happens on an
    instance restored from a backup, which leaves ``exports/`` out (install guide, "Backups"):
    their links then stop with the answer of an expired export instead of redirecting to a
    missing object. The ready exports are read before storage is listed, and a part completes
    before its export is ready, so an export that becomes ready meanwhile is not judged."""
    ready = list(
        await db.scalars(
            select(Export)
            .where(
                Export.status == ExportStatus.READY,
                Export.destination == Destination.HOST,
                Export.purged_at.is_(None),
            )
            .order_by(Export.id)
        )
    )
    if not ready:
        return 0
    parts = await db.execute(
        select(ExportPart.export_id, ExportPart.object_key).where(
            ExportPart.export_id.in_([export.id for export in ready]),
            ExportPart.completed_at.is_not(None),
        )
    )
    keys: dict[uuid.UUID, set[str]] = {}
    for export_id, key in parts:
        if key is not None:
            keys.setdefault(export_id, set()).add(key)
    lost = [
        export.id
        for export in ready
        if not keys.get(export.id, set()) <= set(await storage.list_keys(export_prefix(export)))
    ]
    if not lost:
        return 0
    rows = list(
        await db.scalars(
            select(Export)
            .where(Export.id.in_(lost), Export.status == ExportStatus.READY)
            .order_by(Export.id)
            .with_for_update(skip_locked=True)
        )
    )
    for export in rows:
        export.status = ExportStatus.EXPIRED
        await audit.append(
            db,
            audit.AuditAction.EXPORT_EXPIRE,
            actor_id=None,
            object_id=export.id,
            project_id=export.project_id,
        )
        logger.warning(
            "Ready export without its archive in storage (restored from a backup?): expired",
            extra={"export_id": str(export.id), "project_id": str(export.project_id)},
        )
    return len(rows)


async def fail_overdue(db: AsyncSession, settings: Settings, now: datetime | None = None) -> int:
    """Started exports that are not ready within the build timeout fail; the caller commits."""
    cutoff = (now or _now()) - timedelta(hours=settings.export_build_timeout_hours)
    rows = list(
        await db.scalars(
            select(Export)
            .where(Export.status.in_(UNFINISHED), Export.started_at < cutoff)
            .order_by(Export.id)
            .with_for_update(skip_locked=True)
        )
    )
    for export in rows:
        export.status = ExportStatus.FAILED
        await audit.append(
            db,
            audit.AuditAction.EXPORT_FAIL,
            actor_id=None,
            object_id=export.id,
            project_id=export.project_id,
        )
    return len(rows)


def _export_of(key: str) -> tuple[uuid.UUID, uuid.UUID] | None:
    """The (project ID, export ID) a key's place names. Export IDs are the client's choice, so an
    export ID alone does not say whose a key is: an export of this database is the owner only
    under its own project's prefix (review finding R1-L10)."""
    if (match := EXPORT_KEY.match(key)) is None:
        return None
    try:
        return uuid.UUID(match.group(1)), uuid.UUID(match.group(2))
    except ValueError:
        return None


async def reconcile(
    db: AsyncSession,
    storage: Storage,
    settings: Settings,
    now: datetime | None = None,
    prefix: str = EXPORT_PREFIX,
) -> int:
    """Delete the objects and abort the multipart uploads under ``prefix`` (``exports/`` or a
    narrower start of it) that no live export needs: those of exports of this database already
    purged, and those older than `orphan_age` whatever their key (see the module's docstring).
    Never touches a key outside ``exports/``. Returns how many objects and uploads went."""
    if not prefix.startswith(EXPORT_PREFIX):
        raise ValueError(f"The export reconciliation stays under {EXPORT_PREFIX}")
    objects = await storage.list_objects(prefix)
    uploads = [
        (upload["Key"], upload["UploadId"], upload["Initiated"])
        for upload in await storage.list_multipart_uploads(prefix)
    ]
    owners = {
        owner
        for key in [*(key for key, _ in objects), *(key for key, _, _ in uploads)]
        if (owner := _export_of(key)) is not None
    }
    purged: set[tuple[uuid.UUID, uuid.UUID]] = set()
    live: set[tuple[uuid.UUID, uuid.UUID]] = set()
    if owners:
        query = select(Export.project_id, Export.id, Export.purged_at).where(
            Export.id.in_({export_id for _, export_id in owners})
        )
        for project_id, export_id, purged_at in (await db.execute(query)).all():
            (live if purged_at is None else purged).add((project_id, export_id))
    await db.rollback()
    cutoff = (now or _now()) - orphan_age(settings)

    def dead(key: str, since: datetime) -> bool:
        if not key.startswith(EXPORT_PREFIX):
            return False
        owner = _export_of(key)
        if owner in live:
            return False
        return owner in purged or since < cutoff

    removed = 0
    for key, upload_id, initiated in uploads:
        if dead(key, initiated):
            await storage.abort_multipart_upload(key, upload_id)
            removed += 1
    stray = [key for key, modified in objects if dead(key, modified)]
    await storage.delete_many(stray)
    return removed + len(stray)


async def sweep(
    db: AsyncSession, storage: Storage, settings: Settings, now: datetime | None = None
) -> dict[str, int]:
    """Expire, fail, purge and reconcile (see the module's docstring). ``now`` moves the clock of
    the expiry and the build timeout only."""
    expired = await expire_ready(db, now)
    failed = await fail_overdue(db, settings, now)
    await db.commit()
    lost = await end_lost(db, storage)
    await db.commit()
    ended = list(
        await db.scalars(
            select(Export.id)
            .where(
                Export.status.in_(ENDED),
                Export.destination == Destination.HOST,
                Export.purged_at.is_(None),
            )
            .order_by(Export.id)
        )
    )
    await db.rollback()
    purged = 0
    for export_id in ended:
        purged += await purge_export(db, storage, export_id)
    # The reconciliation keeps the real clock: an earlier or later `now` (tests simulate expiry
    # and the build timeout) would judge the ages of other databases' objects in the bucket.
    removed = await reconcile(db, storage, settings)
    return {
        "expired": expired,
        "failed": failed,
        "lost": lost,
        "purged": purged,
        "reconciled": removed,
    }


@jobs.app.periodic(cron="*/15 * * * *")
@jobs.app.task(name="exports.sweep", queue=jobs.PURGE_QUEUE, **jobs.alone("exports.sweep"))
async def sweep_task(timestamp: int) -> None:
    del timestamp  # the scheduled time; ages are relative to now
    settings = get_settings()
    async with jobs.session() as db:
        counts = await sweep(db, Storage.from_settings(settings), settings)
    if any(counts.values()):
        logger.info("Export sweep", extra=counts)
