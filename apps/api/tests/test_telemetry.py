"""OpenTelemetry: spans and metrics name and time operations, and carry no request
bodies, queries, paths with IDs or tokens, headers, job arguments or error messages."""

import re
import uuid
from types import SimpleNamespace
from typing import Any

import httpx2
import pytest
from conftest import NewProject
from otel_capture import Captured, capture
from pydantic import ValidationError

from ygg_api import telemetry
from ygg_api.settings import Settings
from yggdrasil_processor import telemetry as shared

MARKER = "Rossi-Mario-1961"

# Every attribute key the API's spans and metrics may carry (telemetry.py's docstring).
SPAN_KEYS = {
    "http.request.method",
    "http.route",
    "http.response.status_code",
    "ygg.operation",
    "error.type",
    "db.system.name",
    "db.operation.name",
    "ygg.task",
    "ygg.queue",
    "ygg.attempt",
}
METRIC_KEYS = {
    "http.request.method",
    "http.route",
    "http.response.status_code",
    "error.type",
    "ygg.task",
    "ygg.queue",
    "ygg.outcome",
}
FOREIGN_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"


def assert_clean(captured: Captured, *secrets: str) -> None:
    dump = captured.dump()
    for secret in (MARKER, *secrets):
        assert secret not in dump
    for span in captured.spans:
        assert set(span.attributes or {}) <= SPAN_KEYS, span.attributes
        assert not span.events, span.events
        assert span.status.description is None
    ours = [
        (name, keys) for name, keys in captured.points if name.startswith(("http.", "ygg.jobs."))
    ]
    for name, keys in ours:
        assert set(keys) <= METRIC_KEYS, (name, keys)


async def test_requests_leave_no_bodies_paths_or_queries(
    superadmin: httpx2.AsyncClient, new_project: NewProject
) -> None:
    project = await new_project()
    with capture() as captured:
        # A body (the title, plaintext metadata here, stands in for any body).
        created = await superadmin.post(
            "/v1/admin/projects",
            json={
                "slug": f"t-{uuid.uuid4().hex[:8]}",
                "title": MARKER,
                "adminEmail": "x@e.org",
                "encryption": "server",
            },
            headers={"traceparent": f"00-{FOREIGN_TRACE}-00f067aa0ba902b7-01", "X-Note": MARKER},
        )
        assert created.status_code == 201, created.text
        # A query, a path with an ID, an export link's token, a body that fails validation.
        await superadmin.get("/v1/admin/users", params={"q": MARKER})
        await project.admin.get(project.url)
        token = "tok" + uuid.uuid4().hex
        await superadmin.get(f"/x/{token}")
        invalid = await superadmin.post("/v1/admin/projects", json={"slug": MARKER, "extra": 1})
        assert invalid.status_code == 422
    assert_clean(captured, str(project.id), token, created.json()["id"])

    servers = [span for span in captured.spans if span.kind.name == "SERVER"]
    names = {span.name for span in servers}
    assert {
        "POST /v1/admin/projects",
        "GET /v1/admin/users",
        "GET /v1/projects/{project_id}",
        "GET /x/{token}",
    } <= names
    get_project = next(s for s in servers if s.name == "GET /v1/projects/{project_id}")
    assert get_project.attributes == {
        "http.request.method": "GET",
        "http.route": "/v1/projects/{project_id}",
        "http.response.status_code": 200,
        "ygg.operation": "projects_get_project",
    }
    # Callers' trace context is ignored: every request is a trace of its own.
    assert all(span.parent is None for span in servers)
    assert FOREIGN_TRACE not in {f"{span.context.trace_id:032x}" for span in captured.spans}
    # Statements are child spans with their verb only.
    statements = [span for span in captured.spans if span.name.startswith("db ")]
    assert statements
    traces = {span.context.trace_id for span in servers}
    for statement in statements:
        assert statement.context.trace_id in traces
        assert re.fullmatch(r"db [A-Z]+", statement.name)
        assert statement.attributes is not None
        assert statement.attributes["db.system.name"] == "postgresql"
    # The duration histogram, by route template.
    routes = {
        keys.get("http.route")
        for name, keys in captured.points
        if name == "http.server.request.duration"
    }
    assert "/v1/projects/{project_id}" in routes


async def test_jobs_leave_no_arguments_or_messages() -> None:
    job = SimpleNamespace(
        task_name="mail.send", queue="mail", attempts=0, task_kwargs={"to": MARKER}
    )
    context: Any = SimpleNamespace(job=job)

    async def succeed() -> str:
        return "sent"

    async def fail() -> None:
        raise RuntimeError(f"could not reach {MARKER}")

    with capture() as captured:
        assert await telemetry.job_middleware(succeed, context, None) == "sent"
        with pytest.raises(RuntimeError):
            await telemetry.job_middleware(fail, context, None)
    assert_clean(captured)
    sent, failed = captured.named("job mail.send")
    assert sent.attributes == {"ygg.task": "mail.send", "ygg.queue": "mail", "ygg.attempt": 1}
    assert failed.status.status_code.name == "ERROR"
    assert failed.attributes is not None and failed.attributes["error.type"] == "RuntimeError"
    outcomes = {
        keys.get("ygg.outcome")
        for name, keys in captured.points
        if name == "ygg.jobs.duration" and keys.get("ygg.task") == "mail.send"
    }
    assert outcomes == {"succeeded", "failed"}


def test_export_is_off_without_an_endpoint(settings: Settings) -> None:
    assert settings.otel_endpoint is None
    assert telemetry.configure(settings, "ygg-api") is False
    assert shared.configure(service="x", version="0", endpoint="") is False


def test_endpoint_setting_is_a_base_url() -> None:
    required: dict[str, Any] = {
        "s3_access_key_id": "GK0000",
        "s3_secret_access_key": "secret",
        "auth_pepper": "p" * 32,
    }
    endpoint = "http://otel-collector:4318"
    assert Settings(otel_endpoint=endpoint, **required).otel_endpoint == endpoint
    for bad in ("otel-collector:4318", "http://user:pw@collector:4318", "http://c:4318/?a=1"):
        with pytest.raises(ValidationError):
            Settings(otel_endpoint=bad, **required)


async def test_the_access_line_carries_the_trace_id(
    superadmin: httpx2.AsyncClient, caplog: pytest.LogCaptureFixture
) -> None:
    """The access log line is written after the request's span
    ended, so it takes the trace ID the span had while the response started."""
    with capture() as captured, caplog.at_level("INFO", logger="ygg_api.access"):
        assert (await superadmin.get("/v1/admin/users")).status_code == 200
    servers = [span for span in captured.spans if span.name == "GET /v1/admin/users"]
    traces = {f"{span.context.trace_id:032x}" for span in servers}
    lines = [
        r
        for r in caplog.records
        if r.name == "ygg_api.access" and "/v1/admin/users" in r.getMessage()
    ]
    assert lines and getattr(lines[-1], "trace_id", None) in traces
