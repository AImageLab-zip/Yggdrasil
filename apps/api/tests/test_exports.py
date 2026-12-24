"""Exports, part I: admin-only permission, export workers, drafts, inputs and leases.

Every request a test sends to the export worker API and every response it gets back is validated
against `specs/export/api/` (the contract tests); the worker reuses the processor API's
`claim-request`, `context` and `registration-response`. The worker's side is played with the
SDK's `yggdrasil_processor.crypto`: it opens its grants with the bound purpose under the
project's root, as the export worker does.
"""

import asyncio
import base64
import hashlib
import json
import os
import uuid
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2
import pytest
from alembic import command
from conftest import ClientFactory, NewProject, SignIn
from signing import Identity, b64, export_statement
from sqlalchemy import text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import Lab, lab  # noqa: F401
from test_data import data, meta  # noqa: F401
from test_manifests import publication
from test_members import Keyring, Member, replay
from test_processors import THRESHOLD, Proc, processors_manifest, superadmin_of
from test_processors import valid as valid_processor
from test_projects import problem_type

from ygg_api import contracts, migrations
from ygg_api.exports.expiry import delete_stale_drafts, expire_leases
from ygg_api.exports.models import Export
from ygg_api.projects.models import Project, ProjectStatus
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import (
    BoundContext,
    Output,
    open_bound_object,
    open_key,
    record_hash,
    seal_bound_object,
    seal_key,
    sign_output,
)

FIXTURES = contracts.SPECS_DIR / "fixtures/export/worker-descriptor-v1/valid"
DESCRIPTOR: dict[str, Any] = json.loads(
    (FIXTURES / "export-worker.json").read_text(encoding="utf-8")
)
HOST_ONLY: dict[str, Any] = {**DESCRIPTOR, "id": "org.example.host-only", "destinations": ["host"]}


def valid(payload: str, body: Any) -> None:
    """``body`` validates against the export worker API payload schema."""
    check = contracts.validator(f"urn:ygg:schema:export:api:{payload}:1")
    errors = [f"{list(e.absolute_path)}: {e.message}" for e in check.iter_errors(body)]
    assert errors == [], errors


@dataclass
class Worker(Proc):
    """An export worker's side: a processor's, on the export routes."""

    async def claim_export(self, wait: int = 0) -> dict[str, Any] | None:
        body = {"wait": wait}
        valid_processor("claim-request", body)
        response = await self.post("/exports:claim", body)
        if response.status_code == 204:
            return None
        assert response.status_code == 200, response.text
        lease: dict[str, Any] = response.json()
        valid("lease", lease)
        return lease

    async def page(self, lease: dict[str, Any], **params: Any) -> httpx2.Response:
        response = await self.get(
            f"/exports/{lease['export']}/inputs", lease=lease["lease"], **params
        )
        if response.status_code == 200:
            valid("inputs-page", response.json())
        return response

    async def beat_export(self, lease: dict[str, Any], **body: Any) -> httpx2.Response:
        request = {"lease": lease["lease"], **body}
        valid("heartbeat-request", request)
        response = await self.post(f"/exports/{lease['export']}:heartbeat", request)
        if response.status_code == 200:
            valid("heartbeat-response", response.json())
        return response

    async def fail_export(self, lease: dict[str, Any], body: dict[str, Any]) -> httpx2.Response:
        valid("fail-request", body)
        response = await self.post(f"/exports/{lease['export']}:fail", body)
        if response.status_code == 200:
            valid("export", response.json())
        return response


@dataclass
class Bench:
    lab: Lab
    make_client: ClientFactory
    sessionmaker: async_sessionmaker[AsyncSession]
    stack: AsyncExitStack

    @property
    def ring(self) -> Keyring:
        return self.lab.data.ring

    @property
    def url(self) -> str:
        return self.lab.url

    @property
    def admin(self) -> httpx2.AsyncClient:
        return self.lab.admin

    async def root(self) -> bytes:
        entries = (await self.admin.get(f"{self.url}/log")).json()
        return record_hash(base64.b64decode(entries[0]["record"]))

    def registration(
        self,
        descriptor: dict[str, Any] = DESCRIPTOR,
        *,
        keys: Identity | None = None,
        entry: str = "export",
        access: str = "per-job",
        advance: bool = True,
    ) -> tuple[dict[str, Any], Identity, uuid.UUID]:
        keys = keys or Identity()
        worker_id = uuid.uuid7()
        raw = json.dumps(descriptor).encode()
        body = {
            "descriptor": descriptor,
            "descriptorBytes": b64(raw),
            "publicKeys": {"x25519": b64(keys.x25519), "ed25519": b64(keys.ed25519)},
            "signed": self.ring.sign(
                "processor",
                advance=advance,
                processorId=str(worker_id),
                entryId=entry,
                descriptorSha256=hashlib.sha256(raw).digest(),
                x25519=keys.x25519,
                ed25519=keys.ed25519,
                access=access,
            ),
        }
        return body, keys, worker_id

    async def register(self, descriptor: dict[str, Any] = DESCRIPTOR) -> Worker:
        body, keys, worker_id = self.registration(descriptor)
        valid("registration-request", body)
        response = await self.admin.post(f"{self.url}/export-workers", json=body)
        assert response.status_code == 201, response.text
        registered = response.json()
        valid_processor("registration-response", registered)
        assert registered["processor"]["id"] == str(worker_id)
        http = await self.stack.enter_async_context(self.make_client(origin=None))
        return Worker(str(worker_id), registered["token"], keys, http)

    async def refused(self, body: dict[str, Any], path: str = "/export-workers") -> httpx2.Response:
        response = await self.admin.post(f"{self.url}{path}", json=body)
        assert response.status_code >= 400, response.text
        await self.ring.resync()
        return response

    def parameters(self, worker: Proc, root: bytes, epoch: int | None = None) -> dict[str, Any]:
        epoch = epoch or self.ring.epoch
        parameters_id, key = str(uuid.uuid7()), os.urandom(32)
        context = BoundContext.project_text("export-parameters", str(self.ring.setup.id))
        return {
            "id": parameters_id,
            "epoch": epoch,
            "key": b64(
                seal_key(
                    worker.keys.x25519,
                    key,
                    purpose="bound-object-key-grant",
                    subject_id=parameters_id,
                    epoch=epoch,
                    root=root,
                )
            ),
            "ciphertext": b64(
                seal_bound_object(
                    key, b'{"formats":["ygg-native"]}', context, object_id=parameters_id
                )
            ),
        }

    async def draft(
        self,
        worker: Proc,
        *,
        destination: str = "host",
        days: int | None = None,
        http: httpx2.AsyncClient | None = None,
    ) -> httpx2.Response:
        root = await self.root()
        body: dict[str, Any] = {
            "id": str(uuid.uuid7()),
            "worker": worker.id,
            "destination": destination,
            "parameters": self.parameters(worker, root),
        }
        if days is not None:
            body["days"] = days
        return await (http or self.admin).post(f"{self.url}/exports", json=self.signed(body, root))

    def signed(self, body: dict[str, Any], root: bytes) -> dict[str, Any]:
        """``body`` with the admin's export statement (YGG1 1.3 §6.3)."""
        setup = self.ring.setup
        statement = export_statement(setup.identity, setup.admin_id, root, body)
        return {"purpose": "sharing", "dataCheck": 1, **body, "statement": statement}

    async def new_draft(self, worker: Proc, **kwargs: Any) -> str:
        response = await self.draft(worker, **kwargs)
        assert response.status_code == 201, response.text
        return str(response.json()["id"])

    def grant(
        self,
        worker: Proc,
        kind: str,
        object_id: str,
        root: bytes,
        *,
        epoch: int = 1,
        revision: int | None = None,
        key: bytes | None = None,
    ) -> dict[str, Any]:
        item: dict[str, Any] = {
            "kind": kind,
            "id": object_id,
            "epoch": epoch,
            "grant": b64(
                seal_key(
                    worker.keys.x25519,
                    key or os.urandom(32),
                    purpose="bound-object-key-grant",
                    subject_id=object_id,
                    epoch=epoch,
                    root=root,
                )
            ),
        }
        if revision is not None:
            item["revision"] = revision
        return item

    async def add(
        self, export_id: str, items: list[dict[str, Any]], http: httpx2.AsyncClient | None = None
    ) -> httpx2.Response:
        return await (http or self.admin).post(
            f"{self.url}/exports/{export_id}/inputs", json={"inputs": items}
        )

    async def start(self, export_id: str) -> httpx2.Response:
        return await self.admin.post(f"{self.url}/exports/{export_id}:start")

    async def detail(self, export_id: str, **params: Any) -> dict[str, Any]:
        response = await self.admin.get(f"{self.url}/exports/{export_id}", params=params)
        assert response.status_code == 200, response.text
        found: dict[str, Any] = response.json()
        return found

    async def selection(self, worker: Proc, root: bytes) -> tuple[list[dict[str, Any]], int]:
        """A patient, its study and series, two source assets and a labelmap annotation with
        its derived mask: the inputs and the ciphertext bytes of the assets."""
        tree = await self.lab.tree()
        sources = [await self.lab.asset(tree.series[0]) for _ in range(2)]
        mask = await self.lab.asset(tree.series[0], role="derived")
        labelmap = await self.lab.annotate(
            self.admin, "mask", "series", tree.series[0], assets=[mask]
        )
        items = [
            self.grant(worker, "patient", tree.patient, root),
            self.grant(worker, "study", tree.studies[0], root),
            self.grant(worker, "series", tree.series[0], root),
            *(self.grant(worker, "asset", asset, root) for asset in [*sources, mask]),
            self.grant(worker, "annotation", labelmap["id"], root, revision=1),
        ]
        sizes = 0
        for asset in [*sources, mask]:
            sizes += (await self.admin.get(f"{self.url}/assets/{asset}")).json()["size"]
        return items, sizes

    async def queued(self, worker: Proc) -> tuple[str, list[dict[str, Any]]]:
        root = await self.root()
        export_id = await self.new_draft(worker)
        items, _ = await self.selection(worker, root)
        assert (await self.add(export_id, items)).status_code == 200
        started = await self.start(export_id)
        assert started.status_code == 200, started.text
        return export_id, items

    async def expire(self, export_id: str) -> None:
        async with self.sessionmaker() as db:
            await db.execute(
                update(Export)
                .where(Export.id == uuid.UUID(export_id))
                .values(lease_expires_at=datetime.now(UTC) - timedelta(seconds=1))
            )
            await db.commit()

    async def run_expiry(self) -> tuple[int, int]:
        async with self.sessionmaker() as db:
            counts = await expire_leases(db)
            await db.commit()
        return counts

    async def events(self) -> list[dict[str, Any]]:
        events: list[dict[str, Any]] = (
            await self.admin.get(f"{self.url}/audit", params={"limit": 1000})
        ).json()
        return events


@pytest.fixture
async def bench(
    lab: Lab,  # noqa: F811
    make_client: ClientFactory,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> AsyncIterator[Bench]:
    async with AsyncExitStack() as stack:
        yield Bench(lab, make_client, sessionmaker, stack)


# --- Who may export ---------------------------------------------------------------------------


async def test_exports_are_for_admins_only(
    bench: Bench, sign_in: SignIn, new_project: NewProject
) -> None:
    worker = await bench.register()
    export_id = await bench.new_draft(worker)
    viewer = await bench.ring.join(sign_in, role="viewer")
    stranger, _ = await sign_in(f"stranger-{uuid.uuid4().hex[:8]}@example.org")
    members: list[Member] = [bench.lab.annotator, bench.lab.scoped, bench.lab.third, viewer]
    calls: list[tuple[str, str, Any]] = [
        ("get", "/exports", None),
        ("get", f"/exports/{export_id}", None),
        ("post", "/exports", {"worker": worker.id, "destination": "host", "parameters": {}}),
        ("post", f"/exports/{export_id}/inputs", {"inputs": []}),
        ("post", f"/exports/{export_id}:start", None),
        ("post", f"/exports/{export_id}:cancel", None),
        ("get", "/export-workers", None),
        ("get", f"/export-workers/{worker.id}", None),
        ("post", "/export-workers", {}),
        ("post", f"/export-workers/{worker.id}/token", None),
        ("delete", f"/export-workers/{worker.id}/token", None),
    ]
    for method, path, body in calls:
        for member in members:
            kwargs: dict[str, Any] = {"json": body} if body is not None else {}
            response = await member.http.request(method.upper(), f"{bench.url}{path}", **kwargs)
            assert (response.status_code, problem_type(response)) == (403, "forbidden"), (
                method,
                path,
                response.text,
            )
        kwargs = {"json": body} if body is not None else {}
        response = await stranger.request(method.upper(), f"{bench.url}{path}", **kwargs)
        assert response.status_code == 404, (method, path, response.text)

    # No other route lists an export or an export worker to them either.
    for member in members:
        listed = await member.http.get(f"{bench.url}/processors")
        assert listed.status_code == 200
        assert worker.id not in {p["id"] for p in listed.json()}
        jobs = await member.http.get(f"{bench.url}/jobs")
        assert export_id not in {job["id"] for job in jobs.json()["items"]}

    # The admin succeeds; the draft is still there.
    listed = await bench.admin.get(f"{bench.url}/exports")
    assert [item["id"] for item in listed.json()["items"]] == [export_id]
    # Not even a flag in the members API grants it any more.
    me = (await viewer.http.get(f"{bench.url}")).json()
    assert "data.export" not in me["membership"]["permissions"]
    assert "canExport" not in me["membership"]["flags"]
    flagged = await bench.admin.patch(
        f"{bench.url}/members/{viewer.id}", json={"flags": {"canExport": True}}
    )
    assert flagged.status_code == 422


# --- Export workers ---------------------------------------------------------------------------


async def test_export_worker_registration(bench: Bench) -> None:
    worker = await bench.register()
    listed = (await bench.admin.get(f"{bench.url}/export-workers")).json()
    assert [(w["id"], w["kind"], w["deployment"], w["processor"]) for w in listed] == [
        (worker.id, "export-worker", "external", "export")
    ]
    assert listed[0]["descriptorDocument"] == DESCRIPTOR
    # Processors and export workers are listed apart.
    processors = (await bench.admin.get(f"{bench.url}/processors")).json()
    assert worker.id not in {p["id"] for p in processors}
    assert (await bench.admin.get(f"{bench.url}/processors/{worker.id}")).status_code == 404
    # The worker reads its context and the log like a processor.
    context = await worker.get("/context")
    assert context.status_code == 200, context.text
    valid_processor("context", context.json())
    assert context.json()["processor"]["processor"] == "export"

    # A processor descriptor is not an export worker's, and the reverse.
    body, _, _ = bench.registration(THRESHOLD)
    refused = await bench.refused(body)
    assert (refused.status_code, problem_type(refused)) == (422, "descriptor-invalid")
    processor_body, _, _ = bench.registration(DESCRIPTOR)
    processor_body = {
        "processor": "export",
        "descriptor": DESCRIPTOR,
        "descriptorBytes": processor_body["descriptorBytes"],
        "publicKeys": processor_body["publicKeys"],
        "access": "per-job",
        "signed": processor_body["signed"],
    }
    refused = await bench.refused(processor_body, "/processors")
    assert (refused.status_code, problem_type(refused)) == (422, "descriptor-invalid")
    # Full-project access, another entry, or bytes the record does not state are refused.
    body, _, _ = bench.registration(access="full-project")
    refused = await bench.refused(body)
    assert (refused.status_code, problem_type(refused)) == (422, "access-mismatch")
    body, _, _ = bench.registration(entry="threshold")
    refused = await bench.refused(body)
    assert (refused.status_code, problem_type(refused)) == (422, "record-rejected")
    body, _, _ = bench.registration()
    body["descriptorBytes"] = b64(json.dumps(HOST_ONLY).encode())
    refused = await bench.refused(body)
    assert (refused.status_code, problem_type(refused)) == (422, "record-rejected")

    # Tokens rotate and revoke as for processors; revoking cancels its open exports.
    rotated = await bench.admin.post(f"{bench.url}/export-workers/{worker.id}/token")
    assert rotated.status_code == 200, rotated.text
    valid_processor("token-response", rotated.json())
    old = await worker.get("/context")
    assert (old.status_code, problem_type(old)) == (401, "invalid-token")
    worker.token = rotated.json()["token"]
    assert (await worker.get("/context")).status_code == 200
    export_id, _ = await bench.queued(worker)
    revoked = await bench.admin.delete(f"{bench.url}/export-workers/{worker.id}/token")
    assert revoked.status_code == 204
    assert (await bench.detail(export_id))["status"] == "cancelled"
    assert (await worker.get("/context")).status_code == 401
    gone = (await bench.admin.get(f"{bench.url}/export-workers/{worker.id}")).json()
    assert gone["status"] == "revoked"
    refused_draft = await bench.draft(worker)
    assert (refused_draft.status_code, problem_type(refused_draft)) == (409, "processor-revoked")


async def test_workers_and_processors_stay_apart(bench: Bench) -> None:
    published = await bench.admin.post(
        f"{bench.url}/manifests", json=publication(bench.ring.setup, processors_manifest())
    )
    assert published.status_code == 201, published.text
    await superadmin_of(bench.sessionmaker, bench.admin)
    worker = await bench.register()
    # A processor, registered as test_processors does.
    keys, processor_id = Identity(), uuid.uuid7()
    raw = json.dumps(THRESHOLD).encode()
    registered = await bench.admin.post(
        f"{bench.url}/processors",
        json={
            "processor": "threshold",
            "descriptor": THRESHOLD,
            "descriptorBytes": b64(raw),
            "publicKeys": {"x25519": b64(keys.x25519), "ed25519": b64(keys.ed25519)},
            "access": "per-job",
            "signed": bench.ring.sign(
                "processor",
                processorId=str(processor_id),
                entryId="threshold",
                descriptorSha256=hashlib.sha256(raw).digest(),
                x25519=keys.x25519,
                ed25519=keys.ed25519,
                access="per-job",
            ),
        },
    )
    assert registered.status_code == 201, registered.text
    http = await bench.stack.enter_async_context(bench.make_client(origin=None))
    processor = Worker(str(processor_id), registered.json()["token"], keys, http)

    # Exports refuse processors, and jobs refuse export workers, on both sides.
    response = await bench.draft(processor)
    assert (response.status_code, problem_type(response)) == (422, "not-an-export-worker")
    tree = await bench.lab.tree()
    job = await bench.admin.post(
        f"{bench.url}/jobs",
        json={
            "id": str(uuid.uuid7()),
            "processor": worker.id,
            "targets": [{"kind": "series", "id": tree.series[0]}],
            "statement": {"statement": b64(b"YGG1-JOB"), "signature": b64(bytes(64))},
        },
    )
    assert (job.status_code, problem_type(job)) == (422, "not-a-processor")
    claimed = await worker.post("/jobs:claim", {"wait": 0})
    assert (claimed.status_code, problem_type(claimed)) == (403, "not-a-processor")
    claimed = await processor.post("/exports:claim", {"wait": 0})
    assert (claimed.status_code, problem_type(claimed)) == (403, "not-an-export-worker")
    # A destination the worker does not write to.
    host_only = await bench.register(HOST_ONLY)
    response = await bench.draft(host_only, destination="worker")
    assert (response.status_code, problem_type(response)) == (422, "unsupported-destination")


# --- Drafts and inputs ------------------------------------------------------------------------


async def other_project_patient(new_project: NewProject, sign_in: SignIn) -> str:
    ring = Keyring(await new_project())
    await ring.rotate()
    await ring.join(sign_in, role="admin")
    site = await ring.admin.post(f"{ring.url}/sites", json={"name": "Elsewhere"})
    assert site.status_code == 201, site.text
    patient = await ring.admin.post(
        f"{ring.url}/patients",
        json={"id": str(uuid.uuid7()), "siteId": site.json()["id"], "encMeta": meta()},
    )
    assert patient.status_code == 201, patient.text
    return str(patient.json()["id"])


async def test_inputs_are_checked(bench: Bench, new_project: NewProject, sign_in: SignIn) -> None:
    worker = await bench.register()
    root = await bench.root()
    export_id = await bench.new_draft(worker, days=3)
    assert (await bench.detail(export_id))["days"] == 3
    items, sizes = await bench.selection(worker, root)
    patient, study, series, *assets, annotation = items
    mask = assets[-1]

    async def refused(batch: list[dict[str, Any]], status: int, slug: str) -> list[str]:
        response = await bench.add(export_id, batch)
        assert (response.status_code, problem_type(response)) == (status, slug), response.text
        return [error["pointer"] for error in response.json().get("errors", [])]

    # Another project's object, an unknown one, a tombstoned one, the wrong kind.
    elsewhere = await other_project_patient(new_project, sign_in)
    assert await refused([bench.grant(worker, "patient", elsewhere, root)], 422, "unknown-object")
    unknown = bench.grant(worker, "series", str(uuid.uuid7()), root)
    assert await refused([patient, unknown], 422, "unknown-object") == ["/body/inputs/1/id"]
    deleted = await bench.lab.data.patient()
    assert (await bench.admin.delete(f"{bench.url}/patients/{deleted}")).status_code == 204
    assert await refused([bench.grant(worker, "patient", deleted, root)], 422, "unknown-object")
    assert await refused([{**study, "kind": "series"}], 422, "unknown-object")
    # A grant at another epoch, a stale or missing annotation revision, a duplicate.
    assert await refused([{**series, "epoch": 2}], 409, "stale-grant") == ["/body/inputs/0/epoch"]
    assert await refused([{**annotation, "revision": 2}], 409, "stale-revision")
    without = {key: value for key, value in annotation.items() if key != "revision"}
    assert await refused([without], 422, "invalid-revision")
    assert await refused([{**patient, "revision": 1}], 422, "invalid-revision")
    assert await refused([patient, patient], 422, "duplicate-input") == ["/body/inputs/1/id"]
    assert (await bench.detail(export_id))["totals"] == {"objects": 0, "bytes": 0}

    # Nothing to start yet; then an annotation without its labelmap asset.
    response = await bench.start(export_id)
    assert (response.status_code, problem_type(response)) == (422, "no-inputs")
    without_mask = [item for item in items if item is not mask]
    added = await bench.add(export_id, without_mask)
    assert added.status_code == 200, added.text
    assert added.json() == {"added": len(without_mask), "total": len(without_mask)}
    response = await bench.start(export_id)
    assert (response.status_code, problem_type(response)) == (422, "missing-derived-asset")
    assert mask["id"] in response.json()["detail"]

    # Re-sending is idempotent; another grant for the same object is a conflict.
    again = await bench.add(export_id, [patient, mask])
    assert again.json() == {"added": 1, "total": len(items)}
    regranted = bench.grant(worker, "patient", patient["id"], root)
    assert await refused([regranted], 409, "duplicate-input") == ["/body/inputs/0/id"]
    detail = await bench.detail(export_id)
    assert detail["totals"] == {"objects": len(items), "bytes": sizes}
    assert detail["status"] == "draft" and detail["operatorVisible"] is False
    page = await bench.detail(export_id, limit=3)
    assert [i["id"] for i in page["inputs"]] == sorted(i["id"] for i in items)[:3]
    rest = await bench.detail(export_id, after=page["next"], limit=1000)
    assert rest["next"] is None and len(rest["inputs"]) == len(items) - 3

    started = await bench.start(export_id)
    assert started.status_code == 200, started.text
    assert started.json()["status"] == "queued" and started.json()["started"] is not None
    # A started export accepts no more inputs and cannot start again.
    late = await bench.add(export_id, [bench.grant(worker, "patient", deleted, root)])
    assert (late.status_code, problem_type(late)) == (409, "export-status")
    response = await bench.start(export_id)
    assert (response.status_code, problem_type(response)) == (409, "export-status")


async def test_drafts_parameters_and_limits(bench: Bench) -> None:
    worker = await bench.register()
    # Parameters sealed at another epoch, days out of range.
    root = await bench.root()
    body = {
        "id": str(uuid.uuid7()),
        "worker": worker.id,
        "destination": "host",
        "parameters": bench.parameters(worker, root, epoch=2),
    }
    response = await bench.admin.post(f"{bench.url}/exports", json=bench.signed(body, root))
    assert (response.status_code, problem_type(response)) == (409, "stale-epoch")
    for days in (0, 31):
        response = await bench.draft(worker, days=days)
        assert response.status_code == 422, response.text
    assert (await bench.detail(await bench.new_draft(worker)))["days"] == 7

    # At most two unfinished exports per project (`YGG_EXPORT_MAX_ACTIVE`).
    first, _ = await bench.queued(worker)
    await bench.queued(worker)
    root = await bench.root()
    third = await bench.new_draft(worker)
    items, _ = await bench.selection(worker, root)
    assert (await bench.add(third, items)).status_code == 200
    response = await bench.start(third)
    assert (response.status_code, problem_type(response)) == (409, "too-many-exports")
    cancelled = await bench.admin.post(f"{bench.url}/exports/{first}:cancel")
    assert cancelled.status_code == 200 and cancelled.json()["status"] == "cancelled"
    again = await bench.admin.post(f"{bench.url}/exports/{first}:cancel")
    assert (again.status_code, problem_type(again)) == (409, "export-final")
    assert (await bench.start(third)).status_code == 200


async def test_a_release_needs_the_statement_that_its_data_was_checked(bench: Bench) -> None:
    worker = await bench.register()
    root = await bench.root()
    body = bench.signed(
        {
            "id": str(uuid.uuid7()),
            "worker": worker.id,
            "destination": "host",
            "parameters": bench.parameters(worker, root),
        },
        root,
    )
    unasked = {k: v for k, v in body.items() if k not in ("purpose", "dataCheck")}
    sharing = unasked | {"purpose": "sharing"}
    # An app from before either was asked, one without the purpose, a release to share without the
    # statement, and a version of the text this server never had.
    for refused_body in (unasked, unasked | {"dataCheck": 1}, sharing, sharing | {"dataCheck": 99}):
        refused = await bench.admin.post(f"{bench.url}/exports", json=refused_body)
        assert (refused.status_code, problem_type(refused)) == (422, "data-check-required")
    created = await bench.admin.post(f"{bench.url}/exports", json=body)
    assert created.status_code == 201, created.text
    assert (created.json()["purpose"], created.json()["dataCheck"]) == ("sharing", 1)
    events = (await bench.admin.get(f"{bench.url}/audit?action=export.create")).json()
    assert [(e["actorId"], e["objectId"], e["note"]) for e in events] == [
        (str(bench.ring.setup.admin_id), body["id"], "data-check 1")
    ]
    # One from before says nothing of a statement.
    async with bench.sessionmaker() as db:
        await db.execute(
            update(Export).where(Export.id == body["id"]).values(purpose=None, data_check=None)
        )
        await db.commit()
    before = await bench.detail(body["id"])
    assert (before["purpose"], before["dataCheck"]) == (None, None)


async def test_an_internal_release_states_nothing_and_says_so(bench: Bench) -> None:
    worker = await bench.register()
    root = await bench.root()
    body = bench.signed(
        {
            "id": str(uuid.uuid7()),
            "worker": worker.id,
            "destination": "host",
            "parameters": bench.parameters(worker, root),
        },
        root,
    )
    # A statement sent with it is not kept: nobody was asked for one.
    created = await bench.admin.post(f"{bench.url}/exports", json=body | {"purpose": "internal"})
    assert created.status_code == 201, created.text
    assert (created.json()["purpose"], created.json()["dataCheck"]) == ("internal", None)
    events = (await bench.admin.get(f"{bench.url}/audit?action=export.create")).json()
    assert [(e["objectId"], e["note"]) for e in events] == [(body["id"], "internal")]
    unknown = body | {"id": str(uuid.uuid7()), "purpose": "public"}
    assert (await bench.admin.post(f"{bench.url}/exports", json=unknown)).status_code == 422


async def test_client_chosen_export_id(bench: Bench) -> None:
    """YGG1 1.2: the admin's client may choose the export's ID, which its parameters and grants
    bind."""
    worker = await bench.register()
    export_id = str(uuid.uuid7())
    root = await bench.root()
    body = bench.signed(
        {
            "id": export_id,
            "worker": worker.id,
            "destination": "host",
            "parameters": bench.parameters(worker, root),
        },
        root,
    )
    # The release title, sealed for the admins: kept as given, at the current epoch only.
    title = {"id": str(uuid.uuid7()), "epoch": bench.ring.epoch, "enc": b64(os.urandom(48))}
    stale = await bench.admin.post(
        f"{bench.url}/exports", json=body | {"title": title | {"epoch": bench.ring.epoch + 1}}
    )
    assert (stale.status_code, problem_type(stale)) == (409, "stale-epoch")
    created = await bench.admin.post(f"{bench.url}/exports", json=body | {"title": title})
    assert created.status_code == 201, created.text
    assert (created.json()["id"], created.json()["title"]) == (export_id, title)
    listed = (await bench.admin.get(f"{bench.url}/exports")).json()["items"]
    assert [row["title"] for row in listed if row["id"] == export_id] == [title]
    again = await bench.admin.post(f"{bench.url}/exports", json=body)
    assert (again.status_code, problem_type(again)) == (409, "id-taken")
    v4 = await bench.admin.post(f"{bench.url}/exports", json=body | {"id": str(uuid.uuid4())})
    assert v4.status_code == 422, v4.text
    unsigned = {k: v for k, v in body.items() if k != "statement"} | {"id": str(uuid.uuid7())}
    missing = await bench.admin.post(f"{bench.url}/exports", json=unsigned)
    assert missing.status_code == 422, missing.text


async def test_the_statement_must_name_the_export(bench: Bench) -> None:
    """YGG1 1.3 §6.3 (review finding R1-H1): the server stores an export only with the caller's
    statement, signed as an admin of the log, naming exactly this export. Defence in depth: the
    export worker verifies it against its own replay."""
    worker = await bench.register()
    root = await bench.root()
    export_id = str(uuid.uuid7())
    body: dict[str, Any] = {
        "id": export_id,
        "worker": worker.id,
        "destination": "host",
        "days": 3,
        "parameters": bench.parameters(worker, root),
    }
    signed = bench.signed(body, root)
    for changed in ({"days": 4}, {"id": str(uuid.uuid7())}, {"destination": "worker"}):
        response = await bench.admin.post(f"{bench.url}/exports", json=signed | changed)
        assert (response.status_code, problem_type(response)) == (422, "invalid-statement"), changed
    stranger = Identity()
    forged = {
        **signed,
        "statement": export_statement(stranger, bench.ring.setup.admin_id, root, body),
    }
    response = await bench.admin.post(f"{bench.url}/exports", json=forged)
    assert (response.status_code, problem_type(response)) == (422, "invalid-statement")
    created = await bench.admin.post(f"{bench.url}/exports", json=signed)
    assert created.status_code == 201, created.text
    async with bench.sessionmaker() as db:
        row = await db.get(Export, uuid.UUID(export_id))
        assert row is not None and row.statement is not None


async def test_stale_drafts_are_deleted(bench: Bench, settings: Settings) -> None:
    worker = await bench.register()
    old, fresh = await bench.new_draft(worker), await bench.new_draft(worker)
    root = await bench.root()
    items, _ = await bench.selection(worker, root)
    assert (await bench.add(old, items)).status_code == 200
    async with bench.sessionmaker() as db:
        await db.execute(
            update(Export)
            .where(Export.id == uuid.UUID(old))
            .values(created_at=datetime.now(UTC) - timedelta(hours=25))
        )
        await db.commit()
    async with bench.sessionmaker() as db:
        deleted = await delete_stale_drafts(db, settings)
        await db.commit()
    assert deleted >= 1
    assert (await bench.admin.get(f"{bench.url}/exports/{old}")).status_code == 404
    assert (await bench.detail(fresh))["status"] == "draft"
    cancels = [e for e in await bench.events() if e["action"] == "export.cancel"]
    assert [(e["objectId"], e["actorId"]) for e in cancels] == [(old, None)]


# --- The worker's side ------------------------------------------------------------------------


async def test_worker_lifecycle(bench: Bench) -> None:
    worker = await bench.register()
    root = await bench.root()
    assert await worker.claim_export() is None
    export_id, items = await bench.queued(worker)
    lease = await worker.claim_export()
    assert lease is not None and lease["export"] == export_id
    detail = await bench.detail(export_id)
    assert lease["totals"] == detail["totals"] and lease["totals"]["objects"] == len(items)
    assert lease["progress"] == {"objects": 0, "bytes": 0}
    assert (lease["destination"], lease["days"], lease["epoch"]) == ("host", 7, bench.ring.epoch)
    # The parameters open with the worker's key, the bound purpose and the project's root.
    parameters = lease["parameters"]
    key = open_key(
        bytes(worker.keys.encryption),
        base64.b64decode(parameters["key"]),
        purpose="bound-object-key-grant",
        subject_id=parameters["id"],
        epoch=parameters["epoch"],
        root=root,
    )
    context = BoundContext.project_text("export-parameters", str(bench.ring.setup.id))
    opened = open_bound_object(
        key, base64.b64decode(parameters["ciphertext"]), context, object_id=parameters["id"]
    )
    assert json.loads(opened) == {"formats": ["ygg-native"]}

    # Every input, in pages, each grant opening under the root.
    seen: list[str] = []
    after: str | None = None
    while True:
        params: dict[str, Any] = {"limit": 3}
        if after:
            params["after"] = after
        page = await worker.page(lease, **params)
        assert page.status_code == 200, page.text
        for found in page.json()["objects"]:
            object_id = found["envelope"]["id"] if found["kind"] == "annotation" else found["id"]
            seen.append(object_id)
            open_key(
                bytes(worker.keys.encryption),
                base64.b64decode(found["key"]["grant"]),
                purpose="bound-object-key-grant",
                subject_id=object_id,
                epoch=found["key"]["epoch"],
                root=root,
            )
            if found["kind"] == "asset":
                async with httpx2.AsyncClient() as storage:
                    ranged = await storage.get(found["url"], headers={"Range": "bytes=0-9"})
                assert ranged.status_code == 206 and len(ranged.content) == 10
        after = page.json().get("next")
        if after is None:
            break
    assert sorted(seen) == sorted(item["id"] for item in items)
    assets = await worker.page(lease, kind="asset")
    assert {o["kind"] for o in assets.json()["objects"]} == {"asset"}
    assert len(assets.json()["objects"]) == 3

    # Heartbeats move forward only and report progress within the totals.
    assert (await worker.beat_export(lease, status="running")).json()["status"] == "running"
    progress = {"objects": 2, "bytes": 10}
    beat = await worker.beat_export(lease, status="uploading", progress=progress)
    assert beat.json()["status"] == "uploading"
    back = await worker.beat_export(lease, status="running")
    assert (back.status_code, problem_type(back)) == (409, "export-status")
    over = {"objects": len(items) + 1, "bytes": 0}
    too_far = await worker.beat_export(lease, progress=over)
    assert (too_far.status_code, problem_type(too_far)) == (422, "invalid-progress")
    assert (await bench.detail(export_id))["progress"] == progress
    stale = await worker.beat_export({**lease, "lease": str(uuid.uuid7())})
    assert (stale.status_code, problem_type(stale)) == (409, "lease-lost")

    # The admin cancels: the next heartbeat says so and the inputs are fenced off.
    assert (await bench.admin.post(f"{bench.url}/exports/{export_id}:cancel")).status_code == 200
    cancelled = await worker.beat_export(lease)
    assert cancelled.status_code == 200 and cancelled.json()["status"] == "cancelled"
    fenced = await worker.page(lease)
    assert (fenced.status_code, problem_type(fenced)) == (409, "lease-lost")

    # Another export fails with sealed, signed details.
    second, _ = await bench.queued(worker)
    lease = await worker.claim_export()
    assert lease is not None and lease["export"] == second
    error_id, error_key = str(uuid.uuid7()), os.urandom(32)
    epoch_key = bench.ring.epochs[bench.ring.epoch]
    sealed_key = seal_key(
        bytes(epoch_key.public_key),
        error_key,
        purpose="object-key",
        subject_id=error_id,
        epoch=bench.ring.epoch,
    )
    ciphertext = seal_bound_object(
        error_key,
        b'{"level":"error","message":"disk full"}',
        BoundContext.job_log(str(bench.ring.setup.id), second),
        object_id=error_id,
    )
    signature = sign_output(
        bytes(worker.keys.signing),
        root,
        Output(worker.id, "job-log", error_id, bench.ring.epoch, sealed_key, ciphertext),
    )
    content: dict[str, Any] = {
        "epoch": bench.ring.epoch,
        "sealedKey": b64(sealed_key),
        "ciphertext": b64(ciphertext),
        "signature": b64(signature),
    }
    error = {"id": error_id, "content": content}
    unsigned = {**error, "content": {k: v for k, v in content.items() if k != "signature"}}
    response = await worker.post(
        f"/exports/{second}:fail", {"lease": lease["lease"], "error": unsigned}
    )
    assert response.status_code == 422, response.text
    failed = await worker.fail_export(lease, {"lease": lease["lease"], "error": error})
    assert failed.status_code == 200 and failed.json()["status"] == "failed"
    repeated = await worker.fail_export(lease, {"lease": lease["lease"]})
    assert repeated.status_code == 200 and repeated.json()["status"] == "failed"
    assert (await bench.detail(second))["error"] == error

    # The audit chain: one grant per export, every step recorded.
    events = await bench.events()
    by_export = {
        export: [e["action"] for e in events if e["objectId"] == export]
        for export in (export_id, second)
    }
    assert by_export[export_id] == [
        "export.create",
        "export.grant",
        "export.claim",
        "export.cancel",
    ]
    assert by_export[second] == ["export.create", "export.grant", "export.claim", "export.fail"]
    claims = [e for e in events if e["action"] == "export.claim"]
    assert {e["actorId"] for e in claims} == {worker.id}


async def test_lease_expiry_requeues_then_fails(bench: Bench) -> None:
    worker = await bench.register()
    export_id, _ = await bench.queued(worker)
    leases = []
    for attempt in range(3):
        lease = await worker.claim_export()
        assert lease is not None and lease["export"] == export_id
        assert lease["lease"] not in leases
        leases.append(lease["lease"])
        assert (await worker.beat_export(lease, status="running")).status_code == 200
        await bench.expire(export_id)
        lost = await worker.beat_export(lease)
        assert (lost.status_code, problem_type(lost)) == (409, "lease-lost")
        requeued, failed = await bench.run_expiry()
        assert (requeued, failed) == ((1, 0) if attempt < 2 else (0, 1))
        detail = await bench.detail(export_id)
        assert detail["status"] == ("queued" if attempt < 2 else "failed")
        assert detail["expiries"] == attempt + 1
    assert await worker.claim_export() is None
    actions = [e["action"] for e in await bench.events() if e["objectId"] == export_id]
    assert actions.count("export.claim") == 3 and actions[-1] == "export.fail"


async def test_concurrent_claims_have_one_winner(bench: Bench) -> None:
    worker = await bench.register()
    export_id, _ = await bench.queued(worker)
    results = await asyncio.gather(*(worker.claim_export(wait=1) for _ in range(4)))
    won = [result for result in results if result is not None]
    assert len(won) == 1 and won[0]["export"] == export_id


async def test_exports_follow_the_project_status(bench: Bench) -> None:
    worker = await bench.register()
    export_id, _ = await bench.queued(worker)
    for status in ("read-only", "archived"):
        async with bench.sessionmaker() as db:
            project = await db.get_one(Project, bench.ring.setup.id)
            project.status = ProjectStatus(status)
            await db.commit()
        listed = await bench.admin.get(f"{bench.url}/exports")
        assert listed.status_code == 200, (status, listed.text)
    lease = await worker.claim_export()
    assert lease is not None and lease["export"] == export_id
    async with bench.sessionmaker() as db:
        project = await db.get_one(Project, bench.ring.setup.id)
        project.status = ProjectStatus.SUSPENDED
        project.resume_status = ProjectStatus.ARCHIVED
        await db.commit()
    response = await worker.beat_export(lease)
    assert (response.status_code, problem_type(response)) == (409, "project-status")


async def test_the_old_viewer_flag_does_not_survive_the_migration(
    bench: Bench, sign_in: SignIn, settings: Settings
) -> None:
    """A viewer who had `can_export` before migration 0019 cannot export after it."""
    viewer = await bench.ring.join(sign_in, role="viewer")
    config = migrations.config(settings.database_url)
    await asyncio.to_thread(command.downgrade, config, "0018")
    try:
        async with bench.sessionmaker() as db:
            await db.execute(
                text(
                    "UPDATE memberships SET can_export = true "
                    "WHERE project_id = :project AND user_id = :user"
                ),
                {"project": bench.ring.setup.id, "user": viewer.id},
            )
            await db.commit()
    finally:
        await asyncio.to_thread(command.upgrade, config, "head")
    for path in ("/exports", "/export-workers"):
        response = await viewer.http.get(f"{bench.url}{path}")
        assert (response.status_code, problem_type(response)) == (403, "forbidden")
    me = (await viewer.http.get(bench.url)).json()["membership"]
    assert "data.export" not in me["permissions"] and "canExport" not in me["flags"]


async def test_export_worker_removal(bench: Bench) -> None:
    """The signed removal takes an export worker out of the log, as for a processor."""
    worker = await bench.register()
    export_id, _ = await bench.queued(worker)
    record = bench.ring.sign("removal", subjectId=worker.id)
    removed = await bench.admin.post(f"{bench.url}/removals", json={"record": record})
    assert removed.status_code == 200, removed.text
    assert (removed.json()["id"], removed.json()["status"]) == (worker.id, "revoked")
    assert (await worker.get("/context")).status_code == 401
    assert (await bench.detail(export_id))["status"] == "cancelled"
    state = await replay(bench.admin, bench.url)
    assert state.processors[worker.id].active is False
    actions = [e["action"] for e in await bench.events()]
    assert "processor.remove" in actions and "export.cancel" in actions
