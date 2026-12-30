"""Instance health for the superadmin console (spec §13): database, storage (reachable, and how
much the projects use of what their quotas allow), the free space of the database's disk, job
queue, the hosting server's export worker, the keys of open projects, email delivery, the last
backup, version and pending migrations.

`GET /v1/health/ready` stays the load balancer's probe; this report is for people and says what
is wrong. Each probe has its own timeout, so one dependency that hangs does not hide the others.
"""

import asyncio
import logging
import time
from collections.abc import Awaitable
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from alembic.script import ScriptDirectory
from fastapi import APIRouter, Request
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import __version__, audit, legal_texts, mail, migrations
from ygg_api.auth.otp import send_otp_email
from ygg_api.auth.sessions import AppSettings, Superadmin
from ygg_api.db import Session
from ygg_api.exports import instance as bundled_worker
from ygg_api.instance import project_keys
from ygg_api.instance.disk import DiskHealth, measure
from ygg_api.instance.usage import storage_used
from ygg_api.projects.models import Project
from ygg_api.projects.notify import send_invitation_email
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings
from ygg_api.storage import Storage

router = APIRouter(prefix="/admin/health", tags=["admin"])
logger = logging.getLogger(__name__)

PROBE_TIMEOUT_SECONDS = 3.0
WORKER_ALIVE = timedelta(seconds=60)
"""A worker counts as alive while its heartbeat (every 10 s) is younger than this."""
WINDOW = timedelta(hours=24)
EMAIL_TASKS = (send_otp_email.name, send_invitation_email.name)

Status = Literal["ok", "unavailable"]


class HealthProbe(ApiModel):
    status: Status
    latency_ms: float | None
    """How long the probe took; null when it failed."""


class QueueHealth(ApiModel):
    """Procrastinate's jobs (background tasks, not processor jobs)."""

    status: Literal["ok", "no-worker"]
    due: int
    """Jobs waiting to run now."""
    scheduled: int
    """Jobs waiting for a later time (retries, delayed purges)."""
    running: int
    oldest_due_seconds: float | None
    """How long the oldest due job has waited."""
    failed_24h: int
    """Jobs that failed for good in the last 24 hours."""
    workers: int
    """Workers with a recent heartbeat."""


class EmailHealth(ApiModel):
    status: Status
    """Whether the SMTP server accepts a connection and answers NOOP."""
    latency_ms: float | None
    sent_24h: int
    retried_24h: int
    """Sending attempts that failed and were retried in the last 24 hours."""
    failed_24h: int
    """Messages given up on in the last 24 hours."""


class MigrationState(ApiModel):
    current: list[str]
    """Revisions the database is at."""
    heads: list[str]
    """Revisions this version of the API expects."""
    pending: bool


class StorageUse(ApiModel):
    """What the projects store, against what their quotas allow (the storage service reports no
    capacity of its own)."""

    used_bytes: int
    """Live assets and export archives on the host, every project."""
    allocated_bytes: int
    """Every project's storage quota, together."""


class ExportWorkerHealth(ApiModel):
    """The hosting server's export worker."""

    status: Literal["ok", "not-seen", "off"]
    """`off`: no instance token is set, so none runs; `not-seen`: none asked for work lately."""
    seen_at: datetime | None
    version: str | None


class BackupHealth(ApiModel):
    last_at: datetime | None
    """When `ygg-admin backup` last completed, if it ever did."""


class LegalTextsHealth(ApiModel):
    """The privacy notice and the terms of use people are shown."""

    missing: list[str]
    """The settings to set before both are published; empty when they are."""
    sign_up_held: bool
    """Public sign-up is turned on, and closed until then."""


class InstanceHealth(ApiModel):
    status: Literal["ok", "degraded"]
    """`degraded` when any probe failed, no worker is alive, the export worker is configured
    but not seen, the API or the worker lacks the key of open projects, or migrations are
    pending. A disk filling up is not: everything still works."""
    version: str
    checked_at: datetime
    database: HealthProbe
    storage: HealthProbe
    storage_use: StorageUse
    disk: DiskHealth
    queue: QueueHealth
    export_worker: ExportWorkerHealth
    project_keys: project_keys.ProjectKeysHealth
    email: EmailHealth
    backup: BackupHealth
    migrations: MigrationState
    legal_texts: LegalTextsHealth
    """No probe: what is missing does not make the instance `degraded`."""


async def _probe(name: str, probe: Awaitable[object]) -> HealthProbe:
    started = time.perf_counter()
    try:
        async with asyncio.timeout(PROBE_TIMEOUT_SECONDS):
            await probe
    except Exception:
        logger.warning("Health probe failed: %s", name, exc_info=True)
        return HealthProbe(status="unavailable", latency_ms=None)
    return HealthProbe(status="ok", latency_ms=round((time.perf_counter() - started) * 1000, 1))


async def _queue(db: AsyncSession, now: datetime) -> QueueHealth:
    counts = (
        await db.execute(
            text(
                "SELECT"
                " count(*) FILTER (WHERE status = 'todo'"
                "   AND (scheduled_at IS NULL OR scheduled_at <= :now)),"
                " count(*) FILTER (WHERE status = 'todo' AND scheduled_at > :now),"
                " count(*) FILTER (WHERE status = 'doing')"
                " FROM procrastinate_jobs"
            ),
            {"now": now},
        )
    ).one()
    oldest = await db.scalar(
        text(
            "SELECT min(coalesce(j.scheduled_at, e.at)) FROM procrastinate_jobs j"
            " JOIN procrastinate_events e ON e.job_id = j.id AND e.type = 'deferred'"
            " WHERE j.status = 'todo' AND (j.scheduled_at IS NULL OR j.scheduled_at <= :now)"
        ),
        {"now": now},
    )
    failed = await db.scalar(
        text("SELECT count(*) FROM procrastinate_events WHERE type = 'failed' AND at >= :since"),
        {"since": now - WINDOW},
    )
    workers = await db.scalar(
        text("SELECT count(*) FROM procrastinate_workers WHERE last_heartbeat >= :since"),
        {"since": now - WORKER_ALIVE},
    )
    return QueueHealth(
        status="ok" if workers else "no-worker",
        due=counts[0],
        scheduled=counts[1],
        running=counts[2],
        oldest_due_seconds=round((now - oldest).total_seconds(), 1) if oldest else None,
        failed_24h=failed or 0,
        workers=workers or 0,
    )


async def _email_jobs(db: AsyncSession, now: datetime) -> dict[str, int]:
    rows = await db.execute(
        text(
            "SELECT e.type::text, count(*) FROM procrastinate_events e"
            " JOIN procrastinate_jobs j ON j.id = e.job_id"
            " WHERE j.task_name = ANY(:tasks) AND e.at >= :since"
            " AND e.type IN ('succeeded', 'deferred_for_retry', 'failed')"
            " GROUP BY e.type"
        ),
        {"tasks": list(EMAIL_TASKS), "since": now - WINDOW},
    )
    return {kind: count for kind, count in rows}


async def _storage_use(db: AsyncSession) -> StorageUse:
    allocated = await db.scalar(select(func.coalesce(func.sum(Project.quota_storage_bytes), 0)))
    return StorageUse(used_bytes=await storage_used(db), allocated_bytes=int(allocated or 0))


async def _export_worker(db: AsyncSession, settings: Settings, now: datetime) -> ExportWorkerHealth:
    if settings.export_worker_token is None:
        return ExportWorkerHealth(status="off", seen_at=None, version=None)
    row = await bundled_worker.announced(db)
    if row is None:
        return ExportWorkerHealth(status="not-seen", seen_at=None, version=None)
    live = bundled_worker.is_live(row, now)
    return ExportWorkerHealth(
        status="ok" if live else "not-seen", seen_at=row.seen_at, version=row.version
    )


async def _last_backup(db: AsyncSession) -> BackupHealth:
    last = await db.scalar(
        select(func.max(audit.AuditEvent.occurred_at)).where(
            audit.in_chain(None), audit.AuditEvent.action == audit.AuditAction.INSTANCE_BACKUP
        )
    )
    return BackupHealth(last_at=last)


async def _migrations(db: AsyncSession) -> MigrationState:
    current = sorted(await db.scalars(text("SELECT version_num FROM alembic_version")))
    heads = sorted(ScriptDirectory.from_config(migrations.config()).get_heads())
    return MigrationState(current=current, heads=heads, pending=current != heads)


@router.get("")
async def instance_health(
    request: Request, _: Superadmin, db: Session, settings: AppSettings
) -> InstanceHealth:
    """Probe the database, storage and SMTP server; report storage use, the job queue, the
    export worker, the keys of open projects, the last backup and migrations."""
    storage: Storage = request.app.state.storage
    now = datetime.now(UTC)
    database, storage_probe, smtp = await asyncio.gather(
        _probe("database", db.execute(text("SELECT 1"))),
        _probe("storage", storage.ping()),
        _probe("email", mail.probe(settings, PROBE_TIMEOUT_SECONDS)),
    )
    queue = await _queue(db, now)
    sent: dict[str, Any] = await _email_jobs(db, now)
    schema = await _migrations(db)
    use = await _storage_use(db)
    exporter = await _export_worker(db, settings, now)
    keys = await project_keys.check(db, settings)
    last_backup = await _last_backup(db)
    healthy = (
        database.status == storage_probe.status == smtp.status == "ok"
        and queue.status == "ok"
        and exporter.status != "not-seen"
        and keys.status == "ok"
        and not schema.pending
    )
    return InstanceHealth(
        status="ok" if healthy else "degraded",
        version=__version__,
        checked_at=now,
        database=database,
        storage=storage_probe,
        storage_use=use,
        disk=measure(settings),
        queue=queue,
        export_worker=exporter,
        project_keys=keys,
        email=EmailHealth(
            status=smtp.status,
            latency_ms=smtp.latency_ms,
            sent_24h=sent.get("succeeded", 0),
            retried_24h=sent.get("deferred_for_retry", 0),
            failed_24h=sent.get("failed", 0),
        ),
        backup=last_backup,
        migrations=schema,
        legal_texts=LegalTextsHealth(
            missing=(waiting := legal_texts.missing(settings)),
            sign_up_held=settings.public_sign_up and bool(waiting),
        ),
    )
