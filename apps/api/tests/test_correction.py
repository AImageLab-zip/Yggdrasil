"""Correction, a task's second stage (spec §6): once an item's readers have submitted, the task's
other annotators see their annotations and save a correction derived from them."""

from typing import Any

from test_annotations import Lab, lab  # noqa: F401
from test_data import _bucket_configured, data  # noqa: F401 (fixtures)
from test_members import Member
from test_multi_annotator import ids, publish_v3
from test_projects import problem_type


def derived(*inputs: dict[str, Any]) -> dict[str, Any]:
    return {"method": "manual", "derivedFrom": [item["id"] for item in inputs]}


async def finding(lab: Lab) -> dict[str, Any]:  # noqa: F811
    progress = (await lab.admin.get(f"{lab.url}/annotations/progress")).json()
    found: dict[str, Any] = {entry["task"]: entry for entry in progress["tasks"]}["finding"]
    return found


async def next_tasks(lab: Lab, member: Member, target: str) -> list[str]:  # noqa: F811
    """The tasks the caller's queue offers on ``target``, walking the whole queue."""
    after = None
    while True:
        params: dict[str, str] = {"after": after} if after else {}
        item = (await member.http.get(f"{lab.url}/annotations/next", params=params)).json()["item"]
        if item is None:
            return []
        if item["target"]["id"] == target:
            return list(item["tasks"])
        after = item["after"]


async def test_correctors_correct_once_the_readers_submitted(lab: Lab) -> None:  # noqa: F811
    await publish_v3(lab, readers=2, correction=True)
    tree = await lab.tree()
    series = tree.series[0]
    params = {"targetId": series}
    first = await lab.annotate(
        lab.annotator.http, "finding", "series", series, version=3, status="submitted"
    )
    second = await lab.annotate(lab.other.http, "finding", "series", series, version=3)

    # One reading is still a draft: nobody corrects yet, and the third annotator sees nothing.
    early = await lab.create(
        lab.third.http,
        "finding",
        "series",
        series,
        version=3,
        provenance=derived(first),
    )
    assert (early.status_code, problem_type(early)) == (409, "readings-incomplete")
    assert ids(await lab.third.http.get(f"{lab.url}/annotations", params=params)) == set()
    assert "finding" not in await next_tasks(lab, lab.third, series)
    drafted = await lab.create(
        lab.third.http, "finding", "series", series, version=3, provenance=derived(second)
    )
    assert (drafted.status_code, problem_type(drafted)) == (422, "correction-inputs")

    await lab.status(lab.other.http, second, "submitted")
    # Now the third annotator, no reader of the item, sees both readings and is offered it.
    seen = await lab.third.http.get(f"{lab.url}/annotations", params=params)
    assert ids(seen) == {first["id"], second["id"]}
    assert "finding" in await next_tasks(lab, lab.third, series)
    assert (await finding(lab))["completed"] == 0

    made = await lab.create(
        lab.third.http,
        "finding",
        "series",
        series,
        version=3,
        status="submitted",
        provenance=derived(first, second),
    )
    assert made.status_code == 201, made.text
    correction = made.json()
    assert correction["correction"] is True
    assert correction["provenance"]["derivedFrom"] == [first["id"], second["id"]]
    # It is no reading: the item keeps two readers, and it is complete once corrected.
    progress = await finding(lab)
    assert (progress["completed"], progress["byStatus"]["submitted"]) == (1, 3)
    assert "finding" not in await next_tasks(lab, lab.third, series)
    # The readers see the correction; a reader corrects nothing (they hold their reading).
    seen = await lab.annotator.http.get(f"{lab.url}/annotations", params=params)
    assert correction["id"] in ids(seen)
    twice = await lab.create(
        lab.annotator.http, "finding", "series", series, version=3, provenance=derived(second)
    )
    assert (twice.status_code, problem_type(twice)) == (409, "annotation-exists")

    # Without a correction stage, deriving from another member's annotation is refused.
    await publish_v3(lab, 4, readers=2)
    later = await lab.tree()
    other_series = later.series[0]
    reading = await lab.annotate(
        lab.annotator.http, "finding", "series", other_series, version=4, status="submitted"
    )
    await lab.annotate(
        lab.other.http, "finding", "series", other_series, version=4, status="submitted"
    )
    refused = await lab.create(
        lab.third.http,
        "finding",
        "series",
        other_series,
        version=4,
        provenance=derived(reading),
    )
    assert (refused.status_code, problem_type(refused)) == (422, "no-correction")
