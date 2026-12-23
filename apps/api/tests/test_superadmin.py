"""The superadmin console's backend: usage, health, actions, crypto-shredding, purges, audit
export and metrics, against the compose Postgres, RustFS and Mailpit."""

import json
import os
import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2
import pytest
from conftest import ClientFactory, NewProject, SignIn
from fastapi import FastAPI
from pydantic import SecretStr
from signing import b64
from sqlalchemy import text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import Lab, lab  # noqa: F401
from test_data import (
    _bucket_configured,  # noqa: F401 (a session fixture)
    asset_body,
    container_length,
    data,  # noqa: F401 (a fixture)
    upload,
)
from test_processors import FULL, Bench, bench  # noqa: F401
from test_projects import problem_type

from ygg_api import admin, audit, jobs
from ygg_api.auth.sessions import get_app_settings
from ygg_api.data.models import Asset
from ygg_api.instance import purge
from ygg_api.processors.models import Job, JobStatus
from ygg_api.schema import EncryptedText
from ygg_api.settings import Settings
from ygg_api.storage import Storage

CIPHERTEXT_MEMBERS = {
    "encMeta",
    "enc",
    "payload",
    "protocol",
    "notes",
    "reason",
    "contact",
    "wrap",
    "chain",
    "grant",
    "grants",
    "ciphertext",
    "sealedKey",
    "parameters",
    "error",
    "value",
    "key",
}


def encrypted_text() -> dict[str, Any]:
    return {"enc": b64(os.urandom(48)), "id": str(uuid.uuid7()), "epoch": 1}


async def historic_verdict(
    sessionmaker: async_sessionmaker[AsyncSession],
    team: Lab,
    annotation: dict[str, Any],
    reason: dict[str, Any],
) -> None:
    """A rejection with its encrypted reason in the project's audit chain, as reviews recorded
    them before correction replaced review."""
    async with sessionmaker() as db:
        await audit.append(
            db,
            audit.AuditAction.ANNOTATION_REJECT,
            actor_id=team.third.id,
            object_id=uuid.UUID(annotation["id"]),
            project_id=team.data.ring.setup.id,
            reason=EncryptedText.model_validate(reason),
            site_id=uuid.UUID(annotation["siteId"]),
        )
        await db.commit()


def members_of(value: Any) -> Iterator[str]:
    if isinstance(value, dict):
        for name, inner in value.items():
            yield name
            yield from members_of(inner)
    elif isinstance(value, list):
        for inner in value:
            yield from members_of(inner)


def assert_no_ciphertext(body: Any, secrets: list[str]) -> None:
    assert not CIPHERTEXT_MEMBERS & set(members_of(body)), set(members_of(body))
    dumped = json.dumps(body)
    for secret in secrets:
        assert secret not in dumped


async def actions(http: httpx2.AsyncClient, path: str) -> list[str]:
    response = await http.get(path, params={"limit": 1000})
    assert response.status_code == 200, response.text
    return [event["action"] for event in response.json()]


# --- Authorization ----------------------------------------------------------------------------


async def test_console_is_for_superadmins_with_a_passkey_session(
    superadmin: httpx2.AsyncClient,
    new_project: NewProject,
    sign_in: SignIn,
    make_client: ClientFactory,
) -> None:
    setup = await new_project()
    slug = setup.body["slug"]
    base = f"/v1/admin/projects/{setup.id}"
    routes: list[tuple[str, str, Any]] = [
        ("GET", "/v1/admin/projects", None),
        ("GET", base, None),
        ("GET", f"{base}/audit", None),
        ("PATCH", f"{base}/quotas", {"members": 10}),
        ("POST", f"{base}/status", {"status": "archived"}),
        ("DELETE", f"{base}?confirm={slug}", None),
        ("GET", "/v1/admin/health", None),
        ("GET", "/v1/admin/activity", None),
        ("GET", "/v1/admin/maintenance", None),
        ("GET", "/v1/admin/audit/export", None),
        ("GET", f"/v1/admin/audit/export?project={setup.id}", None),
    ]
    async with make_client() as anonymous:
        for method, path, body in routes:
            refused = await anonymous.request(method, path, json=body)
            assert (refused.status_code, problem_type(refused)) == (401, "unauthenticated"), path
            # The project's own admin is not a superadmin.
            member = await setup.admin.request(method, path, json=body)
            assert (member.status_code, problem_type(member)) == (403, "forbidden"), path

    for method, path, body in routes:
        allowed = await superadmin.request(method, path, json=body)
        assert allowed.status_code in (200, 204), (path, allowed.text)
    # The last allowed request deleted the project.
    gone = await superadmin.get(base)
    assert (gone.status_code, problem_type(gone)) == (404, "not-found")


# --- Usage ------------------------------------------------------------------------------------


@dataclass
class Console:
    bench: Bench
    series: str
    assets: list[str]
    secrets: list[str]
    """Ciphertext the project holds, which superadmin responses must never contain."""

    @property
    def lab(self) -> Lab:
        return self.bench.lab

    @property
    def project_id(self) -> uuid.UUID:
        return self.bench.ring.setup.id


@pytest.fixture
async def console(bench: Bench, sessionmaker: async_sessionmaker[AsyncSession]) -> Console:  # noqa: F811
    """An active project with every kind of encrypted content: texts, a secret, patients with
    assets, annotations with a reviewer's reason (recorded before review gave way to correction) and
    a labelmap, and processors with jobs."""
    team = bench.lab
    protocol, notes, secret = encrypted_text(), encrypted_text(), encrypted_text()
    patched = await team.admin.patch(team.url, json={"protocol": protocol, "notes": notes})
    assert patched.status_code == 200, patched.text
    stored = await team.admin.put(f"{team.url}/secrets/deid-uid", json=secret)
    assert stored.status_code in (200, 201), stored.text

    series, assets = await bench.series_with_assets(2)
    finding = await team.annotate(
        team.annotator.http, "finding", "series", series, status="submitted"
    )
    reason = encrypted_text()
    await historic_verdict(sessionmaker, team, finding, reason)
    mask = await team.asset(series, role="derived", http=team.annotator.http)
    labelmap = await team.annotate(team.annotator.http, "mask", "series", series, assets=[mask])

    full = await bench.register("full", FULL, access="full-project")
    wrapped = await team.admin.post(
        f"{team.url}/processors/{full.id}/wrap", json=bench.ring.wrap(full.keys.x25519)
    )
    assert wrapped.status_code == 200, wrapped.text
    proc = await bench.register()
    job_id = await bench.queued(proc, [series], [series, *assets])
    async with sessionmaker() as db:
        await db.execute(
            update(Job).where(Job.id == uuid.UUID(job_id)).values(status=JobStatus.FAILED)
        )
        await db.commit()

    meta = (await team.admin.get(f"{team.url}/assets/{assets[0]}")).json()["encMeta"]["enc"]
    secrets = [
        protocol["enc"],
        notes["enc"],
        secret["enc"],
        reason["enc"],
        finding["payload"]["enc"],
        labelmap["payload"]["enc"],
        meta,
    ]
    return Console(bench, series, assets, secrets)


async def test_projects_table_and_detail(
    console: Console, superadmin: httpx2.AsyncClient, new_project: NewProject
) -> None:
    team = console.lab
    shell = await new_project()
    listed = await superadmin.get("/v1/admin/projects")
    assert listed.status_code == 200, listed.text
    assert listed.json()["total"] == 2
    rows = {row["id"]: row for row in listed.json()["items"]}
    assert set(rows) == {str(console.project_id), str(shell.id)}
    assert_no_ciphertext(listed.json(), console.secrets)

    row = rows[str(console.project_id)]
    assert row["status"] == "active"
    usage = row["usage"]
    asset_bytes = container_length(100)
    # Two source assets and the labelmap, all complete.
    assert usage["storageBytes"] == 3 * asset_bytes
    assert (usage["patients"], usage["studies"], usage["series"]) == (1, 1, 1)
    assert usage["annotations"] == 2
    # The creator, the second admin and the lab's four annotators.
    assert (usage["members"], usage["pendingMembers"]) == (6, 0)
    assert usage["processors"] == 2
    assert "jobsFailed7d" not in usage
    assert usage["lastActivityAt"] is not None
    assert row["recovery"] == {"mode": "re-share", "adminsWithKey": 2}
    assert row["quotas"] == {"storageBytes": 100 * 2**30, "members": 50, "processors": 5}

    empty = rows[str(shell.id)]
    assert (empty["status"], empty["usage"]["storageBytes"], empty["usage"]["members"]) == (
        "shell",
        0,
        1,
    )
    assert empty["recovery"]["adminsWithKey"] == 0
    only_shells = await superadmin.get("/v1/admin/projects", params={"status": "shell"})
    assert [item["id"] for item in only_shells.json()["items"]] == [str(shell.id)]
    # Each page's figures are the same as on a page of their own.
    for sort in ("storage", "patients", "members", "recovery"):
        page = await superadmin.get(
            "/v1/admin/projects", params={"sort": sort, "order": "desc", "limit": 1}
        )
        assert page.json()["total"] == 2
        assert [item["id"] for item in page.json()["items"]] == [str(console.project_id)], sort
        assert page.json()["items"][0] == row
        rest = await superadmin.get(
            "/v1/admin/projects", params={"sort": sort, "order": "desc", "offset": 1}
        )
        assert rest.json()["items"] == [empty], sort
    # The shell was created last, so its creation is the latest activity.
    latest = await superadmin.get(
        "/v1/admin/projects", params={"sort": "lastActivity", "order": "desc"}
    )
    assert [item["id"] for item in latest.json()["items"]] == [
        str(shell.id),
        str(console.project_id),
    ]

    detail = await superadmin.get(f"/v1/admin/projects/{console.project_id}")
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert_no_ciphertext(body, console.secrets)
    assert body["usage"] == usage
    assert body["storageByModality"] == [
        {"modality": "ct", "plugin": "ygg.volume@1", "role": "derived", "assets": 1,
         "bytes": asset_bytes},
        {"modality": "ct", "plugin": "ygg.volume@1", "role": "source", "assets": 2,
         "bytes": 2 * asset_bytes},
    ]  # fmt: skip
    [today] = body["activity"]
    assert today == {"date": datetime.now(UTC).date().isoformat(), "uploads": 3, "annotations": 2}
    assert body["activeUsers"] == [
        {"days": 7, "seen": 6, "contributed": 3},
        {"days": 30, "seen": 6, "contributed": 3},
    ]  # The creator, the annotator and the reviewer wrote something.
    tasks = {task["task"]: task for task in body["tasks"]["tasks"]}
    # The manifest is plaintext: every task has its name, in the manifest's order.
    assert [task["id"] for task in body["taskNames"]] == list(tasks)
    assert all(isinstance(task["name"], str) and task["name"] for task in body["taskNames"])
    sites = {site["id"]: site["name"] for site in body["sites"]}
    assert sites and all(isinstance(name, str) for name in sites.values())
    assert {m["siteId"] for m in body["members"] if m["siteId"]} <= set(sites)
    assert tasks["finding"]["byStatus"]["submitted"] == 1
    assert tasks["mask"]["byStatus"]["draft"] == 1
    emails = {item["email"]: item for item in body["members"]}
    annotator = emails[team.annotator.email]
    assert (annotator["role"], annotator["state"]) == ("annotator", "active")
    assert "displayName" in annotator
    assert annotator["lastSignInAt"] is not None and annotator["lastSeenAt"] is not None
    assert emails[team.third.email]["flags"] == {"canUpload": False, "canRunProcessors": False}
    processors = {item["entryId"]: item for item in body["processors"]}
    assert processors["full"]["access"] == "full-project"
    assert processors["threshold"]["jobs"]["failed"] == 1
    assert processors["threshold"]["lastJobAt"] is not None
    assert [job["status"] for job in body["recentJobs"]] == ["failed"]

    narrow = await superadmin.get(f"/v1/admin/projects/{console.project_id}", params={"days": 1})
    assert len(narrow.json()["activity"]) == 1
    missing = await superadmin.get(f"/v1/admin/projects/{uuid.uuid7()}")
    assert (missing.status_code, problem_type(missing)) == (404, "not-found")

    # Member routes still treat the superadmin as a stranger.
    for path in ("", "/patients", "/annotations", "/wrap", "/secrets", "/audit"):
        stranger = await superadmin.get(f"{team.url}{path}")
        assert stranger.status_code == 404, path


# --- Actions ----------------------------------------------------------------------------------


async def test_status_actions_gate_writes(
    lab: Lab,  # noqa: F811
    superadmin: httpx2.AsyncClient,
    new_project: NewProject,
) -> None:
    status_url = f"/v1/admin/projects/{lab.data.ring.setup.id}/status"
    tree = await lab.tree()

    async def move(to: str) -> httpx2.Response:
        return await superadmin.post(status_url, json={"status": to})

    read_only = await move("read-only")
    assert read_only.status_code == 200, read_only.text
    assert read_only.json()["status"] == "read-only"
    blocked = await lab.admin.post(
        f"{lab.url}/assets",
        json={"assets": [asset_body(tree.series[0], os.urandom(container_length(1)))]},
    )
    assert (blocked.status_code, problem_type(blocked)) == (409, "project-status")
    readable = await lab.annotator.http.get(f"{lab.url}/patients")
    assert readable.status_code == 200

    assert (await move("active")).json()["status"] == "active"
    assert (await move("archived")).json()["status"] == "archived"
    unarchive = await move("active")
    assert (unarchive.status_code, problem_type(unarchive)) == (409, "status-transition")
    suspended = await move("suspended")
    assert (suspended.json()["status"], suspended.json()["resumeStatus"]) == (
        "suspended",
        "archived",
    )
    locked_out = await lab.annotator.http.get(f"{lab.url}/patients")
    assert (locked_out.status_code, problem_type(locked_out)) == (409, "project-status")
    wrong_resume = await move("read-only")
    assert problem_type(wrong_resume) == "status-transition"
    resumed = await move("archived")
    assert (resumed.json()["status"], resumed.json()["resumeStatus"]) == ("archived", None)
    assert (await move("read-only")).json()["status"] == "read-only"

    # Keying sets `keyed` and `active`, never a superadmin.
    shell = await new_project()
    for to in ("active", "keyed", "read-only"):
        response = await superadmin.post(
            f"/v1/admin/projects/{shell.id}/status", json={"status": to}
        )
        assert (response.status_code, problem_type(response)) == (409, "status-transition"), to
    # Nor through an archive: a project that was never active goes back to the status it had.
    shell_url = f"/v1/admin/projects/{shell.id}/status"
    archived = await superadmin.post(shell_url, json={"status": "archived"})
    assert (archived.json()["status"], archived.json()["wasActive"]) == ("archived", False)
    assert archived.json()["restoreStatus"] == "shell"
    for to in ("read-only", "keyed", "active"):
        refused = await superadmin.post(shell_url, json={"status": to})
        assert (refused.status_code, problem_type(refused)) == (409, "status-transition"), to
    restored = await superadmin.post(shell_url, json={"status": "shell"})
    assert restored.status_code == 200, restored.text
    assert (restored.json()["status"], restored.json()["restoreStatus"]) == ("shell", None)
    assert resumed.json()["wasActive"] is True
    unknown = await superadmin.post(
        f"/v1/admin/projects/{uuid.uuid7()}/status", json={"status": "archived"}
    )
    assert unknown.status_code == 404

    project_events = await actions(superadmin, f"/v1/admin/projects/{lab.data.ring.setup.id}/audit")
    instance = (await superadmin.get("/v1/admin/audit", params={"limit": 1000})).json()
    instance_events = [
        event["action"] for event in instance if event["objectId"] == str(lab.data.ring.setup.id)
    ]
    expected = [
        "project.read-only",
        "project.active",
        "project.archived",
        "project.suspended",
        "project.archived",
        "project.read-only",
    ]
    assert project_events[-6:] == expected
    assert instance_events[-6:] == expected


async def test_quotas(lab: Lab, superadmin: httpx2.AsyncClient) -> None:  # noqa: F811
    url = f"/v1/admin/projects/{lab.data.ring.setup.id}/quotas"
    tree = await lab.tree()
    await lab.asset(tree.series[0])
    used = container_length(100)

    changed = await superadmin.patch(url, json={"storageBytes": used + 10, "processors": 0})
    assert changed.status_code == 200, changed.text
    assert changed.json()["quotas"] == {"storageBytes": used + 10, "members": 50, "processors": 0}
    over = await lab.admin.post(
        f"{lab.url}/assets",
        json={"assets": [asset_body(tree.series[0], os.urandom(container_length(100)))]},
    )
    assert (over.status_code, problem_type(over)) == (409, "quota-exceeded")
    invalid = await superadmin.patch(url, json={"members": 0})
    assert invalid.status_code == 422
    unknown = await superadmin.patch(url, json={"seats": 3})
    assert unknown.status_code == 422

    assert (await actions(superadmin, "/v1/admin/audit"))[-1] == "project.quotas"
    member_view = await actions(lab.admin, f"{lab.url}/audit")
    assert member_view[-1] == "project.quotas"


# --- Crypto-shredding -------------------------------------------------------------------------


async def rows_of(
    sessionmaker: async_sessionmaker[AsyncSession], project_id: uuid.UUID
) -> dict[str, int]:
    """Rows that name the project, per table (audit events left out), and the rows of its
    jobs' tables."""
    async with sessionmaker() as db:
        tables = await db.scalars(
            text(
                "SELECT table_name FROM information_schema.columns WHERE table_schema = 'public'"
                " AND column_name = 'project_id' AND table_name <> 'audit_events'"
            )
        )
        counts = {}
        for table in tables:
            counts[table] = await db.scalar(
                text(f'SELECT count(*) FROM "{table}" WHERE project_id = :id'),  # noqa: S608
                {"id": project_id},
            )
        for table in ("job_inputs", "job_outputs", "job_logs"):
            counts[table] = await db.scalar(text(f'SELECT count(*) FROM "{table}"'))  # noqa: S608
        counts["projects"] = await db.scalar(
            text("SELECT count(*) FROM projects WHERE id = :id"), {"id": project_id}
        )
    return counts


def objects_under(storage: Storage, prefix: str) -> list[str]:
    listing = storage.client.list_objects_v2(Bucket=storage.bucket, Prefix=prefix)
    return [item["Key"] for item in listing.get("Contents", [])]


async def test_deletion_shreds_keys_then_purges_objects(
    console: Console,
    superadmin: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
    storage: Storage,
    settings: Settings,
) -> None:
    team, project_id = console.lab, console.project_id
    prefix = purge.project_prefix(project_id)
    # A multipart upload in progress and a PUT URL issued before the deletion.
    late_content = os.urandom(container_length(10))
    late_body = asset_body(console.series, late_content)
    slots = await team.admin.post(f"{team.url}/assets", json={"assets": [late_body]})
    assert slots.status_code == 201, slots.text
    late_slot = slots.json()["slots"][0]
    await storage.create_multipart_upload(f"{prefix}a/{uuid.uuid7()}")
    before = await rows_of(sessionmaker, project_id)
    for table in ("key_wraps", "key_epochs", "project_secrets", "assets", "annotation_revisions",
                  "job_inputs", "processors", "signed_log", "memberships"):  # fmt: skip
        assert before[table] > 0, table
    assert len(objects_under(storage, prefix)) == 3  # Two sources and the mask.
    assert len(await storage.list_multipart_uploads(prefix)) == 1

    url = f"/v1/admin/projects/{project_id}"
    wrong = await superadmin.delete(url, params={"confirm": "not-the-slug"})
    assert (wrong.status_code, problem_type(wrong)) == (422, "confirmation-mismatch")
    slug = (await team.admin.get(team.url)).json()["slug"]
    deleted = await superadmin.delete(url, params={"confirm": slug})
    assert deleted.status_code == 204, deleted.text

    # No key material, encrypted field or row of the project is left.
    after = await rows_of(sessionmaker, project_id)
    assert {table: count for table, count in after.items() if count} == {}
    assert (await team.admin.get(team.url)).status_code == 404
    assert (await team.admin.get(f"{team.url}/wrap")).status_code == 404
    listed = (await superadmin.get("/v1/admin/projects")).json()["items"]
    assert str(project_id) not in {row["id"] for row in listed}

    # Two purges were queued: now, and once upload URLs issued before the deletion expired.
    async with sessionmaker() as db:
        queued = (
            (
                await db.execute(
                    text(
                        "SELECT scheduled_at FROM procrastinate_jobs"
                        " WHERE task_name = 'instance.purge_project' AND args->>'project_id' = :id"
                        " ORDER BY scheduled_at NULLS FIRST"
                    ),
                    {"id": str(project_id)},
                )
            )
            .scalars()
            .all()
        )
    assert len(queued) == 2 and queued[0] is None
    assert queued[1] > datetime.now(UTC) + timedelta(seconds=settings.s3_presign_expiry_seconds)

    await jobs.app.run_worker_async(
        queues=[jobs.PURGE_QUEUE], wait=False, install_signal_handlers=False, listen_notify=False
    )
    assert objects_under(storage, prefix) == []
    assert await storage.list_multipart_uploads(prefix) == []

    # A PUT that was still in flight lands after the first purge; the second removes it.
    await upload(late_slot, late_content)
    assert len(objects_under(storage, prefix)) == 1
    async with sessionmaker() as db:
        second = await purge.purge_project(db, storage, project_id)
    assert (second.objects, second.uploads) == (1, 0)
    assert objects_under(storage, prefix) == []

    # The chains outlive the project, with the deletion in both.
    project_chain = await actions(superadmin, f"{url}/audit")
    assert project_chain[0] == "project.create" and project_chain[-1] == "project.delete"
    assert (await actions(superadmin, "/v1/admin/audit"))[-1] == "project.delete"
    exported = await superadmin.get("/v1/admin/audit/export", params={"project": str(project_id)})
    lines = [json.loads(line) for line in exported.text.splitlines()]
    assert lines[-1]["verified"] is True
    assert_no_ciphertext([line for line in lines if line["type"] == "event"], console.secrets)


async def test_purge_refuses_a_live_project(
    data: Any,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
    storage: Storage,
) -> None:
    async with sessionmaker() as db:
        with pytest.raises(RuntimeError, match="still exists"):
            await purge.purge_project(db, storage, data.ring.setup.id)


# --- Sweep ------------------------------------------------------------------------------------


async def test_sweep_purges_tombstones_orphans_and_stale_uploads(
    lab: Lab,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
    storage: Storage,
    settings: Settings,
) -> None:
    tree = await lab.tree()
    series = tree.series[0]
    http = lab.annotator.http
    source = await lab.asset(series)
    kept_mask = await lab.asset(series, role="derived", http=http)
    old_mask = await lab.asset(series, role="derived", http=http)
    orphan = await lab.asset(series, role="derived", http=http)
    fresh_orphan = await lab.asset(series, role="derived", http=http)
    # An old derived slot whose upload its creator re-issued just now: not an orphan.
    pending_body = asset_body(series, os.urandom(container_length(100)), role="derived")
    slots = await http.post(f"{lab.url}/assets", json={"assets": [pending_body]})
    assert slots.status_code == 201, slots.text
    pending = str(pending_body["id"])
    labelmap = await lab.annotate(http, "mask", "series", series, assets=[kept_mask])
    # A later revision drops the mask; earlier revisions keep their assets alive.
    revised = await lab.revise(http, labelmap, assets=[])
    assert revised.status_code == 201, revised.text
    gone = await lab.annotate(lab.other.http, "mask", "series", series, assets=[old_mask])
    assert (await lab.other.http.delete(f"{lab.url}/annotations/{gone['id']}")).status_code == 204
    assert (await lab.admin.delete(f"{lab.url}/assets/{source}")).status_code == 204

    day_ago = datetime.now(UTC) - timedelta(days=2)
    async with sessionmaker() as db:
        await db.execute(
            update(Asset)
            .where(Asset.id.in_([uuid.UUID(a) for a in (kept_mask, old_mask, orphan, pending)]))
            .values(created_at=day_ago)
        )
        await db.commit()

    async with sessionmaker() as db:
        tombstoned = await purge.tombstone_orphans(db)
        await db.commit()
    assert tombstoned == 2  # The deleted annotation's mask and the unreferenced one.
    states = {}
    async with sessionmaker() as db:
        for asset_id in (kept_mask, old_mask, orphan, fresh_orphan, source, pending):
            row = await db.get(Asset, uuid.UUID(asset_id))
            assert row is not None
            states[asset_id] = row.deleted_at is not None
    assert states == {
        kept_mask: False,
        old_mask: True,
        orphan: True,
        fresh_orphan: False,
        source: True,
        pending: False,
    }
    del states[pending]  # The abandoned-upload rule's, by when its URLs were last issued.
    events = await actions(lab.admin, f"{lab.url}/audit")
    assert events[-2:] == ["asset.delete", "asset.delete"]

    # Objects go once upload URLs issued for them have expired.
    async with sessionmaker() as db:
        assert await purge.purge_assets(db, storage, purge.upload_grace(settings)) == 0
    async with sessionmaker() as db:
        assert await purge.purge_assets(db, storage, timedelta(0)) == 3
    for asset_id, deleted in states.items():
        key = f"p/{lab.data.ring.setup.id}/a/{asset_id}"
        assert (await storage.head(key) is None) is deleted, asset_id
        async with sessionmaker() as db:
            row = await db.get(Asset, uuid.UUID(asset_id))
            assert row is not None and (row.purged_at is not None) is deleted
    async with sessionmaker() as db:
        assert await purge.purge_assets(db, storage, timedelta(0)) == 0
    # Tombstones stay listed for clients that sync.
    since = (datetime.now(UTC) - timedelta(minutes=5)).isoformat()
    synced = await lab.admin.get(f"{lab.url}/assets", params={"updatedSince": since})
    assert source in {item["id"] for item in synced.json()["items"]}

    # Multipart uploads older than a day are aborted.
    key = f"p/{lab.data.ring.setup.id}/a/{uuid.uuid7()}"
    stale = await storage.create_multipart_upload(key)
    # Only this project's prefix: the dev bucket is shared.
    prefix = f"p/{lab.data.ring.setup.id}/"
    async with sessionmaker() as db:
        assert await purge.abort_stale_uploads(db, storage, prefix=prefix) == 0
        later = datetime.now(UTC) + timedelta(days=2)
        assert await purge.abort_stale_uploads(db, storage, later, prefix) >= 1
    remaining = {u["UploadId"] for u in await storage.list_multipart_uploads(key)}
    assert stale not in remaining


# --- Health -----------------------------------------------------------------------------------


async def test_instance_health(
    superadmin: httpx2.AsyncClient, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    response = await superadmin.get("/v1/admin/health")
    assert response.status_code == 200, response.text
    health = response.json()
    assert health["database"]["status"] == "ok" and health["storage"]["status"] == "ok"
    assert health["email"]["status"] == "ok"
    assert health["migrations"]["pending"] is False
    assert health["migrations"]["current"] == health["migrations"]["heads"]
    # The superadmin's sign-in code is queued; no worker runs in the tests.
    assert health["queue"]["due"] >= 1 and health["queue"]["workers"] == 0
    assert health["queue"]["status"] == "no-worker" and health["status"] == "degraded"
    assert health["version"]

    async with sessionmaker() as db:
        await db.execute(text("INSERT INTO procrastinate_workers DEFAULT VALUES"))
        await db.execute(text("UPDATE alembic_version SET version_num = '0009'"))
        await db.commit()
    try:
        health = (await superadmin.get("/v1/admin/health")).json()
        assert health["queue"]["workers"] == 1 and health["queue"]["status"] == "ok"
        assert health["migrations"]["pending"] is True and health["status"] == "degraded"
    finally:
        async with sessionmaker() as db:
            heads = health["migrations"]["heads"]
            await db.execute(text("UPDATE alembic_version SET version_num = :v"), {"v": heads[0]})
            await db.commit()


async def test_health_reports_storage_use_the_export_worker_and_the_last_backup(
    app: FastAPI, superadmin: httpx2.AsyncClient, settings: Settings
) -> None:
    health = (await superadmin.get("/v1/admin/health")).json()
    use = health["storageUse"]
    assert use["usedBytes"] >= 0 and use["allocatedBytes"] >= 0
    assert health["exportWorker"]["status"] in ("ok", "not-seen")
    before = health["backup"]["lastAt"]

    await admin.record_backup(settings)
    health = (await superadmin.get("/v1/admin/health")).json()
    assert health["backup"]["lastAt"] is not None and health["backup"]["lastAt"] != before

    app.dependency_overrides[get_app_settings] = lambda: settings.model_copy(
        update={"export_worker_token": None}
    )
    try:
        health = (await superadmin.get("/v1/admin/health")).json()
    finally:
        app.dependency_overrides.pop(get_app_settings)
    assert health["exportWorker"] == {"status": "off", "seenAt": None, "version": None}


async def test_health_reports_an_unreachable_smtp_server(
    app: FastAPI, superadmin: httpx2.AsyncClient, settings: Settings
) -> None:
    app.dependency_overrides[get_app_settings] = lambda: settings.model_copy(
        update={"smtp_port": 1}
    )
    try:
        health = (await superadmin.get("/v1/admin/health")).json()
    finally:
        app.dependency_overrides.pop(get_app_settings)
    assert (health["email"]["status"], health["email"]["latencyMs"]) == ("unavailable", None)
    assert health["status"] == "degraded"


# --- Audit export -----------------------------------------------------------------------------


async def test_audit_export_records_the_heads(
    lab: Lab,  # noqa: F811
    superadmin: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    project_id = lab.data.ring.setup.id
    tree = await lab.tree()
    finding = await lab.annotate(
        lab.annotator.http, "finding", "series", tree.series[0], status="submitted"
    )
    reason = encrypted_text()
    await historic_verdict(sessionmaker, lab, finding, reason)
    await superadmin.patch(f"/v1/admin/projects/{project_id}/quotas", json={"members": 40})

    response = await superadmin.get("/v1/admin/audit/export", params={"project": str(project_id)})
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("application/x-ndjson")
    assert "attachment" in response.headers["content-disposition"]
    header, *events, end = [json.loads(line) for line in response.text.splitlines()]
    assert (header["type"], header["format"], header["version"]) == (
        "header",
        "ygg-audit-export",
        1,
    )
    assert header["chain"] == str(project_id)
    members_view = (await lab.admin.get(f"{lab.url}/audit", params={"limit": 1000})).json()
    assert [event["seq"] for event in events] == [event["seq"] for event in members_view]
    head = header["heads"][str(project_id)]
    assert (head["seq"], head["hash"]) == (members_view[-1]["seq"], members_view[-1]["hash"])
    instance = (await superadmin.get("/v1/admin/audit", params={"limit": 1000})).json()
    assert header["heads"]["instance"]["hash"] == instance[-1]["hash"]
    assert end == {"type": "end", "events": len(events), "verified": True, "brokenAt": None}
    for line, event in zip(events, members_view, strict=True):
        assert (line["prevHash"], line["hash"], line["action"]) == (
            event["prevHash"],
            event["hash"],
            event["action"],
        )
        assert line["hasReason"] is (event["reason"] is not None)
    assert any(line["hasReason"] for line in events)
    assert reason["enc"] not in response.text
    paged = (
        await superadmin.get(f"/v1/admin/projects/{project_id}/audit", params={"limit": 2})
    ).json()
    assert [event["seq"] for event in paged] == [1, 2]
    assert "reason" not in paged[0]
    # Newest first, a page at a time from the head, for the console's viewer.
    last = members_view[-1]["seq"]
    newest = (
        await superadmin.get(
            f"/v1/admin/projects/{project_id}/audit", params={"order": "desc", "limit": 2}
        )
    ).json()
    assert [event["seq"] for event in newest] == [last, last - 1]
    older = (
        await superadmin.get(
            f"/v1/admin/projects/{project_id}/audit",
            params={"order": "desc", "before": last - 1, "limit": 1000},
        )
    ).json()
    assert [event["seq"] for event in older] == list(range(last - 2, 0, -1))
    newest_instance = (
        await superadmin.get("/v1/admin/audit", params={"order": "desc", "limit": 1})
    ).json()
    assert newest_instance[0]["seq"] == instance[-1]["seq"]
    assert all("reason" not in event and "hasReason" in event for event in instance)

    instance_export = await superadmin.get("/v1/admin/audit/export")
    header, *events, end = [json.loads(line) for line in instance_export.text.splitlines()]
    assert header["chain"] == "instance" and set(header["heads"]) == {"instance"}
    assert [line["action"] for line in events] == [event["action"] for event in instance]
    assert end["verified"] is True

    # Tampering shows in the next export.
    async with sessionmaker() as db:
        await db.execute(
            text("UPDATE audit_events SET action = 'tampered' WHERE project_id = :id AND seq = 3"),
            {"id": project_id},
        )
        await db.commit()
    tampered = await superadmin.get("/v1/admin/audit/export", params={"project": str(project_id)})
    end = json.loads(tampered.text.splitlines()[-1])
    assert (end["verified"], end["brokenAt"]) == (False, 3)


# --- Metrics ----------------------------------------------------------------------------------


async def test_metrics_need_the_token(
    app: FastAPI, client: httpx2.AsyncClient, settings: Settings, new_project: NewProject
) -> None:
    await new_project()
    disabled = await client.get("/metrics")
    assert disabled.status_code == 404
    token = "m" * 40
    app.dependency_overrides[get_app_settings] = lambda: settings.model_copy(
        update={"metrics_token": SecretStr(token)}
    )
    try:
        missing = await client.get("/metrics")
        wrong = await client.get("/metrics", headers={"Authorization": "Bearer " + "x" * 40})
        scraped = await client.get("/metrics", headers={"Authorization": f"Bearer {token}"})
    finally:
        app.dependency_overrides.pop(get_app_settings)
    assert missing.status_code == 401 and wrong.status_code == 401
    assert scraped.status_code == 200, scraped.text
    assert scraped.headers["content-type"].startswith("text/plain")
    body = scraped.text
    assert 'ygg_projects{status="shell"} 1.0' in body
    assert "ygg_users{" in body and "ygg_sessions " in body and "ygg_queue_workers 0.0" in body
    created = 'ygg_http_requests_total{method="POST",operation="admin_create_project",status="201"}'
    assert created in body
    assert 'operation="projects_post_genesis"' in body
    assert "ygg_build_info{" in body


async def test_sweep_runs_in_the_worker(
    lab: Lab,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
    storage: Storage,
) -> None:
    tree = await lab.tree()
    asset = await lab.asset(tree.series[0])
    assert (await lab.admin.delete(f"{lab.url}/assets/{asset}")).status_code == 204
    async with sessionmaker() as db:
        await db.execute(
            update(Asset)
            .where(Asset.id == uuid.UUID(asset))
            .values(deleted_at=datetime.now(UTC) - timedelta(hours=1))
        )
        # Only the sweep: queued emails would otherwise go out too.
        await db.execute(text("DELETE FROM procrastinate_jobs"))
        await jobs.defer(db, purge.purge_sweep, timestamp=0)
        await db.commit()

    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)

    async with sessionmaker() as db:
        status = await db.scalar(
            text("SELECT status::text FROM procrastinate_jobs WHERE task_name = :t"),
            {"t": "instance.purge_sweep"},
        )
        row = await db.get(Asset, uuid.UUID(asset))
    assert status in ("succeeded", None)  # Succeeded, or already pruned as a finished job.
    assert row is not None and row.purged_at is not None
    assert await storage.head(row.object_key) is None
