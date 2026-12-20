"""Pipelines (YGG1 1.14, contracts 1.63.0; owner decision of 29 November 2026): a project's
processors in a document of their own, signed apart from the manifest; project admins add only
what the installation's catalog offers; and in an open project the server starts automatic jobs
itself, under the escrow signer."""

import base64
import hashlib
import json
import uuid
from datetime import timedelta
from typing import Any, cast

import pytest
from conftest import NewProject, SignIn
from signing import Identity, b64
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import (
    TASKS,
    Lab,
    lab,  # noqa: F401
    manifest_text,
)
from test_data import (
    Data,
    data,  # noqa: F401
)
from test_manifests import publication
from test_members import Keyring
from test_open_projects import escrowed, make_open, name_signer
from test_processors import (
    PROCESSORS as ENTRIES,
)
from test_processors import (
    THRESHOLD,
    VERSION,
    Bench,
    bench,  # noqa: F401
    processors_manifest,
    superadmin_of,
    valid,
)
from test_projects import problem_type

from ygg_api.errors import ProblemError
from ygg_api.processors import autorun
from ygg_api.processors.models import Job, JobInput
from ygg_api.processors.pipeline import rule_problems
from ygg_api.processors.registration import check_step
from ygg_api.projects.models import Project
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import (
    BoundContext,
    EpochKey,
    StatementGrant,
    StatementTarget,
    derive_object_key,
    epoch_secret,
    grants_digest,
    open_bound_object,
    open_key,
    public_key_of,
    statement_parameters,
    verify_job_statement,
)

THRESHOLD_BYTES = json.dumps(THRESHOLD).encode()
PROCESSORS = cast(list[dict[str, Any]], ENTRIES)


def pipeline_text(version: int, steps: list[dict[str, Any]]) -> str:
    return json.dumps({"pipelineVersion": version, "steps": steps})


async def publish_pipeline(
    ring: Keyring, version: int, steps: list[dict[str, Any]], *, advance: bool = True
) -> Any:
    text = pipeline_text(version, steps)
    record = ring.sign(
        "pipeline",
        advance=advance,
        version=version,
        sha256=hashlib.sha256(text.encode()).digest(),
    )
    return await ring.admin.post(f"{ring.url}/pipelines", json={"pipeline": text, "record": record})


async def test_a_pipeline_takes_over_the_manifests_processors(bench: Bench) -> None:  # noqa: F811
    ring = bench.ring
    proc = await bench.register()
    steps = [
        {**PROCESSORS[0], "outputs": [{"output": "mask", "task": "mask"}]},
        PROCESSORS[2],
    ]
    # An active registration keeps its step: removing it first is refused.
    refused = await publish_pipeline(ring, 1, [PROCESSORS[2]])
    assert (refused.status_code, problem_type(refused)) == (422, "pipeline-invalid")
    assert any(e["code"] == "step-in-use" for e in refused.json()["errors"])
    await ring.resync()
    # Bindings name tasks the manifest has, and mappings their labels.
    bad = [
        {
            **PROCESSORS[0],
            "outputs": [{"output": "mask", "task": "mask", "labels": {"foreground": "nope"}}],
        }
    ]
    refused = await publish_pipeline(ring, 1, bad)
    assert refused.status_code == 422
    assert any(e["code"] == "reference" for e in refused.json()["errors"])
    await ring.resync()
    # The version follows the log's.
    refused = await publish_pipeline(ring, 2, steps)
    assert refused.status_code == 422
    await ring.resync()

    published = await publish_pipeline(ring, 1, steps)
    assert published.status_code == 201, published.text
    assert (await ring.project())["pipelineVersion"] == 1
    assert (await ring.state()).pipeline is not None
    served = await ring.admin.get(f"{ring.url}/pipelines/1")
    assert json.loads(served.json()["pipeline"]) == json.loads(pipeline_text(1, steps))

    # The processor reads its step from the context, checked against the log.
    context = (await proc.get("/context")).json()
    assert json.loads(context["pipeline"]["text"])["steps"][0]["id"] == "threshold"

    # The manifest no longer carries processors, nor drops what a step binds.
    moved = await ring.admin.post(
        f"{ring.url}/manifests",
        json=publication(ring.setup, processors_manifest(VERSION + 1)),
    )
    assert moved.status_code == 422
    assert any(e["code"] == "processors-moved" for e in moved.json()["errors"])
    await ring.resync()

    # The dry run says so before any publication, and writes nothing.
    checked = await ring.admin.post(
        f"{ring.url}/manifests/check", json={"manifest": processors_manifest(VERSION + 1)}
    )
    assert checked.status_code == 200, checked.text
    assert any(e["code"] == "processors-moved" for e in checked.json()["problems"])

    # Nor a label a registered processor writes under its own ID: unmapped, `foreground` must
    # stay on the task its output is bound to.
    without_foreground = manifest_text(VERSION + 1, TASKS)
    checked = await ring.admin.post(
        f"{ring.url}/manifests/check", json={"manifest": without_foreground}
    )
    assert [(e["code"], "foreground" in e["detail"]) for e in checked.json()["problems"]] == [
        ("used-by-pipeline", True)
    ]
    dropped = await ring.admin.post(
        f"{ring.url}/manifests", json=publication(ring.setup, without_foreground)
    )
    assert (dropped.status_code, problem_type(dropped)) == (422, "manifest-invalid"), dropped.text
    [problem] = dropped.json()["errors"]
    assert problem["code"] == "used-by-pipeline" and "foreground" in problem["detail"]
    await ring.resync()

    # A mapping that drops the label the task lacks keeps the step valid.
    mapped = [
        {
            **PROCESSORS[0],
            "outputs": [{"output": "mask", "task": "mask", "labels": {"foreground": None}}],
        },
        PROCESSORS[2],
    ]
    again = await publish_pipeline(ring, 2, mapped)
    assert again.status_code == 201, again.text

    # A lease names the pipeline version its bindings come from (1.64.0), so a processor whose
    # context has another reloads it before applying the step's label mappings.
    series, assets = await bench.series_with_assets()
    created = await bench.create(bench.job(proc, [series], [series, *assets]))
    assert created.status_code == 201, created.text
    lease = await proc.claim()
    assert lease is not None
    valid("lease", lease)
    assert lease["pipelineVersion"] == 2
    assert lease["outputs"] == [{"output": "mask", "task": f"mask@{VERSION}"}]

    # Mapped out of the step, the label may leave the task.
    published = await ring.admin.post(
        f"{ring.url}/manifests", json=publication(ring.setup, without_foreground)
    )
    assert published.status_code == 201, published.text


# --- Output label mappings: a processor's fixed labels onto a project's task ----------------

SURGERY: dict[str, Any] = {
    "manifestVersion": 1,
    "modalities": [{"id": "video", "plugin": "ygg.video@1"}],
    "tasks": [
        {
            "id": "tools",
            "type": "ygg.segmentation.labelmap@1",
            "config": {"labels": [{"id": "grabber"}, {"id": "liver"}]},
        }
    ],
}
ATLAS: dict[str, Any] = {
    "access": "per-job",
    "triggers": ["manual"],
    "inputs": {"level": "asset", "modalities": ["ygg.video@1"]},
    "outputs": [
        {
            "id": "anatomy",
            "type": "ygg.segmentation.labelmap@1",
            "labels": ["tools-camera", "tools-grasper", "liver", "fat"],
        }
    ],
}


def atlas_step(labels: dict[str, str | None] | None = None) -> dict[str, Any]:
    binding: dict[str, Any] = {"output": "anatomy", "task": "tools"}
    if labels is not None:
        binding["labels"] = labels
    return {"id": "atlas", "trigger": "manual", "access": "per-job", "outputs": [binding]}


def refusal(labels: dict[str, str | None] | None) -> str | None:
    try:
        check_step(atlas_step(labels), SURGERY, ATLAS, "per-job")
    except ProblemError as error:
        return error.slug
    return None


def test_output_labels_must_be_on_the_task_once_mapped() -> None:
    # Unmapped, the processor's IDs must be the task's.
    assert refusal(None) == "missing-labels"
    # Several onto one, one left out (null), one passing under its own ID.
    tools = {"tools-camera": "grabber", "tools-grasper": "grabber", "fat": None}
    assert refusal(tools) is None
    # A label still missing once mapped.
    assert refusal({"tools-camera": "grabber", "tools-grasper": "grabber"}) == "missing-labels"
    # A mapping names labels the output writes, nothing else.
    assert refusal({**tools, "spleen": "liver"}) == "invalid-label-mapping"
    # Onto a label the task lacks: the pipeline's own reference rule.
    pipeline = {"pipelineVersion": 1, "steps": [atlas_step({**tools, "liver": "kidney"})]}
    found = {(p.pointer, p.code) for p in rule_problems(pipeline, SURGERY, 0)}
    assert found == {("/pipeline/steps/0/outputs/0/labels/liver", "reference")}
    assert rule_problems({**pipeline, "steps": [atlas_step(tools)]}, SURGERY, 0) == []


async def test_project_admins_add_only_what_the_catalog_offers(
    bench: Bench,  # noqa: F811
    superadmin: Any,
) -> None:
    ring = bench.ring
    await superadmin_of(bench.sessionmaker, ring.admin, on=False)
    keys = Identity()
    body: dict[str, Any] = {
        "processor": "threshold",
        "descriptor": THRESHOLD,
        "descriptorBytes": b64(THRESHOLD_BYTES),
        "publicKeys": {"x25519": b64(keys.x25519), "ed25519": b64(keys.ed25519)},
        "access": "per-job",
        "signed": ring.sign(
            "processor",
            processorId=str(uuid.uuid7()),
            entryId="threshold",
            descriptorSha256=hashlib.sha256(THRESHOLD_BYTES).digest(),
            x25519=keys.x25519,
            ed25519=keys.ed25519,
            access="per-job",
        ),
    }
    refused = await ring.admin.post(f"{ring.url}/processors", json=body)
    assert (refused.status_code, problem_type(refused)) == (403, "not-offered")
    await ring.resync()

    # A superadmin offers it to this project only.
    offered = await superadmin.post(
        f"{bench.url.split('/projects/')[0]}/admin/processor-catalog",
        json={
            "descriptorBytes": b64(THRESHOLD_BYTES),
            "publicKeys": {"x25519": b64(keys.x25519), "ed25519": b64(keys.ed25519)},
            "project": str(ring.setup.id),
        },
    )
    assert offered.status_code == 201, offered.text
    base = bench.url.split("/projects/")[0]
    everyone = (await ring.admin.get(f"{base}/processor-catalog")).json()
    assert all(entry["id"] != offered.json()["id"] for entry in everyone)
    mine = (
        await ring.admin.get(f"{base}/processor-catalog", params={"project": str(ring.setup.id)})
    ).json()
    assert [entry["project"] for entry in mine if entry["id"] == offered.json()["id"]] == [
        str(ring.setup.id)
    ]

    processor_id = str(uuid.uuid7())
    body["signed"] = ring.sign(
        "processor",
        processorId=processor_id,
        entryId="threshold",
        descriptorSha256=hashlib.sha256(THRESHOLD_BYTES).digest(),
        x25519=keys.x25519,
        ed25519=keys.ed25519,
        access="per-job",
    )
    registered = await ring.admin.post(f"{ring.url}/processors", json=body)
    assert registered.status_code == 201, registered.text

    # Tokens and pairing processors are superadmins'.
    token = await ring.admin.post(f"{ring.url}/processors/{processor_id}/token")
    assert (token.status_code, problem_type(token)) == (403, "superadmin-required")
    pairing = await ring.admin.post(f"{ring.url}/pairings", json={"kind": "processor"})
    assert (pairing.status_code, problem_type(pairing)) == (403, "superadmin-required")


@pytest.fixture
async def open_data(new_project: NewProject, sign_in: SignIn) -> Data:
    """An active open project whose log names the server's escrow signer, with a site and the
    threshold processor's manifest (on upload)."""
    ring = Keyring(await new_project())
    key = await make_open(ring)
    rotated = await ring.admin.post(f"{ring.url}/epochs", json=await escrowed(ring, key))
    assert rotated.status_code == 201, rotated.text
    await name_signer(ring)
    second = await ring.join(sign_in, role="admin")
    created = await ring.admin.post(f"{ring.url}/sites", json={"name": "Ferrara"})
    assert created.status_code == 201, created.text
    on_upload = [{**PROCESSORS[0], "trigger": "on-upload"}]
    published = await ring.admin.post(
        f"{ring.url}/manifests", json=publication(ring.setup, processors_manifest(1, on_upload))
    )
    assert published.status_code == 201, published.text
    return Data(ring, [created.json()["id"]], second)


async def test_the_server_starts_automatic_jobs_in_an_open_project(
    open_data: Data,
    sessionmaker: async_sessionmaker[AsyncSession],
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ring = open_data.ring
    await superadmin_of(sessionmaker, ring.admin)
    keys = Identity()
    processor_id = str(uuid.uuid7())
    registered = await ring.admin.post(
        f"{ring.url}/processors",
        json={
            "processor": "threshold",
            "descriptor": THRESHOLD,
            "publicKeys": {"x25519": b64(keys.x25519), "ed25519": b64(keys.ed25519)},
            "access": "per-job",
            "signed": ring.sign(
                "processor",
                processorId=processor_id,
                entryId="threshold",
                descriptorSha256=hashlib.sha256(json.dumps(THRESHOLD).encode()).digest(),
                x25519=keys.x25519,
                ed25519=keys.ed25519,
                access="per-job",
            ),
        },
    )
    assert registered.status_code == 201, registered.text
    uploader = Lab(open_data, annotator=None, other=None, scoped=None, third=None)  # type: ignore[arg-type]
    series = await open_data.series()
    asset = await uploader.asset(series)
    monkeypatch.setattr(autorun, "SETTLE", timedelta(0))

    async with sessionmaker() as db:
        project = await db.get_one(Project, ring.setup.id)
        assert await autorun.run_project(db, settings, project) == 1
        await db.commit()
        # Once per processor and target.
        assert await autorun.run_project(db, settings, project) == 0
        await db.commit()
        job = await db.scalar(select(Job).where(Job.project_id == ring.setup.id))
        assert job is not None
        inputs = list(await db.scalars(select(JobInput).where(JobInput.job_id == job.id)))
    assert job.created_by is None
    assert job.trigger_target_id == uuid.UUID(series)

    # The statement verifies under the escrow signer, as a processor checks it.
    state = await ring.state()
    grants = [StatementGrant(str(i.object_id), i.epoch or 0, i.grant) for i in inputs if i.grant]
    parameters = job.parameters or {}
    statement = verify_job_statement(
        state,
        job.statement or b"",
        job.statement_signature or b"",
        job_id=str(job.id),
        processor_id=processor_id,
        targets=[StatementTarget("series", series)],
        parameters=statement_parameters(
            parameters["id"], parameters["epoch"], base64.b64decode(parameters["ciphertext"])
        ),
        grants=grants_digest(grants),
    )
    assert statement.signer == str(ring.setup.id)

    # Each grant opens, for the processor only, to the object's key.
    secret = epoch_secret(
        str(ring.setup.id),
        EpochKey(1, public_key_of(bytes(ring.epochs[1])), bytes(ring.epochs[1])),
    )
    by_id = {str(i.object_id): i for i in inputs}
    for object_id in (series, asset):
        granted = by_id[object_id]
        opened = open_key(
            bytes(keys.encryption),
            granted.grant or b"",
            purpose="bound-object-key-grant",
            subject_id=object_id,
            epoch=1,
            root=state.root,
        )
        assert opened == derive_object_key(secret, object_id)
    # The parameters are the descriptor's defaults, bound to the job.
    key = open_key(
        bytes(keys.encryption),
        base64.b64decode(parameters["key"]),
        purpose="bound-object-key-grant",
        subject_id=parameters["id"],
        epoch=1,
        root=state.root,
    )
    plaintext = open_bound_object(
        key,
        base64.b64decode(parameters["ciphertext"]),
        BoundContext.job_parameters(str(ring.setup.id), str(job.id)),
        object_id=parameters["id"],
    )
    assert json.loads(plaintext) == {"threshold": 300}


async def test_an_end_to_end_project_gets_no_server_jobs(
    lab: Lab,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
    settings: Settings,
) -> None:
    async with sessionmaker() as db:
        project = await db.get_one(Project, lab.data.ring.setup.id)
        assert await autorun.run_project(db, settings, project) == 0
