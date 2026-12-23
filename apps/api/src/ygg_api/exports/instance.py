"""The instance token of the hosting server's export worker and its announced keys.

Kept apart from the routes (`exports.bundled`) so that the processor API's authentication can
accept the instance token without importing them.
"""

import hashlib
import hmac
from datetime import UTC, datetime, timedelta

from sqlalchemy import ColumnElement, and_, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.errors import ProblemError
from ygg_api.exports.models import BundledWorker
from ygg_api.processors.models import Deployment, Processor, ProcessorKind
from ygg_api.projects import policy
from ygg_api.projects.models import Project
from ygg_api.settings import Settings


def token_matches(settings: Settings, token: str) -> bool:
    """Whether ``token`` is ``YGG_EXPORT_WORKER_TOKEN``, compared as SHA-256 in constant time."""
    configured = settings.export_worker_token
    if configured is None:
        return False
    expected = hashlib.sha256(configured.get_secret_value().encode()).digest()
    return hmac.compare_digest(hashlib.sha256(token.encode()).digest(), expected)


async def announced(db: AsyncSession) -> BundledWorker | None:
    """What the bundled worker last announced, if it ever did."""
    return await db.scalar(
        select(BundledWorker).execution_options(populate_existing=True).where(BundledWorker.id == 1)
    )


SEEN_EVERY = timedelta(seconds=30)
"""How often a claim or heartbeat of the bundled worker stamps `seen_at` (one write at most)."""

LIVE_WITHIN = timedelta(minutes=3)
"""A worker seen within this long is reported live: it asks for work every few seconds while
idle, and renews each lease well within this while it packages (`processor_lease_seconds`)."""


async def mark_seen(db: AsyncSession) -> None:
    """Stamps the bundled worker as seen now, unless it was within `SEEN_EVERY`; the caller
    commits."""
    now = datetime.now(UTC)
    await db.execute(
        update(BundledWorker)
        .where(
            BundledWorker.id == 1,
            or_(BundledWorker.seen_at.is_(None), BundledWorker.seen_at < now - SEEN_EVERY),
        )
        .values(seen_at=now)
    )


def is_live(bundled: BundledWorker, now: datetime | None = None) -> bool:
    """Whether the bundled worker was seen within `LIVE_WITHIN`."""
    seen = bundled.seen_at
    return seen is not None and (now or datetime.now(UTC)) - seen < LIVE_WITHIN


def holds_keys(worker: Processor, bundled: BundledWorker | None) -> bool:
    """Whether the bundled worker holds the registration's private keys: it announced the same
    public keys."""
    return (
        bundled is not None
        and worker.x25519_public == bundled.x25519_public
        and worker.ed25519_public == bundled.ed25519_public
    )


def runs_descriptor(worker: Processor, bundled: BundledWorker | None) -> bool:
    """Whether the bundled worker runs with the descriptor the registration signed: a new
    version of the worker (other formats) announces other descriptor bytes, and its
    trust check refuses a record that commits to the old ones."""
    return (
        bundled is not None
        and worker.descriptor_sha256 == hashlib.sha256(bundled.descriptor_bytes).digest()
    )


def is_stale(worker: Processor, bundled: BundledWorker | None, project: Project) -> bool:
    """A `bundled` registration whose keys the bundled worker no longer announces (it lost its
    volume and made new ones), or whose descriptor it no longer runs (it was upgraded): nothing
    can package its exports until an admin registers the worker again.

    In an open project an upgrade changes nothing: the worker goes on under the descriptor the
    registration signed (``BundledClaim.descriptor_bytes``), so what waits is still packaged."""
    return worker.deployment is Deployment.BUNDLED and not (
        holds_keys(worker, bundled)
        and (policy.is_open(project) or runs_descriptor(worker, bundled))
    )


def packages(bundled: BundledWorker) -> ColumnElement[bool]:
    """The `bundled` registrations (joined with their project) that are not stale (``is_stale``)."""
    return and_(
        Processor.kind == ProcessorKind.EXPORT_WORKER,
        Processor.deployment == Deployment.BUNDLED,
        Processor.x25519_public == bundled.x25519_public,
        Processor.ed25519_public == bundled.ed25519_public,
        Project.open
        | (Processor.descriptor_sha256 == hashlib.sha256(bundled.descriptor_bytes).digest()),
    )


def stale_problem() -> ProblemError:
    return ProblemError(
        409,
        "export-worker-stale",
        "The hosting server's export worker has new keys or a new version since this "
        "registration: an admin must register it again.",
    )
