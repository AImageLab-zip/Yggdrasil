"""``ygg-export-worker bundled``: the hosting server's export worker (specs/export/api-v1.md
§7, architecture §18).

One identity for the whole instance: on its first start the worker makes its keys in its state
directory (a volume), and on every start it announces their public halves, its descriptor
(:data:`BUNDLED_DESCRIPTOR`: the host's export storage only) and its version with the instance
token. It then claims the queued exports of every registration that names those keys, project by
project, and packages each exactly as an institution's worker does (:class:`ExportWorker`), with
two differences:

- the project's root comes from the server with the claim: no anchor configured out of band can
  protect an export from the operator who runs this worker, which is why admins are told that the
  operator can see what it packages; the root is still pinned per registration, so a server that
  later shows another history is refused;
- every call carries the instance token, which the API accepts on the routes of those
  registrations only.

In an open project (YGG1 1.10) an upgrade of the worker changes nothing for a registration: the
claim carries the descriptor the admin signed, and the worker packages under that one, with the
formats it lists. Elsewhere the API marks the registration stale and admins register it again.

If the volume is lost, the next start makes new keys; registrations of the old keys stop working
(the API marks them stale) and admins register the worker again.

``--storage-endpoint`` sends presigned storage requests to another address (the storage service
inside the Compose network) with the Host they were signed for, so the worker needs no route to
the public storage host and no TLS trust store for it.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import logging
import os
import time
import uuid
from pathlib import Path
from typing import Any

import httpx2

from .. import __version__
from ..client import ApiError, Backoff, retrying
from ..keys import ProcessorKeys
from ..trust import TrustError, parse_root
from .worker import ExportWorker, WorkerSettings

__all__ = [
    "BUNDLED_DESCRIPTOR",
    "BundledApi",
    "BundledWorker",
    "StorageEndpoint",
    "alive_age",
    "load_or_create_keys",
]

log = logging.getLogger("yggdrasil_processor")

BUNDLED_DESCRIPTOR = Path(__file__).with_name("export-worker-bundled.json")
"""The descriptor the bundled worker announces and admins register: `host` only."""
KEYS_FILE = "export-worker-keys.json"
ALIVE_FILE = "alive"
ALIVE_SECONDS = 15.0
ANNOUNCE_SECONDS = 600.0


def load_or_create_keys(state_dir: Path) -> tuple[ProcessorKeys, bool]:
    """The worker's keys in ``state_dir``, made there on first use (readable by the owner only).
    Returns them and whether they are new."""
    path = state_dir / KEYS_FILE
    if path.exists():
        return ProcessorKeys.load(path), False
    keys = ProcessorKeys.generate()
    keys.save(path)
    log.warning("made new keys in %s: admins register this worker (again) before it exports", path)
    return keys, True


def alive_age(state_dir: Path) -> float | None:
    """Seconds since the worker last marked itself alive, or None if it never did."""
    try:
        return time.time() - (state_dir / ALIVE_FILE).stat().st_mtime
    except FileNotFoundError:
        return None


class StorageEndpoint(httpx2.AsyncBaseTransport):
    """Sends every request to ``endpoint`` (scheme, host and port), keeping the Host header of
    the URL it was given: a presigned URL's signature covers that Host, not the address."""

    def __init__(self, endpoint: str, inner: httpx2.AsyncBaseTransport | None = None) -> None:
        target = httpx2.URL(endpoint)
        if target.scheme not in ("http", "https") or not target.host:
            raise ValueError(f"not an http(s) endpoint: {endpoint!r}")
        self.target = target
        self.inner = inner or httpx2.AsyncHTTPTransport()

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        request.headers["Host"] = request.url.netloc.decode("ascii")
        request.url = request.url.copy_with(
            scheme=self.target.scheme, host=self.target.host, port=self.target.port
        )
        return await self.inner.handle_async_request(request)

    async def aclose(self) -> None:
        await self.inner.aclose()


class BundledApi:
    """The instance routes: the announcement and the claim across registrations."""

    def __init__(self, http: httpx2.AsyncClient, token: str) -> None:
        self.http = http
        self._headers = {"Authorization": f"Bearer {token}"}

    async def _call(
        self, method: str, path: str, what: str, ok: tuple[int, ...], **kwargs: Any
    ) -> httpx2.Response:
        async def once() -> httpx2.Response:
            response = await self.http.request(
                method, f"/v1/export-worker{path}", headers=self._headers, **kwargs
            )
            if response.status_code not in ok:
                try:
                    body = response.json()
                except ValueError:
                    body = None
                raise ApiError(response.status_code, body, what)
            return response

        return await retrying(once, what)

    async def announce(self, keys: ProcessorKeys, descriptor: bytes) -> dict[str, Any]:
        response = await self._call(
            "PUT",
            "/announcement",
            "announcing the worker",
            (200,),
            json={
                "publicKeys": keys.public_keys(),
                "descriptorBytes": base64.b64encode(descriptor).decode("ascii"),
                "version": __version__,
            },
        )
        body: dict[str, Any] = response.json()
        return body

    async def claim(self, wait: int) -> dict[str, Any] | None:
        response = await self._call(
            "POST",
            "/exports:claim",
            "claiming an export",
            (200, 204),
            json={"wait": wait},
            timeout=wait + 30.0,
        )
        if response.status_code == 204:
            return None
        body = response.json()
        if not isinstance(body, dict):
            raise ApiError(response.status_code, None, "claiming an export: not a claim")
        return body


class BundledWorker:
    """Announces the instance's export worker and packages the exports of its registrations."""

    def __init__(
        self,
        *,
        token: str,
        state_dir: Path,
        api: httpx2.AsyncClient,
        storage: httpx2.AsyncClient | None = None,
        wait: int = 30,
        settings: WorkerSettings | None = None,
        descriptor: bytes | None = None,
    ) -> None:
        self.token = token
        self.state_dir = state_dir
        self.http = api
        self.storage = storage
        self.wait = wait
        self.settings = settings or WorkerSettings()
        if self.settings.output_dir is not None:
            raise ValueError("the bundled worker writes to the host's export storage only")
        self.descriptor = descriptor if descriptor is not None else BUNDLED_DESCRIPTOR.read_bytes()
        self.keys, self.new_keys = load_or_create_keys(state_dir)
        (state_dir / "trust").mkdir(mode=0o700, exist_ok=True)
        self.api = BundledApi(api, token)
        self.exports_done = 0
        self._stopping = asyncio.Event()
        self._workers: dict[str, ExportWorker] = {}
        self.current: ExportWorker | None = None

    def stop(self) -> None:
        """Stop claiming; the current export, if any, finishes first."""
        self._stopping.set()

    def mark_alive(self) -> None:
        path = self.state_dir / ALIVE_FILE
        path.touch()
        os.utime(path)

    async def _alive(self) -> None:
        """Marks the worker alive for the health check, and announces it again now and then so
        that admins see when it was last up."""
        last = time.monotonic()
        while True:
            with contextlib.suppress(OSError):
                self.mark_alive()
            await asyncio.sleep(ALIVE_SECONDS)
            if time.monotonic() - last >= ANNOUNCE_SECONDS:
                last = time.monotonic()
                try:
                    await self.api.announce(self.keys, self.descriptor)
                except (ApiError, httpx2.TransportError) as error:
                    log.warning("announcing again failed: %s", error)

    async def announce(self) -> dict[str, Any]:
        answer = await self.api.announce(self.keys, self.descriptor)
        log.info(
            "announced the export worker (x25519 %s): %d registrations name these keys%s",
            self.keys.public_keys()["x25519"],
            answer.get("registrations", 0),
            "; they are new, so admins register it before it exports" if answer["changed"] else "",
        )
        return answer

    def worker_for(
        self, processor: str, root: bytes, descriptor: bytes | None = None
    ) -> ExportWorker:
        """The packaging worker of one registration, its trust pinned under the state dir. It runs
        with ``descriptor`` when the registration signed other bytes than this version's."""
        processor = str(uuid.UUID(processor))
        descriptor = descriptor or self.descriptor
        found = self._workers.get(processor)
        if (
            found is None
            or found.runner.root != root
            or found.runner.descriptor_bytes != descriptor
        ):
            found = ExportWorker(
                processor_id=processor,
                token=self.token,
                keys=self.keys,
                descriptor=descriptor,
                state_path=self.state_dir / "trust" / f"{processor}.json",
                api=self.http,
                root=root,
                storage=self.storage,
                wait=0,
                settings=self.settings,
            )
            self._workers[processor] = found
        return found

    async def handle(self, claim: dict[str, Any]) -> None:
        """Packages one claimed export with its registration's worker."""
        lease = claim["lease"]
        try:
            signed = claim.get("descriptorBytes")
            worker = self.worker_for(
                str(claim["processor"]),
                parse_root(str(claim["root"])),
                None if signed is None else base64.b64decode(signed, validate=True),
            )
        except ValueError as error:
            log.error("a claim names no valid registration or root: %s", error)
            return
        self.current = worker
        try:
            try:
                # The registration may have changed since the last export: verify it each time.
                await worker.runner.refresh()
                if signed is not None and worker.runner.context.state.escrow is None:
                    raise TrustError("another descriptor, in an end-to-end encrypted project")
            except TrustError as error:
                log.error("export %s: refusing to export: %s", lease.get("export"), error)
                with contextlib.suppress(ApiError, httpx2.TransportError):
                    await worker.api.fail_export(str(lease["export"]), str(lease["lease"]))
                return
            await worker.handle(lease)
        finally:
            self.current = None

    async def run(self, *, max_exports: int | None = None) -> None:
        """Announces, then claims and packages exports until :meth:`stop`."""
        alive = asyncio.ensure_future(self._alive())
        try:
            await self._announced()
            backoff = Backoff()
            while not self._stopping.is_set() and (
                max_exports is None or self.exports_done < max_exports
            ):
                try:
                    claim = await self._claim()
                    backoff.reset()
                except (ApiError, httpx2.TransportError) as error:
                    if isinstance(error, ApiError) and error.status == 401:
                        raise
                    if isinstance(error, ApiError) and error.slug == "not-announced":
                        await self._announced()
                        continue
                    delay = backoff.next()
                    log.warning("claiming failed (%s); retrying in %.0f s", error, delay)
                    with contextlib.suppress(asyncio.TimeoutError):
                        await asyncio.wait_for(self._stopping.wait(), delay)
                    continue
                if claim is None:
                    continue
                await self.handle(claim)
                self.exports_done += 1
        finally:
            alive.cancel()
            await asyncio.gather(alive, return_exceptions=True)

    async def _announced(self) -> None:
        backoff = Backoff()
        while True:
            try:
                await self.announce()
                return
            except (ApiError, httpx2.TransportError) as error:
                if isinstance(error, ApiError) and error.status in (401, 422):
                    raise
                delay = backoff.next()
                log.warning("announcing failed (%s); retrying in %.0f s", error, delay)
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(self._stopping.wait(), delay)
                if self._stopping.is_set():
                    return

    async def _claim(self) -> dict[str, Any] | None:
        claim = asyncio.ensure_future(self.api.claim(self.wait))
        stopping = asyncio.ensure_future(self._stopping.wait())
        done, _ = await asyncio.wait({claim, stopping}, return_when=asyncio.FIRST_COMPLETED)
        stopping.cancel()
        if claim in done:
            return claim.result()
        claim.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            return await claim
        return None
