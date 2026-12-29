"""An admin a superadmin appoints: who is told, and taking it back (``projects.appointments``)."""

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2
from conftest import ClientFactory, NewProject, SignIn
from signing import Identity
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_auth_keys import identity_keys
from test_members import new_email
from test_open_projects import invited
from test_projects import problem_type
from test_second_step import queued
from test_server_admin import join_server, server_project

from ygg_api import jobs
from ygg_api.projects.appointments import TASK, VALID, undo_token
from ygg_api.projects.models import Membership, MembershipState
from ygg_api.settings import Settings

type Sessions = async_sessionmaker[AsyncSession]


async def appointed(
    superadmin: httpx2.AsyncClient, project_id: uuid.UUID, email: str
) -> dict[str, Any]:
    done = await superadmin.post(f"/v1/admin/projects/{project_id}/admins", json={"email": email})
    assert done.status_code == 200, done.text
    body: dict[str, Any] = done.json()
    return body


async def membership(sessionmaker: Sessions, project_id: uuid.UUID, user_id: str) -> Membership:
    async with sessionmaker() as db:
        return await db.get_one(Membership, (project_id, uuid.UUID(user_id)))


async def test_superadmins_and_admins_are_told_and_the_link_takes_it_back(
    new_project: NewProject,
    sign_in: SignIn,
    superadmin: httpx2.AsyncClient,
    make_client: ClientFactory,
    sessionmaker: Sessions,
    settings: Settings,
) -> None:
    ring = await server_project(new_project)
    await join_server(ring)
    person, body = await sign_in(new_email())
    user = body["user"]
    keys = await person.put("/v1/me/keys", json=identity_keys(Identity()))
    assert keys.status_code == 200, keys.text
    await appointed(superadmin, ring.setup.id, user["email"])
    assert (await person.get(f"{ring.url}/wrap")).status_code == 200

    operator = (await superadmin.get("/v1/me")).json()["id"]
    sent = await queued(sessionmaker, TASK)
    assert {s["user_id"] for s in sent} == {operator, str(ring.setup.admin_id)}
    assert {(s["person_id"], s["was"]) for s in sent} == {(user["id"], None)}

    token = undo_token(settings, ring.setup.id, uuid.UUID(user["id"]), None, datetime.now(UTC))
    async with make_client(ip="10.6.0.1") as anyone:
        for wrong in ("", "x", f"{token}0", token.replace(user["id"], operator)):
            refused = await anyone.post("/v1/appointments/undo", json={"token": wrong})
            assert (refused.status_code, problem_type(refused)) == (404, "not-found"), wrong
        old = undo_token(
            settings,
            ring.setup.id,
            uuid.UUID(user["id"]),
            None,
            datetime.now(UTC) - VALID - timedelta(minutes=1),
        )
        late = await anyone.post("/v1/appointments/undo", json={"token": old})
        assert (late.status_code, problem_type(late)) == (410, "link-expired")
        assert (await person.get(f"{ring.url}/wrap")).status_code == 200
        # Twice changes nothing more.
        for _ in range(2):
            undone = await anyone.post("/v1/appointments/undo", json={"token": token})
            assert undone.status_code == 204, undone.text
    assert (await person.get(f"{ring.url}/wrap")).status_code == 404
    row = await membership(sessionmaker, ring.setup.id, user["id"])
    assert row.state is MembershipState.REMOVED
    chain = (await superadmin.get("/v1/admin/audit?limit=100")).json()
    assert str(chain).count("member.appoint-undo") == 1
    # The log is whole: its admins go on, and may be joined by somebody else.
    assert (await ring.admin.get(f"{ring.url}/log")).status_code == 200
    await appointed(superadmin, ring.setup.id, user["email"])


async def test_a_member_gets_their_role_back_and_someone_who_never_came_leaves(
    new_project: NewProject,
    sign_in: SignIn,
    superadmin: httpx2.AsyncClient,
    make_client: ClientFactory,
    sessionmaker: Sessions,
    settings: Settings,
) -> None:
    ring = await server_project(new_project)
    await join_server(ring)
    reader = await invited(ring, sign_in, "annotator")
    await appointed(superadmin, ring.setup.id, reader.email)
    assert {s["was"] for s in await queued(sessionmaker, TASK)} == {"annotator"}
    stranger = new_email()
    await appointed(superadmin, ring.setup.id, stranger)
    waiting = (await queued(sessionmaker, TASK))[-1]["person_id"]
    now = datetime.now(UTC)
    async with make_client() as anyone:
        for user_id, was in ((str(reader.id), "annotator"), (waiting, None)):
            token = undo_token(settings, ring.setup.id, uuid.UUID(user_id), was, now)
            undone = await anyone.post("/v1/appointments/undo", json={"token": token})
            assert undone.status_code == 204, undone.text
    row = await membership(sessionmaker, ring.setup.id, str(reader.id))
    assert (row.role, row.state) == ("annotator", MembershipState.ACTIVE)
    assert (await reader.http.get(f"{ring.url}/wrap")).status_code == 200
    gone = await membership(sessionmaker, ring.setup.id, waiting)
    assert gone.state is MembershipState.REMOVED


async def test_the_email_names_the_person_and_carries_the_link(
    new_project: NewProject, superadmin: httpx2.AsyncClient
) -> None:
    ring = await server_project(new_project)
    await join_server(ring)
    email = new_email()
    await appointed(superadmin, ring.setup.id, email)
    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)
    to = (await ring.admin.get("/v1/me")).json()["email"]
    async with httpx2.AsyncClient(base_url="http://127.0.0.1:8025/api/v1") as mailpit:
        found = (await mailpit.get("/search", params={"query": f'to:"{to}"'})).json()["messages"]
        [mine] = [m for m in found if m["Subject"].endswith("has a new admin")]
        text = (await mailpit.get(f"/message/{mine['ID']}")).json()["Text"]
        await mailpit.request("DELETE", "/messages", json={"IDs": [m["ID"] for m in found]})
    assert email in text
    assert f"/remove-admin#{ring.setup.id}." in text
