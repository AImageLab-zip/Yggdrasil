"""Demo projects (spec §9): open projects every demo account visits without membership, reading
the project and its images only, and asking to join."""

import base64
import uuid
from typing import Any

import httpx2
from conftest import NewProject, SignIn, give_identity
from fastapi import FastAPI
from signing import Identity
from sqlalchemy import text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import Lab, lab  # noqa: F401
from test_data import _bucket_configured, data  # noqa: F401 (fixtures)
from test_members import MAILPIT, Keyring, audit_actions, new_email
from test_open_projects import escrowed, make_open
from test_projects import problem_type
from test_research import propose

from ygg_api import jobs
from ygg_api.auth.models import AccountTier
from ygg_api.auth.sessions import get_app_settings
from ygg_api.projects.models import Project
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import ChainEntry, EpochWrap, open_epoch_chain


async def visitor(
    sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession], **fields: Any
) -> tuple[httpx2.AsyncClient, uuid.UUID, Identity]:
    """A demo account with identity keys (a standard one with ``tier=standard``)."""
    fields.setdefault("tier", AccountTier.DEMO)
    http, body = await sign_in(new_email(), **fields)
    user_id = uuid.UUID(body["user"]["id"])
    return http, user_id, await give_identity(sessionmaker, user_id)


async def demo_ring(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> Keyring:
    """An open project, active once its one admin keys it, then a demo."""
    ring = Keyring(await new_project())
    key = await make_open(ring)
    response = await ring.admin.post(f"{ring.url}/epochs", json=await escrowed(ring, key))
    assert response.status_code == 201, response.text
    assert (await ring.project())["status"] == "active"
    made = await ring.admin.put(f"{ring.url}/demo", json={"demo": True, "dataCheck": 1})
    assert made.status_code == 200, made.text
    assert made.json()["demo"] is True
    return ring


async def test_only_an_open_project_becomes_a_demo(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    ring = Keyring(await new_project())
    await ring.rotate()
    refused = await ring.admin.put(f"{ring.url}/demo", json={"demo": True, "dataCheck": 1})
    assert refused.status_code == 409 and problem_type(refused) == "project-not-open"
    assert (await ring.project())["demo"] is False

    ring = await demo_ring(new_project, sessionmaker)
    assert "project.demo" in await audit_actions(ring.admin, ring.url)
    # Its admins may stop it being one.
    ended = await ring.admin.put(f"{ring.url}/demo", json={"demo": False})
    assert ended.status_code == 200 and ended.json()["demo"] is False


async def test_a_demo_account_visits_without_seeing_members(
    new_project: NewProject, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    ring = await demo_ring(new_project, sessionmaker)
    http, _, identity = await visitor(sign_in, sessionmaker)

    listed = {p["id"]: p for p in (await http.get("/v1/projects")).json()}
    shown = listed[str(ring.setup.id)]
    assert shown["membership"]["role"] == "visitor"
    assert sorted(shown["membership"]["permissions"]) == ["data.read", "project.read"]
    assert shown["notes"] is None and shown["joinRequestedAt"] is None
    assert (await http.get(ring.url)).status_code == 200

    # Its key comes sealed from the escrow, with what the client checks it against.
    visit = (await http.get(f"{ring.url}/visit")).json()
    state = await ring.state()
    assert base64.b64decode(visit["root"]) == state.root
    assert visit["epoch"] == 1
    published = {e["epoch"]: base64.b64decode(e["publicKey"]) for e in visit["epochs"]}
    assert published == {n: entry.public_key for n, entry in state.epochs.items()}
    wrap = visit["wrap"]
    keys = open_epoch_chain(
        ring.setup.id,
        bytes(identity.encryption),
        EpochWrap(
            wrap["epoch"],
            base64.b64decode(wrap["key"]),
            [ChainEntry(c["epoch"], base64.b64decode(c["key"])) for c in wrap["chain"]],
        ),
        state.epochs,
    )
    assert keys[1].private_key == bytes(ring.epochs[1])
    # Members use their own wrap.
    member = await ring.admin.get(f"{ring.url}/visit")
    assert member.status_code == 409 and problem_type(member) == "not-a-visitor"

    # Nothing of the members: not the log (it names invitees' emails), nor members, audit,
    # sessions, jobs, processors; no wrap is stored, and no writes. Annotations: only what the
    # project publishes, nothing yet.
    assert (await http.get(f"{ring.url}/annotations")).json()["items"] == []
    for path in (
        "/log",
        "/wrap",
        "/members",
        "/admins",
        "/audit",
        "/annotation-sessions",
        "/assignments",
        "/jobs",
        "/processors",
        "/secrets",
    ):
        response = await http.get(f"{ring.url}{path}")
        assert response.status_code == 404, (path, response.text)
    refused = await http.post(
        f"{ring.url}/patients", json={"id": str(uuid.uuid7()), "siteId": str(uuid.uuid4())}
    )
    assert refused.status_code == 404
    refused = await http.put(f"{ring.url}/demo", json={"demo": False})
    assert refused.status_code == 404

    # A standard account is not a visitor, and nobody visits once it stops being a demo.
    standard, _, _ = await visitor(sign_in, sessionmaker, tier=AccountTier.STANDARD)
    assert (await standard.get(ring.url)).status_code == 404
    assert str(ring.setup.id) not in {p["id"] for p in (await standard.get("/v1/projects")).json()}
    ended = await ring.admin.put(f"{ring.url}/demo", json={"demo": False})
    assert ended.status_code == 200
    assert (await http.get(ring.url)).status_code == 404
    assert str(ring.setup.id) not in {p["id"] for p in (await http.get("/v1/projects")).json()}


async def test_visitors_read_images_only_within_their_limit(
    app: FastAPI,
    settings: Settings,
    lab: Lab,  # noqa: F811
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    tree = await lab.tree()
    series = tree.series[0]
    source = await lab.asset(series)
    mask = await lab.asset(series, role="derived", http=lab.annotator.http)
    await lab.annotate(
        lab.annotator.http, "mask", "series", series, assets=[mask], status="submitted"
    )
    async with sessionmaker() as db:
        # The flags only: reading data needs no escrow.
        await db.execute(
            update(Project)
            .where(Project.id == lab.data.ring.setup.id)
            .values(
                encryption="server",
                open=True,
                demo=True,
            )
        )
        await db.commit()
    http, _, _ = await visitor(sign_in, sessionmaker)

    assert [p["id"] for p in (await http.get(f"{lab.url}/patients")).json()["items"]] == [
        tree.patient
    ]
    assert [s["id"] for s in (await http.get(f"{lab.url}/series")).json()["items"]] == [series]
    assets = (await http.get(f"{lab.url}/assets", params={"seriesId": series})).json()
    assert [a["id"] for a in assets["items"]] == [source]
    sites = (await http.get(f"{lab.url}/sites")).json()
    assert sites and all(site["contact"] is None for site in sites)
    # A member's mask is not the visitor's to read until the annotation naming it is published.
    hidden = await http.post(f"{lab.url}/assets/downloads", json={"ids": [mask]})
    assert hidden.status_code == 422
    assert (await http.get(f"{lab.url}/assets/{mask}")).status_code == 404

    limited = settings.model_copy(update={"demo_downloads_per_day": 3})
    app.dependency_overrides[get_app_settings] = lambda: limited
    try:
        for _ in range(3):
            got = await http.post(f"{lab.url}/assets/downloads", json={"ids": [source]})
            assert got.status_code == 200, got.text
        over = await http.post(f"{lab.url}/assets/downloads", json={"ids": [source]})
        assert over.status_code == 429 and problem_type(over) == "rate-limited"
        # Members are not limited.
        for _ in range(4):
            got = await lab.admin.post(f"{lab.url}/assets/downloads", json={"ids": [source]})
            assert got.status_code == 200
    finally:
        app.dependency_overrides.pop(get_app_settings)


async def test_a_visitor_asks_to_join_and_an_invitation_answers(
    new_project: NewProject, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    ring = await demo_ring(new_project, sessionmaker)
    email = new_email()
    http, body = await sign_in(
        email,
        tier=AccountTier.DEMO,
        given_name="Ada",
        family_name="Lovelace",
        affiliation="research",
        institution="Analytical Society",
    )
    user_id = uuid.UUID(body["user"]["id"])

    # Members are members already.
    member = await ring.admin.post(f"{ring.url}/join-requests")
    assert member.status_code == 409 and problem_type(member) == "already-member"
    for _ in range(2):  # Asking again changes nothing.
        asked = await http.post(f"{ring.url}/join-requests")
        assert asked.status_code == 204, asked.text
    assert (await http.get(ring.url)).json()["joinRequestedAt"] is not None
    # Only admins list them.
    assert (await http.get(f"{ring.url}/join-requests")).status_code == 404
    listed = (await ring.admin.get(f"{ring.url}/join-requests")).json()
    assert [(r["userId"], r["email"], r["givenName"], r["institution"]) for r in listed] == [
        (str(user_id), email, "Ada", "Analytical Society")
    ]
    assert "join.request" in await audit_actions(ring.admin, ring.url)

    # The admins are emailed once.
    async with sessionmaker() as db:
        queued = list(
            await db.scalars(
                text(
                    "SELECT args->>'user_id' FROM procrastinate_jobs "
                    "WHERE task_name = 'projects.send_join_request_email'"
                )
            )
        )
        await db.execute(
            text(
                "DELETE FROM procrastinate_jobs "
                "WHERE task_name <> 'projects.send_join_request_email'"
            )
        )
        await db.commit()
    assert queued == [str(user_id)]
    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)
    admin_email = (await ring.admin.get("/v1/me")).json()["email"]
    async with httpx2.AsyncClient(base_url=MAILPIT) as mailpit:
        found = (await mailpit.get("/search", params={"query": f'to:"{admin_email}"'})).json()
        messages = [
            (await mailpit.get(f"/message/{item['ID']}")).json() for item in found["messages"]
        ]
        await mailpit.request("DELETE", "/messages", json={"IDs": [m["ID"] for m in messages]})
    joins = [m for m in messages if m["Subject"].startswith("Request to join")]
    assert len(joins) == 1
    assert "Ada Lovelace (Analytical Society)" in joins[0]["Text"] and email in joins[0]["Text"]

    # Dismissed, then asked again and answered by an invitation.
    dismissed = await ring.admin.delete(f"{ring.url}/join-requests/{user_id}")
    assert dismissed.status_code == 204
    assert (await ring.admin.get(f"{ring.url}/join-requests")).json() == []
    assert (await ring.admin.delete(f"{ring.url}/join-requests/{user_id}")).status_code == 404
    assert (await http.post(f"{ring.url}/join-requests")).status_code == 204
    invited, _ = await ring.invite(email, "annotator")
    assert invited.status_code == 201, invited.text
    assert (await ring.admin.get(f"{ring.url}/join-requests")).json() == []


async def test_visitors_see_what_a_demo_project_publishes(
    lab: Lab,  # noqa: F811
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    tree = await lab.tree()
    series = tree.series[0]
    mask = await lab.asset(series, role="derived", http=lab.annotator.http)
    reference = await lab.annotate(
        lab.annotator.http, "mask", "series", series, assets=[mask], status="submitted"
    )
    finding = await lab.annotate(
        lab.annotator.http, "finding", "series", series, status="submitted"
    )
    draft = await lab.annotate(lab.other.http, "finding", "series", series)
    proposal = await propose(lab, sessionmaker, series, version=2)

    # Only an open project publishes.
    url = f"{lab.url}/annotations/{reference['id']}/published"
    refused = await lab.admin.put(url, json={"published": True})
    assert refused.status_code == 409 and problem_type(refused) == "project-not-open"
    refused = await lab.admin.put(f"{lab.url}/public-tasks", json={"tasks": ["finding"]})
    assert refused.status_code == 409 and problem_type(refused) == "project-not-open"
    async with sessionmaker() as db:
        await db.execute(
            update(Project)
            .where(Project.id == lab.data.ring.setup.id)
            .values(
                encryption="server",
                open=True,
                demo=True,
            )
        )
        await db.commit()
    http, _, _ = await visitor(sign_in, sessionmaker)

    async def shown() -> dict[str, dict[str, Any]]:
        items = (await http.get(f"{lab.url}/annotations")).json()["items"]
        return {item["id"]: item for item in items}

    # Processors' outputs, from the start.
    assert set(await shown()) == {proposal}
    assert (await http.get(f"{lab.url}/assets/{mask}")).status_code == 404

    # Annotators cannot publish; an admin publishes the reference reading, and its mask with it.
    denied = await lab.annotator.http.put(url, json={"published": True})
    assert denied.status_code == 403
    unstated = await lab.admin.put(url, json={"published": True})
    assert unstated.status_code == 422 and problem_type(unstated) == "data-check-required"
    done = await lab.admin.put(url, json={"published": True, "dataCheck": 1})
    assert done.status_code == 200 and done.json()["published"] is True
    assert "annotation.publish" in await audit_actions(lab.admin, lab.url)
    seen = await shown()
    assert set(seen) == {proposal, reference["id"]}
    item = seen[reference["id"]]
    # The author is a pseudonym, stable in the project; no signature, session or migration.
    annotator_id = reference["provenance"]["actor"]["id"]
    assert item["provenance"]["actor"]["kind"] == "user"
    assert item["provenance"]["actor"]["id"] != annotator_id
    assert item["payload"].get("signedBy") is None and "session" not in item
    assert reference["payload"]["signedBy"]
    assert item["payload"]["enc"] == reference["payload"]["enc"]
    one = (await http.get(f"{lab.url}/annotations/{reference['id']}")).json()
    assert one["provenance"]["actor"] == item["provenance"]["actor"]
    got = await http.post(f"{lab.url}/assets/downloads", json={"ids": [mask]})
    assert got.status_code == 200, got.text
    # Never the history.
    hidden = await http.get(f"{lab.url}/annotations/{reference['id']}/revisions")
    assert hidden.status_code == 404

    # A public task: every annotation of it but drafts.
    tasks = {"tasks": ["finding", "finding"]}
    unstated = await lab.admin.put(f"{lab.url}/public-tasks", json=tasks)
    assert unstated.status_code == 422 and problem_type(unstated) == "data-check-required"
    made = await lab.admin.put(f"{lab.url}/public-tasks", json=tasks | {"dataCheck": 1})
    assert made.status_code == 200 and made.json()["publicTasks"] == ["finding"]
    assert (await http.get(lab.url)).json()["publicTasks"] == ["finding"]
    seen = await shown()
    assert set(seen) == {proposal, reference["id"], finding["id"]}
    assert draft["id"] not in seen
    same = seen[finding["id"]]["provenance"]["actor"]["id"]
    assert same == item["provenance"]["actor"]["id"]
    assert (await http.get(f"{lab.url}/annotations/{draft['id']}")).status_code == 404
    # Members see it all, unchanged.
    mine = (await lab.annotator.http.get(f"{lab.url}/annotations/{reference['id']}")).json()
    assert mine["provenance"]["actor"]["id"] == annotator_id and mine["published"] is True

    # Withdrawn, which needs no statement: gone again, with its mask.
    withdrawn = await lab.admin.put(url, json={"published": False})
    emptied = await lab.admin.put(f"{lab.url}/public-tasks", json={"tasks": []})
    assert withdrawn.status_code == emptied.status_code == 200
    events = (await lab.admin.get(f"{lab.url}/audit?limit=500")).json()
    notes = [
        (e["action"], e["note"])
        for e in events
        if e["action"] in ("annotation.publish", "project.public-tasks")
    ]
    assert notes == [
        ("annotation.publish", "data-check 1"),
        ("project.public-tasks", "data-check 1"),
        ("annotation.publish", None),
        ("project.public-tasks", None),
    ]
    assert set(await shown()) == {proposal}
    assert (await http.get(f"{lab.url}/assets/{mask}")).status_code == 404
