"""The free space of the disk that holds the database, and the superadmins' warnings about it.

When that disk is full PostgreSQL cannot write and the whole platform stops, whoever filled it.
`measure` asks the file system of ``YGG_DATABASE_DISK_PATH``, where `deploy/compose.yml` mounts
the database's volume read-only: what is measured is the database's own disk, not the container's,
and the directory itself stays closed to the API's user. Unset or unreadable, the answer is
unknown, never a guess.

`watch_disk`, every minute in the job worker, emails every superadmin once when less than 15% is
free and once when less than 7% is, then not again until 20% is free (`job_worker.disk_warned`):
early enough for the email to be queued and sent while there is still room to write.
"""

import logging
import os
from typing import Literal

from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import jobs
from ygg_api.instance import alerts
from ygg_api.instance.models import JobWorker
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings, get_settings

logger = logging.getLogger(__name__)

LOW_PERCENT = 15
CRITICAL_PERCENT = 7
RECOVERED_PERCENT = 20
"""Above `LOW_PERCENT`, so that a disk hovering around it sends one email, not one a day."""


class DiskHealth(ApiModel):
    """The disk that holds the database."""

    status: Literal["ok", "low", "critical", "unknown"]
    """`low`: less than 15% free; `critical`: less than 7%; `unknown`: the server cannot tell."""
    free_bytes: int | None
    """What an ordinary process, the database among them, may still write."""
    total_bytes: int | None


UNKNOWN = DiskHealth(status="unknown", free_bytes=None, total_bytes=None)


def free_percent(disk: DiskHealth) -> float:
    return 100 * (disk.free_bytes or 0) / (disk.total_bytes or 1)


def measure(settings: Settings) -> DiskHealth:
    """The disk as `df` counts it: without the blocks reserved to root."""
    if settings.database_disk_path is None:
        return UNKNOWN
    try:
        found = os.statvfs(settings.database_disk_path)
    except OSError:
        logger.warning("The database's disk cannot be measured", exc_info=True)
        return UNKNOWN
    free = found.f_bavail * found.f_frsize
    total = (found.f_blocks - found.f_bfree) * found.f_frsize + free
    if total <= 0:
        return UNKNOWN
    percent = 100 * free / total
    return DiskHealth(
        status="critical"
        if percent < CRITICAL_PERCENT
        else "low"
        if percent < LOW_PERCENT
        else "ok",
        free_bytes=free,
        total_bytes=total,
    )


async def warn(db: AsyncSession, disk: DiskHealth) -> bool:
    """Queue the superadmins' email if ``disk`` got worse than they were told; it commits.
    Returns whether it did."""
    if disk.status == "unknown":
        return False
    row = await db.get(JobWorker, 1, with_for_update=True)
    if row is None:
        row = JobWorker(id=1)
        db.add(row)
    told = row.disk_warned
    level = {"low": LOW_PERCENT, "critical": CRITICAL_PERCENT}.get(disk.status)
    worse = level is not None and (told is None or level < told)
    if worse:
        row.disk_warned = level
        await alerts.alert(db, "disk")
        logger.warning("The database's disk is filling up", extra={"free_bytes": disk.free_bytes})
    elif free_percent(disk) >= RECOVERED_PERCENT:
        row.disk_warned = None
    await db.commit()
    return worse


@jobs.app.periodic(cron="* * * * *")
@jobs.app.task(name="instance.watch_disk", **jobs.alone("instance.watch_disk"))
async def watch_disk(timestamp: int) -> None:
    del timestamp
    async with jobs.session() as db:
        await warn(db, measure(get_settings()))
