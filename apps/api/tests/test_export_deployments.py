"""The export worker's two deployments against the real API, storage and database.

- **Bundled:** the hosting server's worker (`ygg-export-worker bundled`) makes its keys in its
  state directory, announces them with the instance token and packages the exports of every
  registration of those keys; the exports record that the operator can see them.
- **Institution-run:** keys made outside the API (`ygg-processor keygen` in a directory of the
  "institution"), the worker run as its own process with the project's root and
  `--output-dir`: the host never holds its keys, and stores nothing of a `worker` export.
"""

# ruff: noqa: F811 - fixtures imported from other test modules are parameters here

import asyncio
import base64
import hashlib
import json
import os
import signal
import subprocess
import sys
import uuid
from collections.abc import AsyncIterator, Iterator
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx2
import pytest
from fastapi import FastAPI
from pydantic import SecretStr
from signing import b64
from sqlalchemy import select, text, update
from test_annotations import Lab, lab  # noqa: F401
from test_data import data  # noqa: F401
from test_export_links import run_sweep, served
from test_export_worker import (
    DESCRIPTOR_BYTES,
    Rig,
    check_zip,
    entity_items,
    patient_with,
    rig,  # noqa: F401
    sha,
)
from test_exports import valid

from ygg_api.audit import AuditEvent
from ygg_api.data import assets
from ygg_api.exports.models import BundledWorker as BundledRow
from ygg_api.exports.models import Export
from ygg_api.processors.models import Processor
from ygg_api.projects.models import Encryption, Project
from yggdrasil_processor.export import DESCRIPTOR, WorkerSettings
from yggdrasil_processor.export.bundled import BUNDLED_DESCRIPTOR, BundledWorker, StorageEndpoint
from yggdrasil_processor.keys import ProcessorKeys
from yggdrasil_processor.runner import Runner
from yggdrasil_processor.trust import TrustError

INSTANCE_TOKEN = "ygg-test-instance-token-" + "x" * 24
BUNDLED_BYTES = BUNDLED_DESCRIPTOR.read_bytes()
MIB = 2**20


@pytest.fixture
def instance_token(app: FastAPI) -> Iterator[str]:
    """`YGG_EXPORT_WORKER_TOKEN` set on the app."""
    original = app.state.settings
    app.state.settings = original.model_copy(
        update={"export_worker_token": SecretStr(INSTANCE_TOKEN)}
    )
    yield INSTANCE_TOKEN
    app.state.settings = original


@pytest.fixture
async def clean_announcement(rig: Rig) -> AsyncIterator[None]:
    yield
    async with rig.sessionmaker() as db:
        await db.execute(text("DELETE FROM bundled_export_worker"))
        await db.commit()


async def bundled_worker(
    rig: Rig, state: Path, token: str = INSTANCE_TOKEN, descriptor: bytes | None = None
) -> BundledWorker:
    await asyncio.to_thread(state.mkdir, exist_ok=True)
    api = await rig.stack.enter_async_context(rig.make_client(origin=None))
    storage = await rig.stack.enter_async_context(httpx2.AsyncClient(timeout=120))
    return BundledWorker(
        token=token,
        state_dir=state,
        api=api,
        storage=storage,
        wait=0,
        descriptor=descriptor,
        settings=WorkerSettings(chunk_bytes=5 * MIB),
    )


async def register(
    rig: Rig, keys: ProcessorKeys, descriptor: bytes, *, expect: int = 201
) -> dict[str, Any]:
    """The admin registers a worker of these keys and descriptor; returns its ID and token."""
    worker_id = str(uuid.uuid7())
    body = {
        "descriptor": json.loads(descriptor),
        "descriptorBytes": b64(descriptor),
        "publicKeys": keys.public_keys(),
        "signed": rig.lab.data.ring.sign(
            "processor",
            advance=expect == 201,
            processorId=worker_id,
            entryId="export",
            descriptorSha256=hashlib.sha256(descriptor).digest(),
            x25519=keys.x25519,
            ed25519=keys.ed25519,
            access="per-job",
        ),
    }
    valid("registration-request", body)
    response = await rig.admin.post(f"{rig.url}/export-workers", json=body)
    assert response.status_code == expect, response.text
    found: dict[str, Any] = response.json()
    return {"id": worker_id, **found}


async def actions(rig: Rig, export_id: str) -> list[str]:
    async with rig.sessionmaker() as db:
        rows = await db.scalars(
            select(AuditEvent.action)
            .where(AuditEvent.object_id == uuid.UUID(export_id))
            .order_by(AuditEvent.seq)
        )
        return list(rows)


# --- Bundled -----------------------------------------------------------------------------------


async def test_the_bundled_worker(
    rig: Rig, instance_token: str, clean_announcement: None, tmp_path: Path
) -> None:
    """Announce, register its keys (`bundled`), export to the host: the row and the audit chain
    say the operator could see it, the link downloads a valid zip, and the archive counts against
    the project's storage quota."""
    async with rig.make_client(origin=None) as anyone:
        wrong = await anyone.put(
            "/v1/export-worker/announcement",
            headers={"Authorization": "Bearer nope"},
            json={},
        )
        assert wrong.status_code == 401, wrong.text
    none_yet = await rig.admin.get("/v1/export-worker")
    assert none_yet.status_code == 200 and none_yet.json() == {"bundled": None}

    worker = await bundled_worker(rig, tmp_path / "state")
    assert worker.new_keys
    announced = await worker.announce()
    valid("announcement-response", announced)
    valid(
        "announcement-request",
        {
            "publicKeys": worker.keys.public_keys(),
            "descriptorBytes": b64(BUNDLED_BYTES),
            "version": "0.1.0",
        },
    )
    assert announced == {"changed": True, "registrations": 0}
    shown = (await rig.admin.get("/v1/export-worker")).json()["bundled"]
    assert shown["publicKeys"] == worker.keys.public_keys()
    assert base64.b64decode(shown["descriptorBytes"]) == BUNDLED_BYTES
    assert shown["descriptor"]["destinations"] == ["host"]
    # Announced but never seen asking for work: not live yet.
    assert (shown["seen"], shown["live"]) == (None, False)

    # The full descriptor (with `worker`) is not what it announced.
    await register(rig, worker.keys, DESCRIPTOR_BYTES, expect=422)
    registered = await register(rig, worker.keys, BUNDLED_BYTES)
    assert registered["processor"]["id"] == registered["id"]
    listed = {w["id"]: w for w in (await rig.admin.get(f"{rig.url}/export-workers")).json()}
    assert listed[registered["id"]]["deployment"] == "bundled"
    assert listed[registered["id"]]["stale"] is False
    assert listed[rig.worker_id]["deployment"] == "external"
    assert (await worker.announce()) == {"changed": False, "registrations": 1}

    item = await patient_with(rig, "B-1", assets=2)
    external = rig.worker_id
    rig.worker_id = registered["id"]
    rig.keys = worker.keys
    root = await rig.root()
    with pytest.raises(AssertionError, match="unsupported-destination"):
        await rig.start(
            entity_items(rig, root, item), {"formats": ["ygg-native"]}, destination="worker"
        )
    export_id = await rig.start(entity_items(rig, root, item), {"formats": ["ygg-native"]})
    detail = await rig.detail(export_id)
    assert detail["operatorVisible"] is True

    claims: list[dict[str, Any]] = []
    claim = worker.api.claim

    async def recorded(wait: int) -> dict[str, Any] | None:
        found = await claim(wait)
        if found is not None:
            claims.append(found)
        return found

    worker.api.claim = recorded  # type: ignore[method-assign]
    await worker.run(max_exports=1)
    assert worker.exports_done == 1
    (claimed,) = claims
    valid("bundled-claim", claimed)
    assert (claimed["processor"], claimed["project"]) == (registered["id"], rig.project)
    assert claimed["root"] == root.hex()
    detail = await rig.detail(export_id)
    assert detail["status"] == "ready", detail
    # Its claims and heartbeats stamp it as seen: the liveness hint.
    seen = (await rig.admin.get("/v1/export-worker")).json()["bundled"]
    assert seen["seen"] is not None and seen["live"] is True
    archive = await rig.download(export_id)
    assert set(item.assets.values()) <= set(archive.files.values())
    assert "manifest.json" in archive.files and "dataset-card.md" in archive.files
    events = await actions(rig, export_id)
    assert events[:2] == ["export.create", "export.operator-visible"]
    assert {"export.grant", "export.claim", "export.ready"} <= set(events)

    async with rig.sessionmaker() as db:
        project = await db.get_one(Project, uuid.UUID(rig.project))
        complete = await assets.storage_used(db, project, complete_only=True)
        sizes = await db.scalar(
            text(
                "SELECT coalesce(sum(size), 0) FROM assets "
                "WHERE project_id = :p AND deleted_at IS NULL"
            ),
            {"p": project.id},
        )
    assert complete == (sizes or 0) + detail["size"] and detail["size"] > 0

    # The instance token reaches the bundled registration's routes, not an institution's.
    async with rig.make_client(origin=None) as http:
        bearer = {"Authorization": f"Bearer {INSTANCE_TOKEN}"}
        own = await http.get(f"/v1/processors/{registered['id']}/context", headers=bearer)
        assert own.status_code == 200, own.text
        other = await http.get(f"/v1/processors/{external}/context", headers=bearer)
        assert other.status_code == 403, other.text
        unknown = await http.get(f"/v1/processors/{uuid.uuid7()}/context", headers=bearer)
        assert unknown.status_code == 401, unknown.text


async def test_lost_keys_make_registrations_stale(
    rig: Rig, instance_token: str, clean_announcement: None, tmp_path: Path
) -> None:
    """A worker that lost its volume announces new keys: its registrations stop working, the API
    says so, and a queued export of theirs is cancelled."""
    first = await bundled_worker(rig, tmp_path / "first")
    await first.announce()
    registered = await register(rig, first.keys, BUNDLED_BYTES)
    item = await patient_with(rig, "S-1", assets=1)
    rig.worker_id, rig.keys = registered["id"], first.keys
    root = await rig.root()
    queued = await rig.start(entity_items(rig, root, item), {"formats": ["ygg-native"]})

    second = await bundled_worker(rig, tmp_path / "second")
    assert second.keys.public_keys() != first.keys.public_keys()
    assert await second.announce() == {"changed": True, "registrations": 0}
    worker = (await rig.admin.get(f"{rig.url}/export-workers/{registered['id']}")).json()
    assert worker["stale"] is True and worker["deployment"] == "bundled"
    assert (await rig.detail(queued))["status"] == "cancelled"
    assert "export.cancel" in await actions(rig, queued)
    async with rig.sessionmaker() as db:
        keys_events = await db.scalars(
            select(AuditEvent.action).where(
                AuditEvent.project_id.is_(None), AuditEvent.action == "export-worker.keys"
            )
        )
        assert len(list(keys_events)) >= 2

    with pytest.raises(AssertionError, match="export-worker-stale"):
        await rig.start(entity_items(rig, root, item), {"formats": ["ygg-native"]})
    async with rig.make_client(origin=None) as http:
        context = await http.get(
            f"/v1/processors/{registered['id']}/context",
            headers={"Authorization": f"Bearer {INSTANCE_TOKEN}"},
        )
        assert context.status_code == 409, context.text
        assert context.json()["type"] == "urn:ygg:problem:export-worker-stale"

    # Registered again with the new keys, it exports.
    again = await register(rig, second.keys, BUNDLED_BYTES)
    rig.worker_id, rig.keys = again["id"], second.keys
    export_id = await rig.start(entity_items(rig, root, item), {"formats": ["ygg-native"]})
    await second.run(max_exports=1)
    assert (await rig.detail(export_id))["status"] == "ready"


async def test_an_upgraded_worker_makes_registrations_stale(
    rig: Rig, instance_token: str, clean_announcement: None, tmp_path: Path
) -> None:
    """A new version of the bundled worker (other formats) announces other descriptor
    bytes with the same keys: registrations of the old bytes are stale (its trust check would
    refuse their records), their queued exports are cancelled, and registering again works."""
    old = json.loads(BUNDLED_BYTES)
    old.update(version="0.1.0", formats=["ygg-native"])
    old_bytes = json.dumps(old, indent=2).encode() + b"\n"
    before = await bundled_worker(rig, tmp_path / "state", descriptor=old_bytes)
    await before.announce()
    registered = await register(rig, before.keys, old_bytes)
    item = await patient_with(rig, "S-1", assets=1)
    rig.worker_id, rig.keys = registered["id"], before.keys
    root = await rig.root()
    queued = await rig.start(entity_items(rig, root, item), {"formats": ["ygg-native"]})

    after = await bundled_worker(rig, tmp_path / "state")  # same volume, same keys
    assert after.keys.public_keys() == before.keys.public_keys()
    assert await after.announce() == {"changed": False, "registrations": 0}
    worker = (await rig.admin.get(f"{rig.url}/export-workers/{registered['id']}")).json()
    assert worker["stale"] is True
    assert (await rig.detail(queued))["status"] == "cancelled"
    with pytest.raises(AssertionError, match="export-worker-stale"):
        await rig.start(entity_items(rig, root, item), {"formats": ["ygg-native"]})

    again = await register(rig, after.keys, BUNDLED_BYTES)
    rig.worker_id = again["id"]
    export_id = await rig.start(
        entity_items(rig, root, item), {"formats": ["ygg-native", "tables-csv"]}
    )
    await after.run(max_exports=1)
    assert (await rig.detail(export_id))["status"] == "ready"


async def open_project(rig: Rig) -> None:
    """Makes the rig's project open in the server's eyes; its log stays an end-to-end one."""
    async with rig.sessionmaker() as db:
        await db.execute(
            update(Project)
            .where(Project.id == uuid.UUID(rig.project))
            .values(open=True, encryption=Encryption.SERVER)
        )
        await db.commit()


@pytest.mark.parametrize("is_open", [False, True])
async def test_the_limit_of_workers_spares_an_open_projects_own(
    rig: Rig, instance_token: str, clean_announcement: None, tmp_path: Path, is_open: bool
) -> None:
    """An open project's admins do not see its export worker, so its registration, which their
    browser makes by itself, never fails on the project's limit; elsewhere the limit holds."""
    if is_open:
        await open_project(rig)
    async with rig.sessionmaker() as db:
        # The rig's own worker, an institution's, takes the only place.
        await db.execute(
            update(Project).where(Project.id == uuid.UUID(rig.project)).values(quota_processors=1)
        )
        await db.commit()
    worker = await bundled_worker(rig, tmp_path / "state")
    await worker.announce()
    await register(rig, worker.keys, BUNDLED_BYTES, expect=201 if is_open else 409)


async def test_an_upgraded_worker_goes_on_in_an_open_project(
    rig: Rig,
    instance_token: str,
    clean_announcement: None,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """In an open project a release that waits while the worker is upgraded is packaged, under
    the descriptor its registration signed, and new ones need no new registration."""
    await open_project(rig)
    old = json.loads(BUNDLED_BYTES)
    old.update(version="0.1.0", formats=["ygg-native"])
    old_bytes = json.dumps(old, indent=2).encode() + b"\n"
    before = await bundled_worker(rig, tmp_path / "state", descriptor=old_bytes)
    await before.announce()
    registered = await register(rig, before.keys, old_bytes)
    item = await patient_with(rig, "S-1", assets=1)
    rig.worker_id, rig.keys = registered["id"], before.keys
    root = await rig.root()
    queued = await rig.start(entity_items(rig, root, item), {"formats": ["ygg-native"]})

    after = await bundled_worker(rig, tmp_path / "state")
    assert await after.announce() == {"changed": False, "registrations": 1}
    worker = (await rig.admin.get(f"{rig.url}/export-workers/{registered['id']}")).json()
    assert worker["stale"] is False
    assert (await rig.detail(queued))["status"] == "queued"
    claim = await after.api.claim(0)
    assert claim is not None
    valid("bundled-claim", claim)
    assert base64.b64decode(claim["descriptorBytes"]) == old_bytes

    # The worker takes the server's word on that only where its own replay finds the project
    # open; this project's log is an end-to-end encrypted one, so it refuses.
    await after.handle(claim)
    assert (await rig.detail(queued))["status"] == "failed"
    real = Runner.refresh

    async def opened(self: Runner) -> Any:
        context = await real(self)
        state = replace(self.context.state, escrow=bytes(32))
        self._context = replace(self.context, state=state)
        return context

    monkeypatch.setattr(Runner, "refresh", opened)
    waiting = await rig.start(entity_items(rig, root, item), {"formats": ["ygg-native"]})
    await after.run(max_exports=1)
    assert (await rig.detail(waiting))["status"] == "ready"


async def test_storage_endpoint_keeps_the_signed_host(rig: Rig) -> None:
    """A presigned GET sent to another address of the storage service, with the Host it was
    signed for, still verifies: the bundled worker sends them so inside Compose."""
    key = f"exports/{rig.project}/endpoint-check"
    await asyncio.to_thread(
        rig.storage.client.put_object, Bucket=rig.storage.bucket, Key=key, Body=b"hello"
    )
    try:
        url = httpx2.URL(rig.storage.presign_get(key))
        assert url.host == "127.0.0.1", url
        other = f"{url.scheme}://localhost:{url.port}"
        async with httpx2.AsyncClient() as plain:
            moved = await plain.get(url.copy_with(host="localhost"))
            assert moved.status_code == 403, "the signature covers the Host"
        async with httpx2.AsyncClient(transport=StorageEndpoint(other)) as http:
            response = await http.get(url)
        assert response.status_code == 200, response.text
        assert response.content == b"hello"
        assert response.request.url.host == "localhost"
        assert response.request.headers["host"] == url.netloc.decode()
    finally:
        await rig.storage.delete(key)


# --- Institution-run ---------------------------------------------------------------------------


def run_cli(*args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603
        [sys.executable, "-m", *args],
        capture_output=True,
        text=True,
        check=False,
        env={**os.environ, **(env or {})},
        timeout=120,
    )


def key_forms(keys: ProcessorKeys) -> list[tuple[str, bytes]]:
    """Every encoding of the worker's private keys a leak could take."""
    found = []
    for name, raw in (("x25519", keys.x25519_private), ("ed25519", keys.ed25519_seed)):
        found += [
            (f"{name} raw", raw),
            (f"{name} base64", base64.b64encode(raw)),
            (f"{name} hex", raw.hex().encode()),
        ]
    return found


async def database_holds(rig: Rig, needles: list[tuple[str, bytes]]) -> list[str]:
    """Every column of every table of the database, searched for each needle."""
    hits = []
    async with rig.sessionmaker() as db:
        columns = (
            await db.execute(
                text(
                    "SELECT table_name, column_name, data_type FROM information_schema.columns "
                    "WHERE table_schema = 'public' AND data_type IN "
                    "('bytea', 'text', 'character varying', 'jsonb', 'json', 'ARRAY')"
                )
            )
        ).all()
        for table, column, kind in columns:
            for name, needle in needles:
                if kind == "bytea":
                    clause = f'position(:needle in "{column}") > 0'
                    value: Any = needle
                else:
                    clause = f'"{column}"::text LIKE :needle'
                    value = f"%{needle.decode('latin-1')}%"
                    if needle and not needle.isascii():
                        continue
                found = await db.scalar(
                    text(f'SELECT count(*) FROM "{table}" WHERE {clause}'),  # noqa: S608
                    {"needle": value},
                )
                if found:
                    hits.append(f"{table}.{column}: {name}")
    return hits


def files_hold(directory: Path, needles: list[tuple[str, bytes]]) -> list[str]:
    hits = []
    for path in directory.rglob("*"):
        if path.is_file():
            content = path.read_bytes()
            hits += [f"{path}: {name}" for name, needle in needles if needle in content]
    return hits


async def worker_process(origin: str, *args: str, token: str) -> asyncio.subprocess.Process:
    return await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "yggdrasil_processor.export.cli",
        *args,
        "--url",
        origin,
        env={**os.environ, "YGG_EXPORT_WORKER_TOKEN": token},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )


async def test_an_institution_run_worker(
    rig: Rig,
    app: FastAPI,
    instance_token: str,
    clean_announcement: None,
    tmp_path: Path,
) -> None:
    """Keys made at the institution, the worker its own process with the project's root and
    `--output-dir`: the archive is the institution's, the host holds neither it nor the keys;
    after the expiry the worker deletes its copy and the export shows `purged`."""
    institution = tmp_path / "institution"
    institution.mkdir()
    keys_file = institution / "processor-keys.json"
    made = run_cli("yggdrasil_processor.cli", "keygen", "--keys", str(keys_file))
    assert made.returncode == 0, made.stderr
    printed = run_cli("yggdrasil_processor.cli", "public-keys", "--keys", str(keys_file))
    assert printed.returncode == 0, printed.stderr
    public = json.loads(printed.stdout)
    keys = ProcessorKeys.load(keys_file)
    assert public == keys.public_keys()

    # A bundled worker runs on the same server, with keys of its own.
    bundled_state = tmp_path / "bundled"
    bundled = await bundled_worker(rig, bundled_state)
    await bundled.announce()

    # The descriptor the SDK ships: the `worker` destination only (review finding R1-H1).
    registered = await register(rig, keys, DESCRIPTOR.read_bytes())
    rig.worker_id, rig.token, rig.keys = registered["id"], registered["token"], keys
    item = await patient_with(rig, "I-1", assets=2)
    root = await rig.root()
    export_id = await rig.start(
        entity_items(rig, root, item), {"formats": ["ygg-native"]}, destination="worker"
    )
    output = institution / "archives"
    output.mkdir()
    async with served(app) as origin:
        common = [
            "--processor",
            rig.worker_id,
            "--keys",
            str(keys_file),
            "--root",
            root.hex(),
            "--output-dir",
            str(output),
        ]
        checked = await worker_process(origin, "check", *common, token=rig.token)
        out, err = await checked.communicate()
        assert checked.returncode == 0, err.decode()
        assert json.loads(out)["destinations"] == ["worker"]
        once = await worker_process(
            origin, "run", *common, "--once", "--wait", "5", token=rig.token
        )
        _, err = await once.communicate()
        assert once.returncode == 0, err.decode()

        detail = await rig.detail(export_id)
        assert detail["status"] == "ready", (detail, err.decode())
        assert detail["operatorVisible"] is False
        stored = output / export_id / "part-0001.zip"
        data = stored.read_bytes()
        assert detail["parts"] == [{"number": 1, "size": len(data), "sha256": sha(data)}]
        files = check_zip(data, rig.tmp)
        assert {f"data/{item.patient}/patient.json", "manifest.json"} <= set(files)
        assert await rig.storage.list_keys(f"exports/{rig.project}/") == []
        events = await actions(rig, export_id)
        assert "export.operator-visible" not in events and "export.ready" in events
        async with rig.sessionmaker() as db:
            row = await db.get_one(Processor, uuid.UUID(rig.worker_id))
            assert row.deployment.value == "external"
            announced = await db.get_one(BundledRow, 1)
            assert announced.x25519_public != keys.x25519

        # The host never held the keys: not in the database, the API's settings or the
        # bundled worker's volume.
        needles = key_forms(keys)
        assert await database_holds(rig, needles) == []
        public_control = [("x25519 public", keys.x25519)]
        assert await database_holds(rig, public_control), "the search finds the public key"
        settings_dump = json.dumps(
            {
                name: (value.get_secret_value() if hasattr(value, "get_secret_value") else value)
                for name, value in app.state.settings
            },
            default=str,
        ).encode()
        assert [name for name, needle in needles if needle in settings_dump] == []
        assert files_hold(bundled_state, needles) == []
        assert files_hold(institution, needles), "the search finds the keys where they are"

        # Expiry: the sweep expires it, the running worker deletes its copy and confirms.
        await run_sweep(
            rig.sessionmaker,
            rig.storage,
            app.state.settings,
            now=datetime.now(UTC) + timedelta(days=detail["days"], minutes=1),
        )
        assert (await rig.detail(export_id))["status"] == "expired"
        running = await worker_process(origin, "run", *common, "--wait", "1", token=rig.token)
        try:
            for _ in range(200):
                if (await rig.detail(export_id))["purged"] is not None:
                    break
                await asyncio.sleep(0.1)
        finally:
            running.send_signal(signal.SIGTERM)
            await running.communicate()
        assert (await rig.detail(export_id))["purged"] is not None
        assert not (output / export_id).exists()
        assert "export.purge" in await actions(rig, export_id)


class Forging(httpx2.AsyncBaseTransport):
    """Serves the worker a forged log: another genesis record at seq 1."""

    def __init__(self, inner: httpx2.AsyncBaseTransport) -> None:
        self.inner = inner

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        response = await self.inner.handle_async_request(request)
        if not request.url.path.endswith("/log"):
            return response
        await response.aread()
        page = json.loads(response.content)
        for entry in page.get("entries", []):
            if entry["seq"] == 1:
                record = bytearray(base64.b64decode(entry["signed"]["record"]))
                record[-1] ^= 0x01
                entry["signed"]["record"] = base64.b64encode(bytes(record)).decode()
        return httpx2.Response(200, json=page)


async def test_a_forged_log_is_refused(rig: Rig, app: FastAPI) -> None:
    """The institution's worker, anchored at the project's root, refuses a log whose history is
    another (the root anchor): it decrypts nothing."""
    from yggdrasil_processor.export import ExportWorker

    item = await patient_with(rig, "F-1", assets=1)
    root = await rig.root()
    export_id = await rig.start(entity_items(rig, root, item), {"formats": ["ygg-native"]})
    transport = Forging(httpx2.ASGITransport(app=app, raise_app_exceptions=False))
    async with httpx2.AsyncClient(transport=transport, base_url="https://test") as http:
        worker = ExportWorker(
            processor_id=rig.worker_id,
            token=rig.token,
            keys=rig.keys,
            descriptor=DESCRIPTOR_BYTES,
            state_path=rig.tmp / "forged-trust.json",
            api=http,
            root=root,
            wait=0,
        )
        with pytest.raises(TrustError, match="root"):
            await worker.run(max_exports=1)
    assert (await rig.detail(export_id))["status"] == "queued"
    async with rig.sessionmaker() as db:
        export = await db.get_one(Export, uuid.UUID(export_id))
        assert export.lease_id is None
