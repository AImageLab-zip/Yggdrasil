"""Structured JSON logging (stdlib ``logging``) and the request-ID middleware."""

import json
import logging
import re
import sys
import time
import uuid
from contextvars import ContextVar
from datetime import UTC, datetime
from typing import Any

from opentelemetry import trace
from starlette.types import ASGIApp, Message, Receive, Scope, Send

REQUEST_ID_HEADER = "X-Request-ID"
# A caller-supplied ID is kept only if it is short and harmless to echo and log.
_VALID_REQUEST_ID = re.compile(r"[A-Za-z0-9._-]{1,64}")

request_id_var: ContextVar[str | None] = ContextVar("request_id", default=None)

# Attributes every LogRecord has; anything else was passed through `extra=`. Uvicorn adds an
# ANSI-coloured copy of its messages, which JSON logs do not need.
_RECORD_FIELDS = frozenset(vars(logging.makeLogRecord({}))) | {
    "message",
    "asctime",
    "color_message",
}

access_logger = logging.getLogger("ygg_api.access")

_LINK_PATH = re.compile(r"^(/x/|/v1/updates/unsubscribe/)[^/]+")


def loggable_path(path: str) -> str:
    """``path`` as the access log records it: an export link's token is a bearer secret, so
    ``/x/<token>…`` becomes ``/x/<redacted>…`` (architecture §18), and so does the one that stops
    an account's emails about updates (``auth.updates``)."""
    return _LINK_PATH.sub(r"\1<redacted>", path, count=1)


class JsonFormatter(logging.Formatter):
    """One JSON object per line: time, level, logger, message, request ID and extras."""

    def format(self, record: logging.LogRecord) -> str:
        entry: dict[str, Any] = {
            "time": datetime.fromtimestamp(record.created, UTC).isoformat(timespec="milliseconds"),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        if (request_id := request_id_var.get()) is not None:
            entry["request_id"] = request_id
        span = trace.get_current_span().get_span_context()
        if span.is_valid:
            # Correlates the line with its trace, when telemetry export is on.
            entry["trace_id"] = trace.format_trace_id(span.trace_id)
        entry.update({k: v for k, v in vars(record).items() if k not in _RECORD_FIELDS})
        if record.exc_info:
            entry["exception"] = self.formatException(record.exc_info)
        return json.dumps(entry, default=str)


def configure_logging(level: str) -> None:
    """Send every log record, including uvicorn's and Procrastinate's, to stderr as JSON."""
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(level)
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        logger = logging.getLogger(name)
        logger.handlers.clear()
        logger.propagate = True
    # The Anthropic SDK logs whole requests, prompts included, at DEBUG (architecture §40).
    logging.getLogger("anthropic").setLevel(logging.WARNING)
    # The request-ID middleware writes the access log, with the request ID attached.
    logging.getLogger("uvicorn.access").disabled = True


def get_request_id(scope: Scope) -> str | None:
    request_id = scope.get("state", {}).get("request_id")
    return request_id if isinstance(request_id, str) else None


class RequestIdMiddleware:
    """Tags each HTTP request with an ID, echoes it in ``X-Request-ID`` and logs the request.

    The ID is the caller's ``X-Request-ID`` when that is well formed, otherwise a new UUIDv7.
    It is stored in ``scope["state"]`` (``request.state.request_id``) for error handlers and
    in a context variable for log records.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        supplied = next(
            (v.decode("latin-1") for k, v in scope["headers"] if k == b"x-request-id"), ""
        )
        request_id = supplied if _VALID_REQUEST_ID.fullmatch(supplied) else str(uuid.uuid7())
        scope.setdefault("state", {})["request_id"] = request_id
        token = request_id_var.set(request_id)
        started = time.perf_counter()
        status = 500
        trace_id: str | None = None

        async def send_with_id(message: Message) -> None:
            nonlocal status, trace_id
            if message["type"] == "http.response.start":
                status = message["status"]
                # The request's span is current here, not once the app returned: the
                # access line carries its trace ID like the request's other lines.
                context = trace.get_current_span().get_span_context()
                if context.is_valid:
                    trace_id = trace.format_trace_id(context.trace_id)
                headers = [(k, v) for k, v in message.get("headers", []) if k != b"x-request-id"]
                headers.append((b"x-request-id", request_id.encode()))
                message["headers"] = headers
            await send(message)

        try:
            await self.app(scope, receive, send_with_id)
        finally:
            path = loggable_path(scope["path"])
            access_logger.info(
                "%s %s %d",
                scope["method"],
                path,
                status,
                extra={
                    "method": scope["method"],
                    "path": path,
                    "status": status,
                    "duration_ms": round((time.perf_counter() - started) * 1000, 1),
                    **({"trace_id": trace_id} if trace_id else {}),
                },
            )
            request_id_var.reset(token)
