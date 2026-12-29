"""Prometheus metrics at `/metrics` (spec §13), for existing monitoring.

The endpoint is protected: it answers only a `Authorization: Bearer <YGG_METRICS_TOKEN>`
request, and 404 while no token is configured. Deployments should also keep it off the public
network.

Two kinds of metrics:

- **HTTP**, per API process: requests by method, operation (the route's operation ID) and
  status, and their durations (`MetricsMiddleware`).
- **Instance gauges**, read from the database at scrape time: projects by status, live assets
  and their bytes, users, live sessions, annotations, processor jobs, background jobs and live
  workers; and the free space and size of the database's disk, absent when the server cannot
  tell (`instance.disk`). They are instance totals only, never per-project figures.
"""

import hmac
import time
from collections.abc import Iterable, Iterator
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Request, Response
from prometheus_client import CONTENT_TYPE_LATEST, CollectorRegistry, Counter, Histogram
from prometheus_client.core import GaugeMetricFamily, Metric
from prometheus_client.exposition import generate_latest
from prometheus_client.registry import Collector
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from ygg_api import __version__
from ygg_api.annotations.models import Annotation
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.models import User
from ygg_api.auth.sessions import AppSettings
from ygg_api.data.models import Asset
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.instance.disk import measure
from ygg_api.processors.models import Job
from ygg_api.projects.models import Project
from ygg_api.telemetry import operation_name

router = APIRouter(tags=["metrics"])

HTTP = CollectorRegistry(auto_describe=True)
REQUESTS = Counter(
    "ygg_http_requests",
    "HTTP requests handled by this API process.",
    ["method", "operation", "status"],
    registry=HTTP,
)
DURATION = Histogram(
    "ygg_http_request_duration_seconds",
    "Time to answer HTTP requests, by operation.",
    ["method", "operation"],
    registry=HTTP,
)
WORKER_ALIVE = timedelta(seconds=60)


class MetricsMiddleware:
    """Counts and times every HTTP request by the operation ID of its route
    (`projects_get_project`), so IDs in paths never become label values."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        started = time.perf_counter()
        status = 500

        async def send_status(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        try:
            await self.app(scope, receive, send_status)
        finally:
            operation = operation_name(scope.get("route"))
            method = scope["method"]
            REQUESTS.labels(method, operation, str(status)).inc()
            DURATION.labels(method, operation).observe(time.perf_counter() - started)


class _Families(Collector):
    def __init__(self, families: list[Metric]) -> None:
        self.families = families

    def collect(self) -> Iterable[Metric]:
        return iter(self.families)


def _gauge(name: str, doc: str, rows: Iterable[tuple[Any, ...]], labels: list[str]) -> Metric:
    family = GaugeMetricFamily(name, doc, labels=labels)
    for *values, count in rows:
        family.add_metric([str(value) for value in values], float(count or 0))
    return family


def _single(name: str, doc: str, value: Any) -> Metric:
    return GaugeMetricFamily(name, doc, value=float(value or 0))


async def _instance(db: AsyncSession) -> Iterator[Metric]:
    now = datetime.now(UTC)
    projects = await db.execute(
        select(Project.status, func.count()).group_by(Project.status).order_by(Project.status)
    )
    assets = await db.execute(
        select(Asset.state, Asset.role, func.count(), func.sum(Asset.size))
        .where(Asset.deleted_at.is_(None))
        .group_by(Asset.state, Asset.role)
        .order_by(Asset.state, Asset.role)
    )
    asset_rows = assets.all()
    users = await db.execute(
        select(User.status, func.count())
        .where(User.deleted_at.is_(None))
        .group_by(User.status)
        .order_by(User.status)
    )
    sessions = await db.scalar(
        select(func.count()).where(SessionRow.revoked_at.is_(None), SessionRow.expires_at > now)
    )
    annotations = await db.execute(
        select(Annotation.status, func.count())
        .where(Annotation.deleted_at.is_(None))
        .group_by(Annotation.status)
        .order_by(Annotation.status)
    )
    jobs = await db.execute(
        select(Job.status, func.count()).group_by(Job.status).order_by(Job.status)
    )
    queue = await db.execute(
        text(
            "SELECT status::text, count(*) FROM procrastinate_jobs"
            " WHERE status IN ('todo', 'doing') GROUP BY status ORDER BY status"
        )
    )
    workers = await db.scalar(
        text("SELECT count(*) FROM procrastinate_workers WHERE last_heartbeat >= :since"),
        {"since": now - WORKER_ALIVE},
    )
    info = GaugeMetricFamily("ygg_build_info", "The running version.", labels=["version"])
    info.add_metric([__version__], 1.0)
    return iter(
        [
            info,
            _gauge("ygg_projects", "Projects by status.", projects.all(), ["status"]),
            _gauge(
                "ygg_assets",
                "Live assets by upload state and role.",
                ((state, role, count) for state, role, count, _ in asset_rows),
                ["state", "role"],
            ),
            _gauge(
                "ygg_asset_bytes",
                "Ciphertext bytes of live assets by upload state and role.",
                ((state, role, total) for state, role, _, total in asset_rows),
                ["state", "role"],
            ),
            _gauge("ygg_users", "Accounts by status.", users.all(), ["status"]),
            _single("ygg_sessions", "Sessions neither revoked nor expired.", sessions),
            _gauge("ygg_annotations", "Live annotations by status.", annotations.all(), ["status"]),
            _gauge("ygg_processor_jobs", "Processor jobs by status.", jobs.all(), ["status"]),
            _gauge(
                "ygg_queue_jobs",
                "Background jobs waiting (todo) or running (doing).",
                queue.all(),
                ["status"],
            ),
            _single("ygg_queue_workers", "Background workers with a recent heartbeat.", workers),
        ]
    )


def _disk(settings: AppSettings) -> list[Metric]:
    disk = measure(settings)
    if disk.status == "unknown":
        return []
    return [
        _single(
            "ygg_database_disk_free_bytes",
            "Free space on the disk that holds the database.",
            disk.free_bytes,
        ),
        _single(
            "ygg_database_disk_size_bytes",
            "Size of the disk that holds the database.",
            disk.total_bytes,
        ),
    ]


def _authorized(request: Request, settings: AppSettings) -> None:
    if settings.metrics_token is None:
        raise ProblemError(404, "not-found", "Metrics are not enabled.")
    expected = f"Bearer {settings.metrics_token.get_secret_value()}".encode()
    given = request.headers.get("authorization", "").encode()
    if not hmac.compare_digest(given, expected):
        raise ProblemError(401, "unauthenticated", "Send the metrics bearer token.")


@router.get("/metrics", include_in_schema=False)
async def metrics(request: Request, settings: AppSettings, db: Session) -> Response:
    """The Prometheus text exposition of the HTTP and instance metrics."""
    _authorized(request, settings)
    scrape = CollectorRegistry(auto_describe=False)
    scrape.register(_Families([*await _instance(db), *_disk(settings)]))
    body = generate_latest(scrape) + generate_latest(HTTP)
    return Response(content=body, media_type=CONTENT_TYPE_LATEST)
