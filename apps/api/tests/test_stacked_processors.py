"""Stacked processors (contracts 1.34.0, architecture §12): a processor whose descriptor's input
IDs a manifest entry binds to tasks reads only those tasks' annotations, and an automatic one
waits until each target has them (`GET …/processors/{id}/ready`).
"""

import copy
import json
import uuid
from typing import Any

import pytest
from sqlalchemy import update
from test_annotations import TASKS, TYPES, Lab, lab, manifest_text  # noqa: F401
from test_data import data  # noqa: F401
from test_manifests import publication
from test_processors import (  # noqa: F401
    PROCESSORS,
    THRESHOLD,
    Bench,
    Proc,
    bench,
    with_foreground,
)
from test_projects import problem_type

from ygg_api.annotations.models import Annotation
from ygg_api.errors import ProblemError
from ygg_api.processors.models import ProcessorAccess
from ygg_api.processors.registration import RegistrationRequest, _check_entry, descriptor_problems

STACKED: dict[str, Any] = {
    **THRESHOLD,
    "id": "org.example.stacked",
    "inputs": {
        "level": "series",
        "modalities": ["ygg.volume@1"],
        "annotations": [
            {"id": "finding", "type": "ygg.classification.single@1", "description": "A finding"}
        ],
    },
    "triggers": ["manual", "on-upload"],
}
SECOND = {**next(t for t in TASKS if t["id"] == "finding"), "id": "second", "name": "Second"}
ENTRY: dict[str, Any] = {
    "id": "stacked",
    "trigger": "on-upload",
    "access": "per-job",
    "inputs": [{"input": "finding", "task": "finding"}],
}
VERSION = 4
TYPES.setdefault("second", SECOND["type"])


def manifest(entry: dict[str, Any] = ENTRY) -> dict[str, Any]:
    document: dict[str, Any] = json.loads(manifest_text(VERSION, with_foreground([*TASKS, SECOND])))
    document["processors"] = [*PROCESSORS, entry]
    return document


async def stacked(
    bench: Bench,  # noqa: F811
    descriptor: dict[str, Any] = STACKED,
    entry: dict[str, Any] = ENTRY,
) -> Proc:
    published = await bench.admin.post(
        f"{bench.url}/manifests",
        json=publication(bench.ring.setup, json.dumps(manifest(entry))),
    )
    assert published.status_code == 201, published.text
    return await bench.register("stacked", descriptor)


async def submitted(lab: Lab, task: str, series: str) -> dict[str, Any]:  # noqa: F811
    """A member's annotation of ``task`` on ``series``, submitted: what a descriptor's default
    `accepted` counts since review gave way to correction."""
    draft = await lab.annotate(lab.annotator.http, task, "series", series, version=VERSION)
    response = await lab.status(lab.annotator.http, draft, "submitted")
    assert response.status_code == 200, response.text
    result: dict[str, Any] = response.json()
    return result


async def ready(bench: Bench, proc: Proc, **params: Any) -> list[str]:  # noqa: F811
    response = await bench.admin.get(f"{bench.url}/processors/{proc.id}/ready", params=params)
    assert response.status_code == 200, response.text
    return [item["id"] for item in response.json()["items"]]


def request(descriptor: dict[str, Any]) -> RegistrationRequest:
    """What `_check_entry` reads of a registration request (no keys or record needed)."""
    fields: dict[str, Any] = {
        "processor": "stacked",
        "access": ProcessorAccess.PER_JOB,
        "descriptor": descriptor,
    }
    return RegistrationRequest.model_construct(**fields)


def check(document: dict[str, Any], body: RegistrationRequest) -> None:
    """`_check_entry` with the manifest's own entry, as before the project's first pipeline."""
    entry = next((e for e in document.get("processors", []) if e["id"] == body.processor), None)
    _check_entry(document, entry, body)


def test_input_bindings_are_checked() -> None:
    check(manifest(), request(STACKED))
    # Unbound inputs, and descriptors without input IDs, keep their meaning (every task).
    check(manifest({k: v for k, v in ENTRY.items() if k != "inputs"}), request(STACKED))
    for inputs in (
        [{"input": "nope", "task": "finding"}],
        [{"input": "finding", "task": "mask"}],
        [{"input": "finding", "task": "finding"}, {"input": "finding", "task": "second"}],
    ):
        with pytest.raises(ProblemError) as refused:
            check(manifest({**ENTRY, "inputs": inputs}), request(STACKED))
        assert refused.value.slug == "invalid-binding"
    anonymous = copy.deepcopy(STACKED)
    del anonymous["inputs"]["annotations"][0]["id"]
    with pytest.raises(ProblemError) as refused:
        check(manifest(), request(anonymous))
    assert refused.value.slug == "invalid-binding"

    twice = copy.deepcopy(STACKED)
    twice["inputs"]["annotations"].append({"id": "finding", "type": "ygg.value.text@1"})
    [problem] = descriptor_problems(twice)
    assert (problem.pointer, problem.code) == (
        "/body/descriptor/inputs/annotations/1/id",
        "duplicate-id",
    )
    assert descriptor_problems(STACKED) == []


async def test_bound_inputs_read_only_their_task(bench: Bench) -> None:  # noqa: F811
    proc = await stacked(bench)
    series, assets = await bench.series_with_assets(1)
    # A submitted annotation of another task of the same type does not count.
    other = await submitted(bench.lab, "second", series)
    lacking = await bench.create(bench.job(proc, [series], [series, *assets, other["id"]]))
    assert (lacking.status_code, problem_type(lacking)) == (422, "missing-annotation")
    assert "of task 'finding'" in lacking.json()["detail"]

    finding = await submitted(bench.lab, "finding", series)
    extra = await bench.create(bench.job(proc, [series], [series, *assets, other["id"]]))
    assert (extra.status_code, problem_type(extra)) == (422, "grants-missing")
    widened = await bench.create(
        bench.job(proc, [series], [series, *assets, finding["id"], other["id"]])
    )
    assert (widened.status_code, problem_type(widened)) == (422, "grant-unexpected")
    job = await bench.queued(proc, [series], [series, *assets, finding["id"]])
    lease = await proc.claim()
    assert lease is not None and lease["job"] == job
    [read] = [obj for obj in lease["objects"] if obj["kind"] == "annotation"]
    assert read["envelope"]["id"] == finding["id"]
    assert read["envelope"]["task"].split("@")[0] == "finding"


async def test_ready_targets(bench: Bench) -> None:  # noqa: F811
    proc = await stacked(bench)
    first, _ = await bench.series_with_assets(1)
    second, second_assets = await bench.series_with_assets(1)
    third, _ = await bench.series_with_assets(1)
    # Nothing is ready before the bound task's annotations are submitted: a draft does not count.
    assert await ready(bench, proc) == []
    await bench.lab.annotate(bench.lab.annotator.http, "finding", "series", first, version=VERSION)
    await submitted(bench.lab, "second", first)
    assert await ready(bench, proc) == []

    await submitted(bench.lab, "finding", second)
    found = await submitted(bench.lab, "finding", third)
    assert await ready(bench, proc) == sorted([second, third])
    assert await ready(bench, proc, limit=1) == [min(second, third)]
    paged = await bench.admin.get(f"{bench.url}/processors/{proc.id}/ready", params={"limit": 1})
    assert paged.json()["next"] == min(second, third)
    assert await ready(bench, proc, after=min(second, third)) == [max(second, third)]

    # A processor's result counts like a member's (an autoAccept task's is submitted at once),
    # but never the processor's own: it is not started again by what it wrote.
    async with bench.sessionmaker() as db:
        await db.execute(
            update(Annotation)
            .where(Annotation.id == uuid.UUID(found["id"]))
            .values(author_user_id=None, author_processor="stacked")
        )
        await db.commit()
    assert await ready(bench, proc) == [second]
    async with bench.sessionmaker() as db:
        await db.execute(
            update(Annotation)
            .where(Annotation.id == uuid.UUID(found["id"]))
            .values(author_processor="threshold")
        )
        await db.commit()
    assert await ready(bench, proc) == sorted([second, third])

    # Once its on-upload job exists (started by any member's client), a target leaves the list.
    body = bench.job(proc, [second], [second, *second_assets, *await ids(bench, second)])
    started = await bench.create({**body, "trigger": "on-upload"})
    assert started.status_code == 201, started.text
    assert await ready(bench, proc) == [third]
    twice = bench.job(proc, [second], [second, *second_assets, *await ids(bench, second)])
    again = await bench.create({**twice, "trigger": "on-upload"})
    assert (again.status_code, problem_type(again)) == (409, "job-exists")

    # Only automatic processors that read annotations have ready targets; members without
    # jobs.run are refused.
    threshold = await bench.register()
    assert await ready(bench, threshold) == []
    viewer = await bench.lab.annotator.http.get(f"{bench.url}/processors/{proc.id}/ready")
    assert (viewer.status_code, problem_type(viewer)) == (403, "forbidden")


@pytest.mark.parametrize("level", ["study", "patient"])
async def test_ready_targets_hold_a_series_of_the_tasks_modality_entry(
    bench: Bench,  # noqa: F811
    level: str,
) -> None:
    """`ct` and `mri` share a plugin; the step writes the `ct` task `mask`."""
    descriptor = {
        **STACKED,
        "inputs": {
            "level": level,
            "modalities": ["ygg.volume@1"],
            "annotations": [{"id": "visit", "type": "ygg.classification.boolean@1"}],
        },
    }
    entry = {
        **ENTRY,
        "inputs": [{"input": "visit", "task": "visit"}],
        "outputs": [{"output": "mask", "task": "mask"}],
    }
    proc = await stacked(bench, descriptor, entry)
    trees = [await bench.lab.tree(modality=modality) for modality in ("ct", "mri")]
    http = bench.lab.annotator.http
    for tree in trees:
        draft = await bench.lab.annotate(http, "visit", "study", tree.studies[0], version=VERSION)
        response = await bench.lab.status(http, draft, "submitted")
        assert response.status_code == 200, response.text
    scan, other = (t.studies[0] if level == "study" else t.patient for t in trees)
    assert await ready(bench, proc) == [scan]

    # Bound to no task, it is ready on both.
    unbound = {k: v for k, v in entry.items() if k != "outputs"}
    document = {**manifest(unbound), "manifestVersion": VERSION + 1}
    published = await bench.admin.post(
        f"{bench.url}/manifests", json=publication(bench.ring.setup, json.dumps(document))
    )
    assert published.status_code == 201, published.text
    assert await ready(bench, proc) == sorted([scan, other])


async def test_a_member_may_still_run_a_step_on_another_modality_entry(
    bench: Bench,  # noqa: F811
) -> None:
    proc = await bench.register()
    series = (await bench.lab.tree(modality="mri")).series[0]
    asset = await bench.lab.asset(series)
    created = await bench.create(bench.job(proc, [series], [series, asset]))
    assert created.status_code == 201, created.text


async def ids(bench: Bench, series: str) -> list[str]:  # noqa: F811
    """The submitted `finding` annotations on ``series``."""
    listed = await bench.admin.get(f"{bench.url}/annotations", params={"seriesId": series})
    return [
        a["id"]
        for a in listed.json()["items"]
        if a["task"].split("@")[0] == "finding" and a["status"] == "submitted"
    ]


def optional(*, also: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """``STACKED`` with its input marked optional (contracts 1.81.0), and ``also`` other inputs."""
    [read] = STACKED["inputs"]["annotations"]
    inputs = {**STACKED["inputs"], "annotations": [{**read, "optional": True}, *(also or [])]}
    return {**STACKED, "inputs": inputs}


async def test_an_optional_input_may_be_absent(bench: Bench) -> None:  # noqa: F811
    proc = await stacked(bench, optional())
    series, assets = await bench.series_with_assets(1)
    other = await submitted(bench.lab, "second", series)
    # Nothing of the bound task: the job runs, and its grant is the series and its images only.
    widened = await bench.create(bench.job(proc, [series], [series, *assets, other["id"]]))
    assert (widened.status_code, problem_type(widened)) == (422, "grant-unexpected")
    job = await bench.queued(proc, [series], [series, *assets])
    lease = await proc.claim()
    assert lease is not None and lease["job"] == job
    assert {obj["kind"] for obj in lease["objects"]} == {"series", "asset"}

    # Where there is one it is an input like a required one: read, and its key granted.
    marked, marked_assets = await bench.series_with_assets(1)
    finding = await submitted(bench.lab, "finding", marked)
    without = await bench.create(bench.job(proc, [marked], [marked, *marked_assets]))
    assert (without.status_code, problem_type(without)) == (422, "grants-missing")
    both = [series, *assets, marked, *marked_assets, finding["id"]]
    await bench.queued(proc, [series, marked], both)
    # It waits for nothing, so no target is ever "ready": it starts on new data.
    assert await ready(bench, proc) == []


async def test_only_the_required_inputs_are_waited_for(bench: Bench) -> None:  # noqa: F811
    needed = {"id": "second", "type": "ygg.classification.single@1"}
    entry = {**ENTRY, "inputs": [*ENTRY["inputs"], {"input": "second", "task": "second"}]}
    proc = await stacked(bench, optional(also=[needed]), entry)
    series, assets = await bench.series_with_assets(1)
    await submitted(bench.lab, "finding", series)
    assert await ready(bench, proc) == []
    lacking = await bench.create(bench.job(proc, [series], [series, *assets]))
    assert (lacking.status_code, problem_type(lacking)) == (422, "missing-annotation")
    assert "of task 'second'" in lacking.json()["detail"]
    alone, _ = await bench.series_with_assets(1)
    await submitted(bench.lab, "second", alone)
    assert await ready(bench, proc) == [alone]
