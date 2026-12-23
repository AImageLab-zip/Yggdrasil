"""Derived series (architecture §39): new series a processor writes next to their source.

The processor side seals and signs with the SDK's `yggdrasil_processor.crypto`, as in
`test_processor_outputs.py`; members read what it wrote back through the project API, and every
processor request and response is validated against `specs/processor/api/`.
"""

import base64
import hashlib
import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2
from conftest import SignIn
from signing import b64
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import TASKS, Lab, lab, manifest_text  # noqa: F401
from test_data import asset_body, container_length, data  # noqa: F401
from test_demo_projects import visitor
from test_manifests import publication
from test_processor_outputs import Run, claimed, put
from test_processors import (  # noqa: F401
    FIXTURES,
    PROCESSORS,
    THRESHOLD,
    Bench,
    Proc,
    bench,
    valid,
)
from test_projects import problem_type

from ygg_api.data.models import Series
from ygg_api.instance.purge import tombstone_stale_series
from ygg_api.projects.models import Project
from yggdrasil_processor.crypto import (
    HEADER_BYTES,
    BoundContext,
    Output,
    encrypt_asset,
    open_bound_object,
    open_key,
    random_object_key,
    seal_bound_object,
    seal_key,
    sign_output,
    verify_output_signature,
)

PROJECTION: dict[str, Any] = json.loads((FIXTURES / "projection.json").read_text(encoding="utf-8"))
ENTRY = {
    "id": "projection",
    "trigger": "on-upload",
    "access": "per-job",
    "outputs": [{"output": "projection", "modality": "photo"}],
}
READER_ENTRY = {"id": "reader", "trigger": "manual", "access": "per-job"}
READER: dict[str, Any] = {
    **THRESHOLD,
    "id": "org.example.pictures",
    "inputs": {"level": "series", "modalities": ["ygg.image2d@1"]},
}
"""A processor that reads pictures: what a derived series is chained to."""
VERSION = 4


async def projection(bench: Bench) -> Proc:  # noqa: F811
    """Publishes a manifest with the projection entry (its series output bound to the seed's
    `photo` entry, `ygg.image2d@1`) and registers the processor."""
    text = manifest_text(VERSION, TASKS)
    document = json.loads(text)
    document["processors"] = [*PROCESSORS, ENTRY, READER_ENTRY]
    published = await bench.admin.post(
        f"{bench.url}/manifests",
        json=publication(bench.ring.setup, json.dumps(document)),
    )
    assert published.status_code == 201, published.text
    return await bench.register("projection", PROJECTION)


def sign(run: Run, type_: str, object_id: str, sealed_key: bytes, content: bytes) -> str:
    """A version 2 output signature (YGG1 1.3), binding the job's statement, as the SDK signs."""
    statement = hashlib.sha256(base64.b64decode(run.lease["statement"]["statement"])).digest()
    output = Output(run.proc.id, type_, object_id, run.epoch, sealed_key, content, 0, statement)
    return b64(sign_output(bytes(run.proc.keys.signing), run.root, output))


def study_of(run: Run, series: str) -> str:
    return next(str(o["parent"]) for o in run.lease["objects"] if o["id"] == series)


def series_meta(run: Run, series_id: str, source: str, study: str) -> dict[str, Any]:
    """A derived series as the SDK posts it: metadata bound to the source's study, signed."""
    plaintext = json.dumps(
        {
            "kind": "series",
            "description": "Maximum-intensity projection",
            "derivedFrom": {"series": source, "processor": run.proc.id, "job": run.job},
        }
    ).encode()
    key = random_object_key()
    run.keys[series_id] = key
    sealed_key = seal_key(run.public_key, key, purpose="object-key", subject_id=series_id, epoch=1)
    meta = seal_bound_object(
        key,
        plaintext,
        BoundContext.entity_meta(run.project, "series", study),
        object_id=series_id,
        revision=0,
    )
    return {
        "id": series_id,
        "output": "projection",
        "source": source,
        "meta": b64(meta),
        "epoch": run.epoch,
        "sealedKey": b64(sealed_key),
        "signature": sign(run, "entity-meta", series_id, sealed_key, meta),
    }


async def post_series(run: Run, *items: dict[str, Any]) -> httpx2.Response:
    body = {"lease": run.lease["lease"], "series": list(items)}
    response = await run.proc.post(run.path("/series"), body, payload="series-request")
    if response.status_code == 200:
        valid("series-response", response.json())
    return response


def picture(run: Run, asset_id: str, series_id: str) -> tuple[bytes, dict[str, Any]]:
    """A PNG's container and upload entry, with its metadata bound to the derived series."""
    plaintext = b"\x89PNG\r\n\x1a\n" + b"pixels" * 50
    key = random_object_key()
    run.keys[asset_id] = key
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
    sealed_key = seal_key(run.public_key, key, purpose="object-key", subject_id=asset_id, epoch=1)
    meta = seal_bound_object(
        key,
        json.dumps(
            {
                "kind": "asset",
                "format": "png",
                "mediaType": "image/png",
                "image": {"width": 8, "height": 8},
            }
        ).encode(),
        BoundContext.entity_meta(run.project, "asset", series_id),
        object_id=asset_id,
        revision=0,
    )
    entry = {
        "id": asset_id,
        "target": {"kind": "series", "id": series_id},
        "size": len(container),
        "sha256": hashlib.sha256(container).hexdigest(),
        "chunkSize": 65536,
        "epoch": run.epoch,
        "sealedKey": b64(sealed_key),
        "signature": sign(run, "asset", asset_id, sealed_key, container[:HEADER_BYTES]),
        "meta": b64(meta),
        "metaSignature": sign(run, "entity-meta", asset_id, sealed_key, meta),
    }
    return container, entry


async def upload_picture(run: Run, series_id: str) -> str:
    asset_id = str(uuid.uuid7())
    container, entry = picture(run, asset_id, series_id)
    slots = await run.slots(entry)
    assert slots.status_code == 200, slots.text
    await put(slots.json()["slots"][0], container)
    done = await run.complete(asset_id)
    assert done.status_code == 204, done.text
    return asset_id


async def derive(bench: Bench) -> tuple[Proc, Run, str, str]:  # noqa: F811
    """A projection job on a CT series that wrote one derived series with one picture, and
    completed: the processor, the run, the source and the derived series."""
    proc = await projection(bench)
    source, assets = await bench.series_with_assets()
    run = await claimed(bench, proc, source, [source, *assets])
    derived = str(uuid.uuid7())
    created = await post_series(run, series_meta(run, derived, source, study_of(run, source)))
    assert created.status_code == 200, created.text
    await upload_picture(run, derived)
    await run.finish()
    return proc, run, source, derived


# --- The route and its checks -----------------------------------------------------------------


async def test_a_derived_series_is_written_hidden_then_listed(bench: Bench) -> None:  # noqa: F811
    proc = await projection(bench)
    source, assets = await bench.series_with_assets()
    run = await claimed(bench, proc, source, [source, *assets])
    assert run.lease["outputs"] == [
        {"output": "projection", "modality": "photo", "plugin": "ygg.image2d@1"}
    ]
    study = study_of(run, source)
    derived = str(uuid.uuid7())
    item = series_meta(run, derived, source, study)
    created = await post_series(run, item)
    assert created.status_code == 200, created.text
    assert created.json()["series"] == [
        {"id": derived, "study": study, "modality": "photo", "plugin": "ygg.image2d@1"}
    ]
    # Idempotent; anything else under the ID is taken.
    again = await post_series(run, item)
    assert again.status_code == 200 and again.json() == created.json()
    other = await post_series(run, {**item, "source": assets[0]})
    assert other.status_code in (409, 422), other.text

    # Pending: listed to nobody, and members cannot reach it.
    admin = bench.admin
    hidden = await admin.get(f"{bench.url}/series/{derived}")
    assert hidden.status_code == 404
    listed = (await admin.get(f"{bench.url}/series")).json()["items"]
    assert derived not in [row["id"] for row in listed]

    # Completing needs its content.
    early = await run.proc.post(
        run.path(":complete"), {"lease": run.lease["lease"]}, payload="complete-request"
    )
    assert (early.status_code, problem_type(early)) == (409, "series-incomplete")

    asset_id = await upload_picture(run, derived)
    hidden_asset = await admin.get(f"{bench.url}/assets/{asset_id}")
    assert hidden_asset.status_code == 404
    job = await run.finish()
    assert derived in job["outputs"]

    row = (await admin.get(f"{bench.url}/series/{derived}")).json()
    assert row["derivedFrom"] == source and row["job"] == run.job and row["processor"] == proc.id
    assert (row["studyId"], row["modality"], row["plugin"]) == (study, "photo", "ygg.image2d@1")
    assert (row["assetCount"], row["encMeta"]["keyMode"], row["encMeta"]["revision"]) == (
        1,
        "sealed",
        0,
    )
    assert "chainedAt" not in row
    statement = base64.b64decode(row["statementHash"])
    assert len(statement) == 32
    # What a member's client checks: the signature, then the provenance inside the metadata.
    meta = base64.b64decode(row["encMeta"]["enc"])
    sealed_key = base64.b64decode(row["encMeta"]["sealedKey"])
    verify_output_signature(
        run.proc.keys.ed25519,
        run.root,
        Output(proc.id, "entity-meta", derived, 1, sealed_key, meta, 0, statement),
        base64.b64decode(row["signature"]),
    )
    key = open_key(
        bytes(bench.ring.epochs[1]), sealed_key, purpose="object-key", subject_id=derived, epoch=1
    )
    opened = json.loads(
        open_bound_object(
            key, meta, BoundContext.entity_meta(run.project, "series", study), object_id=derived
        )
    )
    valid_meta = opened["derivedFrom"]
    assert valid_meta == {"series": source, "processor": proc.id, "job": run.job}

    page = (await admin.get(f"{bench.url}/assets", params={"seriesId": derived})).json()["items"]
    assert [(a["id"], a["role"], a["state"]) for a in page] == [(asset_id, "source", "complete")]
    assert page[0]["metaSignature"] and page[0]["signature"]
    assert page[0]["encMeta"]["keyMode"] == "sealed"
    actions = await bench.actions()
    assert "series.create" in actions


async def test_visitors_of_a_demo_project_see_derived_series(
    bench: Bench,  # noqa: F811
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    """Processors' outputs are what a demo project shows its visitors (spec §9)."""
    _, _, source, derived = await derive(bench)
    async with sessionmaker() as db:
        await db.execute(
            update(Project)
            .where(Project.id == bench.ring.setup.id)
            .values(
                encryption="server",
                open=True,
                demo=True,
            )
        )
        await db.commit()
    http, _, _ = await visitor(sign_in, sessionmaker)
    listed = (await http.get(f"{bench.url}/series")).json()["items"]
    assert {source, derived} <= {row["id"] for row in listed}
    assert (await http.get(f"{bench.url}/series/{derived}")).json()["processor"]
    page = (await http.get(f"{bench.url}/assets", params={"seriesId": derived})).json()["items"]
    assert len(page) == 1
    got = await http.post(f"{bench.url}/assets/downloads", json={"ids": [page[0]["id"]]})
    assert got.status_code == 200, got.text


async def test_series_outputs_are_checked(bench: Bench) -> None:  # noqa: F811
    proc = await projection(bench)
    source, assets = await bench.series_with_assets()
    elsewhere, _ = await bench.series_with_assets()
    run = await claimed(bench, proc, source, [source, *assets])
    study = study_of(run, source)
    item = series_meta(run, str(uuid.uuid7()), source, study)

    unbound = await post_series(run, {**item, "output": "mask"})
    assert (unbound.status_code, problem_type(unbound)) == (422, "invalid-output")
    outside = await post_series(run, {**item, "source": elsewhere})
    assert (outside.status_code, problem_type(outside)) == (422, "invalid-output")
    stale = await post_series(run, {**item, "epoch": 2})
    assert (stale.status_code, problem_type(stale)) == (409, "epoch-mismatch")
    lost = await run.proc.post(
        run.path("/series"),
        {"lease": str(uuid.uuid7()), "series": [item]},
        payload="series-request",
    )
    assert lost.status_code == 409, lost.text

    # An asset with metadata goes only to a derived series of this lease.
    asset_id = str(uuid.uuid7())
    _, entry = picture(run, asset_id, source)
    refused = await run.slots(entry)
    assert (refused.status_code, problem_type(refused)) == (422, "invalid-output")
    no_signature = {**entry}
    del no_signature["metaSignature"]
    response = await run.proc.post(
        run.path("/uploads"), {"lease": run.lease["lease"], "assets": [no_signature]}
    )
    assert response.status_code == 422, response.text


async def test_members_delete_but_never_rewrite_a_derived_series(bench: Bench) -> None:  # noqa: F811
    _, _, source, derived = await derive(bench)
    admin = bench.admin
    rewrite = await admin.patch(
        f"{bench.url}/series/{derived}",
        json={"encMeta": {"enc": b64(b"\x02" + bytes(60)), "epoch": 1, "revision": 1}},
    )
    assert (rewrite.status_code, problem_type(rewrite)) == (409, "derived-series")
    # A member's own source asset into it is refused; a mask of an annotation on it is not.
    source_asset = await admin.post(
        f"{bench.url}/assets",
        json={"assets": [bench_asset(derived, role="source")]},
    )
    assert (source_asset.status_code, problem_type(source_asset)) == (409, "derived-series")
    mask = await admin.post(
        f"{bench.url}/assets", json={"assets": [bench_asset(derived, role="derived")]}
    )
    assert mask.status_code == 201, mask.text

    # Deleting the source takes the derived series with it.
    gone = await admin.delete(f"{bench.url}/series/{source}")
    assert gone.status_code == 204
    assert (await admin.get(f"{bench.url}/series/{derived}")).status_code == 404
    actions = await bench.actions()
    assert actions.count("series.delete") >= 2


def bench_asset(series: str, *, role: str) -> dict[str, Any]:
    return asset_body(series, bytes(container_length(100)), role=role)


async def test_chaining_and_on_upload_jobs_once(bench: Bench) -> None:  # noqa: F811
    proc, _, _, derived = await derive(bench)
    admin = bench.admin
    pending = (await admin.get(f"{bench.url}/series", params={"chain": "pending"})).json()
    assert [row["id"] for row in pending["items"]] == [derived]
    # Viewers cannot record it: it needs jobs.run.
    refused = await bench.lab.annotator.http.post(f"{bench.url}/series/{derived}/chained")
    assert refused.status_code == 403
    chained = await admin.post(f"{bench.url}/series/{derived}/chained")
    assert chained.status_code == 200, chained.text
    assert chained.json()["chainedAt"]
    again = await admin.post(f"{bench.url}/series/{derived}/chained")
    assert again.json()["chainedAt"] == chained.json()["chainedAt"]
    assert (await admin.get(f"{bench.url}/series", params={"chain": "pending"})).json()[
        "items"
    ] == []
    assert "series.chain" in await bench.actions()

    # On-upload jobs: one target, once per processor and target.
    source, assets = await bench.series_with_assets()
    first = bench.job(proc, [source], [source, *assets])
    created = await bench.create({**first, "trigger": "on-upload"})
    assert created.status_code == 201, created.text
    assert created.json()["trigger"] == "on-upload"
    second = bench.job(proc, [source], [source, *assets])
    twice = await bench.create({**second, "trigger": "on-upload"})
    assert (twice.status_code, problem_type(twice)) == (409, "job-exists")
    manual = await bench.create(bench.job(proc, [source], [source, *assets]))
    assert manual.status_code == 201 and manual.json()["trigger"] == "manual"
    other, other_assets = await bench.series_with_assets()
    both = bench.job(proc, [source, other], [source, *assets, other, *other_assets])
    wide = await bench.create({**both, "trigger": "on-upload"})
    assert (wide.status_code, problem_type(wide)) == (422, "trigger-target")


async def test_a_job_reads_a_derived_series_with_its_signatures(bench: Bench) -> None:  # noqa: F811
    _, run, _, derived = await derive(bench)
    reader = await bench.register("reader", READER)
    page = (await bench.admin.get(f"{bench.url}/assets", params={"seriesId": derived})).json()
    asset = page["items"][0]["id"]
    await bench.queued(reader, [derived], [derived, asset])
    lease = await reader.claim()
    assert lease is not None
    entity = next(o for o in lease["objects"] if o["id"] == derived)
    assert entity["derivedFrom"] and entity["writtenBy"]["processor"] == run.proc.id
    assert entity["writtenBy"]["sealedKey"]  # A grant replaces the key the processor signed.
    picture_object = next(o for o in lease["objects"] if o["id"] == asset)
    assert picture_object["meta"] and picture_object["writtenBy"]["metaSignature"]


async def test_the_purge_removes_series_of_failed_jobs(bench: Bench, sessionmaker: Any) -> None:  # noqa: F811
    proc = await projection(bench)
    source, assets = await bench.series_with_assets()
    run = await claimed(bench, proc, source, [source, *assets])
    derived = str(uuid.uuid7())
    created = await post_series(run, series_meta(run, derived, source, study_of(run, source)))
    assert created.status_code == 200, created.text
    failed = await run.proc.post(
        run.path(":fail"), {"lease": run.lease["lease"]}, payload="fail-request"
    )
    assert failed.status_code == 200, failed.text
    async with sessionmaker() as db:
        assert await tombstone_stale_series(db) == 0  # Not a day old yet.
        await db.execute(
            update(Series)
            .where(Series.id == uuid.UUID(derived))
            .values(created_at=datetime.now(UTC) - timedelta(days=2))
        )
        assert await tombstone_stale_series(db) == 1
        await db.commit()
        row = await db.get(Series, uuid.UUID(derived))
        assert row is not None and row.deleted_at is not None
