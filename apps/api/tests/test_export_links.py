"""Exports, part II: archive parts, completion, links, downloads, expiry, revocation,
purges and the export quota, against the real storage service.

The worker's side uploads through the worker routes as the export worker does: a URL per chunk,
bound to its length and SHA-256, a PUT with the slot's headers, then the part's and the export's
completion. Every worker request and response is validated against `specs/export/api/`. Links
are followed by a client with no cookies and no `Origin`, as anyone holding one would.
"""

# ruff: noqa: F811 - the fixtures imported from test_exports and test_data are parameters here

import asyncio
import base64
import hashlib
import os
import secrets
import shutil
import time
import uuid
from asyncio.subprocess import PIPE
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx2
import pytest
import uvicorn
from conftest import ClientFactory, CodeReader, NewProject, SignIn
from fastapi import FastAPI
from signing import b64
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import Lab, lab  # noqa: F401
from test_data import data, meta  # noqa: F401
from test_exports import Bench, Worker, bench, valid  # noqa: F401
from test_members import new_email
from test_projects import problem_type
from test_second_step import confirm, emailed, set_up, totp

from ygg_api import jobs
from ygg_api.annotations.models import Annotation
from ygg_api.auth.models import AccountTier
from ygg_api.data import assets
from ygg_api.exports import sweep as export_sweep
from ygg_api.exports.models import (
    Export,
    ExportDownload,
    ExportInput,
    ExportInputKind,
    ExportStatus,
)
from ygg_api.instance import purge
from ygg_api.projects.models import Project
from ygg_api.settings import Settings
from ygg_api.storage import Storage
from yggdrasil_processor.crypto import (
    BoundContext,
    Output,
    seal_bound_object,
    seal_key,
    sign_output,
)

MIB = 2**20


def new_token() -> str:
    return "ygx_" + base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def prefix_of(bench: Bench, export_id: str) -> str:
    """Where an export's archive lives: ``exports/{project}/{export}/`` in the one bucket."""
    return f"exports/{bench.ring.setup.id}/{export_id}/"


async def keys_of(bench: Bench, storage: Storage, export_id: str) -> list[str]:
    return await storage.list_keys(prefix_of(bench, export_id))


@pytest.fixture(autouse=True)
async def _drop_archives(request: pytest.FixtureRequest, storage: Storage) -> AsyncIterator[None]:
    """The bucket is shared (other databases' exports included), and the tables are emptied after
    each test: delete what the test's project left under ``exports/``."""
    yield
    bench = request.node.funcargs.get("bench")
    if isinstance(bench, Bench):
        prefix = f"exports/{bench.ring.setup.id}/"
        for upload in await storage.list_multipart_uploads(prefix):
            await storage.abort_multipart_upload(upload["Key"], upload["UploadId"])
        await storage.delete_prefix(prefix)


CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def new_code() -> str:
    """A link code as the web app makes it: 20 characters of Crockford's base32 in groups of 5."""
    code = "".join(secrets.choice(CROCKFORD) for _ in range(20))
    return "-".join(code[i : i + 5] for i in range(0, 20, 5))


async def link(
    bench: Bench, export_id: str, token: str | None = None, *, code: str | None = None
) -> str:
    """Set a fresh link token on the export (protected by ``code``, if given); returns it."""
    token = token or new_token()
    response = await bench.admin.put(
        f"{bench.url}/exports/{export_id}/link",
        json={
            "token": token,
            "link": {"enc": b64(os.urandom(96)), "id": export_id, "epoch": bench.ring.epoch},
            **({"code": code} if code is not None else {}),
        },
    )
    assert response.status_code == 200, response.text
    return token


async def slot(
    worker: Worker, lease: dict[str, Any], part: int, chunk: int, data: bytes
) -> httpx2.Response:
    body = {
        "lease": lease["lease"],
        "part": part,
        "chunk": chunk,
        "size": len(data),
        "sha256": sha(data),
    }
    valid("part-request", body)
    response = await worker.post(f"/exports/{lease['export']}/parts", body)
    if response.status_code == 200:
        valid("part-response", response.json())
    return response


async def put(http: httpx2.AsyncClient, granted: dict[str, Any], data: bytes) -> int:
    stored = await http.put(granted["url"], content=data, headers=granted["headers"])
    return stored.status_code


async def complete_part(
    worker: Worker, lease: dict[str, Any], part: int, chunks: list[bytes]
) -> httpx2.Response:
    whole = b"".join(chunks)
    body = {
        "lease": lease["lease"],
        "size": len(whole),
        "sha256": sha(whole),
        "chunks": [{"chunk": n, "sha256": sha(c)} for n, c in enumerate(chunks, 1)],
    }
    valid("part-complete-request", body)
    return await worker.post(f"/exports/{lease['export']}/parts/{part}:complete", body)


async def upload_part(
    worker: Worker, lease: dict[str, Any], part: int, chunks: list[bytes]
) -> None:
    async with httpx2.AsyncClient() as http:
        for n, chunk in enumerate(chunks, 1):
            granted = await slot(worker, lease, part, n, chunk)
            assert granted.status_code == 200, granted.text
            assert await put(http, granted.json(), chunk) == 200
    completed = await complete_part(worker, lease, part, chunks)
    assert completed.status_code == 204, completed.text


async def complete(
    worker: Worker, lease: dict[str, Any], parts: list[bytes], **extra: Any
) -> httpx2.Response:
    body = {
        "lease": lease["lease"],
        "parts": [
            {"number": n, "size": len(part), "sha256": sha(part)} for n, part in enumerate(parts, 1)
        ],
        **extra,
    }
    valid("complete-request", body)
    response = await worker.post(f"/exports/{lease['export']}:complete", body)
    if response.status_code == 200:
        valid("export", response.json())
    return response


async def ready(
    bench: Bench,
    worker: Worker,
    parts: list[list[bytes]],
    *,
    days: int | None = None,
    code: str | None = None,
) -> tuple[str, str, dict[str, Any]]:
    """A ready `host` export whose parts hold ``parts`` (chunks per part): its ID, link token
    (protected by ``code``, if given) and lease."""
    export_id, _ = await bench.queued(worker)
    if days is not None:
        async with bench.sessionmaker() as db:
            await db.execute(
                update(Export).where(Export.id == uuid.UUID(export_id)).values(days=days)
            )
            await db.commit()
    token = await link(bench, export_id, code=code)
    lease = await worker.claim_export()
    assert lease is not None and lease["export"] == export_id
    for number, chunks in enumerate(parts, 1):
        await upload_part(worker, lease, number, chunks)
    done = await complete(worker, lease, [b"".join(chunks) for chunks in parts])
    assert done.status_code == 200, done.text
    assert done.json()["status"] == "ready"
    return export_id, token, lease


def expiry_of(url: str) -> datetime:
    """When a presigned URL stops working: its signing time plus its lifetime."""
    query = parse_qs(urlsplit(url).query)
    signed = datetime.strptime(query["X-Amz-Date"][0], "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)
    return signed + timedelta(seconds=int(query["X-Amz-Expires"][0]))


async def row(bench: Bench, export_id: str) -> Export:
    async with bench.sessionmaker() as db:
        found = await db.get(Export, uuid.UUID(export_id))
        assert found is not None
        return found


async def run_jobs() -> None:
    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)


async def run_sweep(
    sessionmaker: async_sessionmaker[AsyncSession],
    storage: Storage,
    settings: Settings,
    now: datetime | None = None,
) -> dict[str, int]:
    async with sessionmaker() as db:
        return await export_sweep.sweep(db, storage, settings, now)


# --- Parts and completion ---------------------------------------------------------------------


async def test_parts_store_exactly_the_declared_bytes(bench: Bench, storage: Storage) -> None:
    worker = await bench.register()
    export_id, _ = await bench.queued(worker)
    lease = await worker.claim_export()
    assert lease is not None
    first, second = os.urandom(5 * MIB), os.urandom(1000)

    async with httpx2.AsyncClient() as http:
        small = os.urandom(1000)
        granted = await slot(worker, lease, 1, 1, small)
        assert granted.status_code == 200, granted.text
        small_slot = granted.json()
        assert set(small_slot["headers"]) == {"x-amz-checksum-sha256"}
        # Storage refuses more bytes, and other bytes of the same length.
        assert await put(http, small_slot, small + b"x") == 403
        assert await put(http, small_slot, os.urandom(len(small))) == 400
        stored = await http.put(small_slot["url"], content=small)  # without the signed digest
        assert stored.status_code in (400, 403)
        assert (await row(bench, export_id)).status.value == "uploading"
        # Asking again for the chunk binds its URL to the new length and digest.
        granted = await slot(worker, lease, 1, 1, first)
        slot_one = granted.json()

        # Completion needs every chunk stored, and every part completed.
        missing = await complete_part(worker, lease, 1, [first])
        assert (missing.status_code, problem_type(missing)) == (409, "upload-incomplete")
        assert await put(http, slot_one, first) == 200
        granted = await slot(worker, lease, 1, 2, second)
        assert await put(http, granted.json(), second) == 200
        unlisted = await complete_part(worker, lease, 1, [first])
        assert (unlisted.status_code, problem_type(unlisted)) == (422, "part-mismatch")
        early = await complete(worker, lease, [first + second])
        assert (early.status_code, problem_type(early)) == (409, "parts-incomplete")
    done = await complete_part(worker, lease, 1, [first, second])
    assert done.status_code == 204, done.text
    again = await complete_part(worker, lease, 1, [first, second])
    assert again.status_code == 204
    reopened = await slot(worker, lease, 1, 3, b"late")
    assert (reopened.status_code, problem_type(reopened)) == (409, "part-complete")

    # A second part, then lost: the next lease keeps part 1 and starts part 2 again.
    async with httpx2.AsyncClient() as http:
        granted = await slot(worker, lease, 2, 1, b"unfinished")
        assert await put(http, granted.json(), b"unfinished") == 200
    await bench.expire(export_id)
    assert await bench.run_expiry() == (1, 0)
    lease = await worker.claim_export()
    assert lease is not None
    assert lease["parts"] == [
        {"number": 1, "size": len(first + second), "sha256": sha(first + second)}
    ]
    stale = await complete_part(worker, lease, 2, [b"unfinished"])
    assert (stale.status_code, problem_type(stale)) == (409, "part-not-open")
    await upload_part(worker, lease, 2, [b"tail"])
    wrong = await complete(worker, lease, [first + second, b"tail"][:1])
    assert (wrong.status_code, problem_type(wrong)) == (409, "parts-incomplete")
    assert len(await storage.list_multipart_uploads(prefix_of(bench, export_id))) == 0

    before = datetime.now(UTC)
    done_export = await complete(worker, lease, [first + second, b"tail"])
    assert done_export.status_code == 200, done_export.text
    stored_row = await row(bench, export_id)
    assert stored_row.status.value == "ready" and stored_row.ready_at is not None
    assert stored_row.ready_at >= before
    assert stored_row.expires_at == stored_row.ready_at + timedelta(days=stored_row.days)
    assert len(await keys_of(bench, storage, export_id)) == 2
    detail = await bench.detail(export_id)
    assert [(p["number"], p["size"]) for p in detail["parts"]] == [
        (1, len(first + second)),
        (2, 4),
    ]
    assert detail["size"] == len(first + second) + 4
    events = [e["action"] for e in await bench.events() if e["objectId"] == export_id]
    assert events.count("export.ready") == 1
    repeated = await complete(worker, lease, [first + second, b"tail"])
    assert repeated.status_code == 200


async def test_export_archives_count_against_the_storage_quota(
    bench: Bench, storage: Storage
) -> None:
    worker = await bench.register()
    export_id, _ = await bench.queued(worker)

    async def used() -> int:
        async with bench.sessionmaker() as db:
            project = await db.get(Project, bench.ring.setup.id)
            assert project is not None
            return await assets.storage_used(db, project, complete_only=False)

    # One quota: the project's assets and its export archives share the storage quota.
    assets_only = await used()
    async with bench.sessionmaker() as db:
        await db.execute(
            update(Project)
            .where(Project.id == bench.ring.setup.id)
            .values(quota_storage_bytes=assets_only + 6 * MIB)
        )
        await db.commit()
    lease = await worker.claim_export()
    assert lease is not None
    granted = await slot(worker, lease, 1, 1, os.urandom(5 * MIB))
    assert granted.status_code == 200
    # Asking again for the same chunk replaces its reservation, not adds to it.
    granted = await slot(worker, lease, 1, 1, os.urandom(5 * MIB))
    assert granted.status_code == 200
    # The reservation counts as storage, for asset uploads and the console alike.
    assert await used() == assets_only + 5 * MIB
    over = await slot(worker, lease, 1, 2, os.urandom(2 * MIB))
    assert (over.status_code, problem_type(over)) == (409, "export-quota-exceeded")
    assert (await row(bench, export_id)).status.value == "failed"
    usage = (await bench.detail(export_id))["status"]
    assert usage == "failed"
    # The deferred purge drops the open upload and marks the export purged; the bytes are free.
    await run_jobs()
    assert await storage.list_multipart_uploads(prefix_of(bench, export_id)) == []
    assert (await row(bench, export_id)).purged_at is not None
    assert await used() == assets_only


# --- Links ------------------------------------------------------------------------------------


async def test_link_downloads_signed_out(
    bench: Bench, make_client: ClientFactory, settings: Settings
) -> None:
    worker = await bench.register()
    content = os.urandom(5 * MIB) + os.urandom(321)
    chunks = [content[: 5 * MIB], content[5 * MIB :]]
    export_id, token, _ = await ready(bench, worker, [chunks])

    async with make_client(origin=None) as anyone, httpx2.AsyncClient() as http:
        assert not anyone.cookies
        followed = await anyone.get(f"/x/{token}")
        assert followed.status_code == 303, followed.text
        url = followed.headers["location"]
        assert not followed.cookies
        assert expiry_of(url) <= (await row(bench, export_id)).expires_at  # type: ignore[operator]

        whole = await http.get(url)
        assert whole.status_code == 200
        assert whole.headers["content-type"] == "application/octet-stream"
        assert whole.headers["content-disposition"] == (
            f'attachment; filename="export-{export_id}-part-0001.zip"'
        )
        assert whole.content == content

        ranged = await http.get(url, headers={"Range": "bytes=100-199"})
        assert ranged.status_code == 206 and ranged.content == content[100:200]

        # A resumed download: the first half, then the rest from where it stopped.
        half = len(content) // 2
        head = await http.get(url, headers={"Range": f"bytes=0-{half - 1}"})
        again = await anyone.get(f"/x/{token}")
        tail = await http.get(again.headers["location"], headers={"Range": f"bytes={half}-"})
        assert tail.status_code == 206
        assert sha(head.content + tail.content) == sha(content)

        # The index, to a client that asks for JSON.
        index = await anyone.get(f"/x/{token}", headers={"Accept": "application/json"})
        assert index.status_code == 200, index.text
        # The project it comes from, by title, so the recipient can tell what it is.
        assert isinstance(index.json()["project"], str) and index.json()["project"]
        assert index.json()["parts"] == [
            {"number": 1, "size": len(content), "sha256": sha(content), "url": f"/x/{token}/1"}
        ]
        assert index.json()["internal"] is False
        assert (await anyone.get(f"/x/{token}/1")).status_code == 303
        assert (await anyone.get(f"/x/{token}/2")).status_code == 404
        as_json = await anyone.get(f"/x/{token}", params={"format": "json"})
        assert as_json.status_code == 200 and as_json.json() == index.json()

        # The URL list, for curl: absolute URLs on the app's origin that end in a file name.
        listed = await anyone.get(f"/x/{token}", params={"format": "txt"})
        assert listed.status_code == 200, listed.text
        assert listed.headers["content-type"].startswith("text/plain")
        assert listed.headers["cache-control"] == "no-store"
        name = f"export-{export_id}-part-0001.zip"
        assert listed.text == f"{settings.web_origins[0]}/x/{token}/1/{name}\n"
        named = await anyone.get(f"/x/{token}/1/{name}")
        assert named.status_code == 303
        assert (await http.get(named.headers["location"])).content == content
        assert (await anyone.get(f"/x/{token}/2/{name}")).status_code == 404
        assert (await anyone.get(f"/x/{token}/1/bad%20name")).status_code == 422
        assert (await anyone.get(f"/x/{new_token()}?format=txt")).status_code == 404

    # Every redirect counted; the indexes are not downloads.
    assert (await row(bench, export_id)).downloads == 4
    # R1-L12: an issued URL outlives a revocation and skips the code, so it lives minutes.
    assert settings.export_download_url_ttl_seconds == 300


async def test_multi_part_link_lists_its_parts(bench: Bench, make_client: ClientFactory) -> None:
    worker = await bench.register()
    parts = [os.urandom(2000), os.urandom(3000), os.urandom(10)]
    _, token, _ = await ready(bench, worker, [[part] for part in parts])
    async with make_client(origin=None) as anyone, httpx2.AsyncClient() as http:
        index = await anyone.get(f"/x/{token}")
        assert index.status_code == 200, index.text
        listed = index.json()
        assert listed["size"] == sum(len(part) for part in parts)
        assert [(p["number"], p["size"], p["sha256"]) for p in listed["parts"]] == [
            (n, len(part), sha(part)) for n, part in enumerate(parts, 1)
        ]
        for entry, part in zip(listed["parts"], parts, strict=True):
            followed = await anyone.get(entry["url"])
            assert followed.status_code == 303
            assert (await http.get(followed.headers["location"])).content == part

        # A browser's navigation goes to the app's link page, the token in the fragment only;
        # its part links still download, and a JSON request still gets the index.
        browser = {"Accept": "text/html,application/xhtml+xml,*/*;q=0.8"}
        page = await anyone.get(f"/x/{token}", headers=browser)
        assert page.status_code == 303
        assert page.headers["location"] == f"/download#{token}"
        assert page.headers["cache-control"] == "no-store"
        assert page.headers["referrer-policy"] == "no-referrer"
        assert (await anyone.get(f"/x/{token}/1", headers=browser)).status_code == 303
        assert (
            (await anyone.get(f"/x/{token}/1", headers=browser))
            .headers["location"]
            .startswith("http")
        )
        assert (await anyone.get(f"/x/{token}?format=json", headers=browser)).status_code == 200
        # Any well-shaped token goes to the page, which says what the index answers.
        unknown = new_token()
        assert (await anyone.get(f"/x/{unknown}", headers=browser)).headers[
            "location"
        ] == f"/download#{unknown}"
        assert (await anyone.get("/x/not-a-token", headers=browser)).status_code == 404


@asynccontextmanager
async def served(app: FastAPI) -> AsyncIterator[str]:
    """The test app on a real port, its origin the app's (as Caddy serves `/x/*` on it), for
    clients that are not Python: curl."""
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=0, lifespan="off", log_level="warning")
    )
    task = asyncio.create_task(server.serve())
    while not server.started:  # noqa: ASYNC110 - uvicorn offers no event to wait on
        await asyncio.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    settings = app.state.settings
    app.state.settings = settings.model_copy(update={"web_origins": [origin]})
    try:
        yield origin
    finally:
        app.state.settings = settings
        server.should_exit = True
        await task


async def shell(command: str, cwd: Path) -> None:
    """Run ``command`` with sh in ``cwd``; fail the test on a non-zero exit."""
    process = await asyncio.create_subprocess_exec(
        "sh", "-c", command, cwd=cwd, stdout=PIPE, stderr=PIPE
    )
    out, err = await process.communicate()
    assert process.returncode == 0, (command, out, err)


@pytest.mark.skipif(shutil.which("curl") is None, reason="needs curl")
async def test_curl_downloads(bench: Bench, app: FastAPI, tmp_path: Path) -> None:
    """An owner decision: plain curl downloads a link, without a browser or JSON
    tools: `curl -L -O` (and `-o`, and `-C -` to resume) for one part, `--remote-name-all` over
    the URL list (or `xargs`) for several."""
    worker = await bench.register()
    single = os.urandom(5 * MIB) + os.urandom(77)
    single_id, single_token, _ = await ready(
        bench, worker, [[single[: 5 * MIB], single[5 * MIB :]]]
    )
    parts = [os.urandom(4000), os.urandom(1500), os.urandom(9)]
    multi_id, multi_token, _ = await ready(bench, worker, [[part] for part in parts])

    async with served(app) as origin:
        link = f"{origin}/x/{single_token}"
        # -L -O: the file is named after the link's last segment.
        await shell(f"curl -fsS -L -O '{link}'", tmp_path)
        assert (tmp_path / single_token).read_bytes() == single
        # -L -o: a name of one's own; then a resumed download from half the file.
        await shell(f"curl -fsS -L -o export.zip '{link}'", tmp_path)
        assert (tmp_path / "export.zip").read_bytes() == single
        (tmp_path / "resumed.zip").write_bytes(single[: len(single) // 2])
        await shell(f"curl -fsS -L -C - -o resumed.zip '{link}'", tmp_path)
        assert sha((tmp_path / "resumed.zip").read_bytes()) == sha(single)

        # Several parts: the URL list, then every part under its file name.
        everything = tmp_path / "all"
        everything.mkdir()
        listing = f"{origin}/x/{multi_token}?format=txt"
        await shell(f"curl -fsS -L --remote-name-all $(curl -fsS '{listing}')", everything)
        names = [f"export-{multi_id}-part-{n:04d}.zip" for n in range(1, len(parts) + 1)]
        assert sorted(p.name for p in everything.iterdir()) == names
        for name, part in zip(names, parts, strict=True):
            assert (everything / name).read_bytes() == part
        piped = tmp_path / "xargs"
        piped.mkdir()
        await shell(f"curl -fsS '{listing}' | xargs -n 1 curl -fsS -L -O", piped)
        assert sorted(p.name for p in piped.iterdir()) == names
    assert (await row(bench, single_id)).downloads == 3
    assert (await row(bench, multi_id)).downloads == 6


async def test_expiry_stops_the_link_and_the_sweep_deletes_the_files(
    bench: Bench,
    make_client: ClientFactory,
    storage: Storage,
    settings: Settings,
) -> None:
    worker = await bench.register()
    export_id, token, _ = await ready(bench, worker, [[os.urandom(500)]], days=1)
    async with make_client(origin=None) as anyone:
        # Close to the expiry, a presigned URL lives only until it.
        soon = datetime.now(UTC) + timedelta(seconds=90)
        async with bench.sessionmaker() as db:
            await db.execute(
                update(Export).where(Export.id == uuid.UUID(export_id)).values(expires_at=soon)
            )
            await db.commit()
        followed = await anyone.get(f"/x/{token}")
        assert followed.status_code == 303
        assert expiry_of(followed.headers["location"]) <= soon

        # Past it, the link answers 410 at once, before any sweep.
        async with bench.sessionmaker() as db:
            await db.execute(
                update(Export)
                .where(Export.id == uuid.UUID(export_id))
                .values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
            )
            await db.commit()
        gone = await anyone.get(f"/x/{token}")
        assert (gone.status_code, problem_type(gone)) == (410, "link-expired")
        assert (await anyone.get(f"/x/{token}/1")).status_code == 410

    keys = await keys_of(bench, storage, export_id)
    assert len(keys) == 1
    counts = await run_sweep(bench.sessionmaker, storage, settings)
    assert counts["expired"] == 1 and counts["purged"] == 1
    assert await storage.head(keys[0]) is None
    assert await keys_of(bench, storage, export_id) == []
    stored = await row(bench, export_id)
    assert stored.status.value == "expired" and stored.purged_at is not None
    events = [e["action"] for e in await bench.events() if e["objectId"] == export_id]
    assert events[-2:] == ["export.expire", "export.purge"]
    # Sweeping again changes nothing.
    again = await run_sweep(bench.sessionmaker, storage, settings)
    assert (again["expired"], again["purged"]) == (0, 0)


async def test_a_restore_without_the_archives_ends_ready_exports(
    bench: Bench,
    make_client: ClientFactory,
    storage: Storage,
    settings: Settings,
) -> None:
    """Backups leave exports/ out, so on a restored instance a ready export's archive is
    gone. The sweep (also `ygg-admin sweep-exports`) ends it as expired and purged: its link
    answers that its files are deleted instead of redirecting to a missing object. A ready export
    whose archive is there stays ready."""
    worker = await bench.register()
    lost_id, lost_token, _ = await ready(bench, worker, [[os.urandom(600)], [os.urandom(300)]])
    kept_id, kept_token, _ = await ready(bench, worker, [[os.urandom(400)]])
    # As after a restore: the rows are back, the objects under exports/ are not.
    keys = await keys_of(bench, storage, lost_id)
    assert len(keys) == 2
    await storage.delete(keys[1])

    counts = await run_sweep(bench.sessionmaker, storage, settings)
    assert (counts["lost"], counts["purged"]) == (1, 1)
    assert await keys_of(bench, storage, lost_id) == []
    lost = await row(bench, lost_id)
    assert lost.status.value == "expired" and lost.purged_at is not None
    events = [e["action"] for e in await bench.events() if e["objectId"] == lost_id]
    assert events[-2:] == ["export.expire", "export.purge"]
    assert (await row(bench, kept_id)).status.value == "ready"
    async with make_client(origin=None) as anyone:
        gone = await anyone.get(f"/x/{lost_token}")
        assert (gone.status_code, problem_type(gone)) == (410, "link-expired")
        assert (await anyone.get(f"/x/{kept_token}")).status_code == 303
    again = await run_sweep(bench.sessionmaker, storage, settings)
    assert (again["lost"], again["purged"]) == (0, 0)


async def test_revoke_and_replace(
    bench: Bench, make_client: ClientFactory, storage: Storage
) -> None:
    worker = await bench.register()
    export_id, token, _ = await ready(bench, worker, [[os.urandom(700)]])
    async with make_client(origin=None) as anyone:
        assert (await anyone.get(f"/x/{token}")).status_code == 303
        # A replaced link: the old token is unknown, the new one works.
        replaced = await link(bench, export_id)
        old = await anyone.get(f"/x/{token}")
        assert (old.status_code, problem_type(old)) == (404, "not-found")
        assert (await anyone.get(f"/x/{replaced}")).status_code == 303
        # The sealed copy is what admins see; the server never shows the token.
        detail = await bench.detail(export_id)
        assert detail["link"]["id"] == export_id and replaced not in str(detail)

        revoked = await bench.admin.post(f"{bench.url}/exports/{export_id}:revoke")
        assert revoked.status_code == 200, revoked.text
        assert revoked.json()["status"] == "revoked"
        stopped = await anyone.get(f"/x/{replaced}")
        assert (stopped.status_code, problem_type(stopped)) == (410, "link-revoked")
    assert len(await keys_of(bench, storage, export_id)) == 1
    await run_jobs()
    assert await keys_of(bench, storage, export_id) == []
    assert (await row(bench, export_id)).purged_at is not None
    events = [e["action"] for e in await bench.events() if e["objectId"] == export_id]
    assert events.count("export.link") == 2
    assert events[-2:] == ["export.revoke", "export.purge"]
    twice = await bench.admin.post(f"{bench.url}/exports/{export_id}:revoke")
    assert (twice.status_code, problem_type(twice)) == (409, "export-status")
    relink = await bench.admin.put(
        f"{bench.url}/exports/{export_id}/link",
        json={"token": new_token(), "link": {"enc": b64(b"x"), "id": export_id, "epoch": 1}},
    )
    assert (relink.status_code, problem_type(relink)) == (409, "export-final")


async def test_link_shapes_and_states(bench: Bench, make_client: ClientFactory) -> None:
    worker = await bench.register()
    export_id, _ = await bench.queued(worker)
    url = f"{bench.url}/exports/{export_id}/link"
    sealed = {"enc": b64(b"x" * 40), "id": export_id, "epoch": bench.ring.epoch}
    for token in ("ygx_short", "abc_" + "A" * 43, new_token() + "="):
        refused = await bench.admin.put(url, json={"token": token, "link": sealed})
        assert refused.status_code == 422, token
    other = await bench.admin.put(
        url, json={"token": new_token(), "link": {**sealed, "id": str(uuid.uuid7())}}
    )
    assert (other.status_code, problem_type(other)) == (422, "invalid-link")
    stale = await bench.admin.put(
        url, json={"token": new_token(), "link": {**sealed, "epoch": bench.ring.epoch + 1}}
    )
    assert (stale.status_code, problem_type(stale)) == (409, "stale-epoch")
    token = await link(bench, export_id)
    async with make_client(origin=None) as anyone:
        early = await anyone.get(f"/x/{token}")
        assert (early.status_code, problem_type(early)) == (409, "export-not-ready")
    cancelled = await bench.admin.post(f"{bench.url}/exports/{export_id}:cancel")
    assert cancelled.status_code == 200
    async with make_client(origin=None) as anyone:
        ended = await anyone.get(f"/x/{token}")
        assert (ended.status_code, problem_type(ended)) == (410, "link-gone")
    not_ready = await bench.admin.post(f"{bench.url}/exports/{export_id}:revoke")
    assert (not_ready.status_code, problem_type(not_ready)) == (409, "export-status")


async def test_unknown_tokens_are_rate_limited(make_client: ClientFactory) -> None:
    # A fixed one-minute window: start well inside one.
    if time.time() % 60 > 50:
        await asyncio.sleep(61 - time.time() % 60)
    async with make_client(ip="203.0.113.9", origin=None) as anyone:
        for _ in range(9):
            missed = await anyone.get(f"/x/{new_token()}")
            assert (missed.status_code, problem_type(missed)) == (404, "not-found")
        limited = await anyone.get("/x/not-even-a-token")
        assert (limited.status_code, problem_type(limited)) == (429, "rate-limited")
        assert "retry-after" in limited.headers
    async with make_client(ip="198.51.100.4", origin=None) as elsewhere:
        assert (await elsewhere.get(f"/x/{new_token()}")).status_code == 404


async def test_downloads_are_counted_and_audited_per_network_and_hour(
    bench: Bench, make_client: ClientFactory
) -> None:
    worker = await bench.register()
    export_id, token, _ = await ready(bench, worker, [[os.urandom(100)]])
    async with make_client(ip="192.0.2.10", origin=None) as one:
        for _ in range(10):
            assert (await one.get(f"/x/{token}")).status_code == 303
    async with make_client(ip="192.0.2.77", origin=None) as same_network:
        assert (await same_network.get(f"/x/{token}")).status_code == 303
    async with make_client(ip="198.51.100.20", origin=None) as other:
        assert (await other.get(f"/x/{token}")).status_code == 303
    assert (await row(bench, export_id)).downloads == 12
    async with bench.sessionmaker() as db:
        networks = list(
            await db.execute(
                select(ExportDownload.network, func.count())
                .where(ExportDownload.export_id == uuid.UUID(export_id))
                .group_by(ExportDownload.network)
                .order_by(ExportDownload.network)
            )
        )
    assert [tuple(item) for item in networks] == [("192.0.2.0/24", 11), ("198.51.100.0/24", 1)]
    events = [e["action"] for e in await bench.events() if e["objectId"] == export_id]
    assert events.count("export.download") == 2
    assert (await bench.detail(export_id))["downloads"] == 12


# --- Protected links (an owner decision) -------------------------------------------------------


async def test_protected_links_need_their_code(
    bench: Bench, make_client: ClientFactory, settings: Settings
) -> None:
    worker = await bench.register()
    code = new_code()
    parts = [os.urandom(1200), os.urandom(800)]
    export_id, token, _ = await ready(bench, worker, [[part] for part in parts], code=code)
    detail = await bench.detail(export_id)
    assert detail["linkProtected"] is True
    plain = code.replace("-", "")
    assert plain not in str(detail)
    stored = await row(bench, export_id)
    assert stored.link_code_hash is not None
    assert stored.link_code_hash != hashlib.sha256(plain.encode()).digest()
    assert plain.encode() not in stored.link_code_hash

    name = f"export-{export_id}-part-0001.zip"
    paths = [f"/x/{token}", f"/x/{token}?format=txt", f"/x/{token}?format=json"]
    paths += [f"/x/{token}/1", f"/x/{token}/1/{name}", f"/x/{token}/2?format=json"]
    async with make_client(ip="192.0.2.30", origin=None) as anyone, httpx2.AsyncClient() as http:
        # Without the code, every answer about the export is refused (not counted as a miss).
        for path in paths:
            missing = await anyone.get(path)
            assert (missing.status_code, problem_type(missing)) == (403, "link-code-required")
        # A browser's navigation still goes to the link page: it reads nothing of the export.
        page = await anyone.get(f"/x/{token}", headers={"Accept": "text/html"})
        assert page.headers["location"] == f"/download#{token}"
        # A wrong code.
        wrong = await anyone.get(f"/x/{token}", headers={"X-Ygg-Link-Code": new_code()})
        assert (wrong.status_code, problem_type(wrong)) == (403, "link-code-invalid")
        garbage = await anyone.get(f"/x/{token}/1", headers={"X-Ygg-Link-Code": "x" * 200})
        assert (garbage.status_code, problem_type(garbage)) == (403, "link-code-invalid")
        # The right one, as typed in any of Crockford's readings.
        for given in (code, plain, code.lower(), " ".join(code.split("-"))):
            index = await anyone.get(f"/x/{token}", headers={"X-Ygg-Link-Code": given})
            assert index.status_code == 200, (given, index.text)
        right = {"X-Ygg-Link-Code": code}
        listed = await anyone.get(f"/x/{token}", params={"format": "txt"}, headers=right)
        assert listed.text.splitlines()[0] == f"{settings.web_origins[0]}/x/{token}/1/{name}"
        for n, part in enumerate(parts, 1):
            followed = await anyone.get(f"/x/{token}/{n}", headers=right)
            assert followed.status_code == 303
            assert (await http.get(followed.headers["location"])).content == part
        # The link page's download: the URL as JSON, then a navigation to it.
        as_json = await anyone.get(f"/x/{token}/2", params={"format": "json"}, headers=right)
        assert as_json.status_code == 200, as_json.text
        assert as_json.headers["cache-control"] == "no-store"
        assert (await http.get(as_json.json()["url"])).content == parts[1]
    assert (await row(bench, export_id)).downloads == 3

    # Wrong codes are audited once per export, network and hour; no code is ever recorded.
    events = [e for e in await bench.events() if e["objectId"] == export_id]
    assert [e["action"] for e in events].count("export.link-code-refused") == 1
    assert plain not in str(events)

    # Replacing the link: with another code, the old one is wrong; without, no code is needed.
    other = new_code()
    replaced = await link(bench, export_id, code=other)
    async with make_client(ip="198.51.100.31", origin=None) as anyone:
        old = await anyone.get(f"/x/{replaced}", headers={"X-Ygg-Link-Code": code})
        assert (old.status_code, problem_type(old)) == (403, "link-code-invalid")
        ok = await anyone.get(f"/x/{replaced}", headers={"X-Ygg-Link-Code": other})
        assert ok.status_code == 200
        open_again = await link(bench, export_id)
        assert (await bench.detail(export_id))["linkProtected"] is False
        assert (await anyone.get(f"/x/{open_again}")).status_code == 200
    # A code of another shape is refused: admins cannot choose a weak one.
    for bad in ("1234", "ABCDE-FGHJK-MNPQR-STVW", "U" * 20, new_code() + "0"):
        refused = await bench.admin.put(
            f"{bench.url}/exports/{export_id}/link",
            json={
                "token": new_token(),
                "link": {"enc": b64(os.urandom(96)), "id": export_id, "epoch": bench.ring.epoch},
                "code": bad,
            },
        )
        assert (refused.status_code, problem_type(refused)) == (422, "invalid-link-code"), bad


async def test_wrong_codes_are_rate_limited_per_address_and_per_link(
    bench: Bench, make_client: ClientFactory
) -> None:
    if time.time() % 60 > 45:
        await asyncio.sleep(61 - time.time() % 60)
    worker = await bench.register()
    first_code, second_code = new_code(), new_code()
    _, first, _ = await ready(bench, worker, [[os.urandom(100)]], code=first_code)
    _, second, _ = await ready(bench, worker, [[os.urandom(100)]], code=second_code)

    # Per address: wrong codes on two links (and unknown tokens) share the client's nine misses.
    async with make_client(ip="203.0.113.40", origin=None) as guesser:
        for token in [first] * 4 + [second] * 4:
            wrong = await guesser.get(f"/x/{token}", headers={"X-Ygg-Link-Code": new_code()})
            assert wrong.status_code == 403
        assert (await guesser.get(f"/x/{new_token()}")).status_code == 404
        # The tenth is refused whatever it is, the right code too: nothing is learnt.
        limited = await guesser.get(f"/x/{first}", headers={"X-Ygg-Link-Code": first_code})
        assert (limited.status_code, problem_type(limited)) == (429, "rate-limited")
        assert "retry-after" in limited.headers

    # Per link: guesses from many networks lock the link, for every network, until the minute
    # ends; another link is not affected.
    async with make_client(ip="198.51.100.41", origin=None) as elsewhere:
        right = {"X-Ygg-Link-Code": first_code}
        assert (await elsewhere.get(f"/x/{first}", headers=right)).status_code == 303
    for n in range(5):
        async with make_client(ip=f"10.{n}.0.1", origin=None) as guesser:
            wrong = await guesser.get(f"/x/{first}", headers={"X-Ygg-Link-Code": new_code()})
            assert wrong.status_code == 403
    async with make_client(ip="198.51.100.42", origin=None) as elsewhere:
        locked = await elsewhere.get(f"/x/{first}", headers={"X-Ygg-Link-Code": first_code})
        assert (locked.status_code, problem_type(locked)) == (429, "rate-limited")
        other = await elsewhere.get(f"/x/{second}", headers={"X-Ygg-Link-Code": second_code})
        assert other.status_code == 303


@pytest.mark.skipif(shutil.which("curl") is None, reason="needs curl")
async def test_curl_downloads_with_a_code(bench: Bench, app: FastAPI, tmp_path: Path) -> None:
    """A protected link with curl: the code in `X-Ygg-Link-Code` on the link, the URL list and
    every part (curl sends it after the redirect to storage too, which ignores it)."""
    worker = await bench.register()
    code = new_code()
    single = os.urandom(3000)
    single_id, single_token, _ = await ready(bench, worker, [[single]], code=code)
    parts = [os.urandom(2000), os.urandom(17)]
    multi_id, multi_token, _ = await ready(bench, worker, [[part] for part in parts], code=code)
    header = f"-H 'X-Ygg-Link-Code: {code}'"

    async with served(app) as origin:
        link = f"{origin}/x/{single_token}"
        refused = await asyncio.create_subprocess_exec(
            "curl", "-fsS", "-L", "-o", "nothing.zip", link, cwd=tmp_path, stderr=PIPE
        )
        await refused.communicate()
        assert refused.returncode != 0 and not (tmp_path / "nothing.zip").exists()
        await shell(f"curl -fsS {header} -L -C - -o export.zip '{link}'", tmp_path)
        assert (tmp_path / "export.zip").read_bytes() == single

        everything = tmp_path / "all"
        everything.mkdir()
        listing = f"{origin}/x/{multi_token}?format=txt"
        await shell(
            f"curl -fsS {header} -L --remote-name-all $(curl -fsS {header} '{listing}')",
            everything,
        )
        names = [f"export-{multi_id}-part-{n:04d}.zip" for n in range(1, len(parts) + 1)]
        assert sorted(p.name for p in everything.iterdir()) == names
        for name, part in zip(names, parts, strict=True):
            assert (everything / name).read_bytes() == part
    assert (await row(bench, single_id)).downloads == 1
    assert (await row(bench, multi_id)).downloads == 2


# --- Internal releases (an owner decision): members of the project only -------------------------


async def make_internal(bench: Bench, export_id: str) -> None:
    """As one made for the project's own work, its link set before the rule, of an annotation its
    reader submitted (`Bench.selection` leaves a draft)."""
    [held] = [i for i in (await bench.detail(export_id))["inputs"] if i["kind"] == "annotation"]
    annotation = (await bench.admin.get(f"{bench.url}/annotations/{held['id']}")).json()
    submitted = await bench.lab.status(bench.admin, annotation, "submitted")
    assert submitted.status_code == 200, submitted.text
    async with bench.sessionmaker() as db:
        await db.execute(
            update(Export)
            .where(Export.id == uuid.UUID(export_id))
            .values(purpose="internal", data_check=None)
        )
        await db.commit()


async def drop_inputs(bench: Bench, export_id: str, *kinds: str) -> None:
    async with bench.sessionmaker() as db:
        await db.execute(
            delete(ExportInput).where(
                ExportInput.export_id == uuid.UUID(export_id), ExportInput.kind.in_(kinds)
            )
        )
        await db.commit()


def ways_in(export_id: str, token: str) -> list[str]:
    """Every address that answers something about an export."""
    name = f"export-{export_id}-part-0001.zip"
    index = [f"/x/{token}", f"/x/{token}?format=json", f"/x/{token}?format=txt"]
    return [*index, f"/x/{token}/1", f"/x/{token}/1?format=json", f"/x/{token}/1/{name}"]


async def refusals(
    http: httpx2.AsyncClient, export_id: str, token: str, **headers: str
) -> set[tuple[int, str]]:
    """How ``http`` is refused at each address; none may tell anything of the project."""
    answers = set()
    for path in ways_in(export_id, token):
        answer = await http.get(path, headers=headers)
        assert "location" not in answer.headers and export_id not in answer.text, path
        assert not {"project", "parts", "url"} & set(answer.json()), path
        answers.add((answer.status_code, problem_type(answer)))
    return answers


async def test_internal_releases_open_for_members_only(
    bench: Bench,
    make_client: ClientFactory,
    sign_in: SignIn,
    new_project: NewProject,
) -> None:
    worker = await bench.register()
    content = os.urandom(3000)
    export_id, token, _ = await ready(bench, worker, [[content]])
    await make_internal(bench, export_id)
    ring = bench.ring
    viewer = await ring.join(sign_in, "viewer")

    # Without a session, and with one that is no member's: another project's admin, a demo
    # account, a superadmin, somebody invited who has not joined.
    other_admin = (await new_project()).admin
    visitor, _ = await sign_in(new_email(), tier=AccountTier.DEMO)
    superadmin, _ = await sign_in(new_email(), is_superadmin=True)
    invited = new_email()
    assert (await ring.invite(invited))[0].status_code == 201
    waiting, _ = await sign_in(invited)
    async with make_client(origin=None) as anyone:
        assert await refusals(anyone, export_id, token) == {(401, "unauthenticated")}
        forged = {"Cookie": "__Host-ygg_access=" + "A" * 43}
        assert await refusals(anyone, export_id, token, **forged) == {(401, "unauthenticated")}
        # A guessed address is an unknown link, as for any release.
        guessed = await anyone.get(f"/x/{new_token()}/1")
        assert (guessed.status_code, problem_type(guessed)) == (404, "not-found")
        # A browser goes to the link page, which sends to sign-in.
        page = await anyone.get(f"/x/{token}", headers={"Accept": "text/html"})
        assert page.headers["location"] == f"/download#{token}"
    for outsider in (other_admin, visitor, superadmin, waiting):
        assert await refusals(outsider, export_id, token) == {(403, "link-members-only")}
    assert (await row(bench, export_id)).downloads == 0

    # Any member who may read all of it: the index, and an address that needs no cookie, serves
    # ranges and so goes to curl or a download manager.
    index = await viewer.http.get(f"/x/{token}?format=json")
    assert index.status_code == 200, index.text
    assert index.json()["internal"] is True
    async with httpx2.AsyncClient() as http:
        asked = await viewer.http.get(f"/x/{token}/1?format=json")
        url = asked.json()["url"]
        assert (await http.get(url)).content == content
        resumed = await http.get(url, headers={"Range": "bytes=1000-"})
        assert resumed.status_code == 206 and resumed.content == content[1000:]
    assert expiry_of(url) <= datetime.now(UTC) + timedelta(minutes=5)
    # The audit names who downloaded it: once per member and hour, whatever the network.
    assert (await viewer.http.get(f"/x/{token}")).status_code == 303
    assert (await bench.admin.get(f"/x/{token}")).status_code == 303
    downloads = [e for e in await bench.events() if e["action"] == "export.download"]
    assert [(e["objectId"], e["actorId"]) for e in downloads] == [
        (export_id, str(viewer.id)),
        (export_id, str(ring.setup.admin_id)),
    ]
    assert (await row(bench, export_id)).downloads == 3

    # A replaced link follows the rule too, and a code adds to it: it is asked of members only.
    code = new_code()
    token = await link(bench, export_id, code=code)
    given = {"X-Ygg-Link-Code": code}
    async with make_client(origin=None) as anyone:
        assert await refusals(anyone, export_id, token, **given) == {(401, "unauthenticated")}
    assert await refusals(visitor, export_id, token, **given) == {(403, "link-members-only")}
    assert await refusals(viewer.http, export_id, token) == {(403, "link-code-required")}
    assert (await viewer.http.get(f"/x/{token}/1", headers=given)).status_code == 303

    # Removed from the project, and signed out: refused from the next request on.
    removal = ring.sign("removal", subjectId=str(viewer.id))
    del ring.recipients[viewer.id]
    removed = await ring.admin.post(
        f"{ring.url}/removals", json={"record": removal, "rotation": ring.rotation()}
    )
    assert removed.status_code == 200, removed.text
    assert await refusals(viewer.http, export_id, token, **given) == {(403, "link-members-only")}
    assert (await bench.admin.post("/v1/auth/logout")).status_code == 204
    assert await refusals(bench.admin, export_id, token, **given) == {(401, "unauthenticated")}


async def test_an_admins_mailbox_alone_opens_no_internal_release(
    bench: Bench, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    """The link is emailed, so the mailbox would hold both it and the sign-in."""
    worker = await bench.register()
    export_id, token, _ = await ready(bench, worker, [[os.urandom(300)]])
    await make_internal(bench, export_id)
    email = (await bench.admin.get("/v1/me")).json()["email"]
    secret, _ = await set_up(bench.admin)
    async with make_client() as thief:
        assert (await emailed(thief, email, queued_code)).status_code == 200
        assert await refusals(thief, export_id, token) == {(403, "second-step-required")}
        assert (await confirm(thief, totp(secret))).status_code == 204
        assert (await thief.get(f"/x/{token}")).status_code == 303


async def test_internal_releases_show_no_member_more_than_the_app(
    bench: Bench, sign_in: SignIn
) -> None:
    """An archive opens whole or not at all: not for a member limited to one site, nor with an
    annotation, a mask or the process log that the app would not show this member."""
    worker = await bench.register()
    export_id, token, _ = await ready(bench, worker, [[os.urandom(100)]])
    await make_internal(bench, export_id)
    viewer = (await bench.ring.join(sign_in, "viewer")).http
    annotator, scoped = bench.lab.annotator.http, bench.lab.scoped.http
    beyond = {(403, "link-beyond-access")}
    path = f"/x/{token}?format=json"

    async def opens(http: httpx2.AsyncClient) -> bool:
        return (await http.get(path)).status_code == 200

    # A known answer: the app hides it, and its mask, from annotators, not from viewers.
    assert await opens(annotator)
    async with bench.sessionmaker() as db:
        await db.execute(update(Annotation).values(reference=True))
        await db.commit()
    assert await opens(bench.admin) and await opens(viewer)
    assert await refusals(annotator, export_id, token) == beyond
    assert await refusals(scoped, export_id, token) == beyond
    # Without the annotation, its derived mask is still there.
    await drop_inputs(bench, export_id, "annotation")
    assert await refusals(annotator, export_id, token) == beyond
    # Images alone, as for covering names: every member of all sites.
    await drop_inputs(bench, export_id, "asset")
    assert await opens(annotator) and await opens(viewer)
    assert await refusals(scoped, export_id, token) == beyond

    async def hold(kind: str, object_id: str, revision: int | None = None) -> None:
        async with bench.sessionmaker() as db:
            db.add(
                ExportInput(
                    export_id=uuid.UUID(export_id),
                    object_id=uuid.UUID(object_id),
                    kind=ExportInputKind(kind),
                    revision=revision,
                    epoch=1,
                    grant=b"x",
                )
            )
            await db.commit()

    # Another reader's draft, also once they submitted a later revision, and the readers' process
    # log: admins only.
    tree = await bench.lab.tree()
    draft = await bench.lab.annotate(annotator, "finding", "series", tree.series[0], status="draft")
    await hold("annotation", draft["id"], 1)
    assert await opens(bench.admin) and await opens(annotator)
    assert await refusals(viewer, export_id, token) == beyond
    revised = await bench.lab.revise(annotator, draft, status="submitted")
    assert revised.status_code in (200, 201), revised.text
    assert await refusals(viewer, export_id, token) == beyond
    await drop_inputs(bench, export_id, "annotation")
    await hold("annotation", draft["id"], 2)
    assert await opens(viewer)
    await hold("annotation-log", str(uuid.uuid7()))
    assert await opens(bench.admin)
    assert await refusals(viewer, export_id, token) == beyond


# --- Worker destination, cancellation, reconciliation -----------------------------------------


async def test_worker_destination_and_purge_confirmation(bench: Bench) -> None:
    worker = await bench.register()
    root = await bench.root()
    export_id = await bench.new_draft(worker, destination="worker")
    items, _ = await bench.selection(worker, root)
    assert (await bench.add(export_id, items)).status_code == 200
    assert (await bench.start(export_id)).status_code == 200
    no_link = await bench.admin.put(
        f"{bench.url}/exports/{export_id}/link",
        json={
            "token": new_token(),
            "link": {"enc": b64(b"x"), "id": export_id, "epoch": bench.ring.epoch},
        },
    )
    assert (no_link.status_code, problem_type(no_link)) == (409, "export-destination")
    lease = await worker.claim_export()
    assert lease is not None
    refused = await slot(worker, lease, 1, 1, b"x")
    assert (refused.status_code, problem_type(refused)) == (409, "export-destination")

    archive = os.urandom(64)
    missing = await complete(worker, lease, [archive])
    assert (missing.status_code, problem_type(missing)) == (422, "location-required")
    location_id, location_key = str(uuid.uuid7()), os.urandom(32)
    epoch_key = bench.ring.epochs[bench.ring.epoch]
    sealed_key = seal_key(
        bytes(epoch_key.public_key),
        location_key,
        purpose="object-key",
        subject_id=location_id,
        epoch=bench.ring.epoch,
    )
    ciphertext = seal_bound_object(
        location_key,
        b'{"level":"info","message":"/mnt/exports/archive.zip"}',
        BoundContext.job_log(str(bench.ring.setup.id), export_id),
        object_id=location_id,
    )
    signature = sign_output(
        bytes(worker.keys.signing),
        root,
        Output(worker.id, "job-log", location_id, bench.ring.epoch, sealed_key, ciphertext),
    )
    location = {
        "id": location_id,
        "content": {
            "epoch": bench.ring.epoch,
            "sealedKey": b64(sealed_key),
            "ciphertext": b64(ciphertext),
            "signature": b64(signature),
        },
    }
    done = await complete(worker, lease, [archive], location=location)
    assert done.status_code == 200, done.text
    detail = await bench.detail(export_id)
    assert detail["location"] == location
    assert detail["parts"] == [{"number": 1, "size": 64, "sha256": sha(archive)}]

    purges = await worker.get("/exports/purges")
    assert purges.status_code == 200 and purges.json() == {"exports": []}
    early = await worker.post(f"/exports/{export_id}:purged")
    assert (early.status_code, problem_type(early)) == (409, "export-status")
    assert (await bench.admin.post(f"{bench.url}/exports/{export_id}:revoke")).status_code == 200
    purges = await worker.get("/exports/purges")
    valid("purges", purges.json())
    assert purges.json() == {"exports": [{"export": export_id, "reason": "revoked"}]}
    confirmed = await worker.post(f"/exports/{export_id}:purged")
    assert confirmed.status_code == 204, confirmed.text
    assert (await worker.get("/exports/purges")).json() == {"exports": []}
    assert (await row(bench, export_id)).purged_at is not None
    assert (await worker.post(f"/exports/{export_id}:purged")).status_code == 204
    events = [e["action"] for e in await bench.events() if e["objectId"] == export_id]
    assert events[-3:] == ["export.ready", "export.revoke", "export.purge"]


async def test_failed_and_cancelled_worker_exports_are_purged(bench: Bench) -> None:
    """Review finding G2-L4: a `worker`-destination export that failed or was cancelled under a
    lease may have left a partial plaintext archive on the worker's disk, so the worker's purges
    list it until the worker confirms the deletion. One cancelled before any lease is not."""
    worker = await bench.register()
    root = await bench.root()

    async def started() -> str:
        export_id = await bench.new_draft(worker, destination="worker")
        items, _ = await bench.selection(worker, root)
        assert (await bench.add(export_id, items)).status_code == 200
        assert (await bench.start(export_id)).status_code == 200
        return export_id

    async def cancel(export_id: str) -> None:
        response = await bench.admin.post(f"{bench.url}/exports/{export_id}:cancel")
        assert response.status_code == 200, response.text

    unclaimed = await started()
    await cancel(unclaimed)
    failed = await started()
    lease = await worker.claim_export()
    assert lease is not None and lease["export"] == failed
    assert (await worker.fail_export(lease, {"lease": lease["lease"]})).status_code == 200
    cancelled = await started()
    lease = await worker.claim_export()
    assert lease is not None and lease["export"] == cancelled
    await cancel(cancelled)

    purges = await worker.get("/exports/purges")
    valid("purges", purges.json())
    assert purges.json() == {
        "exports": [
            {"export": failed, "reason": "failed"},
            {"export": cancelled, "reason": "cancelled"},
        ]
    }
    for export_id in (failed, cancelled):
        confirmed = await worker.post(f"/exports/{export_id}:purged")
        assert confirmed.status_code == 204, confirmed.text
        assert (await row(bench, export_id)).purged_at is not None
    assert (await worker.get("/exports/purges")).json() == {"exports": []}


async def test_cancel_and_failure_delete_stored_parts(bench: Bench, storage: Storage) -> None:
    worker = await bench.register()
    export_id, _ = await bench.queued(worker)
    lease = await worker.claim_export()
    assert lease is not None
    await upload_part(worker, lease, 1, [os.urandom(300)])
    async with httpx2.AsyncClient() as http:
        granted = await slot(worker, lease, 2, 1, b"open")
        assert await put(http, granted.json(), b"open") == 200
    assert len(await keys_of(bench, storage, export_id)) == 1
    assert (await bench.admin.post(f"{bench.url}/exports/{export_id}:cancel")).status_code == 200
    beat = await worker.beat_export(lease)
    assert beat.json()["status"] == "cancelled"
    await run_jobs()
    assert await keys_of(bench, storage, export_id) == []
    assert await storage.list_multipart_uploads(prefix_of(bench, export_id)) == []
    assert (await row(bench, export_id)).purged_at is not None

    second, _ = await bench.queued(worker)
    lease = await worker.claim_export()
    assert lease is not None and lease["export"] == second
    await upload_part(worker, lease, 1, [os.urandom(300)])
    failed = await worker.fail_export(lease, {"lease": lease["lease"]})
    assert failed.status_code == 200
    await run_jobs()
    assert await keys_of(bench, storage, second) == []


async def test_reconciliation_and_the_asset_sweeps(
    bench: Bench,
    storage: Storage,
    settings: Settings,
) -> None:
    worker = await bench.register()
    export_id, token, _ = await ready(bench, worker, [[os.urandom(200)]])
    # Under a purged export of this database: garbage at once.
    purged_id, _ = await bench.queued(worker)
    async with bench.sessionmaker() as db:
        await db.execute(
            update(Export)
            .where(Export.id == uuid.UUID(purged_id))
            .values(status=ExportStatus.CANCELLED, purged_at=datetime.now(UTC))
        )
        await db.commit()
    leftover = f"{prefix_of(bench, purged_id)}{secrets.token_hex(16)}/part-0001.zip"
    # Under an export this database does not know (another database's, sharing the bucket):
    # kept until it is older than any export can live.
    elsewhere = f"exports/{uuid.uuid7()}/"
    foreign = f"{elsewhere}{uuid.uuid7()}/{secrets.token_hex(16)}/part-0001.zip"
    # Another database's export under the purged one's ID (export IDs are the client's): its
    # project's prefix says it is not this database's (review finding R1-L10).
    twin = f"{elsewhere}{purged_id}/{secrets.token_hex(16)}/part-0001.zip"
    # Outside exports/: never the export sweep's.
    outside = f"test/{uuid.uuid7()}/notes.txt"
    for key in (leftover, foreign, twin, outside):
        await asyncio.to_thread(
            storage.client.put_object, Bucket=storage.bucket, Key=key, Body=b"x"
        )
    open_upload = await storage.create_multipart_upload(f"{prefix_of(bench, purged_id)}a/p.zip")
    foreign_upload = await storage.create_multipart_upload(f"{elsewhere}{uuid.uuid7()}/a/p.zip")
    twin_upload = await storage.create_multipart_upload(f"{elsewhere}{purged_id}/a/p.zip")
    try:
        # The asset sweeps, run as if days had passed, leave exports/ alone.
        later = datetime.now(UTC) + timedelta(days=40)
        async with bench.sessionmaker() as db:
            await purge.abort_stale_uploads(db, storage, now=later)
            await purge.reconcile_prefixes(db, storage, now=later, grace=timedelta(0))
            await purge.purge_assets(db, storage, timedelta(0), now=later)
        assert {leftover, foreign} <= set(await storage.list_keys("exports/"))
        uploads = {u["UploadId"] for u in await storage.list_multipart_uploads("exports/")}
        assert {open_upload, foreign_upload} <= uploads

        counts = await run_sweep(bench.sessionmaker, storage, settings)
        assert counts["reconciled"] >= 2
        left = set(await storage.list_keys("exports/"))
        assert leftover not in left and {foreign, twin} <= left
        uploads = {u["UploadId"] for u in await storage.list_multipart_uploads("exports/")}
        assert open_upload not in uploads and {foreign_upload, twin_upload} <= uploads
        assert await storage.head(outside) is not None
        # The live export keeps its archive.
        assert len(await keys_of(bench, storage, export_id)) == 1
        async with bench.make_client(origin=None) as anyone:
            assert (await anyone.get(f"/x/{token}")).status_code == 303

        # Once older than any export can live, unknown keys go too (here only under the
        # planted prefix, so other databases' objects in the shared bucket are not judged by a
        # moved clock).
        aged = datetime.now(UTC) + export_sweep.orphan_age(settings) + timedelta(minutes=1)
        async with bench.sessionmaker() as db:
            removed = await export_sweep.reconcile(db, storage, settings, aged, prefix=elsewhere)
        assert removed == 4
        assert await storage.list_keys(elsewhere) == []
        assert await storage.list_multipart_uploads(elsewhere) == []
        with pytest.raises(ValueError):
            async with bench.sessionmaker() as db:
                await export_sweep.reconcile(db, storage, settings, prefix="test/")
    finally:
        await storage.delete(outside)
        await storage.delete_prefix(elsewhere)
        for upload in await storage.list_multipart_uploads(elsewhere):
            await storage.abort_multipart_upload(upload["Key"], upload["UploadId"])


async def test_unfinished_exports_fail_after_the_build_timeout(
    bench: Bench, storage: Storage, settings: Settings
) -> None:
    worker = await bench.register()
    export_id, _ = await bench.queued(worker)
    later = datetime.now(UTC) + timedelta(hours=settings.export_build_timeout_hours, minutes=1)
    counts = await run_sweep(bench.sessionmaker, storage, settings, now=later)
    assert counts["failed"] == 1
    stored = await row(bench, export_id)
    assert stored.status.value == "failed" and stored.purged_at is not None
