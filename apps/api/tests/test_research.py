"""Research options of a task (manifest 1.38.0, spec §6): randomised AI help, known answers and
self-rated confidence."""

import hashlib
import os
import uuid
from typing import Any

import httpx2
from sqlalchemy import literal, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.types import Uuid
from test_annotations import TYPES, Lab, lab  # noqa: F401
from test_data import _bucket_configured, data  # noqa: F401 (fixtures)
from test_multi_annotator import ids, publish_v3, tasks_v3
from test_projects import problem_type

from ygg_api.annotations import research
from ygg_api.annotations.models import Method, ProposalOffer
from ygg_api.annotations.service import Payload, Target, insert_processor_result
from ygg_api.data.models import KeyMode
from ygg_api.projects.models import Project
from yggdrasil_processor.crypto import SEALED_KEY_BYTES

PROJECT = uuid.UUID("0192f0c4-0000-7000-8000-000000000001")
TARGETS = [uuid.UUID(f"0192f0c4-0000-7000-8000-{n:012x}") for n in range(1, 9)]
ARMS = {
    # The same vectors as apps/web/src/annotate/research.test.ts.
    (50, 7): [True, True, False, True, False, True, False, True],
    (20, 0): [False, False, False, False, True, False, False, False],
}


async def test_the_arms_of_randomised_ai_help(
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    async with sessionmaker() as db:
        for (percent, seed), arms in ARMS.items():
            task = {"id": "finding", "randomAssist": {"percent": percent, "seed": seed}}
            assert [research.offered(PROJECT, task, target) for target in TARGETS] == arms
            # The server's SQL agrees with the hash.
            for target, arm in zip(TARGETS, arms, strict=True):
                held = research.withheld(PROJECT, task, literal(target, Uuid))
                assert await db.scalar(select(held)) is (not arm)
    assert research.offered(PROJECT, {"id": "finding"}, TARGETS[2])


async def propose(
    lab: Lab,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
    series: str,
    version: int = 3,
    run: bytes = b"",
) -> str:
    """A processor's proposal of `finding` on ``series``, of the run ``run``."""
    annotation_id = uuid.uuid7()
    async with sessionmaker() as db:
        project = await db.get_one(Project, lab.data.ring.setup.id)
        await insert_processor_result(
            db,
            project,
            annotation_id=annotation_id,
            processor="threshold",
            processor_version="1.2.0",
            job_id=uuid.uuid7(),
            parameters_hash=hashlib.sha256(b"").digest(),
            run=run,
            method=Method.AUTOMATIC,
            task_ref=f"finding@{version}",
            type_="ygg.classification.single@1",
            target=Target.model_validate({"kind": "series", "id": series}),
            payload=Payload(
                enc=os.urandom(64),
                epoch=1,
                key_mode=KeyMode.SEALED,
                sealed_key=bytes(SEALED_KEY_BYTES),
            ),
            assets=[],
        )
        await db.commit()
    return str(annotation_id)


async def test_withheld_ai_help_hides_proposals_until_one_submits(
    lab: Lab,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    task = {"id": "finding", "randomAssist": {"percent": 50, "seed": 3}}
    await publish_v3(lab, readers=2, independent=False, randomAssist=task["randomAssist"])
    project = lab.data.ring.setup.id
    arms: dict[bool, str] = {}
    for _ in range(30):
        series = (await lab.tree()).series[0]
        arms.setdefault(research.offered(project, task, uuid.UUID(series)), series)
        if len(arms) == 2:
            break
    assert len(arms) == 2
    proposals = {arm: await propose(lab, sessionmaker, series) for arm, series in arms.items()}

    def listed(series: str) -> dict[str, str]:
        return {"targetId": series}

    # Offered: the annotator sees the proposal; withheld: not until they submit their own.
    seen = await lab.annotator.http.get(f"{lab.url}/annotations", params=listed(arms[True]))
    assert ids(seen) == {proposals[True]}
    hidden = await lab.annotator.http.get(f"{lab.url}/annotations", params=listed(arms[False]))
    assert ids(hidden) == set()
    single = await lab.annotator.http.get(f"{lab.url}/annotations/{proposals[False]}")
    assert (single.status_code, problem_type(single)) == (404, "not-found")
    # Admins see it.
    admin = await lab.admin.get(f"{lab.url}/annotations", params=listed(arms[False]))
    assert ids(admin) == {proposals[False]}

    mine = await lab.annotate(lab.annotator.http, "finding", "series", arms[False], version=3)
    drafted = await lab.annotator.http.get(f"{lab.url}/annotations", params=listed(arms[False]))
    assert ids(drafted) == {mine["id"]}
    submitted = await lab.status(lab.annotator.http, mine, "submitted")
    assert submitted.status_code == 200, submitted.text
    after = await lab.annotator.http.get(f"{lab.url}/annotations", params=listed(arms[False]))
    assert ids(after) == {mine["id"], proposals[False]}


HAIKU = hashlib.sha256(b"haiku").digest()


async def test_annotators_are_offered_the_proposals_of_one_run(
    lab: Lab,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    await publish_v3(lab, readers=2, independent=False)
    series = (await lab.tree()).series[0]
    other = (await lab.tree()).series[0]
    opus = await propose(lab, sessionmaker, series, run=b"")
    haiku = await propose(lab, sessionmaker, series, run=HAIKU)
    # A target the first run never wrote on: the later run's proposal stays unoffered.
    alone = await propose(lab, sessionmaker, other, run=HAIKU)

    seen = await lab.annotator.http.get(f"{lab.url}/annotations", params={"targetId": series})
    assert ids(seen) == {opus}
    single = await lab.annotator.http.get(f"{lab.url}/annotations/{haiku}")
    assert (single.status_code, problem_type(single)) == (404, "not-found")
    elsewhere = await lab.annotator.http.get(f"{lab.url}/annotations", params={"targetId": other})
    assert ids(elsewhere) == set()
    # Admins read every run.
    admin = await lab.admin.get(f"{lab.url}/annotations", params={"targetId": series})
    assert ids(admin) == {opus, haiku}
    admin = await lab.admin.get(f"{lab.url}/annotations", params={"targetId": other})
    assert ids(admin) == {alone}

    # An admin's choice of run replaces the default.
    async with sessionmaker() as db:
        db.add(
            ProposalOffer(
                project_id=lab.data.ring.setup.id,
                entry_id="threshold",
                run=HAIKU,
                set_by=lab.annotator.id,
            )
        )
        await db.commit()
    seen = await lab.annotator.http.get(f"{lab.url}/annotations", params={"targetId": series})
    assert ids(seen) == {haiku}
    elsewhere = await lab.annotator.http.get(f"{lab.url}/annotations", params={"targetId": other})
    assert ids(elsewhere) == {alone}


async def finding(lab: Lab) -> dict[str, Any]:  # noqa: F811
    progress = (await lab.admin.get(f"{lab.url}/annotations/progress")).json()
    found: dict[str, Any] = {entry["task"]: entry for entry in progress["tasks"]}["finding"]
    return found


async def test_known_answers_are_admins_and_hidden_from_annotators(lab: Lab) -> None:  # noqa: F811
    await publish_v3(lab, readers=1, independent=False, knownAnswers=True)
    series = (await lab.tree()).series[0]
    params = {"targetId": series}

    known = await lab.annotate(
        lab.admin, "finding", "series", series, version=3, status="submitted"
    )
    assert known["reference"] is True
    # A known answer is no reading: the item still needs its reader.
    assert (await finding(lab))["completed"] == 0
    reading = await lab.annotate(
        lab.annotator.http, "finding", "series", series, version=3, status="submitted"
    )
    assert "reference" not in reading
    assert (await finding(lab))["completed"] == 1
    # Annotators never see it, even having submitted; admins do.
    seen = await lab.annotator.http.get(f"{lab.url}/annotations", params=params)
    assert ids(seen) == {reading["id"]}
    single = await lab.annotator.http.get(f"{lab.url}/annotations/{known['id']}")
    assert single.status_code == 404
    assert ids(await lab.admin.get(f"{lab.url}/annotations", params=params)) == {
        known["id"],
        reading["id"],
    }

    # An admin who is one of the task's assignees reads (folders: `test_folders.py`).
    await publish_v3(lab, 4, readers=1, knownAnswers=True, assignment="assigned")
    admin_id = str(lab.data.ring.setup.admin_id)
    assigned = await lab.admin.put(
        f"{lab.url}/assignments/finding", json={"userIds": [admin_id, str(lab.annotator.id)]}
    )
    assert assigned.status_code == 200, assigned.text
    other = (await lab.tree()).series[0]
    read = await lab.annotate(lab.admin, "finding", "series", other, version=4)
    assert "reference" not in read


async def test_a_confidence_task_is_bound_like_the_task_it_rates(lab: Lab) -> None:  # noqa: F811
    scale = [{"id": str(n), "name": str(n)} for n in range(1, 6)]
    confidence = {
        "id": "finding-confidence",
        "name": "Confidence",
        "type": "ygg.classification.ordinal@1",
        "level": "series",
        "modality": "ct",
        "config": {"scale": scale},
        "confidenceOf": "finding",
    }
    unbound = {**confidence, "level": "patient"}
    del unbound["modality"]
    refused = await lab.publish(3, [*tasks_v3(), unbound])
    assert (refused.status_code, problem_type(refused)) == (422, "manifest-invalid"), refused.text
    published = await lab.publish(3, [*tasks_v3(), confidence])
    TYPES["finding-confidence"] = confidence["type"]
    assert published.status_code == 201, published.text
    series = (await lab.tree()).series[0]
    rated = await lab.create(lab.annotator.http, "finding-confidence", "series", series, version=3)
    assert rated.status_code == 201, rated.text


REPEATS = {
    # Pinned: the hash is the manifest schema's (`repeat`), which other tools may recompute.
    (50, 7): [False, False, False, True, False, False, False, False],
    (20, 0): [False, True, False, False, False, False, False, False],
}


async def test_the_items_a_task_repeats(
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    async with sessionmaker() as db:
        for (percent, seed), arms in REPEATS.items():
            task = {"id": "finding", "repeat": {"percent": percent, "seed": seed}}
            assert [research.repeated(PROJECT, task, target) for target in TARGETS] == arms
            for target, arm in zip(TARGETS, arms, strict=True):
                sql = research.repeated_sql(PROJECT, task, literal(target, Uuid))
                assert await db.scalar(select(sql)) is arm
    assert not research.repeated(PROJECT, {"id": "finding"}, TARGETS[3])


async def publish_repeats(lab: Lab, version: int = 3, **finding: Any) -> None:  # noqa: F811
    """`finding` the only required task, with ``finding``'s options."""
    changed = [
        task if task["id"] == "finding" else {**task, "required": False}
        for task in tasks_v3(**finding)
    ]
    published = await lab.publish(version, changed)
    assert published.status_code == 201, published.text


async def test_hidden_repeat_items_come_back_as_second_readings(lab: Lab) -> None:  # noqa: F811
    await publish_repeats(lab, repeat={"percent": 100, "after": 1})
    first, second = (await lab.tree()).series[0], (await lab.tree()).series[0]
    http = lab.annotator.http

    async def next_item(after: str | None = None) -> Any:
        params = {"after": after} if after else {}
        response = await http.get(f"{lab.url}/annotations/next", params=params)
        assert response.status_code == 200, response.text
        return response.json()["item"]

    async def mine() -> Any:
        return (await finding(lab))["byStatus"]

    early = await lab.create(http, "finding", "series", first, version=3, reading=2)
    assert (early.status_code, problem_type(early)) == (409, "first-reading-open"), early.text

    item = await next_item()
    assert (item["target"]["id"], "reading" in item) == (first, False)
    one = await lab.annotate(http, "finding", "series", first, version=3, status="submitted")
    assert "reading" not in one
    # Not read anything since: the regular queue goes on.
    item = await next_item()
    assert (item["target"]["id"], "reading" in item) == (second, False)
    await lab.annotate(http, "finding", "series", second, version=3, status="submitted")
    before = await mine()
    # One other item read since: the first comes back, saying only its reading.
    item = await next_item()
    assert (item["target"]["id"], item["reading"], item["tasks"]) == (first, 2, ["finding"])
    # Skipped: nothing else is left, so the second item comes back whatever the gap.
    skipped = await next_item(item["after"])
    assert (skipped["target"]["id"], skipped["reading"]) == (second, 2)
    assert await next_item(skipped["after"]) is None

    again = await lab.annotate(
        http, "finding", "series", first, version=3, status="submitted", reading=2
    )
    assert again["reading"] == 2
    twice = await lab.create(http, "finding", "series", first, version=3, reading=2)
    assert (twice.status_code, problem_type(twice)) == (409, "annotation-exists"), twice.text
    # No reader count includes it.
    assert await mine() == before
    item = await next_item()
    assert (item["target"]["id"], item["reading"]) == (second, 2)

    # Another annotator, having submitted, sees the first reading, never the second; admins and
    # the author see both.
    params = {"targetId": first}
    theirs = await lab.annotate(
        lab.other.http, "finding", "series", first, version=3, status="submitted"
    )
    seen = await lab.other.http.get(f"{lab.url}/annotations", params=params)
    assert ids(seen) == {one["id"], theirs["id"]}
    hidden = await lab.other.http.get(f"{lab.url}/annotations/{again['id']}")
    assert hidden.status_code == 404
    everything = {one["id"], again["id"], theirs["id"]}
    assert ids(await lab.admin.get(f"{lab.url}/annotations", params=params)) == everything
    assert ids(await http.get(f"{lab.url}/annotations", params=params)) >= {
        one["id"],
        again["id"],
    }
    # A consensus does not take a second reading.
    refused = await lab.create(
        lab.admin,
        "finding",
        "series",
        first,
        version=3,
        consensus="majority-vote",
        provenance={"derivedFrom": [again["id"]]},
    )
    assert (refused.status_code, problem_type(refused)) == (422, "consensus-inputs"), refused.text

    # A task without repeat items reads nothing a second time.
    await publish_repeats(lab, 4)
    plain = await lab.create(http, "finding", "series", second, version=4, reading=2)
    assert (plain.status_code, problem_type(plain)) == (422, "not-repeated"), plain.text


async def test_a_confidence_task_is_asked_again_with_the_task_it_rates(
    lab: Lab,  # noqa: F811
) -> None:
    scale = [{"id": str(n), "name": str(n)} for n in range(1, 6)]
    confidence = {
        "id": "finding-confidence",
        "name": "Confidence",
        "type": "ygg.classification.ordinal@1",
        "level": "series",
        "modality": "ct",
        "config": {"scale": scale},
        "confidenceOf": "finding",
    }
    TYPES["finding-confidence"] = confidence["type"]
    changed = [
        task if task["id"] == "finding" else {**task, "required": False}
        for task in tasks_v3(repeat={"percent": 100})
    ]
    published = await lab.publish(3, [*changed, confidence])
    assert published.status_code == 201, published.text
    series = (await lab.tree()).series[0]
    http = lab.annotator.http

    async def rate() -> Any:
        return await lab.create(http, "finding-confidence", "series", series, version=3, reading=2)

    # Its second reading follows the rated task's first.
    early = await rate()
    assert (early.status_code, problem_type(early)) == (409, "first-reading-open"), early.text
    await lab.annotate(http, "finding", "series", series, version=3, status="submitted")
    again = await rate()
    assert again.status_code == 201 and again.json()["reading"] == 2, again.text
    # Other annotators never see it.
    hidden = await lab.other.http.get(f"{lab.url}/annotations/{again.json()['id']}")
    assert hidden.status_code == 404

    # Rating a task without repeat items, it reads nothing a second time.
    published = await lab.publish(4, [*tasks_v3(), confidence])
    assert published.status_code == 201, published.text
    refused = await lab.create(http, "finding-confidence", "series", series, version=4, reading=2)
    assert (refused.status_code, problem_type(refused)) == (422, "not-repeated"), refused.text


async def test_shapes_and_masks_are_read_a_second_time(lab: Lab) -> None:  # noqa: F811
    again = {"required": True, "repeat": {"percent": 100}}
    changed = [
        {**task, **again}
        if task["id"] in ("lesion", "mask")
        else {**task, "required": task["id"] == "lesion-type"}
        for task in tasks_v3()
    ]
    published = await lab.publish(3, changed)
    assert published.status_code == 201, published.text
    series = (await lab.tree()).series[0]
    http = lab.annotator.http

    async def shape(**extra: Any) -> httpx2.Response:
        return await lab.create(http, "lesion", "series", series, version=3, **extra)

    early = await shape(reading=2)
    assert (early.status_code, problem_type(early)) == (409, "first-reading-open"), early.text
    box = await lab.annotate(http, "lesion", "series", series, version=3, status="submitted")
    # Several shapes in the second reading, as in the first.
    boxes = [(await shape(reading=2)).json() for _ in range(2)]
    assert [b["reading"] for b in boxes] == [2, 2]

    # Region answers have their shape's reading.
    def region(parent: dict[str, Any], **extra: Any) -> Any:
        return lab.create(http, "lesion-type", "annotation", parent["id"], version=3, **extra)

    answer = await region(boxes[0], reading=2)
    assert answer.status_code == 201 and answer.json()["reading"] == 2, answer.text
    for parent, reading in ((boxes[1], 1), (box, 2)):
        refused = await region(parent, reading=reading)
        assert (refused.status_code, problem_type(refused)) == (422, "not-repeated"), refused.text
    theirs = await lab.create(
        lab.other.http, "lesion-type", "annotation", boxes[1]["id"], version=3, reading=2
    )
    assert theirs.status_code in (404, 422), theirs.text
    # Region work and progress count first readings' shapes only.
    progress = (await lab.admin.get(f"{lab.url}/annotations/progress")).json()
    types = {entry["task"]: entry for entry in progress["tasks"]}["lesion-type"]
    assert types["targets"] == 1, types

    # One mask per reader and reading.
    await lab.annotate(http, "mask", "series", series, version=3, status="submitted")
    mask = await lab.create(http, "mask", "series", series, version=3, reading=2)
    assert mask.status_code == 201 and mask.json()["reading"] == 2, mask.text
    twice = await lab.create(http, "mask", "series", series, version=3, reading=2)
    assert (twice.status_code, problem_type(twice)) == (409, "annotation-exists"), twice.text
