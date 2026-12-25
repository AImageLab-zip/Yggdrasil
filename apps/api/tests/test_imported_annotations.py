"""Imported annotations (`ygg annotate`, specs 1.66.0): a dataset's own annotations, brought in
by a member with `annotations.import` as submitted annotations named by their dataset. They are
no reading (progress, the queue and the reader index leave them out), annotators may start from
them, the task's `importedVisibility` says when annotators see them, and exports mark them."""

import hashlib
import os
import uuid
from typing import Any

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import TASKS, TYPES, Lab, lab  # noqa: F401
from test_data import _bucket_configured, data  # noqa: F401 (fixtures)
from test_projects import problem_type

from ygg_api.annotations import routes
from ygg_api.annotations.models import Method
from ygg_api.annotations.service import Payload, Target, insert_processor_result
from ygg_api.data.models import KeyMode
from ygg_api.projects.models import Project
from yggdrasil_processor.crypto import SEALED_KEY_BYTES

DATASET = "CholecSeg8k"


def tasks_with(**finding: Any) -> list[dict[str, Any]]:
    """The lab's tasks, `finding` (a series-level single choice) changed."""
    changed = []
    for task in TASKS:
        task = {**task}
        if task["id"] == "finding":
            task.update(finding)
        changed.append(task)
    return changed


async def imported(lab: Lab, series: str, **extra: Any) -> dict[str, Any]:  # noqa: F811
    response = await lab.create(
        lab.admin, "finding", "series", series, status="submitted", dataset=DATASET, **extra
    )
    assert response.status_code == 201, response.text
    made: dict[str, Any] = response.json()
    return made


async def finding_progress(lab: Lab) -> tuple[int, int]:  # noqa: F811
    """`finding`'s completed items and submitted readings."""
    progress = (await lab.admin.get(f"{lab.url}/annotations/progress")).json()
    finding = {entry["task"]: entry for entry in progress["tasks"]}["finding"]
    return finding["completed"], finding["byStatus"]["submitted"]


async def listed(lab: Lab, member: Any, series: str) -> list[dict[str, Any]]:  # noqa: F811
    response = await member.get(
        f"{lab.url}/annotations", params={"targetId": series, "task": "finding"}
    )
    assert response.status_code == 200, response.text
    items: list[dict[str, Any]] = response.json()["items"]
    return items


async def test_only_members_who_may_import_import(lab: Lab) -> None:  # noqa: F811
    tree = await lab.tree()
    series = tree.series[0]
    refused = await lab.create(
        lab.annotator.http, "finding", "series", series, status="submitted", dataset=DATASET
    )
    assert refused.status_code == 403, refused.text

    made = await imported(lab, series)
    assert made["dataset"] == DATASET
    assert made["status"] == "submitted"
    assert made["provenance"]["actor"]["kind"] == "user"
    actions = [event["action"] for event in (await lab.admin.get(f"{lab.url}/audit")).json()]
    assert "annotation.import" in actions

    # A retry returns it; one dataset holds one answer of a single type per task and target.
    again = await lab.admin.post(
        f"{lab.url}/annotations",
        json={
            **lab.signed_body(
                lab.admin,
                {
                    **lab.body("finding", "series", series),
                    "status": "submitted",
                    "dataset": DATASET,
                },
            )
        },
    )
    assert (again.status_code, problem_type(again)) == (409, "annotation-exists")


async def test_an_import_is_a_finished_answer_derived_from_nothing(lab: Lab) -> None:  # noqa: F811
    tree = await lab.tree()
    series = tree.series[0]
    draft = await lab.create(lab.admin, "finding", "series", series, dataset=DATASET)
    assert (draft.status_code, problem_type(draft)) == (422, "invalid-import")
    reading = await lab.annotate(
        lab.annotator.http, "finding", "series", series, status="submitted"
    )
    derived = await lab.create(
        lab.admin,
        "finding",
        "series",
        series,
        status="submitted",
        dataset=DATASET,
        provenance={"method": "manual", "derivedFrom": [reading["id"]]},
    )
    assert (derived.status_code, problem_type(derived)) == (422, "invalid-import")
    blank = await lab.create(
        lab.admin, "finding", "series", series, status="submitted", dataset="  "
    )
    assert blank.status_code == 422, blank.text


async def test_an_import_is_no_reading(lab: Lab) -> None:  # noqa: F811
    tree = await lab.tree()
    series = tree.series[0]
    await imported(lab, series)
    # The importer still reads the item themself: the reader index leaves the import out.
    own = await lab.create(lab.admin, "finding", "series", series, status="submitted")
    assert own.status_code == 201, own.text

    # The task wants two readers: the admin's reading is one, the dataset's answer none.
    assert await finding_progress(lab) == (0, 1)

    # Annotators start from it as from a proposal: a reading of theirs, not a correction.
    source = next(item for item in await listed(lab, lab.admin, series) if item.get("dataset"))
    started = await lab.create(
        lab.other.http,
        "finding",
        "series",
        series,
        status="submitted",
        provenance={"method": "manual", "derivedFrom": [source["id"]]},
    )
    assert started.status_code == 201, started.text
    assert started.json()["correction"] is False
    assert started.json()["provenance"]["derivedFrom"] == [source["id"]]
    assert await finding_progress(lab) == (1, 2)


async def test_a_reader_deletes_an_imported_shape_for_themself(lab: Lab) -> None:  # noqa: F811
    tree = await lab.tree()
    series = tree.series[0]
    source = (await imported(lab, series))["id"]
    url = f"{lab.url}/proposal-dismissals"
    reader, other = lab.annotator.http, lab.other.http

    assert (await reader.put(f"{url}/{source}")).status_code == 204
    assert (await reader.put(f"{url}/{source}")).status_code == 204
    assert (await reader.get(url)).json() == {"annotations": [source]}
    # Theirs alone: the others keep it, and the import itself does not change.
    assert (await other.get(url)).json() == {"annotations": []}
    assert [item["id"] for item in await listed(lab, other, series)] == [source]
    [row] = await listed(lab, reader, series)
    assert (row["status"], row["deletedAt"], row["revision"]) == ("submitted", None, 1)
    # Removing it answers nothing: the item still waits for the reader.
    assert await finding_progress(lab) == (0, 0)
    own = await lab.create(reader, "finding", "series", series, status="submitted")
    assert own.status_code == 201, own.text
    assert await finding_progress(lab) == (0, 1)
    # A reader's own annotation is deleted, not dismissed.
    refused = await other.put(f"{url}/{own.json()['id']}")
    assert (refused.status_code, problem_type(refused)) == (422, "not-a-proposal")

    assert (await reader.delete(f"{url}/{source}")).status_code == 204
    assert (await reader.get(url)).json() == {"annotations": []}


async def test_only_a_reader_of_the_item_deletes_an_imported_shape(
    lab: Lab,  # noqa: F811
) -> None:
    published = await lab.publish(3, tasks_with(assignment="assigned"))
    assert published.status_code == 201, published.text
    tree = await lab.tree()
    series = tree.series[0]
    source = (await imported(lab, series, version=3))["id"]
    url = f"{lab.url}/proposal-dismissals/{source}"
    assigned = await lab.admin.put(
        f"{lab.url}/assignments/finding", json={"userIds": [str(lab.annotator.id)]}
    )
    assert assigned.status_code == 200, assigned.text
    assert (await lab.annotator.http.put(url)).status_code == 204
    refused = await lab.other.http.put(url)
    assert (refused.status_code, problem_type(refused)) == (403, "not-assigned")

    # Hidden from annotators, it is not there to delete either.
    published = await lab.publish(4, tasks_with(importedVisibility="never"))
    assert published.status_code == 201, published.text
    hidden = await lab.other.http.put(url)
    assert (hidden.status_code, problem_type(hidden)) == (404, "not-found")


async def test_annotators_see_imports_as_the_task_says(lab: Lab) -> None:  # noqa: F811
    # Not independent and unset: always shown.
    tree = await lab.tree()
    series = tree.series[0]
    await imported(lab, series)
    assert [item.get("dataset") for item in await listed(lab, lab.annotator.http, series)] == [
        DATASET
    ]

    # Independent and unset: after submitting.
    published = await lab.publish(3, tasks_with(independent=True))
    assert published.status_code == 201, published.text
    assert await listed(lab, lab.annotator.http, series) == []
    await lab.annotate(
        lab.annotator.http, "finding", "series", series, version=3, status="submitted"
    )
    shown = [item.get("dataset") for item in await listed(lab, lab.annotator.http, series)]
    assert DATASET in shown

    # Independent, shown always.
    published = await lab.publish(4, tasks_with(independent=True, importedVisibility="always"))
    assert published.status_code == 201, published.text
    assert [item.get("dataset") for item in await listed(lab, lab.other.http, series)] == [DATASET]

    # Never: no annotator sees it, the admin does.
    published = await lab.publish(5, tasks_with(importedVisibility="never"))
    assert published.status_code == 201, published.text
    assert not any(item.get("dataset") for item in await listed(lab, lab.annotator.http, series))
    assert any(item.get("dataset") for item in await listed(lab, lab.admin, series))

    # Not independent, after submitting.
    published = await lab.publish(6, tasks_with(importedVisibility="after-submitting"))
    assert published.status_code == 201, published.text
    assert not any(item.get("dataset") for item in await listed(lab, lab.other.http, series))
    assert any(item.get("dataset") for item in await listed(lab, lab.annotator.http, series))


async def test_an_import_supersedes_a_processors_answers_and_restores_them(
    lab: Lab,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    tree = await lab.tree()
    series = tree.series[0]
    sealed = Payload(
        enc=os.urandom(64), epoch=1, key_mode=KeyMode.SEALED, sealed_key=bytes(SEALED_KEY_BYTES)
    )
    async with sessionmaker() as db:
        project = await db.get_one(Project, lab.data.ring.setup.id)
        await insert_processor_result(
            db,
            project,
            annotation_id=uuid.uuid7(),
            processor="threshold",
            processor_version="1.2.0",
            job_id=uuid.uuid7(),
            parameters_hash=hashlib.sha256(b"").digest(),
            method=Method.AUTOMATIC,
            task_ref="finding@2",
            type_=TYPES["finding"],
            target=Target.model_validate({"kind": "series", "id": series}),
            payload=sealed,
            assets=[],
        )
        await db.commit()
    body = {"processor": "threshold", "dataset": DATASET, "targets": [series]}
    refused = await lab.annotator.http.post(f"{lab.url}/annotations/supersede", json=body)
    assert refused.status_code == 403, refused.text

    # A dry run counts, changes nothing.
    counted = await lab.admin.post(
        f"{lab.url}/annotations/supersede", json={**body, "dryRun": True}
    )
    assert counted.json() == {"count": 1}
    assert not any(item.get("superseded") for item in await listed(lab, lab.admin, series))

    done = await lab.admin.post(f"{lab.url}/annotations/supersede", json=body)
    assert done.json() == {"count": 1}
    marked = [item for item in await listed(lab, lab.admin, series) if item.get("superseded")]
    assert [item["superseded"]["by"] for item in marked] == [DATASET]
    again = await lab.admin.post(f"{lab.url}/annotations/supersede", json=body)
    assert again.json() == {"count": 0}
    actions = [event["action"] for event in (await lab.admin.get(f"{lab.url}/audit")).json()]
    assert actions.count("annotation.supersede") == 1

    restored = await lab.admin.post(
        f"{lab.url}/annotations/supersede", json={**body, "restore": True}
    )
    assert restored.json() == {"count": 1}
    assert not any(item.get("superseded") for item in await listed(lab, lab.admin, series))


async def test_a_dataset_s_annotations_are_listed_alone(lab: Lab) -> None:  # noqa: F811
    """What `ygg annotate --answers` reads back to see what an earlier run stored."""
    tree = await lab.tree()
    series = tree.series[0]
    made = await imported(lab, series)
    other = await lab.create(
        lab.admin, "finding", "series", series, status="submitted", dataset="Another"
    )
    assert other.status_code == 201, other.text
    await lab.annotate(lab.annotator.http, "finding", "series", series, status="submitted")

    async def of(dataset: str) -> list[str]:
        page = await lab.admin.get(f"{lab.url}/annotations", params={"dataset": dataset})
        assert page.status_code == 200, page.text
        return [item["id"] for item in page.json()["items"]]

    assert await of(DATASET) == [made["id"]]
    assert await of("Another") == [other.json()["id"]]
    assert await of("cholecseg8k") == []


async def test_removing_an_import_deletes_it_and_nothing_else(
    lab: Lab,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`ygg annotate --remove`: the dataset's annotations go, in calls of a limited size; what
    readers made, started from them included, and other datasets' stay."""
    trees = [await lab.tree() for _ in range(3)]
    for tree in trees:
        await imported(lab, tree.series[0])
    first = trees[0].series[0]
    other = await lab.create(
        lab.admin, "finding", "series", first, status="submitted", dataset="Another"
    )
    assert other.status_code == 201, other.text
    source = next(
        item for item in await listed(lab, lab.admin, first) if item.get("dataset") == DATASET
    )
    started = await lab.create(
        lab.other.http,
        "finding",
        "series",
        first,
        status="submitted",
        provenance={"method": "manual", "derivedFrom": [source["id"]]},
    )
    assert started.status_code == 201, started.text
    async with sessionmaker() as db:
        project = await db.get_one(Project, lab.data.ring.setup.id)
        await insert_processor_result(
            db,
            project,
            annotation_id=uuid.uuid7(),
            processor="threshold",
            processor_version="1.2.0",
            job_id=uuid.uuid7(),
            parameters_hash=hashlib.sha256(b"").digest(),
            method=Method.AUTOMATIC,
            task_ref="finding@2",
            type_=TYPES["finding"],
            target=Target.model_validate({"kind": "series", "id": first}),
            payload=Payload(
                enc=os.urandom(64),
                epoch=1,
                key_mode=KeyMode.SEALED,
                sealed_key=bytes(SEALED_KEY_BYTES),
            ),
            assets=[],
        )
        await db.commit()
    superseding = {"processor": "threshold", "dataset": DATASET, "targets": [first]}
    await lab.admin.post(f"{lab.url}/annotations/supersede", json=superseding)

    async def remove(http: Any, **extra: Any) -> Any:
        return await http.post(
            f"{lab.url}/annotations/remove-import", json={"dataset": DATASET, **extra}
        )

    assert (await remove(lab.annotator.http)).status_code == 403

    # A dry run counts and changes nothing.
    counted = await remove(lab.admin, dryRun=True)
    assert counted.json() == {"tasks": {"finding": 3}, "left": 3, "restored": 1}
    assert len(await listed(lab, lab.admin, first)) == 4

    monkeypatch.setattr(routes, "REMOVED_AT_ONCE", 2)
    assert (await remove(lab.admin)).json() == {"tasks": {"finding": 2}, "left": 1, "restored": 0}
    # With the last ones, the processor's answer the dataset had replaced comes back.
    assert (await remove(lab.admin)).json() == {"tasks": {"finding": 1}, "left": 0, "restored": 1}
    assert (await remove(lab.admin)).json() == {"tasks": {}, "left": 0, "restored": 0}

    left = await listed(lab, lab.admin, first)
    assert {item["id"] for item in left} >= {other.json()["id"], started.json()["id"]}
    assert len(left) == 3
    assert not any(item.get("superseded") or item.get("dataset") == DATASET for item in left)

    events = (await lab.admin.get(f"{lab.url}/audit")).json()
    notes = [event["note"] for event in events if event["action"] == "annotation.delete"]
    assert sorted(notes) == [f"1 imported from {DATASET}", f"2 imported from {DATASET}"]

    # The place is free: the dataset comes in again.
    await imported(lab, first)
