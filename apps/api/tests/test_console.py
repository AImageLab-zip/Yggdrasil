"""The console's request notices, revocation and scale, against the compose services."""

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import httpx2
from conftest import WEB_ORIGIN, ClientFactory, CodeReader, NewProject, SignIn
from fastapi import FastAPI
from sqlalchemy import delete, event, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_auth_passkeys import passkey_sign_in, register
from test_projects import problem_type
from test_requests_users import instance_actions, mail_to, run_mail_jobs, submit
from webauthn_soft import SoftAuthenticator

from ygg_api.annotations import tasks as manifest_tasks
from ygg_api.auth.models import User
from ygg_api.instance import notices, usage
from ygg_api.instance.models import ProjectRequest
from ygg_api.projects.models import Project
from ygg_api.settings import Settings, get_settings

NOTICE = "New project request: "


async def superadmin_email(superadmin: httpx2.AsyncClient) -> str:
    email: str = (await superadmin.get("/v1/me")).json()["email"]
    return email


# --- Request notices --------------------------------------------------------------------------


async def test_a_new_request_emails_each_superadmin_once_and_counts_as_unread(
    superadmin: httpx2.AsyncClient,
    sign_in: SignIn,
    make_client: ClientFactory,
    queued_code: CodeReader,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    me = await superadmin_email(superadmin)
    # A second superadmin who opted out, a suspended one and an ordinary account.
    _, quiet = await sign_in(is_superadmin=True)
    _, suspended = await sign_in(is_superadmin=True)
    _, member = await sign_in()
    async with sessionmaker() as db:
        await db.execute(
            update(User)
            .where(User.id == uuid.UUID(quiet["user"]["id"]))
            .values(request_notices=False)
        )
        await db.execute(
            update(User)
            .where(User.id == uuid.UUID(suspended["user"]["id"]))
            .values(status="suspended")
        )
        await db.commit()
    for account in (me, quiet["user"]["email"], suspended["user"]["email"]):
        await mail_to(account)

    before = (await superadmin.get("/v1/admin/me")).json()
    assert before == {
        "requestNotices": True,
        "requestDigest": False,
        "feedbackNotices": True,
        "unreadRequests": 0,
        "openRequests": 0,
        "serverEncryption": True,
        "requestReplyTo": get_settings().project_requests_reply_to,
    }
    async with make_client() as public:
        request = await submit(public, queued_code, projectTitle="Retina atlas")
    assert (await superadmin.get("/v1/admin/me")).json()["unreadRequests"] == 1

    await run_mail_jobs(sessionmaker, notices.NOTIFY_TASK, notices.SEND_TASK)
    [notice] = await mail_to(me)
    assert notice["Subject"] == NOTICE + "Retina atlas"
    assert f"/admin/requests/{request['id']}" in notice["Text"]
    assert "Ada Rossi (University of Modena" in notice["Text"]
    assert await mail_to(quiet["user"]["email"]) == []
    assert await mail_to(suspended["user"]["email"]) == []
    assert await mail_to(member["user"]["email"]) == []

    # Opening the inbox marks what arrived until then as read, for this superadmin only.
    seen = await superadmin.post("/v1/admin/project-requests/seen")
    assert seen.status_code == 204, seen.text
    assert (await superadmin.get("/v1/admin/me")).json()["unreadRequests"] == 0
    async with make_client() as public:
        second = await submit(public, queued_code, projectTitle="Second atlas")
    assert (await superadmin.get("/v1/admin/me")).json()["unreadRequests"] == 1

    # Opting out stops the emails; the count stays.
    changed = await superadmin.patch("/v1/admin/me", json={"requestNotices": False})
    assert changed.json()["requestNotices"] is False
    # Unread counts what arrived since the last visit; open counts what waits.
    assert (changed.json()["unreadRequests"], changed.json()["openRequests"]) == (1, 2)
    await run_mail_jobs(sessionmaker, notices.NOTIFY_TASK, notices.SEND_TASK)
    assert await mail_to(me) == []

    # Handled requests are not unread.
    declined = await superadmin.post(f"/v1/admin/project-requests/{second['id']}/decline", json={})
    assert declined.status_code == 200
    after = (await superadmin.get("/v1/admin/me")).json()
    assert (after["unreadRequests"], after["openRequests"]) == (0, 1)


async def test_a_daily_digest_replaces_one_email_per_request(
    superadmin: httpx2.AsyncClient,
    make_client: ClientFactory,
    queued_code: CodeReader,
    sessionmaker: async_sessionmaker[AsyncSession],
    settings: Settings,
) -> None:
    """A superadmin who chooses the digest gets one email a day listing the requests
    that arrived since the last one, instead of one email each."""
    me = await superadmin_email(superadmin)
    changed = await superadmin.patch("/v1/admin/me", json={"requestDigest": True})
    assert changed.json()["requestDigest"] is True
    await mail_to(me)
    async with make_client() as public:
        await submit(public, queued_code, projectTitle="Digest one")
        await submit(public, queued_code, projectTitle="Digest two")
    await run_mail_jobs(sessionmaker, notices.NOTIFY_TASK, notices.SEND_TASK)
    assert await mail_to(me) == []

    async with sessionmaker() as db:
        assert await notices.send_digests(db, settings) >= 1
    [digest] = await mail_to(me)
    assert digest["Subject"] == "Project requests: 2 new project requests"
    assert "Digest one" in digest["Text"] and "Digest two" in digest["Text"]
    # The next digest lists only what arrives after this one.
    async with sessionmaker() as db:
        await notices.send_digests(db, settings)
    assert await mail_to(me) == []
    back = await superadmin.patch("/v1/admin/me", json={"requestDigest": False})
    assert back.json()["requestDigest"] is False


async def test_a_notice_is_dropped_when_its_request_is_gone(
    superadmin: httpx2.AsyncClient,
    make_client: ClientFactory,
    queued_code: CodeReader,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    me = await superadmin_email(superadmin)
    await mail_to(me)
    async with make_client() as public:
        request = await submit(public, queued_code)
    async with sessionmaker() as db:
        await db.execute(
            delete(ProjectRequest).where(ProjectRequest.id == uuid.UUID(request["id"]))
        )
        await db.commit()
    await run_mail_jobs(sessionmaker, notices.NOTIFY_TASK, notices.SEND_TASK)
    assert await mail_to(me) == []


# --- Revocation -------------------------------------------------------------------------------


async def test_ending_sessions_keeps_the_account_active(
    superadmin: httpx2.AsyncClient, sign_in: SignIn
) -> None:
    laptop, signed_in = await sign_in()
    email = signed_in["user"]["email"]
    phone, _ = await sign_in(email)
    url = f"/v1/admin/users/{signed_in['user']['id']}"

    revoked = await superadmin.post(f"{url}/sessions/revoke")
    assert revoked.status_code == 200, revoked.text
    assert revoked.json()["status"] == "active"
    assert not any(session["active"] for session in revoked.json()["sessions"])
    assert (await laptop.get("/v1/me")).status_code == 401
    assert (await phone.get("/v1/me")).status_code == 401
    # The next refresh says who ended the session, once: it clears the cookies.
    refused = await laptop.post("/v1/auth/refresh")
    assert (refused.status_code, problem_type(refused)) == (401, "session-ended-by-operator")
    assert (await laptop.post("/v1/auth/refresh")).status_code == 401
    again, _ = await sign_in(email)
    assert (await again.get("/v1/me")).status_code == 200

    events = await instance_actions(superadmin)
    assert events[-1] == ("user.sessions-revoke", signed_in["user"]["id"])
    me = (await superadmin.get("/v1/me")).json()["id"]
    own = await superadmin.post(f"/v1/admin/users/{me}/sessions/revoke")
    assert (own.status_code, problem_type(own)) == (409, "own-account")
    missing = await superadmin.post(f"/v1/admin/users/{uuid.uuid7()}/sessions/revoke")
    assert (missing.status_code, problem_type(missing)) == (404, "not-found")


async def test_a_removed_passkey_no_longer_signs_in(
    superadmin: httpx2.AsyncClient, sign_in: SignIn, make_client: ClientFactory
) -> None:
    http, signed_in = await sign_in()
    user_id = signed_in["user"]["id"]
    lost, kept = SoftAuthenticator(WEB_ORIGIN), SoftAuthenticator(WEB_ORIGIN)
    lost_id = (await register(http, lost)).json()["id"]
    assert (await register(http, kept)).status_code == 201
    async with make_client() as device, make_client() as other:
        assert (await passkey_sign_in(device, lost)).status_code == 200
        assert (await passkey_sign_in(other, kept)).status_code == 200
        url = f"/v1/admin/users/{user_id}/passkeys/{lost_id}"

        removed = await superadmin.delete(url)
        assert removed.status_code == 200, removed.text
        assert removed.json()["status"] == "active"
        assert [p["id"] for p in removed.json()["passkeys"]] != [lost_id]
        assert len(removed.json()["passkeys"]) == 1
        # The session the lost passkey opened ended; the others did not.
        assert (await device.get("/v1/me")).status_code == 401
        assert (await other.get("/v1/me")).status_code == 200
        assert (await http.get("/v1/me")).status_code == 200
    async with make_client() as thief:
        refused = await passkey_sign_in(thief, lost)
        assert refused.status_code == 400
        assert (await thief.get("/v1/me")).status_code == 401

    again = await superadmin.delete(url)
    assert (again.status_code, problem_type(again)) == (404, "not-found")
    events = await instance_actions(superadmin)
    assert events[-1] == ("user.passkey-remove", user_id)


async def test_an_identity_reset_can_remove_every_passkey(
    superadmin: httpx2.AsyncClient, sign_in: SignIn, make_client: ClientFactory
) -> None:
    http, signed_in = await sign_in()
    user_id = signed_in["user"]["id"]
    first, second = SoftAuthenticator(WEB_ORIGIN), SoftAuthenticator(WEB_ORIGIN)
    await register(http, first)
    await register(http, second)

    reset = await superadmin.post(
        f"/v1/admin/users/{user_id}/reset-identity", json={"removePasskeys": True}
    )
    assert reset.status_code == 200, reset.text
    assert reset.json()["passkeys"] == [] and reset.json()["passkeyCount"] == 0
    async with make_client() as fresh:
        assert (await passkey_sign_in(fresh, first)).status_code == 400
    events = [
        action for action, object_id in await instance_actions(superadmin) if object_id == user_id
    ]
    assert events == ["user.identity-reset", "user.passkey-remove", "user.passkey-remove"]

    # Without the option, the passkeys stay (the earlier behaviour).
    other, other_in = await sign_in()
    await register(other, first := SoftAuthenticator(WEB_ORIGIN))
    kept = await superadmin.post(f"/v1/admin/users/{other_in['user']['id']}/reset-identity")
    assert kept.json()["passkeyCount"] == 1
    async with make_client() as fresh:
        assert (await passkey_sign_in(fresh, first)).status_code == 200


# --- Scale ------------------------------------------------------------------------------------


@contextmanager
def statements(app: FastAPI) -> Iterator[list[str]]:
    """The SQL statements the API runs meanwhile."""
    engine = app.state.sessionmaker.kw["bind"].sync_engine
    seen: list[str] = []

    def record(*args: Any) -> None:
        seen.append(args[2])

    event.listen(engine, "before_cursor_execute", record)
    try:
        yield seen
    finally:
        event.remove(engine, "before_cursor_execute", record)


async def test_the_projects_table_pages_sorts_and_filters_on_the_server(
    app: FastAPI, superadmin: httpx2.AsyncClient, new_project: NewProject
) -> None:
    titles = ["Bravo lungs", "alpha knees", "Charlie hearts", "delta_brains"]
    made = {title: await new_project(title=title) for title in titles}
    ids = {title: str(setup.id) for title, setup in made.items()}

    async def page(**params: Any) -> dict[str, Any]:
        response = await superadmin.get("/v1/admin/projects", params=params)
        assert response.status_code == 200, response.text
        body: dict[str, Any] = response.json()
        return body

    def order(body: dict[str, Any]) -> list[str]:
        by_id = {v: k for k, v in ids.items()}
        return [by_id[item["id"]] for item in body["items"]]

    # Titles sort case-insensitively; pages are by offset, with the total of every page.
    first = await page(limit=2)
    assert (order(first), first["total"]) == (["alpha knees", "Bravo lungs"], 4)
    second = await page(limit=2, offset=2)
    assert order(second) == ["Charlie hearts", "delta_brains"]
    assert order(await page(order="desc", limit=1)) == ["delta_brains"]
    assert (await page(offset=10))["items"] == []

    # Text matches title or slug, with `%` and `_` taken literally.
    assert order(await page(q="HEART")) == ["Charlie hearts"]
    assert order(await page(q=made["alpha knees"].body["slug"])) == ["alpha knees"]
    assert order(await page(q="a_b")) == ["delta_brains"]
    assert (await page(q="%"))["total"] == 0
    assert order(await page(ids=[ids["Bravo lungs"], ids["delta_brains"]])) == [
        "Bravo lungs",
        "delta_brains",
    ]

    # Sorted by a figure, ties fall back to the slug.
    await superadmin.post(
        f"/v1/admin/projects/{ids['Charlie hearts']}/status", json={"status": "archived"}
    )
    by_status = await page(sort="status", order="desc", limit=1)
    assert order(by_status) == ["Charlie hearts"]
    assert order(await page(status="archived")) == ["Charlie hearts"]
    tied = await page(sort="storage")
    assert [item["slug"] for item in tied["items"]] == sorted(s.body["slug"] for s in made.values())

    # The page's usage costs the same number of statements whatever its size.
    with statements(app) as small:
        await page(limit=1, sort="members")
    with statements(app) as large:
        await page(limit=4, sort="members")
    assert len(small) == len(large)
    bad = await superadmin.get("/v1/admin/projects", params={"sort": "email"})
    assert bad.status_code == 422


async def test_usage_is_one_aggregate_query_for_the_page(
    superadmin: httpx2.AsyncClient,
    new_project: NewProject,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    made = [await new_project(title=f"Project {n}") for n in range(3)]
    async with sessionmaker() as db:
        ids = [setup.id for setup in made]
        one = await usage.admin_projects(db, ids)
        assert [p.id for p in one] == ids
        for project in one:
            alone = await usage.admin_project(db, project.id)
            assert alone == project
            assert project.usage.members == 1 and project.usage.storage_bytes == 0
        assert await usage.admin_projects(db, []) == []
        assert await usage.admin_projects(db, [uuid.uuid7()]) == []
        assert await db.get(Project, ids[0]) is not None


async def test_task_names_are_shown_only_when_plaintext(
    monkeypatch: Any, sessionmaker: async_sessionmaker[AsyncSession], new_project: NewProject
) -> None:
    setup = await new_project()
    document = {
        "tasks": [
            {"id": "grade", "name": "Tumour grade"},
            {"id": "secret", "name": {"enc": "AAAA", "epoch": 1}},
        ]
    }

    async def manifest(*_: Any) -> dict[str, Any]:
        return document

    monkeypatch.setattr(manifest_tasks, "manifest", manifest)
    async with sessionmaker() as db:
        project = await db.get(Project, setup.id)
        assert project is not None
        names = await usage._task_names(db, project)
    assert [(n.id, n.name) for n in names] == [("grade", "Tumour grade"), ("secret", None)]


async def test_the_member_audit_listing_pages_newest_first_and_by_action(
    new_project: NewProject,
) -> None:
    setup = await new_project()
    admin = setup.admin
    for _ in range(3):
        declared = await admin.post(
            f"{setup.url}/declarations", json={"anonymization": True, "unrecoverableData": True}
        )
        assert declared.status_code == 204, declared.text
    everything = (await admin.get(f"{setup.url}/audit", params={"limit": 1000})).json()
    seqs = [e["seq"] for e in everything]
    newest = (await admin.get(f"{setup.url}/audit", params={"order": "desc", "limit": 2})).json()
    assert [e["seq"] for e in newest] == seqs[::-1][:2]
    older = await admin.get(
        f"{setup.url}/audit", params={"order": "desc", "before": newest[-1]["seq"], "limit": 1000}
    )
    assert [e["seq"] for e in older.json()] == seqs[::-1][2:]
    declarations = await admin.get(
        f"{setup.url}/audit", params={"order": "desc", "action": "project.declare", "limit": 1}
    )
    [latest] = declarations.json()
    assert (latest["action"], latest["seq"]) == ("project.declare", seqs[-1])
    unknown = await admin.get(f"{setup.url}/audit", params={"action": "no.such"})
    assert unknown.status_code == 422
