"""The processor HTTP API (specs/processor/api-v1.md §4), over an ``httpx2.AsyncClient``.

Calls that fail in a way worth retrying (a transport error, 429 or a 5xx) are retried with
exponential backoff; every endpoint of the processor API is safe to repeat. Other failures raise
:class:`ApiError`, whose ``slug`` names the problem type (``lease-lost``, ``epoch-mismatch``…).
"""

from __future__ import annotations

import asyncio
import logging
import random
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any, TypeVar

import httpx2

__all__ = ["RETRY_STATUSES", "ApiError", "Backoff", "ProcessorApi", "retrying"]

log = logging.getLogger("yggdrasil_processor")

RETRY_STATUSES = frozenset({429, 500, 502, 503, 504})
_PROBLEM_PREFIX = "urn:ygg:problem:"
"""What object storage stores ciphertext as; presigned PUT URLs sign this type."""
T = TypeVar("T")


class ApiError(Exception):
    """A problem+json answer (RFC 9457), or another unexpected response."""

    def __init__(self, status: int, body: Any, what: str) -> None:
        self.status = status
        self.body = body if isinstance(body, dict) else {}
        self.type = str(self.body.get("type", ""))
        self.slug = self.type.removeprefix(_PROBLEM_PREFIX) if self.type else ""
        title = self.body.get("title") or self.body.get("detail") or ""
        super().__init__(f"{what}: {status} {self.slug or 'error'} {title}".rstrip())

    @property
    def retryable(self) -> bool:
        return self.status in RETRY_STATUSES


class Backoff:
    """Exponential delays with full jitter, reset after a success."""

    def __init__(self, initial: float = 1.0, maximum: float = 60.0) -> None:
        self.initial = initial
        self.maximum = maximum
        self.attempt = 0

    def reset(self) -> None:
        self.attempt = 0

    def next(self) -> float:
        ceiling = min(self.maximum, self.initial * 2**self.attempt)
        self.attempt += 1
        return random.uniform(ceiling / 2, ceiling)  # noqa: S311 (jitter, not a secret)


def _transient(error: BaseException) -> bool:
    if isinstance(error, ApiError):
        return error.retryable
    return isinstance(error, httpx2.TransportError)


async def retrying(
    call: Callable[[], Awaitable[T]], what: str, *, attempts: int = 5, initial: float = 0.5
) -> T:
    """Runs ``call``, retrying transient failures up to ``attempts`` times in all."""
    backoff = Backoff(initial, 30.0)
    for attempt in range(1, attempts + 1):
        try:
            return await call()
        except (ApiError, httpx2.TransportError) as error:
            if attempt == attempts or not _transient(error):
                raise
            delay = backoff.next()
            log.warning("%s failed (%s); retrying in %.1f s", what, error, delay)
            await asyncio.sleep(delay)
    raise AssertionError("unreachable")


def _body(response: httpx2.Response) -> Any:
    try:
        return response.json()
    except ValueError:
        return None


class ProcessorApi:
    """One processor's endpoints, authenticated with its token."""

    def __init__(self, http: httpx2.AsyncClient, processor_id: str, token: str) -> None:
        self.http = http
        self.processor_id = processor_id
        self._headers = {"Authorization": f"Bearer {token}"}

    @property
    def base(self) -> str:
        return f"/v1/processors/{self.processor_id}"

    async def _call(
        self,
        method: str,
        path: str,
        what: str,
        *,
        json: Any = None,
        params: dict[str, Any] | None = None,
        timeout: float | None = None,
        ok: tuple[int, ...] = (200,),
    ) -> httpx2.Response:
        async def once() -> httpx2.Response:
            extra: dict[str, Any] = {}
            if timeout is not None:
                extra["timeout"] = timeout
            response = await self.http.request(
                method,
                f"{self.base}{path}",
                headers=self._headers,
                json=json,
                params=params,
                **extra,
            )
            if response.status_code not in ok:
                raise ApiError(response.status_code, _body(response), what)
            return response

        return await retrying(once, what)

    async def _json(self, method: str, path: str, what: str, **kwargs: Any) -> dict[str, Any]:
        response = await self._call(method, path, what, **kwargs)
        body = _body(response)
        if not isinstance(body, dict):
            raise ApiError(response.status_code, None, f"{what}: not a JSON object")
        return body

    async def context(self) -> dict[str, Any]:
        return await self._json("GET", "/context", "reading the context")

    async def log(self) -> list[dict[str, Any]]:
        """The whole signed log, from seq 1."""
        entries: list[dict[str, Any]] = []
        after = 0
        while True:
            page = await self._json("GET", "/log", "reading the log", params={"after": after})
            entries.extend(page.get("entries", []))
            following = page.get("next")
            if not isinstance(following, int) or following <= after:
                return entries
            after = following

    def session_url(self, job: str, lease: str) -> str:
        """The WebSocket URL of job ``job``'s interactive session (`api-v1.md` §6.2)."""
        base = self.http.base_url
        path = base.path.rstrip("/") + f"{self.base}/jobs/{job}/session"
        scheme = "wss" if base.scheme == "https" else "ws"
        return str(base.copy_with(scheme=scheme, path=path, query=f"lease={lease}".encode()))

    @property
    def headers(self) -> dict[str, str]:
        return dict(self._headers)

    async def claim(self, wait: int, *, session: bool = False) -> dict[str, Any] | None:
        """A lease, or None; ``session``: interactive sessions only, else no session."""
        body: dict[str, Any] = {"wait": wait}
        if session:
            body["session"] = True
        response = await self._call(
            "POST",
            "/jobs:claim",
            "claiming a job",
            json=body,
            timeout=wait + 30.0,
            ok=(200, 204),
        )
        if response.status_code == 204:
            return None
        body = _body(response)
        if not isinstance(body, dict):
            raise ApiError(response.status_code, None, "claiming a job: not a lease")
        return body

    def _job(self, job: str, suffix: str) -> str:
        return f"/jobs/{job}{suffix}"

    async def heartbeat(self, job: str, lease: str, status: str | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"lease": lease}
        if status is not None:
            body["status"] = status
        return await self._json("POST", self._job(job, ":heartbeat"), "heartbeat", json=body)

    async def logs(self, job: str, lease: str, entries: list[dict[str, Any]]) -> None:
        await self._call(
            "POST",
            self._job(job, "/logs"),
            "sending log lines",
            json={"lease": lease, "entries": entries},
            ok=(204,),
        )

    async def uploads(self, job: str, lease: str, assets: list[dict[str, Any]]) -> dict[str, Any]:
        return await self._json(
            "POST",
            self._job(job, "/uploads"),
            "requesting upload slots",
            json={"lease": lease, "assets": assets},
        )

    async def series(self, job: str, lease: str, series: list[dict[str, Any]]) -> dict[str, Any]:
        """Creates derived series (contracts 1.28.0, `series-request`)."""
        return await self._json(
            "POST",
            self._job(job, "/series"),
            "creating derived series",
            json={"lease": lease, "series": series},
        )

    async def uploads_complete(self, job: str, lease: str, assets: list[str]) -> None:
        await self._call(
            "POST",
            self._job(job, "/uploads:complete"),
            "completing uploads",
            json={"lease": lease, "assets": assets},
            ok=(204,),
        )

    async def results(
        self, job: str, lease: str, annotations: list[dict[str, Any]]
    ) -> dict[str, Any]:
        return await self._json(
            "POST",
            self._job(job, "/results"),
            "posting results",
            json={"lease": lease, "annotations": annotations},
        )

    async def complete(self, job: str, lease: str) -> dict[str, Any]:
        return await self._json(
            "POST", self._job(job, ":complete"), "completing the job", json={"lease": lease}
        )

    async def fail(
        self, job: str, lease: str, error: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"lease": lease}
        if error is not None:
            body["error"] = error
        return await self._json("POST", self._job(job, ":fail"), "failing the job", json=body)


class Storage:
    """Presigned object-storage URLs: downloads of inputs and uploads of outputs."""

    def __init__(self, http: httpx2.AsyncClient) -> None:
        self.http = http

    @asynccontextmanager
    async def download(self, url: str, start: int = 0) -> AsyncIterator[httpx2.Response]:
        """A streamed GET; from byte ``start`` on with a Range request. The answer is 200 (the
        whole object: storage ignored the range) or 206 from exactly ``start``."""
        headers = {"Range": f"bytes={start}-"} if start else None
        async with self.http.stream("GET", url, headers=headers) as response:
            status = response.status_code
            if status == 206:
                served = response.headers.get("Content-Range", "")
                if not served.startswith(f"bytes {start}-"):
                    raise ApiError(status, None, f"downloading an input: served {served!r}")
            elif status != 200:
                await response.aread()
                raise ApiError(status, None, "downloading an input")
            yield response

    async def put(self, url: str, content: bytes, headers: dict[str, str] | None = None) -> None:
        """PUT ciphertext with the headers the slot lists. A part lists none and sends none: its
        URL signs only its length, and some storage (Ceph RGW) refuses an unsigned Content-Type."""
        sent = headers or {}

        async def once() -> None:
            response = await self.http.put(url, content=content, headers=sent)
            if response.status_code not in (200, 204):
                raise ApiError(response.status_code, None, "uploading an output")

        await retrying(once, "uploading an output")
