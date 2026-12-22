"""The processor API, part II: logs, output uploads and results.

As in `test_processors.py`, every request a test sends to the processor API and every response it
gets back is validated against `specs/processor/api/`. The processor side encrypts with the SDK's
`yggdrasil_processor.crypto`, and members read what it wrote back through the project API.
"""

import asyncio
import base64
import hashlib
import json
import os
import uuid
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import httpx2
import pytest
from conftest import SignIn
from fastapi import FastAPI
from signing import b64
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import TASKS, Lab, lab, manifest_text, member  # noqa: F401
from test_data import data  # noqa: F401
from test_manifests import publication
from test_members import Member
from test_processors import (  # noqa: F401
    FOREGROUND,
    THRESHOLD,
    VERSION,
    Bench,
    Proc,
    bench,
    processors_manifest,
    valid,
)
from test_projects import problem_type
from test_video_masks import FRAMES, VIDEO

from ygg_api.auth.sessions import get_app_settings
from ygg_api.processors.models import InputKind, Job, JobInput, JobTrigger
from ygg_api.projects.models import Project
from ygg_api.settings import Settings
from ygg_api.storage import Storage
from yggdrasil_processor.crypto import (
    HEADER_BYTES,
    BoundContext,
    Output,
    decrypt_asset,
    encrypt_asset,
    open_bound_object,
    open_key,
    random_object_key,
    record_hash,
    seal_bound_object,
    seal_key,
    sign_output,
    verify_output_signature,
)

MIB = 1024 * 1024
MASK = f"mask@{VERSION}"
LABELMAP = "ygg.segmentation.labelmap@1"
PARAMETERS_HASH = hashlib.sha256(b'{"threshold":300}').hexdigest()


@dataclass
class Run:
    """A job a processor claimed: it seals what it writes to the epoch key of its context."""

    proc: Proc
    lease: dict[str, Any]
    public_key: bytes
    epoch: int
    project: str
    root: bytes
    """The log root the processor verified; its output signatures are made for it."""
    keys: dict[str, bytes] = field(default_factory=dict)
    """The random key of every object it sealed, by object ID."""

    @property
    def job(self) -> str:
        return str(self.lease["job"])

    def path(self, suffix: str) -> str:
        return f"/jobs/{self.job}{suffix}"

    def sign(
        self, type_: str, object_id: str, sealed_key: bytes, content: bytes, revision: int = 0
    ) -> str:
        """The output signature (specs/ygg1 §6.2) under the processor's registered key."""
        output = Output(self.proc.id, type_, object_id, self.epoch, sealed_key, content, revision)
        return b64(sign_output(bytes(self.proc.keys.signing), self.root, output))

    def sealed(
        self, object_id: str, plaintext: bytes, context: BoundContext, revision: int = 0
    ) -> dict[str, Any]:
        """A signed `SealedPayload`, as the SDK writes it (YGG1 1.1)."""
        key = random_object_key()
        self.keys[object_id] = key
        sealed_key = seal_key(
            self.public_key, key, purpose="object-key", subject_id=object_id, epoch=1
        )
        ciphertext = seal_bound_object(
            key, plaintext, context, object_id=object_id, revision=revision
        )
        return {
            "epoch": self.epoch,
            "sealedKey": b64(sealed_key),
            "ciphertext": b64(ciphertext),
            "signature": self.sign(context.type, object_id, sealed_key, ciphertext, revision),
        }

    def verify(
        self,
        type_: str,
        object_id: str,
        stored: dict[str, Any],
        content: bytes,
        revision: int = 0,
    ) -> None:
        """What a member's client checks of an output it reads back: its signature (§6.2)."""
        assert stored.get("signature"), f"{type_} {object_id} comes back without its signature"
        output = Output(
            self.proc.id,
            type_,
            object_id,
            int(stored["epoch"]),
            base64.b64decode(stored["sealedKey"]),
            content,
            revision,
        )
        verify_output_signature(
            self.proc.keys.ed25519, self.root, output, base64.b64decode(stored["signature"])
        )

    @property
    def log_context(self) -> BoundContext:
        return BoundContext.job_log(self.project, self.job)

    async def log(self, *lines: tuple[int, str], lease: str | None = None) -> httpx2.Response:
        entries = []
        for seq, message in lines:
            line_id = str(uuid.uuid7())
            content = json.dumps({"level": "info", "message": message, "progress": 0.5})
            valid("job-log-entry", json.loads(content))
            entries.append(
                {
                    "id": line_id,
                    "seq": seq,
                    "time": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                    "content": self.sealed(line_id, content.encode(), self.log_context),
                }
            )
        body = {"lease": lease or self.lease["lease"], "entries": entries}
        return await self.proc.post(self.path("/logs"), body, payload="job-log-request")

    def container(self, asset_id: str, plaintext: bytes) -> tuple[bytes, dict[str, Any]]:
        """The encrypted asset and its upload request entry (without the target)."""
        key = random_object_key()
        self.keys[asset_id] = key
        container = b"".join(
            encrypt_asset(
                key,
                asset_id,
                epoch=1,
                key_mode="sealed",
                plaintext_length=len(plaintext),
                source=[plaintext],
            )
        )
        sealed_key = seal_key(
            self.public_key, key, purpose="object-key", subject_id=asset_id, epoch=1
        )
        entry = {
            "id": asset_id,
            "size": len(container),
            "sha256": hashlib.sha256(container).hexdigest(),
            "chunkSize": 65536,
            "epoch": self.epoch,
            "sealedKey": b64(sealed_key),
            "signature": self.sign("asset", asset_id, sealed_key, container[:HEADER_BYTES]),
        }
        return container, entry

    async def slots(self, *entries: dict[str, Any]) -> httpx2.Response:
        body = {"lease": self.lease["lease"], "assets": list(entries)}
        response = await self.proc.post(self.path("/uploads"), body, payload="upload-request")
        if response.status_code == 200:
            valid("upload-response", response.json())
        return response

    async def complete(self, *asset_ids: str) -> httpx2.Response:
        body = {"lease": self.lease["lease"], "assets": list(asset_ids)}
        return await self.proc.post(
            self.path("/uploads:complete"), body, payload="upload-complete-request"
        )

    async def upload(self, target: dict[str, str], plaintext: bytes = b"mask voxels" * 100) -> str:
        """Request a slot, PUT the container and complete it; returns the asset ID."""
        asset_id = str(uuid.uuid7())
        container, entry = self.container(asset_id, plaintext)
        slots = await self.slots({**entry, "target": target})
        assert slots.status_code == 200, slots.text
        await put(slots.json()["slots"][0], container)
        done = await self.complete(asset_id)
        assert done.status_code == 204, done.text
        return asset_id

    def result(
        self,
        target: dict[str, str],
        assets: list[str] | None = None,
        *,
        task: str = MASK,
        type_: str = LABELMAP,
        annotation_id: str | None = None,
    ) -> dict[str, Any]:
        annotation_id = annotation_id or str(uuid.uuid7())
        payload = {"body": {"labels": ["tumour"], "mask": {"asset": assets[0] if assets else None}}}
        result: dict[str, Any] = {
            "id": annotation_id,
            "task": task,
            "type": type_,
            "target": target,
            "parametersHash": PARAMETERS_HASH,
            "payload": self.sealed(
                annotation_id,
                json.dumps(payload).encode(),
                BoundContext.annotation_payload(self.project, target["kind"], target["id"], task),
                revision=1,
            ),
        }
        if assets:
            result["assets"] = assets
        return result

    async def results(self, *annotations: dict[str, Any]) -> httpx2.Response:
        body = {"lease": self.lease["lease"], "annotations": list(annotations)}
        response = await self.proc.post(self.path("/results"), body, payload="results-request")
        if response.status_code == 200:
            valid("results-response", response.json())
        return response

    async def finish(self) -> dict[str, Any]:
        response = await self.proc.post(
            self.path(":complete"), {"lease": self.lease["lease"]}, payload="complete-request"
        )
        assert response.status_code == 200, response.text
        valid("job", response.json())
        result: dict[str, Any] = response.json()
        return result


async def put(slot: dict[str, Any], content: bytes) -> None:
    async with httpx2.AsyncClient() as http:
        if slot["mode"] == "put":
            response = await http.put(slot["url"], content=content, headers=slot.get("headers"))
            assert response.status_code == 200, response.text
            return
        size = slot["partSize"]
        for part in slot["parts"]:
            start = (part["number"] - 1) * size
            response = await http.put(part["url"], content=content[start : start + size])
            assert response.status_code == 200, response.text


async def claimed(
    bench: Bench,  # noqa: F811
    proc: Proc,
    series: str,
    inputs: list[str],
    run_tag: str | None = None,
    runner: Member | None = None,
) -> Run:
    """A job on ``series`` (reading ``inputs``), claimed and running; of run ``run_tag``, started
    by the ring's admin unless ``runner``."""
    body = bench.job(proc, [series], inputs, signer=runner)
    created = await bench.create(
        {**body, "runTag": run_tag} if run_tag else body, runner.http if runner else None
    )
    assert created.status_code == 201, created.text
    lease = await proc.claim()
    assert lease is not None
    context = (await proc.get("/context")).json()
    genesis = (await proc.get("/log")).json()["entries"][0]["signed"]["record"]
    run = Run(
        proc,
        lease,
        base64.b64decode(context["epoch"]["publicKey"]),
        lease["epoch"],
        str(context["processor"]["project"]),
        record_hash(base64.b64decode(genesis)),
    )
    assert (await proc.beat(lease, "running")).status_code == 200
    return run


def series_target(series: str) -> dict[str, str]:
    return {"kind": "series", "id": series}


@pytest.fixture
def small_parts(app: FastAPI, settings: Settings) -> Iterator[Settings]:
    """Multipart from 6 MiB, in 5 MiB parts (the S3 minimum)."""
    changed = settings.model_copy(
        update={"upload_multipart_threshold_bytes": 6 * MIB, "upload_part_size_bytes": 5 * MIB}
    )
    app.dependency_overrides[get_app_settings] = lambda: changed
    yield changed
    app.dependency_overrides.pop(get_app_settings)


# --- End to end -------------------------------------------------------------------------------


async def test_job_end_to_end(bench: Bench) -> None:  # noqa: F811
    """Claim → logs → upload → results → complete; members read everything back."""
    proc = await bench.register()
    series, assets = await bench.series_with_assets()
    run = await claimed(bench, proc, series, [series, *assets])

    # Logs: idempotent by seq.
    assert (await run.log((0, "loading"), (1, "thresholding"))).status_code == 204
    assert (await run.log((1, "a retry"), (0, "another"))).status_code == 204
    assert (await run.log((2, "writing"))).status_code == 204
    page = await bench.admin.get(f"{bench.url}/jobs/{run.job}/logs", params={"limit": 2})
    assert page.status_code == 200, page.text
    first = page.json()
    assert [line["seq"] for line in first["items"]] == [0, 1] and first["next"] == 1
    rest = (
        await bench.admin.get(f"{bench.url}/jobs/{run.job}/logs", params={"after": first["next"]})
    ).json()
    assert [line["seq"] for line in rest["items"]] == [2] and rest["next"] is None
    epoch_key = bytes(bench.ring.epochs[1])
    messages = []
    for line in [*first["items"], *rest["items"]]:
        content = line["content"]
        ciphertext = base64.b64decode(content["ciphertext"])
        run.verify("job-log", line["id"], content, ciphertext)
        key = open_key(
            epoch_key,
            base64.b64decode(content["sealedKey"]),
            purpose="object-key",
            subject_id=line["id"],
            epoch=1,
        )
        entry = json.loads(
            open_bound_object(key, ciphertext, run.log_context, object_id=line["id"])
        )
        valid("job-log-entry", entry)
        messages.append(entry["message"])
    assert messages == ["loading", "thresholding", "writing"]

    # Upload: the first request moves the job to `uploading`.
    plaintext = os.urandom(70_000)
    asset_id = str(uuid.uuid7())
    container, entry = run.container(asset_id, plaintext)
    slots = await run.slots({**entry, "target": series_target(series)})
    assert slots.status_code == 200, slots.text
    slot = slots.json()["slots"][0]
    assert (slot["asset"], slot["mode"]) == (asset_id, "put")
    assert (await proc.beat(run.lease)).json()["status"] == "uploading"
    early = await run.complete(asset_id)
    assert (early.status_code, problem_type(early)) == (409, "upload-incomplete")
    again = await run.slots({**entry, "target": series_target(series)})
    assert again.status_code == 200, again.text
    await put(again.json()["slots"][0], container)
    assert (await run.complete(asset_id)).status_code == 204
    assert (await run.complete(asset_id)).status_code == 204
    repeated = await run.slots({**entry, "target": series_target(series)})
    assert (repeated.status_code, problem_type(repeated)) == (422, "already-uploaded")

    # Results: a proposal with the provenance the server sets.
    result = run.result(series_target(series), [asset_id])
    posted = await run.results(result)
    assert posted.status_code == 200, posted.text
    (stored,) = posted.json()["annotations"]
    assert stored["id"] == result["id"]
    assert (stored["status"], stored["revision"], stored["task"]) == ("proposal", 1, MASK)
    assert stored["provenance"] == {
        "actor": {"kind": "processor", "id": "threshold", "version": "1.0.0"},
        "job": run.job,
        "method": "automatic",
        "parametersHash": PARAMETERS_HASH,
    }
    again_posted = await run.results(result)
    assert (again_posted.status_code, again_posted.json()) == (200, posted.json())

    done = await run.finish()
    assert done["status"] == "succeeded"
    assert done["outputs"] == [asset_id, result["id"]]
    listed = (await bench.admin.get(f"{bench.url}/jobs")).json()["items"]
    assert listed[0]["outputs"] == [asset_id, result["id"]]
    # Members get the sealed parameters and the hashes results state, to compare (L20).
    detail = (await bench.admin.get(f"{bench.url}/jobs/{run.job}")).json()
    assert detail["statedParametersHashes"] == [PARAMETERS_HASH]
    assert detail["parameters"] is not None and set(detail["parameters"]) == {
        "id",
        "epoch",
        "key",
        "ciphertext",
    }

    # Members see the proposal and open its payload and mask with the epoch key.
    annotation = (await bench.admin.get(f"{bench.url}/annotations/{result['id']}")).json()
    assert (annotation["status"], annotation["assets"]) == ("proposal", [asset_id])
    sealed = annotation["payload"]
    assert (sealed["keyMode"], sealed["epoch"]) == ("sealed", 1)
    run.verify(
        "annotation-payload",
        result["id"],
        sealed,
        base64.b64decode(sealed["enc"]),
        revision=1,
    )
    payload_key = open_key(
        epoch_key,
        base64.b64decode(sealed["sealedKey"]),
        purpose="object-key",
        subject_id=result["id"],
        epoch=1,
    )
    body = open_bound_object(
        payload_key,
        base64.b64decode(sealed["enc"]),
        BoundContext.annotation_payload(run.project, "series", series, MASK),
        object_id=result["id"],
        revision=1,
    )
    assert json.loads(body)["body"]["mask"]["asset"] == asset_id
    row = (await bench.admin.get(f"{bench.url}/assets/{asset_id}")).json()
    assert (row["role"], row["state"], row["seriesId"]) == ("derived", "complete", series)
    assert (row["encMeta"]["enc"], row["encMeta"]["keyMode"]) == ("", "sealed")
    asset_key = open_key(
        epoch_key,
        base64.b64decode(row["encMeta"]["sealedKey"]),
        purpose="object-key",
        subject_id=asset_id,
        epoch=1,
    )
    url = (
        await bench.admin.post(f"{bench.url}/assets/downloads", json={"ids": [asset_id]})
    ).json()["downloads"][0]["url"]
    async with httpx2.AsyncClient() as http:
        downloaded = (await http.get(url)).content
    run.verify("asset", asset_id, {**row["encMeta"], **row}, downloaded[:HEADER_BYTES])
    assert decrypt_asset(asset_key, asset_id, downloaded) == plaintext

    actions = await bench.actions()
    tail = [a for a in actions if a.startswith(("job.", "annotation."))]
    assert tail[-4:] == ["job.grant", "job.claim", "annotation.create", "job.complete"]
    assert actions.count("asset.upload") == len(assets) + 1

    # A per-job lease that grants the output to a job (contracts 1.27.0): `writtenBy`
    # repeats the sealed key the processor signed, which the grant replaces.
    # (As if a verified payload had named it: the row is added as the client's grant would be.)
    second = await bench.queued(proc, [series], [series, *assets])
    async with bench.sessionmaker() as db:
        db.add(
            JobInput(
                job_id=uuid.UUID(second),
                object_id=uuid.UUID(asset_id),
                kind=InputKind.ASSET,
                epoch=1,
                grant=os.urandom(80),
            )
        )
        await db.commit()
    lease = await proc.claim()
    assert lease is not None
    (granted,) = [o for o in lease["objects"] if o.get("id") == asset_id]
    assert "grant" in granted["key"]
    assert granted["writtenBy"]["sealedKey"] == row["encMeta"]["sealedKey"]
    assert granted["writtenBy"]["processor"] == proc.id


async def test_failure_details_reach_members(bench: Bench) -> None:  # noqa: F811
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    run = await claimed(bench, proc, series, [series, *assets])
    error_id = str(uuid.uuid7())
    content = json.dumps({"level": "error", "message": "out of memory"}).encode()
    error = {"id": error_id, "content": run.sealed(error_id, content, run.log_context)}
    body = {"lease": run.lease["lease"], "error": error}
    failed = await proc.post(run.path(":fail"), body, payload="fail-request")
    assert failed.status_code == 200, failed.text
    detail = (await bench.admin.get(f"{bench.url}/jobs/{run.job}")).json()
    assert detail["status"] == "failed"
    assert detail["error"] == body["error"]
    assert (await bench.admin.get(f"{bench.url}/jobs/{run.job}/logs")).json() == {
        "items": [],
        "next": None,
    }


async def test_multipart_output(bench: Bench, small_parts: Settings) -> None:  # noqa: F811
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    run = await claimed(bench, proc, series, [series, *assets])
    asset_id = str(uuid.uuid7())
    container, entry = run.container(asset_id, os.urandom(7 * MIB))
    slots = await run.slots({**entry, "target": series_target(series)})
    assert slots.status_code == 200, slots.text
    slot = slots.json()["slots"][0]
    assert (slot["mode"], slot["partSize"], len(slot["parts"])) == ("multipart", 5 * MIB, 2)
    await put(slot, container)
    assert (await run.complete(asset_id)).status_code == 204
    posted = await run.results(run.result(series_target(series), [asset_id]))
    assert posted.status_code == 200, posted.text


async def test_output_urls_store_only_the_declared_bytes(
    bench: Bench,  # noqa: F811
    storage: Storage,
    small_parts: Settings,
) -> None:
    """Processor slots are bound like members' (review finding M6): a PUT URL signs the
    container's length and SHA-256, a part URL its length, and completion checks the digest."""
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    run = await claimed(bench, proc, series, [series, *assets])
    small_id, big_id = str(uuid.uuid7()), str(uuid.uuid7())
    small, small_entry = run.container(small_id, b"mask voxels" * 100)
    big, big_entry = run.container(big_id, os.urandom(7 * MIB))
    target = series_target(series)
    slots = await run.slots({**small_entry, "target": target}, {**big_entry, "target": target})
    assert slots.status_code == 200, slots.text
    single, multi = slots.json()["slots"]
    checksum = base64.b64encode(hashlib.sha256(small).digest()).decode()
    assert single["headers"] == {
        "Content-Type": "application/octet-stream",
        "x-amz-checksum-sha256": checksum,
    }

    async def refused(url: str, content: bytes, headers: dict[str, str] | None = None) -> bool:
        async with httpx2.AsyncClient() as http:
            try:
                response = await http.put(url, content=content, headers=headers)
            except httpx2.TransportError:
                return True  # Storage closed the connection on the oversized body.
        return response.status_code in {400, 403}

    assert await refused(single["url"], small + os.urandom(MIB), single["headers"])
    assert await refused(single["url"], os.urandom(len(small)), single["headers"])
    assert await refused(multi["parts"][0]["url"], big[: 6 * MIB])

    # Bytes that got past the URLs (here through the internal client) fail completion.
    key = f"p/{bench.ring.setup.id}/a/{small_id}"
    await asyncio.to_thread(
        storage.client.put_object, Bucket=storage.bucket, Key=key, Body=os.urandom(len(small))
    )
    mismatch = await run.complete(small_id)
    assert (mismatch.status_code, problem_type(mismatch)) == (409, "checksum-mismatch")
    assert await storage.head(key) is None

    await put(single, small)
    await put(multi, big)
    assert (await run.complete(small_id, big_id)).status_code == 204


# --- Checks -----------------------------------------------------------------------------------


async def test_uploads_are_checked(bench: Bench) -> None:  # noqa: F811
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    other = (await bench.lab.tree()).series[0]
    tree = await bench.lab.tree()
    run = await claimed(bench, proc, series, [series, *assets])

    def entry(**changes: Any) -> dict[str, Any]:
        _, made = run.container(str(uuid.uuid7()), b"x" * 10)
        return {**made, "target": series_target(series), **changes}

    async def refused(item: dict[str, Any]) -> tuple[int, str]:
        response = await run.slots(item)
        return response.status_code, problem_type(response)

    assert await refused(entry(target=series_target(other))) == (422, "invalid-output")
    assert await refused(entry(target={"kind": "patient", "id": tree.patient})) == (
        422,
        "invalid-output",
    )
    assert await refused(entry(target=series_target(str(uuid.uuid7())))) == (
        422,
        "invalid-output",
    )
    assert await refused(entry(epoch=2)) == (409, "epoch-mismatch")
    assert await refused(entry(chunkSize=1024)) == (422, "invalid-chunk-size")
    assert await refused(entry(size=40)) == (422, "invalid-size")
    duplicate = entry()
    response = await run.slots(duplicate, duplicate)
    assert (response.status_code, problem_type(response)) == (422, "duplicate-id")

    # An asset of the job's series counts as inside it; the asset is filed under its series.
    inside = entry(target={"kind": "asset", "id": assets[0]})
    assert (await run.slots(inside)).status_code == 200
    # Reusing the ID differently is a conflict.
    assert await refused({**inside, "target": series_target(series)}) == (409, "id-taken")

    # The quota counts pending outputs.
    async with bench.sessionmaker() as db:
        await db.execute(
            update(Project).where(Project.id == bench.ring.setup.id).values(quota_storage_bytes=1)
        )
        await db.commit()
    assert await refused(entry()) == (409, "quota-exceeded")

    unknown = await run.complete(str(uuid.uuid7()))
    assert (unknown.status_code, problem_type(unknown)) == (422, "unknown-asset")
    # A member's asset is not the job's.
    mine = await run.complete(assets[0])
    assert (mine.status_code, problem_type(mine)) == (422, "unknown-asset")


async def test_results_are_checked(bench: Bench) -> None:  # noqa: F811
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    other_series, other_assets = await bench.series_with_assets(1)
    run = await claimed(bench, proc, series, [series, *assets])
    target = series_target(series)

    async def refused(item: dict[str, Any]) -> tuple[int, str]:
        response = await run.results(item)
        return response.status_code, problem_type(response)

    # Another job's asset (the processor's own, for another target).
    await bench.queued(proc, [other_series], [other_series, *other_assets])
    other_lease = await proc.claim()
    assert other_lease is not None
    other_run = Run(proc, other_lease, run.public_key, 1, run.project, run.root)
    foreign = await other_run.upload(series_target(other_series))
    assert await refused(run.result(target, [foreign])) == (422, "invalid-output")
    # An asset this job requested for another target.
    elsewhere = await run.upload({"kind": "asset", "id": assets[0]})
    assert await refused(run.result(target, [elsewhere])) == (422, "invalid-output")
    # An asset not completed.
    pending_id = str(uuid.uuid7())
    _, pending = run.container(pending_id, b"y" * 10)
    assert (await run.slots({**pending, "target": target})).status_code == 200
    assert await refused(run.result(target, [pending_id])) == (409, "upload-incomplete")
    # Tasks outside the lease's outputs, a type other than the task's, targets outside the job.
    assert await refused(
        run.result(target, task=f"finding@{VERSION}", type_="ygg.classification.single@1")
    ) == (422, "invalid-output")
    assert await refused(run.result(target, type_="ygg.geometry.box@1")) == (
        422,
        "invalid-output",
    )
    assert await refused(run.result(series_target(other_series))) == (422, "invalid-output")
    assert await refused(run.result({"kind": "asset", "id": assets[0]})) == (
        422,
        "invalid-output",
    )
    # A task ref of a manifest version that lacks the task.
    assert await refused(run.result(target, task="mask@1")) == (422, "invalid-output")

    # The good one, then a different body under its ID.
    asset_id = await run.upload(target)
    good = run.result(target, [asset_id])
    assert (await run.results(good)).status_code == 200
    changed = {**good, "parametersHash": hashlib.sha256(b"").hexdigest()}
    assert await refused(changed) == (409, "id-taken")
    assert await refused(run.result(target, annotation_id=asset_id)) == (409, "id-taken")

    # A stale epoch: the project rotated since the processor read its context.
    await bench.ring.rotate()
    late = run.result(target)
    assert await refused(late) == (409, "epoch-mismatch")
    logged = await run.log((0, "late"))
    assert (logged.status_code, problem_type(logged)) == (409, "epoch-mismatch")
    _, stale = run.container(str(uuid.uuid7()), b"z")
    slots = await run.slots({**stale, "target": target})
    assert (slots.status_code, problem_type(slots)) == (409, "epoch-mismatch")

    # A lost lease fences every output route.
    await bench.expire(run.job)
    lost = await run.results(run.result(target))
    assert (lost.status_code, problem_type(lost)) == (409, "lease-lost")
    lost_log = await run.log((5, "lost"))
    assert (lost_log.status_code, problem_type(lost_log)) == (409, "lease-lost")


async def test_reruns_supersede_proposals(bench: Bench) -> None:  # noqa: F811
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    target = series_target(series)

    async def run_once() -> tuple[Run, str]:
        run = await claimed(bench, proc, series, [series, *assets])
        asset_id = await run.upload(target)
        result = run.result(target, [asset_id])
        posted = await run.results(result)
        assert posted.status_code == 200, posted.text
        return run, str(result["id"])

    first_run, _ = await run_once()
    await first_run.finish()
    # Re-running replaces the proposal, which no member took over.
    second_run, second = await run_once()
    await second_run.finish()
    live = (await bench.admin.get(f"{bench.url}/annotations", params={"targetId": series})).json()
    assert [item["id"] for item in live["items"]] == [second]
    assert "annotation.delete" in await bench.actions()

    # And again: every run replaces the proposals of the one before.
    third_run, third = await run_once()
    await third_run.finish()
    live = (await bench.admin.get(f"{bench.url}/annotations", params={"targetId": series})).json()
    assert [item["id"] for item in live["items"]] == [third]

    # A run under a new lease of the same job supersedes the results of the lost one.
    run = await claimed(bench, proc, series, [series, *assets])
    lost_asset = await run.upload(target)
    lost = run.result(target, [lost_asset])
    assert (await run.results(lost)).status_code == 200
    await bench.expire(run.job)
    await bench.run_expiry()
    retry_lease = await proc.claim()
    assert retry_lease is not None and retry_lease["job"] == run.job
    retry = Run(proc, retry_lease, run.public_key, 1, run.project, run.root)
    retry_asset = await retry.upload(target)
    again = retry.result(target, [retry_asset])
    assert (await retry.results(again)).status_code == 200
    live = (await bench.admin.get(f"{bench.url}/annotations", params={"targetId": series})).json()
    assert [item["id"] for item in live["items"]] == [again["id"]]


async def test_jobs_of_other_runs_keep_their_proposals(bench: Bench) -> None:  # noqa: F811
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    target = series_target(series)
    haiku = hashlib.sha256(b"haiku").hexdigest()
    sonnet = hashlib.sha256(b"sonnet").hexdigest()

    async def run_once(run_tag: str | None) -> str:
        run = await claimed(bench, proc, series, [series, *assets], run_tag)
        asset_id = await run.upload(target)
        result = run.result(target, [asset_id])
        posted = await run.results(result)
        assert posted.status_code == 200, posted.text
        await run.finish()
        return str(result["id"])

    async def live() -> set[str]:
        listed = await bench.admin.get(f"{bench.url}/annotations", params={"targetId": series})
        return {item["id"] for item in listed.json()["items"]}

    first = await run_once(None)
    # A job of another run: its proposal stands beside the first one.
    second = await run_once(haiku)
    assert await live() == {first, second}
    # A later job replaces the proposal of its own run only (a job without a tag: the empty run).
    third = await run_once(None)
    assert await live() == {second, third}
    fourth = await run_once(haiku)
    assert await live() == {third, fourth}
    await run_once(sonnet)

    # The runs as the project's admins see them, and the choice of the one annotators get.
    runs_url = f"{bench.url}/proposal-runs"
    listed = (await bench.admin.get(runs_url)).json()["processors"]
    (entry,) = [item for item in listed if item["runs"]]
    assert (entry["offered"], entry["default"]) == (None, "")
    assert [(run["run"], run["proposals"]) for run in entry["runs"]] == [
        ("", 1),
        (haiku, 1),
        (sonnet, 1),
    ]
    assert all(run["job"] for run in entry["runs"])
    chosen = await bench.admin.put(f"{runs_url}/{entry['entry']}", json={"run": haiku})
    assert chosen.status_code == 200, chosen.text
    assert chosen.json()["offered"] == haiku
    assert "processor.offer" in await bench.actions()
    unknown = await bench.admin.put(
        f"{runs_url}/{entry['entry']}", json={"run": hashlib.sha256(b"x").hexdigest()}
    )
    assert (unknown.status_code, problem_type(unknown)) == (422, "unknown-run")
    missing = await bench.admin.put(f"{runs_url}/no-such-entry", json={"run": None})
    assert (missing.status_code, problem_type(missing)) == (404, "not-found")
    back = await bench.admin.put(f"{runs_url}/{entry['entry']}", json={"run": None})
    assert back.json()["offered"] is None
    forbidden = await bench.lab.annotator.http.get(runs_url)
    assert forbidden.status_code == 403


async def test_members_see_the_runs_they_started(
    bench: Bench,  # noqa: F811
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    target = series_target(series)
    runner = await member(bench.lab.data, sign_in, flags={"canRunProcessors": True})

    async def run_once(tag: str, by: Member | None = None) -> tuple[str, str]:
        run = await claimed(
            bench, proc, series, [series, *assets], hashlib.sha256(tag.encode()).hexdigest(), by
        )
        asset_id = await run.upload(target)
        result = run.result(target, [asset_id])
        posted = await run.results(result)
        assert posted.status_code == 200, posted.text
        await run.finish()
        return str(result["id"]), run.job

    async def seen(http: httpx2.AsyncClient) -> set[str]:
        listed = await http.get(f"{bench.url}/annotations", params={"targetId": series})
        return {item["id"] for item in listed.json()["items"]}

    offered, _ = await run_once("default")
    others, _ = await run_once("other")
    mine, job = await run_once("mine", runner)
    # The offered run, and one's own; to everyone else one's own is another run.
    assert await seen(runner.http) == {offered, mine}
    assert await seen(bench.lab.annotator.http) == {offered}
    assert await seen(bench.admin) == {offered, others, mine}
    assert (await runner.http.get(f"{bench.url}/annotations/{mine}")).status_code == 200
    assert (await runner.http.get(f"{bench.url}/annotations/{others}")).status_code == 404
    # A job their browser started on an upload is the project's, not theirs.
    async with sessionmaker() as db:
        await db.execute(
            update(Job)
            .where(Job.id == uuid.UUID(job))
            .values(trigger=JobTrigger.ON_UPLOAD, trigger_target_id=uuid.UUID(series))
        )
        await db.commit()
    assert await seen(runner.http) == {offered}


async def test_members_dismiss_proposals(bench: Bench) -> None:  # noqa: F811
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    target = series_target(series)
    run = await claimed(bench, proc, series, [series, *assets])
    asset_id = await run.upload(target)
    result = run.result(target, [asset_id])
    assert (await run.results(result)).status_code == 200
    await run.finish()
    proposal = str(result["id"])

    url = f"{bench.url}/proposal-dismissals"
    annotator = bench.lab.annotator.http
    assert (await annotator.get(url)).json() == {"annotations": []}
    dismissed = await annotator.put(f"{url}/{proposal}")
    assert dismissed.status_code == 204, dismissed.text
    # Again: nothing changes.
    assert (await annotator.put(f"{url}/{proposal}")).status_code == 204
    assert (await annotator.get(url)).json() == {"annotations": [proposal]}
    assert (await bench.admin.get(url)).json() == {"annotations": []}
    counts = await bench.admin.get(f"{url}/counts")
    assert counts.json() == {"counts": [{"annotation": proposal, "readers": 1}]}
    assert (await annotator.get(f"{url}/counts")).status_code == 403
    assert (await bench.admin.put(f"{url}/{proposal}")).status_code == 204
    counts = await bench.admin.get(f"{url}/counts")
    assert counts.json()["counts"] == [{"annotation": proposal, "readers": 2}]
    actions = await bench.actions()
    assert actions.count("annotation.dismiss") == 2

    missing = await annotator.put(f"{url}/{uuid.uuid7()}")
    assert (missing.status_code, problem_type(missing)) == (404, "not-found")

    back = await annotator.delete(f"{url}/{proposal}")
    assert back.status_code == 204
    assert (await annotator.get(url)).json() == {"annotations": []}
    assert "annotation.restore" in await bench.actions()


async def test_auto_accept(bench: Bench) -> None:  # noqa: F811
    document = json.loads(processors_manifest(VERSION + 1))
    document["tasks"] = [
        {**task, "autoAccept": True} if task["id"] == "mask" else task for task in document["tasks"]
    ]
    text = json.dumps(document)
    published = await bench.admin.post(
        f"{bench.url}/manifests", json=publication(bench.ring.setup, text)
    )
    assert published.status_code == 201, published.text
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    run = await claimed(bench, proc, series, [series, *assets])
    assert run.lease["outputs"] == [{"output": "mask", "task": f"mask@{VERSION + 1}"}]
    asset_id = await run.upload(series_target(series))
    posted = await run.results(
        run.result(series_target(series), [asset_id], task=f"mask@{VERSION + 1}")
    )
    assert posted.status_code == 200, posted.text
    assert posted.json()["annotations"][0]["status"] == "submitted"
    await run.finish()
    # Progress counts members, as the queue does (since 1.65.0): the processor's answer is
    # submitted, yet completes no item before a member submits one.
    progress = (await bench.admin.get(f"{bench.url}/annotations/progress")).json()
    mask = {entry["task"]: entry for entry in progress["tasks"]}["mask"]
    assert (mask["completed"], mask["byStatus"]["submitted"]) == (0, 1)
    # A submitted result is an answer: a later run does not replace it.
    again = await claimed(bench, proc, series, [series, *assets])
    asset_id = await again.upload(series_target(series))
    blocked = await again.results(
        again.result(series_target(series), [asset_id], task=f"mask@{VERSION + 1}")
    )
    assert (blocked.status_code, problem_type(blocked)) == (409, "annotation-exists")


async def test_processor_writes_must_be_signed(bench: Bench) -> None:  # noqa: F811
    """Review finding M2: a sealed key proves nothing about its writer, so the server
    refuses a processor's log line, upload, result or failure details without its output
    signature (specs/ygg1 §6.2), stores the signature with the object and returns it to members,
    whose clients verify it."""
    proc = await bench.register()
    series, assets = await bench.series_with_assets(1)
    run = await claimed(bench, proc, series, [series, *assets])
    target = series_target(series)

    def unsigned(sealed: dict[str, Any]) -> dict[str, Any]:
        return {key: value for key, value in sealed.items() if key != "signature"}

    async def refused(path: str, body: dict[str, Any]) -> tuple[int, str]:
        # Valid against the contract (the field stays optional there for 1.0 documents).
        response = await proc.post(run.path(path), body)
        return response.status_code, problem_type(response)

    line_id = str(uuid.uuid7())
    line = {
        "id": line_id,
        "seq": 0,
        "time": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "content": unsigned(
            run.sealed(line_id, b'{"level":"info","message":"x"}', run.log_context)
        ),
    }
    body = {"lease": run.lease["lease"], "entries": [line]}
    valid("job-log-request", body)
    assert await refused("/logs", body) == (422, "validation")

    asset_id = str(uuid.uuid7())
    _, entry = run.container(asset_id, b"mask voxels" * 100)
    body = {"lease": run.lease["lease"], "assets": [{**unsigned(entry), "target": target}]}
    valid("upload-request", body)
    assert await refused("/uploads", body) == (422, "validation")

    signed_asset = await run.upload(target)
    result = run.result(target, [signed_asset])
    body = {
        "lease": run.lease["lease"],
        "annotations": [{**result, "payload": unsigned(result["payload"])}],
    }
    valid("results-request", body)
    assert await refused("/results", body) == (422, "validation")

    error_id = str(uuid.uuid7())
    error = run.sealed(error_id, b'{"level":"error","message":"x"}', run.log_context)
    body = {"lease": run.lease["lease"], "error": {"id": error_id, "content": unsigned(error)}}
    valid("fail-request", body)
    assert await refused(":fail", body) == (422, "validation")

    # Signed, everything goes through and comes back with its signature.
    assert (await run.log((0, "signed"))).status_code == 204
    assert (await run.results(result)).status_code == 200
    stored = (await bench.admin.get(f"{bench.url}/jobs/{run.job}/logs")).json()["items"][0]
    run.verify(
        "job-log",
        stored["id"],
        stored["content"],
        base64.b64decode(stored["content"]["ciphertext"]),
    )
    payload = (await bench.admin.get(f"{bench.url}/annotations/{result['id']}")).json()["payload"]
    assert payload["signature"] == result["payload"]["signature"]
    row = (await bench.admin.get(f"{bench.url}/assets/{signed_asset}")).json()
    assert row["signature"]
    body = {"lease": run.lease["lease"], "error": {"id": error_id, "content": error}}
    assert (await proc.post(run.path(":fail"), body, payload="fail-request")).status_code == 200
    detail = (await bench.admin.get(f"{bench.url}/jobs/{run.job}")).json()
    assert detail["error"]["content"]["signature"] == error["signature"]
    # Members' assets carry no signature: they derive their keys.
    member_asset = (await bench.admin.get(f"{bench.url}/assets/{assets[0]}")).json()
    assert member_asset["signature"] is None


async def test_masks_of_video_frames(bench: Bench) -> None:  # noqa: F811
    """A processor writes one mask per video frame (a propagation): each result names its frame,
    as a member's does, and frames are required on such tasks and refused elsewhere."""
    document = json.loads(processors_manifest(VERSION + 1))
    document["modalities"] = [*document["modalities"], VIDEO]
    # The frames task has the label the descriptor's output writes.
    frames = {
        **FRAMES,
        "readers": 1,
        "config": {"labels": [*FRAMES["config"]["labels"], FOREGROUND]},
    }
    document["tasks"] = [*document["tasks"], frames]
    document["processors"] = [
        *document["processors"],
        {
            "id": "propagate",
            "trigger": "manual",
            "access": "per-job",
            "outputs": [{"output": "mask", "task": "instruments"}],
        },
    ]
    published = await bench.admin.post(
        f"{bench.url}/manifests", json=publication(bench.ring.setup, json.dumps(document))
    )
    assert published.status_code == 201, published.text
    descriptor = {
        **THRESHOLD,
        "id": "org.example.propagate",
        "inputs": {"level": "series", "modalities": ["ygg.video@1"]},
    }
    proc = await bench.register("propagate", descriptor)
    tree = await bench.lab.tree(modality="endoscopy", plugin="ygg.video@1")
    series = tree.series[0]
    video = await bench.lab.asset(series)
    run = await claimed(bench, proc, series, [series, video])
    task = f"instruments@{VERSION + 1}"
    target = {"kind": "asset", "id": video}

    async def posted(frame: int | None) -> httpx2.Response:
        asset_id = await run.upload(target)
        item = run.result(target, [asset_id], task=task)
        return await run.results(item if frame is None else {**item, "frame": frame})

    missing = await posted(None)
    assert (missing.status_code, problem_type(missing)) == (422, "frame-required")
    stored = []
    for frame in (0, 1, 2):
        response = await posted(frame)
        assert response.status_code == 200, response.text
        stored.append(response.json()["annotations"][0])
    assert [(item["frame"], item["status"]) for item in stored] == [
        (0, "proposal"),
        (1, "proposal"),
        (2, "proposal"),
    ]
    # One proposal per frame: a second mask of frame 1 in the same job is refused.
    twice = await posted(1)
    assert (twice.status_code, problem_type(twice)) == (409, "annotation-exists")
    # Posting a stored result again must name its frame.
    item = run.result(target, [await run.upload(target)], task=task)
    first = await run.results({**item, "frame": 5})
    assert first.status_code == 200, first.text
    moved = await run.results({**item, "frame": 6})
    assert (moved.status_code, problem_type(moved)) == (409, "id-taken")
    assert (await run.results({**item, "frame": 5})).status_code == 200
    listed = await bench.admin.get(f"{bench.url}/annotations", params={"targetId": video})
    assert sorted(row["frame"] for row in listed.json()["items"]) == [0, 1, 2, 5]
