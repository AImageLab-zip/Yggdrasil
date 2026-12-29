"""Covers and checked pictures (spec §7, `ygg_api.covers`): boxes apart from the study's
annotations, processors' suggestions that wait for a person, "checked first", and releases that
black the covered parts out in their copy or do not start."""

# ruff: noqa: F811 - fixtures imported from other test modules are parameters here

import base64
import gzip
import hashlib
import importlib
import io
import json
import os
import uuid
import zipfile
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import httpx2
import nibabel as nib
import numpy as np
import pytest
from alembic import command
from signing import b64, export_statement
from sqlalchemy import create_engine, text, update
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import Lab, lab, payload  # noqa: F401
from test_data import RECEIPT, _bucket_configured, data  # noqa: F401 (fixtures)
from test_export_links import run_jobs
from test_export_worker import NIFTI_GZ, Rig, rig  # noqa: F401
from test_folders import folder, move, publish, queued, read
from test_manifests import publication
from test_members import Member, audit_actions
from test_processor_outputs import Run, claimed
from test_processors import PROCESSORS, THRESHOLD, Bench, bench, processors_manifest  # noqa: F401
from test_projects import problem_type

from ygg_api import migrations
from ygg_api.data.assets import object_key
from ygg_api.data.models import Series
from ygg_api.projects.models import Project
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import BoundContext, seal_bound_object
from yggdrasil_processor.export.covers import covers_digest

NIFTI_IMAGE: Any = nib.Nifti1Image
COVERS = "ygg.covers@1"
BOX = "ygg.geometry.box@1"


async def switch(setup: Any, on: bool = True, **extra: Any) -> None:
    changed = await setup.admin.patch(setup.url, json={"anonymize": on, **extra})
    assert changed.status_code == 200, changed.text
    assert changed.json()["anonymize"] is on


def signed(
    setup: Lab,
    http: httpx2.AsyncClient,
    target: dict[str, str],
    given: dict[str, Any] | None = None,
    derived_from: list[str] | None = None,
    cover_id: str | None = None,
) -> dict[str, Any]:
    cover_id = cover_id or str(uuid.uuid7())
    return {
        "id": cover_id,
        "target": target,
        "derivedFrom": derived_from or [],
        "payload": setup.sign(
            http,
            given or payload(),
            annotation_id=cover_id,
            revision=1,
            target=target,
            task=COVERS,
            derived_from=derived_from or (),
        ),
    }


def on(series: str) -> dict[str, str]:
    return {"kind": "series", "id": series}


async def cover(setup: Lab, member: Any, series: str, **extra: Any) -> dict[str, Any]:
    http = member.http if isinstance(member, Member) else member
    made = await http.post(f"{setup.url}/covers", json=signed(setup, http, on(series), **extra))
    assert made.status_code == 201, made.text
    found: dict[str, Any] = made.json()
    return found


def digest(files: list[str]) -> str:
    return hashlib.sha256(b"".join(sorted(uuid.UUID(f).bytes for f in files))).hexdigest()


async def files_of(setup: Any, series: str) -> list[str]:
    listed = await setup.admin.get(f"{setup.url}/assets", params={"seriesId": series})
    assert listed.status_code == 200, listed.text
    return [
        row["id"]
        for row in listed.json()["items"]
        if row["role"] == "source" and row["state"] == "complete"
    ]


async def check(
    setup: Any, member: Member, series: str, files: list[str] | None = None
) -> httpx2.Response:
    """As an app does that shows the picture's files (those it has now, unless given)."""
    seen = await files_of(setup, series) if files is None else files
    return await member.http.put(
        f"{setup.url}/covers/pictures/{series}/checked", json={"files": digest(seen)}
    )


async def pictures(setup: Any, http: httpx2.AsyncClient, **params: Any) -> list[dict[str, Any]]:
    response = await http.get(f"{setup.url}/covers/pictures", params=params)
    assert response.status_code == 200, response.text
    found: list[dict[str, Any]] = response.json()["items"]
    return found


def refusal(response: httpx2.Response) -> tuple[int, str]:
    return response.status_code, problem_type(response)


Sessions = async_sessionmaker[AsyncSession]


async def become(
    db: Sessions, series: str, plugin: str, receipt: dict[str, Any] | None = None
) -> str:
    """Makes a series one of another modality, which its project's manifest need not have."""
    async with db() as session:
        await session.execute(
            update(Series)
            .where(Series.id == uuid.UUID(series))
            .values(plugin=plugin, deid_receipt=receipt)
        )
        await session.commit()
    return series


# --- The mode -----------------------------------------------------------------------------------


async def test_the_mode_is_off_until_an_admin_turns_it_on(lab: Lab) -> None:
    tree = await lab.tree()
    series = tree.series[0]
    http = lab.annotator.http
    assert (await http.get(lab.url)).json()["anonymize"] is False
    body = signed(lab, http, on(series))
    assert refusal(await http.post(f"{lab.url}/covers", json=body)) == (409, "anonymize-off")
    assert refusal(await check(lab, lab.annotator, series)) == (409, "anonymize-off")
    refused = await http.patch(lab.url, json={"anonymize": True})
    assert refusal(refused) == (403, "forbidden")
    refused = await lab.admin.patch(lab.url, json={"checkFirst": True})
    assert refusal(refused) == (422, "anonymize-off")

    await switch(lab, checkFirst=True)
    made = await http.post(f"{lab.url}/covers", json=body)
    assert made.status_code == 201, made.text
    # Turned off, "checked first" ends with it, and the box stays: the part is still black.
    await switch(lab, False)
    assert (await http.get(lab.url)).json()["checkFirst"] is False
    listed = (await http.get(f"{lab.url}/covers")).json()["items"]
    assert [item["id"] for item in listed] == [body["id"]]
    assert (await http.get(lab.url)).json()["covered"] is True
    assert (await http.delete(f"{lab.url}/covers/{body['id']}")).status_code == 204
    assert (await http.get(lab.url)).json()["covered"] is False


async def test_covers_are_drawn_moved_and_removed(lab: Lab) -> None:
    await switch(lab)
    series = (await lab.tree()).series[0]
    http = lab.annotator.http
    body = signed(lab, http, on(series))
    made = await http.post(f"{lab.url}/covers", json=body)
    assert made.status_code == 201, made.text
    box = made.json()
    assert (box["status"], box["task"], box["type"], box["revision"]) == (
        "submitted",
        COVERS,
        BOX,
        1,
    )
    assert box["payload"]["enc"] == body["payload"]["enc"]
    # A retry answers the same; another box under the ID does not.
    assert (await http.post(f"{lab.url}/covers", json=body)).status_code == 200
    other = signed(lab, http, on(series), cover_id=body["id"])
    assert refusal(await http.post(f"{lab.url}/covers", json=other)) == (409, "id-taken")

    async def revise(member: Any, revision: int) -> httpx2.Response:
        given = lab.sign(
            member,
            payload(),
            annotation_id=box["id"],
            revision=revision,
            target=on(series),
            task=COVERS,
        )
        return await member.post(  # type: ignore[no-any-return]
            f"{lab.url}/covers/{box['id']}/revisions",
            json={"revision": revision, "payload": given},
        )

    assert (await revise(http, 2)).status_code == 201
    assert refusal(await revise(http, 2)) == (409, "revision-conflict")
    assert refusal(await revise(lab.other.http, 3)) == (403, "not-author")

    # Every member sees the box; another annotator does not lift it, an admin does.
    url = f"{lab.url}/covers/{box['id']}"
    seen = (await lab.other.http.get(f"{lab.url}/covers", params={"seriesId": series})).json()
    assert [(item["id"], item["revision"]) for item in seen["items"]] == [(box["id"], 2)]
    assert refusal(await lab.other.http.delete(url)) == (403, "forbidden")
    assert (await lab.admin.delete(url)).status_code == 204
    assert (await http.get(f"{lab.url}/covers")).json()["items"] == []
    recent = (datetime.now(UTC) - timedelta(minutes=5)).isoformat()
    synced = await http.get(f"{lab.url}/covers", params={"updatedSince": recent})
    assert synced.json()["items"][0]["deletedAt"] is not None
    actions = await audit_actions(lab.admin, lab.url)
    assert [a for a in actions if a.startswith("cover.")] == [
        "cover.create",
        "cover.revise",
        "cover.remove",
    ]


async def test_what_a_cover_must_be(lab: Lab) -> None:
    await switch(lab)
    tree = await lab.tree()
    series, asset = tree.series[0], await lab.asset(tree.series[0])
    http = lab.annotator.http

    async def refused(body: dict[str, Any], client: Any = http) -> tuple[int, str]:
        return refusal(await client.post(f"{lab.url}/covers", json=body))

    # A box on a volume names the series, not one of its files; never a study.
    assert await refused(signed(lab, http, {"kind": "asset", "id": asset})) == (
        422,
        "not-a-picture",
    )
    assert await refused(signed(lab, http, {"kind": "study", "id": tree.studies[0]})) == (
        422,
        "not-a-picture",
    )
    # Signed for another task, or by somebody else.
    body = signed(lab, http, on(series))
    body["payload"] = lab.sign(
        http, payload(), annotation_id=body["id"], revision=1, target=on(series), task="lesion@2"
    )
    assert await refused(body) == (422, "invalid-signature")
    assert await refused(signed(lab, lab.other.http, on(series))) == (422, "invalid-signature")
    # Out of the member's site; unknown suggestions.
    assert await refused(signed(lab, lab.scoped.http, on(series)), lab.scoped.http) == (
        422,
        "unknown-target",
    )
    taken = [str(uuid.uuid7())]
    assert await refused(signed(lab, http, on(series), derived_from=taken)) == (
        422,
        "unknown-suggestion",
    )


FILE_RECEIPT = {k: v for k, v in RECEIPT.items() if k != "standard"}
"""What a client writes for files that are no DICOM."""


@pytest.mark.parametrize(
    ("plugin", "receipt", "target"),
    [
        ("ygg.volume@1", None, "series"),
        ("ygg.image2d@1", FILE_RECEIPT, "asset"),
        ("ygg.ultrasound@1", RECEIPT, "asset"),
        ("ygg.ultrasound@1", FILE_RECEIPT, None),
        ("ygg.ultrasound@1", None, None),
        ("ygg.video@1", FILE_RECEIPT, None),
        ("ygg.slide@1", RECEIPT, None),
        ("ygg.mesh@1", FILE_RECEIPT, None),
        ("ygg.signal@1", RECEIPT, None),
        ("ygg.forms@1", None, None),
        # A catalogue plugin: this server has no descriptor of it.
        ("org.example.scan@1", RECEIPT, None),
    ],
)
async def test_what_can_be_covered(
    lab: Lab,
    sessionmaker: Sessions,
    plugin: str,
    receipt: dict[str, Any] | None,
    target: str | None,
) -> None:
    """Pictures, and volumes one scrolls through: nothing else is covered, checked or counted."""
    await switch(lab)
    series = await become(sessionmaker, (await lab.tree()).series[0], plugin, receipt)
    asset = await lab.asset(series)
    http = lab.annotator.http
    for kind, object_id in (("series", series), ("asset", asset)):
        body = signed(lab, http, {"kind": kind, "id": object_id})
        answer = await http.post(f"{lab.url}/covers", json=body)
        if kind == target:
            assert answer.status_code == 201, answer.text
        else:
            slug = "not-a-picture" if target else "anonymize-unsupported"
            assert refusal(answer) == (422, slug)
    done = await check(lab, lab.annotator, series)
    listed = [p["seriesId"] for p in await pictures(lab, http)]
    total = (await http.get(f"{lab.url}/covers/progress")).json()["total"]
    if target:
        assert done.status_code == 200, done.text
        assert (listed, total["pictures"], total["picturesChecked"]) == ([series], 1, 1)
    else:
        assert refusal(done) == (422, "anonymize-unsupported")
        assert "Videos" in done.json()["detail"]
        assert (listed, total["pictures"], total["patients"]) == ([], 0, 0)


async def test_covers_are_no_annotations(lab: Lab) -> None:
    """They leave no trace in the study: lists, progress, folders, the queue, statistics."""
    await publish(lab, readers=1)
    await switch(lab)
    tree = await lab.tree()
    series = tree.series[0]
    paths = (
        "annotations",
        "annotations/progress",
        "annotations/work",
        "annotations/next",
        "folders",
        "annotations/activity",
    )

    async def study() -> list[Any]:
        found = []
        for path in paths:
            response = await lab.admin.get(f"{lab.url}/{path}")
            assert response.status_code == 200, response.text
            found.append(response.json())
        return found

    await read(lab, lab.annotator, series)
    before = await study()
    await cover(lab, lab.annotator, series)
    assert (await check(lab, lab.annotator, series)).status_code == 200
    assert await study() == before


# --- To check, checked --------------------------------------------------------------------------


async def test_pictures_are_to_check_until_somebody_says_so(lab: Lab) -> None:
    await switch(lab)
    first, second = await lab.tree(studies=2), await lab.tree()
    batch = await folder(lab, lab.other)
    await move(lab, batch, first.patient)
    everything = [*first.series, *second.series]
    assert [p["seriesId"] for p in await pictures(lab, lab.annotator.http)] == everything

    # Any annotator, in any folder. The first who said so stays.
    done = await check(lab, lab.annotator, first.series[0])
    assert done.status_code == 200, done.text
    assert done.json()["by"] == str(lab.annotator.id)
    again = await check(lab, lab.other, first.series[0])
    assert again.json() == done.json()
    [shown] = await pictures(lab, lab.annotator.http, state="checked")
    assert (shown["seriesId"], shown["checked"], shown["folderId"]) == (
        first.series[0],
        done.json(),
        batch,
    )
    # The next one to look at, after the one on screen.
    [next_] = await pictures(
        lab, lab.annotator.http, state="to-check", after=first.series[0], limit=1
    )
    assert next_["seriesId"] == first.series[1]

    async def progress(http: httpx2.AsyncClient) -> dict[Any, tuple[int, ...]]:
        found = (await http.get(f"{lab.url}/covers/progress")).json()
        keys = ("picturesChecked", "pictures", "patientsChecked", "patients")
        rows = {"total": found["total"], **{f["folderId"]: f for f in found["folders"]}}
        return {name: tuple(row[key] for key in keys) for name, row in rows.items()}

    assert await progress(lab.annotator.http) == {
        "total": (1, 3, 0, 2),
        batch: (1, 2, 0, 1),
        None: (0, 1, 0, 1),
    }
    assert await progress(lab.scoped.http) == {"total": (0, 0, 0, 0)}
    await check(lab, lab.other, first.series[1])
    assert (await progress(lab.admin))[batch] == (2, 2, 1, 1)

    # A box drawn later leaves it checked; a file added puts it back.
    await cover(lab, lab.annotator, first.series[0])
    assert len(await pictures(lab, lab.annotator.http, state="checked")) == 2
    await lab.asset(first.series[0])
    [left] = await pictures(lab, lab.annotator.http, state="checked")
    assert left["seriesId"] == first.series[1]
    url = f"{lab.url}/covers/pictures/{first.series[1]}/checked"
    assert (await lab.annotator.http.delete(url)).status_code == 204
    assert await pictures(lab, lab.annotator.http, state="checked") == []
    # Another site's picture is nobody's to check there; nor is one that is not a picture.
    assert (await check(lab, lab.scoped, first.series[0])).status_code == 404


async def test_a_box_changed_or_removed_puts_the_picture_back(lab: Lab) -> None:
    """Whoever checked it saw the name covered: moved or gone, the box may show it."""
    await switch(lab)
    series = (await lab.tree()).series[0]
    http = lab.annotator.http
    box = await cover(lab, lab.annotator, series)

    async def checked() -> bool:
        return bool(await pictures(lab, http, state="checked"))

    assert (await check(lab, lab.other, series)).status_code == 200
    assert await checked()
    moved = lab.sign(
        http, payload(), annotation_id=box["id"], revision=2, target=on(series), task=COVERS
    )
    url = f"{lab.url}/covers/{box['id']}"
    body = {"revision": 2, "payload": moved, "derivedFrom": []}
    assert (await http.post(f"{url}/revisions", json=body)).status_code == 201
    assert not await checked()

    assert (await check(lab, lab.other, series)).status_code == 200
    assert (await http.delete(url)).status_code == 204
    assert not await checked()


async def test_nobody_checks_files_they_did_not_see(lab: Lab) -> None:
    await switch(lab)
    series = (await lab.tree()).series[0]
    await lab.asset(series)
    seen = await files_of(lab, series)
    assert seen
    # Another file arrives while the page is open.
    await lab.asset(series)
    late = await check(lab, lab.annotator, series, seen)
    assert refusal(late) == (409, "picture-changed")
    assert await pictures(lab, lab.annotator.http, state="checked") == []
    assert (await check(lab, lab.annotator, series)).status_code == 200
    # One already checked is no way round it, and a request must say what it saw.
    assert refusal(await check(lab, lab.other, series, seen)) == (409, "picture-changed")
    url = f"{lab.url}/covers/pictures/{series}/checked"
    assert (await lab.annotator.http.put(url)).status_code == 422


async def test_checked_first_keeps_pictures_from_the_queue(lab: Lab) -> None:
    await publish(lab, readers=1)
    tree = await lab.tree(studies=2)
    one, two = tree.series
    await switch(lab)
    # Without the option checking stops nobody.
    assert await queued(lab, lab.annotator) == {one, two}
    await switch(lab, checkFirst=True)
    assert await queued(lab, lab.annotator) == set()
    refused = await lab.create(lab.annotator.http, "finding", "series", one, version=3)
    assert refusal(refused) == (409, "not-checked")
    await check(lab, lab.other, one)
    assert await queued(lab, lab.annotator) == {one}
    await read(lab, lab.annotator, one)
    # One that a reader started goes on, whatever happens to the picture's state.
    work = await lab.annotator.http.get(f"{lab.url}/annotations/work")
    assert work.status_code == 200


async def test_checked_first_does_not_hold_what_cannot_be_checked(
    lab: Lab, sessionmaker: Sessions
) -> None:
    await publish(lab, readers=1)
    video = await become(sessionmaker, (await lab.tree()).series[0], "ygg.video@1")
    mesh = await become(sessionmaker, (await lab.tree()).series[0], "ygg.mesh@1")
    scan = (await lab.tree()).series[0]
    await switch(lab, checkFirst=True)
    assert await queued(lab, lab.annotator) == {video, mesh}
    await read(lab, lab.annotator, video)
    refused = await lab.create(lab.annotator.http, "finding", "series", scan, version=3)
    assert refusal(refused) == (409, "not-checked")


async def test_deleted_data_takes_its_covers(lab: Lab) -> None:
    await switch(lab)
    tree = await lab.tree(studies=2)
    for series in tree.series:
        await cover(lab, lab.annotator, series)
    assert (await lab.admin.delete(f"{lab.url}/series/{tree.series[0]}")).status_code == 204
    left = (await lab.admin.get(f"{lab.url}/covers")).json()["items"]
    assert [item["seriesId"] for item in left] == [tree.series[1]]
    assert (await lab.admin.delete(f"{lab.url}/patients/{tree.patient}")).status_code == 204
    assert (await lab.admin.get(f"{lab.url}/covers")).json()["items"] == []


# --- Processors ---------------------------------------------------------------------------------

TEXT_FINDER: dict[str, Any] = {
    **THRESHOLD,
    "outputs": [{"id": "boxes", "type": BOX, "labels": ["text"]}],
}


async def suggesting(bench: Bench) -> tuple[Any, str, list[str]]:
    """A processor whose boxes go to covers, and a series for it."""
    entries: list[dict[str, Any]] = [
        {**p, "outputs": [{"output": "boxes", "task": "ygg.covers"}]}
        if p["id"] == "threshold"
        else p
        for p in cast("list[dict[str, Any]]", PROCESSORS)
    ]
    body = publication(bench.ring.setup, processors_manifest(4, entries))
    published = await bench.admin.post(f"{bench.url}/manifests", json=body)
    assert published.status_code == 201, published.text
    proc = await bench.register(descriptor=TEXT_FINDER)
    series, assets = await bench.series_with_assets()
    return proc, series, assets


def suggestion(run: Run, series: str) -> dict[str, Any]:
    return run.result(on(series), task=COVERS, type_=BOX)


async def test_processors_suggest_and_people_decide(bench: Bench) -> None:
    setup = bench.lab
    proc, series, assets = await suggesting(bench)
    run = await claimed(bench, proc, series, [series, *assets])
    assert run.lease["outputs"] == [{"output": "boxes", "task": COVERS}]
    first, second = suggestion(run, series), suggestion(run, series)
    # Nothing is stored in a project that did not turn the mode on.
    assert refusal(await run.results(first)) == (409, "anonymize-off")
    await switch(setup)
    posted = await run.results(first, second)
    assert posted.status_code == 200, posted.text
    assert [a["status"] for a in posted.json()["annotations"]] == ["proposal", "proposal"]
    assert (await run.results(first)).status_code == 200  # A retry.
    wrong = run.result(on(series), task=COVERS)
    assert refusal(await run.results(wrong)) == (422, "invalid-output")
    await run.finish()

    http = setup.annotator.http
    assert (await http.get(f"{setup.url}/annotations")).json()["items"] == []
    [picture] = await pictures(setup, http)
    assert (picture["covers"], picture["suggestions"], picture["checked"]) == (0, 2, None)

    # One is taken by a box that names it, the other dismissed; the picture is still to check.
    box = await cover(setup, setup.annotator, series, derived_from=[first["id"]])
    assert box["provenance"]["method"] == "semi-automatic"
    dismissed = await http.put(f"{setup.url}/covers/{second['id']}/dismissed")
    assert dismissed.json()["status"] == "rejected"

    async def states() -> dict[str, str]:
        listed = (await http.get(f"{setup.url}/covers")).json()["items"]
        return {item["id"]: item["status"] for item in listed}

    assert await states() == {
        box["id"]: "submitted",
        first["id"]: "accepted",
        second["id"]: "rejected",
    }
    [picture] = await pictures(setup, http)
    assert (picture["covers"], picture["suggestions"], picture["checked"]) == (1, 0, None)
    refused = await http.put(f"{setup.url}/covers/{first['id']}/dismissed")
    assert refusal(refused) == (409, "suggestion-taken")
    refused = await http.delete(f"{setup.url}/covers/{first['id']}")
    assert refusal(refused) == (409, "is-suggestion")
    # Removing the box leaves its suggestion waiting again.
    assert (await http.delete(f"{setup.url}/covers/{box['id']}")).status_code == 204
    assert (await http.delete(f"{setup.url}/covers/{second['id']}/dismissed")).status_code == 200
    assert await states() == {first["id"]: "proposal", second["id"]: "proposal"}

    # Another run of the processor replaces what still waits, not what was answered.
    await http.put(f"{setup.url}/covers/{second['id']}/dismissed")
    run = await claimed(bench, proc, series, [series, *assets])
    third = suggestion(run, series)
    assert (await run.results(third)).status_code == 200
    assert await states() == {second["id"]: "rejected", third["id"]: "proposal"}
    actions = await audit_actions(setup.admin, setup.url)
    assert {"cover.suggest", "cover.answer", "cover.dismiss", "cover.replace"} <= set(actions)


async def test_a_processor_cannot_suggest_on_a_video(bench: Bench, sessionmaker: Sessions) -> None:
    setup = bench.lab
    await switch(setup)
    proc, series, assets = await suggesting(bench)
    run = await claimed(bench, proc, series, [series, *assets])
    await become(sessionmaker, series, "ygg.video@1")
    refused = await run.results(suggestion(run, series))
    assert refusal(refused) == (422, "anonymize-unsupported")
    assert refused.json()["errors"][0]["pointer"] == "/body/annotations/0/target"
    listed = await setup.annotator.http.get(f"{setup.url}/covers")
    assert listed.json()["items"] == []


# --- Demo projects ------------------------------------------------------------------------------


async def test_a_demo_project_shows_no_covered_picture(
    lab: Lab, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    """Its visitors' browsers download the pictures as they are."""
    await switch(lab)
    series = (await lab.tree()).series[0]
    box = await cover(lab, lab.annotator, series)
    async with sessionmaker() as db:
        await db.execute(
            update(Project)
            .where(Project.id == lab.data.ring.setup.id)
            .values(encryption="server", open=True)
        )
        await db.commit()
    demo = {"demo": True, "dataCheck": 1}
    refused = await lab.admin.put(f"{lab.url}/demo", json=demo)
    assert refusal(refused) == (409, "covered-pictures")
    assert (await lab.admin.delete(f"{lab.url}/covers/{box['id']}")).status_code == 204
    # Without boxes it may be one, and the mode goes off with it: visitors have no boxes to read.
    await switch(lab, True, checkFirst=True)
    made = await lab.admin.put(f"{lab.url}/demo", json=demo)
    assert made.status_code == 200, made.text
    assert (made.json()["anonymize"], made.json()["checkFirst"]) == (False, False)
    http = lab.annotator.http
    refused = await http.post(f"{lab.url}/covers", json=signed(lab, http, on(series)))
    assert refusal(refused) == (409, "project-demo")
    await switch(lab, False)
    refused = await lab.admin.patch(lab.url, json={"anonymize": True})
    assert refusal(refused) == (409, "project-demo")


# --- Releases -----------------------------------------------------------------------------------


async def volume(rig: Rig) -> tuple[list[dict[str, Any]], str, str, bytes]:
    """A patient with one NIfTI volume: the export's inputs, the series, the file, its bytes."""
    patient = await rig.patient("P-7")
    study = await rig.study(patient, "baseline")
    series = str(uuid.uuid7())
    geometry = {
        "dimensions": [12, 10, 6],
        "spacing": [1, 1, 2],
        "origin": [0, 0, 0],
        "direction": [[-1, 0, 0], [0, -1, 0], [0, 0, 1]],
    }
    await rig.post(
        "/series",
        {
            "id": series,
            "studyId": study,
            "modality": "ct",
            "plugin": "ygg.volume@1",
            "encMeta": rig.meta(series, {"kind": "series", "geometry": geometry}, study),
        },
    )
    values = np.arange(12 * 10 * 6, dtype=np.int16).reshape(12, 10, 6) - 300
    content = gzip.compress(NIFTI_IMAGE(values, np.diag([1, 1, 2, 1])).to_bytes())
    asset = await rig.asset(series, content, NIFTI_GZ)
    root = await rig.root()
    items = [
        rig.grant("patient", patient, root),
        rig.grant("study", study, root),
        rig.grant("series", series, root),
        rig.grant("asset", asset, root),
    ]
    return items, series, asset, content


async def boxed(rig: Rig, series: str, low: list[float], high: list[float]) -> dict[str, Any]:
    """A cover with a real sealed box, by the annotator."""
    cover_id = str(uuid.uuid7())
    plain = {
        "body": {"label": "cover"},
        "selector": {
            "space": "voxel",
            "frameOfReference": "series",
            "geometry": {"type": "Box", "min": low, "max": high},
        },
    }
    sealed = seal_bound_object(
        rig.key(cover_id),
        json.dumps(plain).encode(),
        BoundContext.annotation_payload(rig.project, "series", series, COVERS),
        object_id=cover_id,
        revision=1,
    )
    given = {"enc": b64(sealed), "epoch": 1}
    return await cover(rig.lab, rig.lab.annotator, series, given=given, cover_id=cover_id)


def stated(*covers: dict[str, Any]) -> dict[str, Any]:
    pairs = [(c["id"], c["revision"]) for c in covers]
    return {
        "formats": ["ygg-native"],
        "covers": {"apply": True, "count": len(pairs), "sha256": covers_digest(pairs)},
    }


async def stored(rig: Rig, asset: str) -> bytes:
    async with httpx2.AsyncClient() as http:
        url = rig.storage.presign_get(object_key(rig.lab.data.ring.setup.id, uuid.UUID(asset)))
        response = await http.get(url)
    assert response.status_code == 200, response.text
    return response.content


async def test_a_release_blacks_out_its_copy_only(rig: Rig) -> None:
    items, series, asset, content = await volume(rig)
    await switch(rig)
    box = await boxed(rig, series, [2, 0, 1], [4, 3, 2])
    root = await rig.root()
    before = await stored(rig, asset)
    export = await rig.start([*items, rig.grant("cover", box["id"], root, revision=1)], stated(box))
    assert (await rig.detail(export))["coversChanged"] is False
    # Removed after the start: this release still applies what it was granted, and says so.
    removed = await rig.lab.annotator.http.delete(f"{rig.url}/covers/{box['id']}")
    assert removed.status_code == 204
    await rig.run()
    detail = await rig.detail(export)
    assert detail["status"] == "ready", rig.opened_note(export, detail["error"])
    [listed] = (await rig.lab.admin.get(f"{rig.url}/exports")).json()["items"]
    assert (detail["coversChanged"], listed["coversChanged"]) == (True, True)
    assert (detail["covers"], detail["pictures"]) == ("apply", {"total": 1, "checked": 0})

    archive = await rig.download(export)
    [name] = [n for n in archive.files if n.endswith(".nii.gz")]
    was = np.asanyarray(nib.Nifti1Image.from_bytes(gzip.decompress(content)).dataobj)
    now = np.asanyarray(nib.Nifti1Image.from_bytes(gzip.decompress(archive.files[name])).dataobj)
    inside = np.zeros(was.shape, bool)
    inside[2:5, 0:4, 1:3] = True
    assert (now[inside] == was.min()).all()
    assert (now[~inside] == was[~inside]).all()
    assert archive.manifest["covers"] == {"applied": True, "boxes": 1, "files": 1}
    assert not [n for n in archive.files if n.startswith("annotations/")]
    # The original in storage is the one uploaded, byte for byte.
    assert await stored(rig, asset) == before


async def test_a_box_that_cannot_be_applied_stops_the_release(rig: Rig) -> None:
    items, series, asset, _ = await volume(rig)
    await switch(rig)
    box = await boxed(rig, series, [40, 0, 1], [44, 3, 2])
    root = await rig.root()
    export = await rig.start([*items, rig.grant("cover", box["id"], root, revision=1)], stated(box))
    await rig.run()
    detail = await rig.detail(export)
    assert detail["status"] == "failed"
    message = rig.opened_note(export, detail["error"])["message"]
    assert "cannot be blacked out" in message
    assert asset in message and "P-7" in message
    await run_jobs()
    assert await rig.keys_under(export) == []


async def test_a_release_does_not_start_without_every_box(rig: Rig) -> None:
    """What an app from before covers, or a page open since before the last box, would send."""
    items, series, _, _ = await volume(rig)
    await switch(rig)
    box = await boxed(rig, series, [0, 0, 0], [1, 1, 1])
    root = await rig.root()

    async def started(*covers: dict[str, Any], **parameters: Any) -> Exception | None:
        inputs = [rig.grant("cover", c["id"], root, revision=c["revision"]) for c in covers]
        try:
            await rig.start([*items, *inputs], {"formats": ["ygg-native"], **parameters})
        except AssertionError as error:
            return error
        return None

    assert "covers-changed" in str(await started())
    assert "stale-revision" in str(await started({**box, "revision": 2}))
    await rig.lab.annotator.http.delete(f"{rig.url}/covers/{box['id']}")
    assert "unknown-object" in str(await started(box))
    assert await started() is None


async def test_only_an_internal_release_shows_covered_parts(rig: Rig) -> None:
    items, series, _, content = await volume(rig)
    await switch(rig)
    await boxed(rig, series, [0, 0, 0], [1, 1, 1])
    body = await draft(rig, {"formats": ["ygg-native"]}, covers="leave")
    refused = await rig.admin.post(f"{rig.url}/exports", json=body)
    assert refusal(refused) == (422, "covers-left")

    left = {"formats": ["ygg-native"], "internal": True, "covers": {"apply": False}}
    export = await leave(rig, items, left)
    await rig.run()
    detail = await rig.detail(export)
    assert (detail["status"], detail["covers"]) == ("ready", "leave")
    files = await archived(rig, export)
    assert content in files.values()
    assert json.loads(files["manifest.json"])["covers"] == {"applied": False}


async def draft(rig: Rig, parameters: dict[str, Any], **extra: Any) -> dict[str, Any]:
    """An export request signed by the admin."""
    root = await rig.root()
    export_id, parameters_id = str(uuid.uuid7()), str(uuid.uuid7())
    sealed = seal_bound_object(
        rig.key(parameters_id),
        json.dumps(parameters).encode(),
        BoundContext.export_parameters(rig.project, export_id, "host"),
        object_id=parameters_id,
    )
    body: dict[str, Any] = {
        "id": export_id,
        "worker": rig.worker_id,
        "destination": "host",
        "parameters": {
            "id": parameters_id,
            "epoch": 1,
            "key": rig.export_grant(parameters_id, 1, root, export_id),
            "ciphertext": b64(sealed),
        },
        **(
            {"purpose": "internal"}
            if parameters.get("internal")
            else {"purpose": "sharing", "dataCheck": 1}
        ),
    }
    setup = rig.lab.data.ring.setup
    statement = export_statement(setup.identity, setup.admin_id, root, body)
    rig.statements[export_id] = hashlib.sha256(base64.b64decode(statement["statement"])).digest()
    return {**body, "statement": statement, **extra}


async def leave(rig: Rig, items: list[dict[str, Any]], parameters: dict[str, Any]) -> str:
    body = await draft(rig, parameters, covers="leave")
    export_id = str((await rig.post("/exports", body))["id"])
    root = await rig.root()
    inputs = [
        {
            **{k: v for k, v in item.items() if not k.startswith("_")},
            "grant": rig.export_grant(item["id"], 1, root, export_id),
        }
        for item in items
    ]
    added = await rig.admin.post(f"{rig.url}/exports/{export_id}/inputs", json={"inputs": inputs})
    assert added.status_code == 200, added.text
    started = await rig.admin.post(f"{rig.url}/exports/{export_id}:start")
    assert started.status_code == 200, started.text
    return export_id


async def archived(rig: Rig, export: str) -> dict[str, bytes]:
    """The files of an internal release, read from storage: its link opens for members only."""
    [key] = await rig.keys_under(export)
    async with httpx2.AsyncClient() as http:
        data = (await http.get(rig.storage.presign_get(key, expires_in=60))).content
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


async def test_sharing_after_looking_through_the_pictures(rig: Rig) -> None:
    """The other way to share: no statement, and the release says how many were looked at."""
    items, series, _, _ = await volume(rig)
    body = await draft(rig, {"formats": ["ygg-native"]}, lookedThrough=True)
    del body["dataCheck"]
    refused = await rig.admin.post(f"{rig.url}/exports", json=body)
    assert refusal(refused) == (422, "anonymize-off")
    await switch(rig)
    made = await rig.post("/exports", body)
    assert (made["lookedThrough"], made["dataCheck"], made["pictures"]) == (True, None, None)
    root = await rig.root()
    inputs = [
        {
            **{k: v for k, v in item.items() if not k.startswith("_")},
            "grant": rig.export_grant(item["id"], 1, root, made["id"]),
        }
        for item in items
    ]
    await rig.admin.post(f"{rig.url}/exports/{made['id']}/inputs", json={"inputs": inputs})
    start = f"{rig.url}/exports/{made['id']}:start"
    refused = await rig.admin.post(start)
    assert refusal(refused) == (409, "pictures-not-checked")
    assert "0 of 1" in refused.json()["detail"]
    assert (await check(rig, rig.lab.annotator, series)).status_code == 200
    started = await rig.admin.post(start)
    assert started.json()["pictures"] == {"total": 1, "checked": 1}
    assert started.json()["dataCheck"] is None
    events = (await rig.admin.get(f"{rig.url}/audit", params={"limit": 1000})).json()
    [created] = [e for e in events if e["action"] == "export.create"]
    assert created["note"] == "looked-through"


async def test_looking_through_is_not_enough_for_a_video(rig: Rig, sessionmaker: Sessions) -> None:
    """Nobody can look at one in the Anonymize mode, so its release needs the statement."""
    items, series, _, _ = await volume(rig)
    await switch(rig)
    assert (await check(rig, rig.lab.annotator, series)).status_code == 200
    study = items[1]["id"]
    video = await rig.series(study, "Laparoscopy")
    film = await rig.asset(video, os.urandom(200))
    await become(sessionmaker, video, "ygg.video@1", FILE_RECEIPT)
    body = await draft(rig, {"formats": ["ygg-native"]}, lookedThrough=True)
    del body["dataCheck"]
    made = await rig.post("/exports", body)
    root = await rig.root()
    inputs = [
        {
            **{k: v for k, v in item.items() if not k.startswith("_")},
            "grant": rig.export_grant(item["id"], 1, root, made["id"]),
        }
        for item in [*items, rig.grant("series", video, root), rig.grant("asset", film, root)]
    ]
    added = await rig.admin.post(f"{rig.url}/exports/{made['id']}/inputs", json={"inputs": inputs})
    assert added.status_code == 200, added.text
    start = f"{rig.url}/exports/{made['id']}:start"
    refused = await rig.admin.post(start)
    assert refusal(refused) == (409, "statement-needed")
    assert "1 of the items" in refused.json()["detail"]
    started = await rig.admin.post(start, json={"dataCheck": 1})
    assert started.status_code == 200, started.text
    # The video is no picture that was left out: it is counted apart, in the list too.
    [listed] = (await rig.admin.get(f"{rig.url}/exports")).json()["items"]
    for shown in (started.json(), listed):
        assert shown["pictures"] == {"total": 1, "checked": 1}
        assert shown["unsupported"] == [{"plugin": "ygg.video@1", "items": 1}]
        assert shown["dataCheck"] == 1


async def test_whoever_stops_looking_may_state_it_instead(rig: Rig) -> None:
    items, _, _, _ = await volume(rig)
    await switch(rig)
    body = await draft(rig, {"formats": ["ygg-native"]}, lookedThrough=True)
    del body["dataCheck"]
    made = await rig.post("/exports", body)
    root = await rig.root()
    start = f"{rig.url}/exports/{made['id']}:start"

    async def add(given: list[dict[str, Any]]) -> None:
        inputs = [
            {
                **{k: v for k, v in item.items() if not k.startswith("_")},
                "grant": rig.export_grant(item["id"], 1, root, made["id"]),
            }
            for item in given
        ]
        added = await rig.admin.post(
            f"{rig.url}/exports/{made['id']}/inputs", json={"inputs": inputs}
        )
        assert added.status_code == 200, added.text

    # Without a picture there was nothing to look through.
    await add(items[:1])
    refused = await rig.admin.post(start)
    assert refusal(refused) == (409, "pictures-not-checked")
    await add(items[1:])
    unknown = await rig.admin.post(start, json={"dataCheck": 99})
    assert refusal(unknown) == (422, "data-check-required")
    started = await rig.admin.post(start, json={"dataCheck": 1})
    assert started.status_code == 200, started.text
    assert (started.json()["dataCheck"], started.json()["lookedThrough"]) == (1, True)
    events = (await rig.admin.get(f"{rig.url}/audit", params={"limit": 1000})).json()
    [granted] = [e for e in events if e["action"] == "export.grant"]
    assert granted["note"] == "data-check 1"


async def test_thumbnails_are_not_exported(rig: Rig) -> None:
    items, series, _, _ = await volume(rig)
    small = await rig.asset(
        series,
        os.urandom(200),
        {"kind": "asset", "format": "thumbnail", "mediaType": "image/png"},
        role="thumbnail",
    )
    with pytest.raises(AssertionError, match="unknown-object"):
        await rig.start(
            [*items, rig.grant("asset", small, await rig.root())], {"formats": ["ygg-native"]}
        )


# --- Migration ----------------------------------------------------------------------------------


def test_the_downgrade_refuses_while_pictures_are_covered(settings: Settings) -> None:
    module = importlib.import_module("ygg_api.migrations.versions.0094_covers")
    engine = create_engine(make_url(settings.database_url).set(drivername="postgresql+psycopg"))
    project = uuid.uuid4()
    try:
        with engine.connect() as connection:
            connection.execute(
                text("CREATE TEMP TABLE covers (project_id uuid, status text, deleted_at text)")
            )
            connection.execute(
                text("INSERT INTO covers VALUES (:p, 'proposal', null), (:p, 'submitted', 'x')"),
                {"p": project},
            )
            module.check_covers(connection)
            connection.execute(
                text("INSERT INTO covers VALUES (:p, 'submitted', null)"), {"p": project}
            )
            with pytest.raises(RuntimeError, match=str(project)):
                module.check_covers(connection)
    finally:
        engine.dispose()


def test_down_and_up_again(settings: Settings) -> None:
    """The schema comes back as the models say (`alembic check`)."""
    config = migrations.config(settings.database_url)
    command.downgrade(config, "0093")
    command.upgrade(config, "head")
    command.check(config)
