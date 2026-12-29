"""ASGI application factory."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from fastapi import APIRouter, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.openapi.utils import get_openapi
from fastapi.routing import APIRoute

from ygg_api import __version__, db, health, jobs, telemetry
from ygg_api.annotations import activity as annotation_activity
from ygg_api.annotations import assignments, dismissals, folder_routes, process_log, progress
from ygg_api.annotations import routes as annotations
from ygg_api.annotations import sessions as annotation_sessions
from ygg_api.auth import (
    approvals,
    guides,
    keys,
    locale,
    otp,
    profile,
    second_step,
    sessions,
    signup,
    updates,
)
from ygg_api.auth.cookies import SessionCookieMiddleware
from ygg_api.covers import routes as cover_routes
from ygg_api.data import assets
from ygg_api.data import routes as data
from ygg_api.errors import PROBLEM_JSON, Problem, install_error_handlers
from ygg_api.exports import api as export_api
from ygg_api.exports import archive as export_archive
from ygg_api.exports import bundled as export_bundled
from ygg_api.exports import links as export_links
from ygg_api.exports import routes as export_routes
from ygg_api.exports import workers as export_workers
from ygg_api.hardening import HardeningMiddleware
from ygg_api.instance import (
    actions,
    activity,
    audit_export,
    demo_accounts,
    installation,
    legal,
    maintenance,
    metrics,
    update_emails,
    usage,
)
from ygg_api.instance import feedback as instance_feedback
from ygg_api.instance import health as instance_health
from ygg_api.instance import notices as instance_notices
from ygg_api.instance import requests as project_requests
from ygg_api.instance import users as instance_users
from ygg_api.llm import routes as llm
from ygg_api.logs import REQUEST_ID_HEADER, RequestIdMiddleware, configure_logging
from ygg_api.origin import OriginCheckMiddleware
from ygg_api.plugins import catalog as plugin_catalog
from ygg_api.processors import api as processor_api
from ygg_api.processors import (
    catalog,
    claims,
    job_routes,
    offers,
    pairings,
    pipeline,
    registration,
)
from ygg_api.processors import outputs as processor_outputs
from ygg_api.processors import sessions as session_relay
from ygg_api.projects import (
    admissions,
    appointments,
    demo,
    drafts,
    encryption,
    epochs,
    log,
    manifests,
    members,
    needs,
    secrets,
)
from ygg_api.projects import routes as projects
from ygg_api.settings import Settings, get_settings
from ygg_api.snapshots import routes as snapshots
from ygg_api.storage import Storage

_PROBLEM_REF = {"$ref": "#/components/schemas/Problem"}
# Every route may fail with a problem; listing "4XX" also replaces FastAPI's default 422 schema.
PROBLEM_RESPONSES: dict[int | str, dict[str, Any]] = {
    "4XX": {"description": "Client error", "content": {PROBLEM_JSON: {"schema": _PROBLEM_REF}}},
    "5XX": {"description": "Server error", "content": {PROBLEM_JSON: {"schema": _PROBLEM_REF}}},
}


def operation_id(route: APIRoute) -> str:
    """``health_ready``: the route's first tag, then its function name."""
    return f"{route.tags[0]}_{route.name}" if route.tags else route.name


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or get_settings()
    configure_logging(settings.log_level)
    telemetry.configure(settings, "ygg-api")

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        async with db.open_database(settings) as pool, jobs.open_jobs(pool):
            engine = db.create_engine(pool)
            app.state.sessionmaker = db.create_sessionmaker(engine)
            app.state.storage = Storage.from_settings(settings)
            app.state.sessions = session_relay.SessionHub(settings.database_dsn, pool)
            try:
                yield
            finally:
                await app.state.sessions.aclose()
                await engine.dispose()

    app = FastAPI(
        title="Yggdrasil API",
        version=__version__,
        lifespan=lifespan,
        generate_unique_id_function=operation_id,
        telemetry=telemetry.FASTAPI_TELEMETRY_OFF,
    )
    app.state.settings = settings
    install_error_handlers(app)

    v1 = APIRouter(prefix="/v1", responses=PROBLEM_RESPONSES)
    for router in (
        health.router,
        otp.router,
        signup.router,
        sessions.auth_router,
        sessions.me_router,
        second_step.auth_router,
        second_step.me_router,
        keys.me_router,
        approvals.router,
        guides.router,
        locale.router,
        profile.router,
        updates.me_router,
        updates.router,
        keys.users_router,
        projects.router,
        log.router,
        manifests.router,
        members.router,
        members.me_router,
        needs.router,
        admissions.router,
        epochs.router,
        encryption.router,
        appointments.router,
        demo.router,
        llm.router,
        secrets.router,
        drafts.router,
        data.router,
        assets.router,
        progress.router,  # Before `annotations/{id}`, which would take its paths.
        annotation_activity.router,
        annotations.router,
        dismissals.router,
        assignments.router,
        folder_routes.router,
        cover_routes.router,
        annotation_sessions.router,
        process_log.router,
        registration.router,
        pipeline.router,
        job_routes.router,
        offers.router,
        claims.router,
        pairings.processor_router,
        pairings.router,
        processor_api.router,
        processor_outputs.router,
        session_relay.router,
        export_workers.router,
        export_routes.router,
        export_links.member_router,
        export_archive.router,
        export_api.router,
        export_bundled.member_router,
        export_bundled.router,
        snapshots.router,
        projects.admin_router,
        usage.router,
        actions.router,
        legal.router,
        audit_export.projects_router,
        audit_export.router,
        instance_health.router,
        project_requests.router,
        project_requests.info_router,
        maintenance.public_router,
        maintenance.router,
        maintenance.me_router,
        activity.router,
        project_requests.admin_router,
        instance_feedback.router,
        instance_feedback.admin_router,
        installation.router,
        instance_users.router,
        demo_accounts.router,
        update_emails.router,
        instance_notices.router,
        catalog.router,
        catalog.admin_router,
        plugin_catalog.router,
        plugin_catalog.admin_router,
    ):
        v1.include_router(router)
    app.include_router(v1)
    # Export links (`/x/<token>`), outside /v1: they are the URLs people share (architecture §18).
    app.include_router(export_links.public_router, responses=PROBLEM_RESPONSES)
    app.include_router(metrics.router)

    if settings.api_cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=settings.api_cors_origins,
            allow_credentials=True,
            allow_methods=["*"],
            allow_headers=["*"],
            expose_headers=[REQUEST_ID_HEADER],
        )
    # Inside the request-ID middleware, so refusals carry the ID; outside CORS, which answers
    # preflights (safe OPTIONS) itself.
    app.add_middleware(
        OriginCheckMiddleware,
        allowed_origins=settings.web_origins,
        # Bearer tokens only, never cookies: processors, export workers and the hosting
        # server's export worker (its member route `GET /v1/export-worker` is safe anyway).
        exempt_prefixes=("/v1/processors/", "/v1/export-worker/", updates.ONE_CLICK_PREFIX),
    )
    app.add_middleware(SessionCookieMiddleware)
    # Outside the Origin and cookie checks, so refusals carry the response headers too.
    app.add_middleware(HardeningMiddleware, max_request_bytes=settings.max_request_bytes)
    app.add_middleware(metrics.MetricsMiddleware)
    app.add_middleware(telemetry.TelemetryMiddleware)
    # Added last, so it wraps CORS and tags preflight responses too.
    app.add_middleware(RequestIdMiddleware)

    def openapi() -> dict[str, Any]:
        if app.openapi_schema is None:
            schema = get_openapi(title=app.title, version=app.version, routes=app.routes)
            problem = Problem.model_json_schema(ref_template="#/components/schemas/{model}")
            schemas = schema.setdefault("components", {}).setdefault("schemas", {})
            schemas.update(problem.pop("$defs", {}))
            schemas["Problem"] = problem
            app.openapi_schema = schema
        return app.openapi_schema

    app.openapi = openapi  # type: ignore[method-assign]
    return app
