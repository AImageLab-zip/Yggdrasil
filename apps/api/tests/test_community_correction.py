"""Community correction (issue #121, specs 1.65.0): on a task that is not independent and
derives from any annotation (`derive: "any"`), a member starts from another member's submitted
annotation, shapes included, as a reading of their own; the work summary says how many others
worked on each item of such tasks, and nothing on independent ones."""

from typing import Any

from test_annotations import TASKS, Lab, lab  # noqa: F401
from test_correction import next_tasks
from test_data import _bucket_configured, data  # noqa: F401 (fixtures)
from test_members import Member
from test_multi_annotator import ids
from test_projects import problem_type


def community(**lesion: Any) -> list[dict[str, Any]]:
    """The lab's tasks, `lesion` (boxes) open to community correction; `finding` independent."""
    changed = []
    for task in TASKS:
        task = {**task}
        if task["id"] == "lesion":
            task.update({"independent": False, "derive": "any", **lesion})
        if task["id"] == "finding":
            task.update({"independent": True})
        changed.append(task)
    return changed


def derived(*inputs: dict[str, Any]) -> dict[str, Any]:
    return {"method": "manual", "derivedFrom": [item["id"] for item in inputs]}


async def work(lab: Lab, member: Member) -> tuple[bool, dict[tuple[str, str], dict[str, Any]]]:  # noqa: F811
    response = await member.http.get(f"{lab.url}/annotations/work")
    assert response.status_code == 200, response.text
    body = response.json()
    return body["others"], {(item["task"], item["target"]["id"]): item for item in body["items"]}


async def test_members_build_on_each_others_shapes(lab: Lab) -> None:  # noqa: F811
    published = await lab.publish(3, community())
    assert published.status_code == 201, published.text
    tree = await lab.tree()
    series = tree.series[0]

    draft = await lab.annotate(lab.annotator.http, "lesion", "series", series, version=3)
    early = await lab.create(
        lab.other.http, "lesion", "series", series, version=3, provenance=derived(draft)
    )
    assert (early.status_code, problem_type(early)) == (422, "derive-inputs")

    await lab.status(lab.annotator.http, draft, "submitted")
    made = await lab.create(
        lab.other.http,
        "lesion",
        "series",
        series,
        version=3,
        status="submitted",
        provenance=derived(draft),
    )
    assert made.status_code == 201, made.text
    theirs = made.json()
    # A reading of the other member's, naming what it was built on; the original stays.
    assert theirs["correction"] is False
    assert theirs["provenance"]["derivedFrom"] == [draft["id"]]
    original = await lab.annotator.http.get(f"{lab.url}/annotations/{draft['id']}")
    assert original.status_code == 200 and original.json()["deletedAt"] is None

    # Independent tasks still derive only from proposals.
    finding = await lab.annotate(
        lab.annotator.http, "finding", "series", series, version=3, status="submitted"
    )
    await lab.annotate(lab.third.http, "finding", "series", series, version=3, status="submitted")
    refused = await lab.create(
        lab.other.http, "finding", "series", series, version=3, provenance=derived(finding)
    )
    assert (refused.status_code, problem_type(refused)) == (422, "no-correction")


async def test_derive_any_needs_a_task_that_is_not_independent(lab: Lab) -> None:  # noqa: F811
    refused = await lab.publish(3, community(independent=True))
    assert (refused.status_code, problem_type(refused)) == (422, "manifest-invalid")


async def test_the_work_summary_counts_others_only_where_opinions_show(lab: Lab) -> None:  # noqa: F811
    published = await lab.publish(3, community())
    assert published.status_code == 201, published.text
    tree = await lab.tree()
    series = tree.series[0]

    shown, before = await work(lab, lab.other)
    assert shown is True
    assert "others" not in before.get(("lesion", series), {})

    # Two shapes of one member, and another member's draft: two members, no names.
    await lab.annotate(lab.annotator.http, "lesion", "series", series, version=3)
    await lab.annotate(lab.annotator.http, "lesion", "series", series, version=3)
    await lab.annotate(lab.third.http, "lesion", "series", series, version=3)
    _, after = await work(lab, lab.other)
    item = after[("lesion", series)]
    assert item["others"] == 2 and item["othersSavedAt"]
    assert item["status"] is None and item["seriesId"] == series
    assert not any("annotator" in key.lower() or "user" in key.lower() for key in item)
    # One's own work is no one else's.
    _, own = await work(lab, lab.annotator)
    assert own[("lesion", series)]["others"] == 1

    # Independent readings stay blind: the finding another member submitted is not counted.
    await lab.annotate(
        lab.annotator.http, "finding", "series", series, version=3, status="submitted"
    )
    _, blind = await work(lab, lab.other)
    assert "others" not in blind[("finding", series)]


async def test_every_member_reads_every_item_with_many_readers(lab: Lab) -> None:  # noqa: F811
    """IOP-Compass (owner, 11 Dec 2026): a community task with up to 20 readers keeps each item
    in every member's queue until they have their own annotation of it, and each member sees the
    others' submitted work to start from."""
    published = await lab.publish(3, community(required=True, readers=20))
    assert published.status_code == 201, published.text
    series = (await lab.tree()).series[0]
    params = {"targetId": series}

    first = await lab.annotate(
        lab.annotator.http, "lesion", "series", series, version=3, status="submitted"
    )
    second = await lab.create(
        lab.third.http,
        "lesion",
        "series",
        series,
        version=3,
        status="submitted",
        provenance=derived(first),
    )
    assert second.status_code == 201, second.text
    # Two members read it: the item stays in a third member's queue, both readings shown.
    assert "lesion" in await next_tasks(lab, lab.other, series)
    seen = await lab.other.http.get(f"{lab.url}/annotations", params=params)
    assert {first["id"], second.json()["id"]} <= ids(seen)
    # Readers who have their own annotation are not offered it again.
    assert "lesion" not in await next_tasks(lab, lab.annotator, series)
    assert "lesion" not in await next_tasks(lab, lab.third, series)

    taken = await lab.create(
        lab.other.http,
        "lesion",
        "series",
        series,
        version=3,
        status="submitted",
        provenance=derived(second.json()),
    )
    assert taken.status_code == 201, taken.text
    assert "lesion" not in await next_tasks(lab, lab.other, series)
    # The originals stay as their authors left them.
    for original in (first, second.json()):
        kept = await lab.annotator.http.get(f"{lab.url}/annotations/{original['id']}")
        assert kept.json()["deletedAt"] is None
