"""Folders of patients (spec §6): the names on a folder are the people who read it, each of them
all of it; a folder without names, and patients in none, are open to every reader."""

import importlib
import uuid
from typing import Any

import httpx2
import pytest
from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import Lab, lab  # noqa: F401
from test_data import _bucket_configured, data, meta  # noqa: F401 (fixtures)
from test_members import Member, audit_actions
from test_multi_annotator import ids, tasks_v3
from test_projects import problem_type

from ygg_api.annotations.progress import readings_of, work
from ygg_api.annotations.service import Scope
from ygg_api.projects.models import Project
from ygg_api.settings import Settings


async def publish(setup: Lab, version: int = 3, **finding: Any) -> None:
    """A manifest whose one task is `finding` (series, required)."""
    [task] = [t for t in tasks_v3(**{"required": True, **finding}) if t["id"] == "finding"]
    published = await setup.publish(version, [task])
    assert published.status_code == 201, published.text


async def folder(setup: Lab, *names: Member | str) -> str:
    made = await setup.data.post("/folders", {"id": str(uuid.uuid7()), "encMeta": meta()})
    if names:
        await put_names(setup, made["id"], *names)
    return str(made["id"])


async def put_names(setup: Lab, folder_id: str, *names: Member | str) -> dict[str, Any]:
    put = await setup.admin.put(
        f"{setup.url}/folders/{folder_id}/readers",
        json={"userIds": [n if isinstance(n, str) else str(n.id) for n in names]},
    )
    assert put.status_code == 200, put.text
    found: dict[str, Any] = put.json()
    return found


async def move(setup: Lab, folder_id: str | None, *patients: str) -> int:
    moved = await setup.admin.post(
        f"{setup.url}/folders/move", json={"folderId": folder_id, "patientIds": list(patients)}
    )
    assert moved.status_code == 200, moved.text
    return int(moved.json()["moved"])


async def folders(setup: Lab, http: httpx2.AsyncClient | None = None) -> dict[str, Any]:
    response = await (http or setup.admin).get(f"{setup.url}/folders")
    assert response.status_code == 200, response.text
    found: dict[str, Any] = response.json()
    return found


async def queued(setup: Lab, member: Member) -> set[str]:
    """The targets the queue offers the member, walking all of it."""
    found: set[str] = set()
    after = None
    while True:
        response = await member.http.get(
            f"{setup.url}/annotations/next", params={"after": after} if after else {}
        )
        assert response.status_code == 200, response.text
        if (item := response.json()["item"]) is None:
            return found
        found.add(item["target"]["id"])
        after = item["after"]


async def completed(setup: Lab) -> int:
    progress = (await setup.admin.get(f"{setup.url}/annotations/progress")).json()
    return int(next(t for t in progress["tasks"] if t["task"] == "finding")["completed"])


async def read(setup: Lab, member: Member, series: str, version: int = 3) -> dict[str, Any]:
    return await setup.annotate(
        member.http, "finding", "series", series, version=version, status="submitted"
    )


async def readers(setup: Lab, member: Member) -> dict[str, dict[str, bool]]:
    """Per patient, who the work status says reads it and whether they finished."""
    response = await member.http.get(f"{setup.url}/annotations/work")
    assert response.status_code == 200, response.text
    return {
        entry["patientId"]: {reader["userId"]: reader["done"] for reader in entry["readers"]}
        for entry in response.json()["patients"]
    }


async def test_a_folders_names_read_all_of_it_and_nobody_else(lab: Lab) -> None:  # noqa: F811
    await publish(lab, readers=1, independent=True)
    named, loose = await lab.tree(studies=2), await lab.tree()
    pair = await folder(lab, lab.annotator, lab.other)
    assert await move(lab, pair, named.patient) == 1
    assert await move(lab, pair, named.patient) == 0

    # The names are offered all of it and the open patients; the others the open ones only.
    everything = {*named.series, *loose.series}
    assert await queued(lab, lab.annotator) == everything
    assert await queued(lab, lab.third) == set(loose.series)
    refused = await lab.create(lab.third.http, "finding", "series", named.series[0], version=3)
    assert (refused.status_code, problem_type(refused)) == (403, "not-a-reader")
    # Admins read there only when named.
    refused = await lab.create(lab.admin, "finding", "series", named.series[0], version=3)
    assert (refused.status_code, problem_type(refused)) == (403, "not-a-reader")

    # One reading does not close the item to the other name, though the task takes one reader.
    for series in named.series:
        await read(lab, lab.annotator, series)
    assert await queued(lab, lab.annotator) == set(loose.series)
    assert await queued(lab, lab.other) == everything
    assert await completed(lab) == 0
    # Everyone who annotates knows who has finished the patient, and sees no answer of theirs.
    done = {str(lab.annotator.id): True, str(lab.other.id): False}
    assert await readers(lab, lab.other) == {named.patient: done}
    assert await readers(lab, lab.third) == {named.patient: done}
    seen = await lab.other.http.get(f"{lab.url}/annotations")
    assert ids(seen) == set()

    [shown] = (await folders(lab, lab.third.http))["items"]
    assert shown["readers"] == [
        {"userId": str(lab.annotator.id), "done": 1, "total": 1},
        {"userId": str(lab.other.id), "done": 0, "total": 1},
    ]
    assert (shown["patients"], shown["done"], shown["total"]) == (1, 0, 1)
    for series in named.series:
        await read(lab, lab.other, series)
    assert await completed(lab) == 2
    [shown] = (await folders(lab))["items"]
    assert (shown["done"], shown["total"]) == (1, 1)
    mine = (await lab.other.http.get(f"{lab.url}/annotations/work")).json()["items"]
    assert {i["target"]["id"] for i in mine if i.get("assigned")} == set(named.series)


async def test_an_open_folder_and_no_folder_change_nothing(lab: Lab) -> None:  # noqa: F811
    await publish(lab, readers=1)
    inside, outside = await lab.tree(), await lab.tree()
    await move(lab, await folder(lab), inside.patient)
    both = {*inside.series, *outside.series}
    assert await queued(lab, lab.annotator) == await queued(lab, lab.third) == both
    # First come, first served.
    await read(lab, lab.annotator, inside.series[0])
    assert await queued(lab, lab.third) == set(outside.series)
    assert await completed(lab) == 1
    assert await readers(lab, lab.third) == {inside.patient: {str(lab.annotator.id): True}}
    listed = await folders(lab)
    assert [(f["patients"], f["done"], f["total"], f["readers"]) for f in listed["items"]] == [
        (1, 1, 1, [])
    ]
    assert listed["noFolder"] == {"patients": 1, "done": 0, "total": 1}


async def test_assigned_tasks_keep_their_people(lab: Lab) -> None:  # noqa: F811
    await publish(lab, readers=1, assignment="assigned")
    put = await lab.admin.put(
        f"{lab.url}/assignments/finding", json={"userIds": [str(lab.annotator.id)]}
    )
    assert put.status_code == 200, put.text
    tree = await lab.tree()
    await move(lab, await folder(lab, lab.other), tree.patient)
    assert await queued(lab, lab.annotator) == set(tree.series)
    assert await queued(lab, lab.other) == set()
    refused = await lab.create(lab.other.http, "finding", "series", tree.series[0], version=3)
    assert (refused.status_code, problem_type(refused)) == (403, "not-assigned")
    await read(lab, lab.annotator, tree.series[0])
    assert await completed(lab) == 1
    # The name has nothing to read there; who read it still shows.
    assert await readers(lab, lab.other) == {tree.patient: {str(lab.annotator.id): True}}
    [shown] = (await folders(lab))["items"]
    assert shown["readers"] == [{"userId": str(lab.other.id), "done": 0, "total": 0}]
    assert (shown["done"], shown["total"]) == (1, 1)


async def test_moves_and_new_names_keep_the_work_done(lab: Lab) -> None:  # noqa: F811
    await publish(lab, readers=1)
    tree = await lab.tree(studies=2)
    mine = await folder(lab, lab.annotator)
    await move(lab, mine, tree.patient)
    first = await read(lab, lab.annotator, tree.series[0])

    await move(lab, await folder(lab, lab.other), tree.patient)
    # The author keeps the reading, revises it, and starts no other there.
    revised = await lab.revise(lab.annotator.http, first, status="submitted")
    assert revised.status_code == 201, revised.text
    refused = await lab.create(lab.annotator.http, "finding", "series", tree.series[1], version=3)
    assert (refused.status_code, problem_type(refused)) == (403, "not-a-reader")
    assert await queued(lab, lab.annotator) == set()
    assert await queued(lab, lab.other) == set(tree.series)
    # It counts as theirs, and the new reader still reads it all.
    progress = (await lab.annotator.http.get(f"{lab.url}/annotations/progress")).json()
    assert progress["tasks"][0]["mine"]["submitted"] == 1
    assert await completed(lab) == 0
    assert await readers(lab, lab.third) == {
        tree.patient: {str(lab.annotator.id): True, str(lab.other.id): False}
    }

    # Out of any folder, the reading fills its item for everyone.
    await move(lab, None, tree.patient)
    assert await completed(lab) == 1
    assert await queued(lab, lab.third) == {tree.series[1]}
    # Deleting a folder leaves its patients, in none.
    await move(lab, mine, tree.patient)
    gone = await lab.admin.delete(f"{lab.url}/folders/{mine}")
    assert gone.status_code == 204, gone.text
    patient = (await lab.admin.get(f"{lab.url}/patients/{tree.patient}")).json()
    assert patient["deletedAt"] is None and "folderId" not in patient
    assert ids(await lab.admin.get(f"{lab.url}/annotations")) == {first["id"]}


async def test_region_answers_follow_their_shape(lab: Lab) -> None:  # noqa: F811
    tree = await lab.tree()
    shape = await lab.annotate(lab.annotator.http, "lesion", "series", tree.series[0])
    await move(lab, await folder(lab, lab.other), tree.patient)
    made = await lab.create(lab.annotator.http, "lesion-type", "annotation", shape["id"])
    assert made.status_code == 201, made.text
    refused = await lab.create(lab.third.http, "lesion-type", "annotation", shape["id"])
    assert (refused.status_code, problem_type(refused)) == (403, "not-a-reader")


async def test_the_others_correct_what_the_names_read(lab: Lab) -> None:  # noqa: F811
    await publish(lab, readers=1, correction=True, independent=True)
    tree = await lab.tree()
    [series] = tree.series
    await move(lab, await folder(lab, lab.annotator, lab.other), tree.patient)

    async def stage(member: Member) -> list[dict[str, Any]]:
        response = await member.http.get(
            f"{lab.url}/annotations/stages", params={"target": [series, str(uuid.uuid4())]}
        )
        assert response.status_code == 200, response.text
        return list(response.json()["items"])

    entry = {"task": "finding", "targetId": series, "readers": 2}
    assert await stage(lab.annotator) == [{**entry, "corrects": False}]
    assert await stage(lab.third) == [{**entry, "corrects": True}]

    first = await read(lab, lab.annotator, series)
    derived = {"method": "manual", "derivedFrom": [first["id"]]}
    # One of two names: nobody corrects or sees it yet, and a name never corrects.
    early = await lab.create(
        lab.third.http, "finding", "series", series, version=3, provenance=derived
    )
    assert (early.status_code, problem_type(early)) == (409, "readings-incomplete")
    assert ids(await lab.third.http.get(f"{lab.url}/annotations")) == set()
    assert await queued(lab, lab.third) == set()
    refused = await lab.create(
        lab.other.http, "finding", "series", series, version=3, provenance=derived
    )
    assert (refused.status_code, problem_type(refused)) == (403, "reader-corrects")

    await read(lab, lab.other, series)
    assert await queued(lab, lab.third) == {series}
    assert first["id"] in ids(await lab.third.http.get(f"{lab.url}/annotations"))
    made = await lab.create(
        lab.third.http,
        "finding",
        "series",
        series,
        version=3,
        status="submitted",
        provenance=derived,
    )
    assert made.status_code == 201, made.text
    assert made.json()["correction"] is True
    assert await completed(lab) == 1


async def test_known_answers_and_repeats(lab: Lab) -> None:  # noqa: F811
    await publish(
        lab, readers=1, knownAnswers=True, repeat={"percent": 100, "after": 1}, independent=True
    )
    admin = str(lab.data.ring.setup.admin_id)
    theirs, shared = await lab.tree(), await lab.tree()
    other = await folder(lab, lab.other)
    await move(lab, other, theirs.patient)
    await move(lab, await folder(lab, admin), shared.patient)
    # An admin's answer is a known answer, and no reading, unless a folder names them.
    known = await lab.annotate(lab.admin, "finding", "series", theirs.series[0], version=3)
    assert known["reference"] is True
    reading = await lab.annotate(lab.admin, "finding", "series", shared.series[0], version=3)
    assert "reference" not in reading
    assert theirs.patient in (listed := await readers(lab, lab.third))
    assert listed[theirs.patient] == {str(lab.other.id): False}

    # An item comes back for a second reading only to who still reads its patient.
    await read(lab, lab.other, theirs.series[0])
    assert await queued(lab, lab.other) == set(theirs.series)
    await put_names(lab, other, lab.annotator)
    assert await queued(lab, lab.other) == set()


async def test_a_consensus_waits_for_every_name(lab: Lab) -> None:  # noqa: F811
    await publish(lab, readers=1)
    tree = await lab.tree()
    await move(lab, await folder(lab, lab.annotator, lab.other), tree.patient)

    async def waiting() -> int:
        needs = (await lab.admin.get("/v1/me/needs")).json()
        return int(next(n for n in needs if lab.url.endswith(n["projectId"]))["consensus"])

    await read(lab, lab.annotator, tree.series[0])
    assert await waiting() == 0
    await read(lab, lab.other, tree.series[0])
    assert await waiting() == 1


async def test_a_site_limited_member_sees_their_site_only(lab: Lab) -> None:  # noqa: F811
    await publish(lab, readers=1)
    here, there = await lab.tree(site=1), await lab.tree()
    both, foreign, empty = await folder(lab), await folder(lab), await folder(lab)
    await move(lab, both, here.patient, there.patient)
    away = await lab.tree()
    await move(lab, foreign, away.patient)

    listed = await folders(lab, lab.scoped.http)
    assert [f["id"] for f in listed["items"]] == [both, empty]
    assert listed["items"][0]["patients"] == 1
    assert (await folders(lab))["items"][0]["patients"] == 2
    # A name limited to a site reads that site's patients, and holds up no other.
    await put_names(lab, both, lab.scoped, lab.annotator)
    assert await queued(lab, lab.scoped) == set(here.series)
    await read(lab, lab.annotator, there.series[0])
    assert await completed(lab) == 1
    [shown, _, _] = (await folders(lab))["items"]
    totals = {reader["userId"]: reader["total"] for reader in shown["readers"]}
    assert totals == {str(lab.scoped.id): 1, str(lab.annotator.id): 2}
    # Another site's readings do not show.
    assert set(await readers(lab, lab.scoped)) == {here.patient}
    await put_names(lab, foreign, lab.scoped)
    assert foreign in {f["id"] for f in (await folders(lab, lab.scoped.http))["items"]}


async def test_who_leaves_comes_off_the_names(lab: Lab) -> None:  # noqa: F811
    await publish(lab, readers=1)
    tree = await lab.tree()
    pair = await folder(lab, lab.annotator, lab.other)
    await move(lab, pair, tree.patient)
    ring = lab.data.ring
    await read(lab, lab.annotator, tree.series[0])
    removal = ring.sign("removal", subjectId=str(lab.other.id))
    del ring.recipients[lab.other.id]
    removed = await lab.admin.post(
        f"{lab.url}/removals", json={"record": removal, "rotation": ring.rotation()}
    )
    assert removed.status_code == 200, removed.text
    [shown] = (await folders(lab))["items"]
    assert [reader["userId"] for reader in shown["readers"]] == [str(lab.annotator.id)]
    assert await completed(lab) == 1
    events = (await lab.admin.get(f"{lab.url}/audit")).json()
    left = [e for e in events if e["action"] == "folder.readers" and "left" in (e["note"] or "")]
    assert [e["objectId"] for e in left] == [pair]

    # So does who no longer annotates.
    record = ring.sign("role-change", userId=str(lab.annotator.id), role="viewer")
    changed = await lab.admin.post(f"{lab.url}/members/{lab.annotator.id}/role", json=record)
    assert changed.status_code == 200, changed.text
    [shown] = (await folders(lab))["items"]
    assert shown["readers"] == []


async def test_managing_folders(lab: Lab) -> None:  # noqa: F811
    body = {"id": str(uuid.uuid7()), "encMeta": meta()}
    refused = await lab.annotator.http.post(f"{lab.url}/folders", json=body)
    assert (refused.status_code, problem_type(refused)) == (403, "forbidden")
    made = await lab.admin.post(f"{lab.url}/folders", json=body)
    assert made.status_code == 201, made.text
    again = await lab.admin.post(f"{lab.url}/folders", json=body)
    assert (again.status_code, again.json()) == (200, made.json())
    first, second = body["id"], await folder(lab)

    renamed = await lab.admin.patch(f"{lab.url}/folders/{first}", json={"encMeta": meta()})
    assert (renamed.status_code, problem_type(renamed)) == (409, "stale-revision")
    name = meta(revision=1)
    renamed = await lab.admin.patch(f"{lab.url}/folders/{first}", json={"encMeta": name})
    assert renamed.json()["encMeta"]["enc"] == name["enc"]

    order = f"{lab.url}/folders/order"
    short = await lab.admin.put(order, json={"folderIds": [second]})
    assert (short.status_code, problem_type(short)) == (409, "folders-changed")
    assert (await lab.admin.put(order, json={"folderIds": [second, first]})).status_code == 204
    assert [f["id"] for f in (await folders(lab))["items"]] == [second, first]

    viewer = str(uuid.uuid7())
    stranger = await lab.admin.put(f"{lab.url}/folders/{first}/readers", json={"userIds": [viewer]})
    assert (stranger.status_code, problem_type(stranger)) == (422, "not-an-annotator")
    nobody = await lab.admin.post(
        f"{lab.url}/folders/move", json={"folderId": first, "patientIds": [viewer]}
    )
    assert (nobody.status_code, problem_type(nobody)) == (422, "unknown-patient")
    nowhere = await lab.admin.delete(f"{lab.url}/folders/{viewer}")
    assert (nowhere.status_code, problem_type(nowhere)) == (404, "unknown-folder")

    # Who may upload puts a new patient into a folder, and moves none.
    flags = {"flags": {"canUpload": True, "canRunProcessors": False}}
    patched = await lab.admin.patch(f"{lab.url}/members/{lab.scoped.id}", json=flags)
    assert patched.status_code == 200, patched.text
    new = str(uuid.uuid7())
    patient = {"id": new, "siteId": lab.data.sites[1], "encMeta": meta()}
    lost = await lab.scoped.http.post(f"{lab.url}/patients", json={**patient, "folderId": viewer})
    assert (lost.status_code, problem_type(lost)) == (422, "unknown-folder")
    put = await lab.scoped.http.post(f"{lab.url}/patients", json={**patient, "folderId": first})
    assert put.status_code == 201, put.text
    assert put.json()["folderId"] == first
    moved = await lab.scoped.http.post(
        f"{lab.url}/folders/move", json={"folderId": None, "patientIds": [new]}
    )
    assert (moved.status_code, problem_type(moved)) == (403, "forbidden")
    assert await move(lab, second, new) == 1
    assert {"folder.create", "folder.update", "folder.move"} <= set(
        await audit_actions(lab.admin, lab.url)
    )


async def test_a_thousand_patients_take_a_few_queries(
    lab: Lab,  # noqa: F811
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    await publish(lab, readers=1)
    named = await folder(lab, lab.annotator, lab.other)
    project_id = uuid.UUID(lab.url.rsplit("/", 1)[1])
    async with sessionmaker() as db:
        await db.execute(
            text(
                "WITH p AS (INSERT INTO patients (id, project_id, site_id, enc_meta, epoch,"
                " key_mode, completion, folder_id) SELECT gen_random_uuid(), :project, :site,"
                " '\\x00', 1, 'derived', '{}', CASE WHEN n % 2 = 0 THEN CAST(:folder AS uuid) END"
                " FROM generate_series(1, 1000) n RETURNING id), s AS (INSERT INTO studies (id,"
                " project_id, site_id, patient_id, ordinal, enc_meta, epoch, key_mode) SELECT"
                " gen_random_uuid(), :project, :site, id, 0, '\\x00', 1, 'derived' FROM p"
                " RETURNING id) INSERT INTO series (id, project_id, site_id, study_id, modality,"
                " plugin, asset_count, total_bytes, enc_meta, epoch, key_mode) SELECT"
                " gen_random_uuid(), :project, :site, id, 'ct', 'ygg.volume@1', 0, 0, '\\x00', 1,"
                " 'derived' FROM s"
            ),
            {"project": project_id, "site": uuid.UUID(lab.data.sites[0]), "folder": named},
        )
        await db.commit()
        statements: list[str] = []
        engine = db.get_bind()
        event.listen(engine, "before_cursor_execute", lambda *a: statements.append(a[2]))
        project = await db.get_one(Project, project_id)
        found = await work(db, project, None, lab.annotator.id)
        assert len(found.items) == 1000 and len(found.patients) == 500
        assert len(await readings_of(db, Scope(project, None))) == 1000
        assert len(statements) < 15
    for path in ("annotations/next", "annotations/work", "annotations/progress", "folders"):
        response = await lab.annotator.http.get(f"{lab.url}/{path}")
        assert response.status_code == 200, response.text
        assert response.elapsed.total_seconds() < 2, path


def test_the_upgrade_refuses_while_items_are_split(settings: Settings) -> None:
    module = importlib.import_module("ygg_api.migrations.versions.0093_folders")
    engine = create_engine(make_url(settings.database_url).set(drivername="postgresql+psycopg"))
    project = uuid.uuid4()
    try:
        with engine.connect() as connection:
            for table in ("item_assignments", "task_splits"):
                connection.execute(text(f"CREATE TEMP TABLE {table} (project_id uuid)"))
            module.check_splits(connection)
            connection.execute(
                text("INSERT INTO task_splits VALUES (:project)"), {"project": project}
            )
            with pytest.raises(RuntimeError, match=str(project)):
                module.check_splits(connection)
    finally:
        engine.dispose()
