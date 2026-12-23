"""The area to annotate (manifest `within`, specs 1.77.0): one task draws the area on an image,
another is annotated inside it. Every annotator sees the submitted area whatever that task's
independence, an image is offered once its area is submitted, and while nobody is assigned to
draw areas the project's admins do."""

import json
from typing import Any

from test_annotations import LABEL, TASKS, TYPES, Lab, lab  # noqa: F401
from test_correction import next_tasks
from test_data import SEED, _bucket_configured, data  # noqa: F401 (fixtures)
from test_manifests import publication
from test_multi_annotator import ids
from test_projects import problem_type

HISTOLOGY = {
    "id": "histology",
    "plugin": "ygg.image2d@1",
    "name": "Histology",
    "deid": {"profile": "strip-metadata"},
}
AREA: dict[str, Any] = {
    "id": "area",
    "name": "Area to annotate",
    "type": "ygg.geometry.polygon@1",
    "level": "asset",
    "modality": "histology",
    "required": True,
    "assignment": "assigned",
    "config": {"labels": [LABEL]},
}
CELLS: dict[str, Any] = {
    "id": "cells",
    "name": "Cells",
    "type": "ygg.segmentation.labelmap@1",
    "level": "asset",
    "modality": "histology",
    "required": True,
    "readers": 2,
    "within": "area",
    "config": {"labels": [LABEL]},
}


async def publish(setup: Lab, version: int, tasks: list[dict[str, Any]]) -> Any:
    document = json.loads(SEED)
    document["manifestVersion"] = version
    document["modalities"] = [*document["modalities"], HISTOLOGY]
    document["tasks"] = [*TASKS, *tasks]
    body = publication(setup.data.ring.setup, json.dumps(document))
    response = await setup.admin.post(f"{setup.url}/manifests", json=body)
    if response.status_code != 201:
        await setup.data.ring.resync()
    return response


async def image(setup: Lab) -> str:
    TYPES.setdefault("area", AREA["type"])
    TYPES.setdefault("cells", CELLS["type"])
    tree = await setup.tree(modality="histology", plugin="ygg.image2d@1")
    return await setup.asset(tree.series[0])


async def test_the_area_shows_to_everyone_and_opens_the_image(lab: Lab) -> None:  # noqa: F811
    published = await publish(lab, 3, [AREA, CELLS])
    assert published.status_code == 201, published.text
    target = await image(lab)
    params = {"targetId": target}
    url = f"{lab.url}/annotations"

    # Nobody is assigned: annotators do not draw areas, the project's admins do.
    refused = await lab.create(lab.annotator.http, "area", "asset", target, version=3)
    assert (refused.status_code, problem_type(refused)) == (403, "not-assigned")
    # The image is not ready: not in an annotator's queue nor among their open work.
    assert await next_tasks(lab, lab.annotator, target) == []
    work = (await lab.annotator.http.get(f"{url}/work")).json()["items"]
    assert ("cells", target) not in {(item["task"], item["target"]["id"]) for item in work}

    # A draft of the area is its author's.
    area = await lab.annotate(lab.admin, "area", "asset", target, version=3)
    assert ids(await lab.annotator.http.get(url, params=params)) == set()
    assert await next_tasks(lab, lab.annotator, target) == []

    # Submitted, every annotator sees it, though the task is independent, and the image opens.
    submitted = await lab.status(lab.admin, area, "submitted")
    assert submitted.status_code == 200, submitted.text
    assert ids(await lab.annotator.http.get(url, params=params)) == {area["id"]}
    assert (await lab.annotator.http.get(f"{url}/{area['id']}")).status_code == 200
    assert await next_tasks(lab, lab.annotator, target) == ["cells"]

    # The cells themselves stay independent.
    mine = await lab.annotate(
        lab.annotator.http, "cells", "asset", target, version=3, status="submitted"
    )
    assert ids(await lab.other.http.get(url, params=params)) == {area["id"]}
    assert ids(await lab.annotator.http.get(url, params=params)) == {area["id"], mine["id"]}

    # An area taken away: the image waits again, what was annotated stays.
    gone = await lab.admin.delete(f"{url}/{area['id']}")
    assert gone.status_code == 204, gone.text
    assert await next_tasks(lab, lab.other, target) == []
    assert ids(await lab.annotator.http.get(url, params=params)) == {mine["id"]}


async def test_assigned_members_draw_the_areas(lab: Lab) -> None:  # noqa: F811
    published = await publish(lab, 3, [AREA, CELLS])
    assert published.status_code == 201, published.text
    target = await image(lab)
    assigned = await lab.admin.put(
        f"{lab.url}/assignments/area", json={"userIds": [str(lab.annotator.id)]}
    )
    assert assigned.status_code == 200, assigned.text
    # Once someone is assigned, it is theirs: an admin who draws too assigns themself.
    refused = await lab.create(lab.admin, "area", "asset", target, version=3)
    assert (refused.status_code, problem_type(refused)) == (403, "not-assigned")
    # The one who draws it meets it in their queue, and paints on the same image after.
    assert await next_tasks(lab, lab.annotator, target) == ["area"]
    await lab.annotate(lab.annotator.http, "area", "asset", target, version=3, status="submitted")
    assert await next_tasks(lab, lab.annotator, target) == ["cells"]


async def test_an_assigned_task_that_is_no_area_is_not_the_admins(lab: Lab) -> None:  # noqa: F811
    cells = {key: value for key, value in CELLS.items() if key != "within"}
    published = await publish(lab, 3, [AREA, cells])
    assert published.status_code == 201, published.text
    target = await image(lab)
    refused = await lab.create(lab.admin, "area", "asset", target, version=3)
    assert (refused.status_code, problem_type(refused)) == (403, "not-assigned")


async def test_an_area_on_a_volume_is_not_published(lab: Lab) -> None:  # noqa: F811
    volume = [{**task, "modality": "ct", "level": "series"} for task in (AREA, CELLS)]
    refused = await publish(lab, 3, volume)
    assert (refused.status_code, problem_type(refused)) == (422, "manifest-invalid")
    assert [
        (error["code"], error["pointer"].rsplit("/", 1)[-1]) for error in refused.json()["errors"]
    ] == [("area-unsupported", "within")]
