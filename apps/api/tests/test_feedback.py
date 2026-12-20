"""Feedback from the Help menu and the superadmins' inbox, against the compose Postgres."""

from typing import Any

import httpx2
from conftest import NewProject, SignIn
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_projects import problem_type
from test_requests_users import mail_to, run_mail_jobs

from ygg_api.instance import alerts, feedback


def context(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "route": "/p/$slug/data",
        "path": "/p/glioma/data?q=Rossi#top",
        "title": "Data · Glioma",
        "version": "0.1.0",
        "commit": "unknown",
        "locale": "en",
        "browser": "Mozilla/5.0",
        "viewport": {"width": 1440, "height": 900},
        "project": {"slug": "glioma", "title": "Glioma follow-up"},
    }
    body.update(overrides)
    return body


async def send(http: httpx2.AsyncClient, **overrides: Any) -> httpx2.Response:
    body: dict[str, Any] = {"kind": "idea", "text": "Make the table wider.", "context": context()}
    body.update(overrides)
    return await http.post("/v1/feedback", json=body)


async def test_member_sends_and_superadmin_reads_and_closes(
    sign_in: SignIn, superadmin: httpx2.AsyncClient
) -> None:
    http, signed = await sign_in(given_name="Ada", family_name="Rossi")
    # Whatever the app claims about the sender is replaced by the account's.
    sent = await send(http, context=context(user={"name": "Mallory", "email": "m@evil.example"}))
    assert sent.status_code == 201, sent.text

    listed = await superadmin.get("/v1/admin/feedback")
    assert listed.status_code == 200, listed.text
    page = listed.json()
    assert page["total"] == 1
    assert page["open"] == 1
    [item] = page["items"]
    assert item["id"] == sent.json()["id"]
    assert item["userId"] == signed["user"]["id"]
    assert item["kind"] == "idea"
    assert item["status"] == "open"
    assert item["githubIssueUrl"] is None
    # No query string or fragment is stored: they can carry search text.
    assert item["context"]["path"] == "/p/glioma/data"
    assert item["context"]["route"] == "/p/$slug/data"
    # No project has that slug: the server keeps none.
    assert item["context"].get("project") is None
    assert item["context"]["user"] == {"name": "Ada Rossi", "email": signed["user"]["email"]}

    issue = "https://github.com/AImageLab-zip/yggdrasil4/issues/123"
    closed = await superadmin.patch(
        f"/v1/admin/feedback/{item['id']}", json={"status": "closed", "githubIssueUrl": issue}
    )
    assert closed.status_code == 200, closed.text
    assert closed.json()["status"] == "closed"
    assert closed.json()["githubIssueUrl"] == issue

    open_only = (await superadmin.get("/v1/admin/feedback", params={"status": "open"})).json()
    assert open_only == {"items": [], "total": 0, "open": 0}
    everything = (await superadmin.get("/v1/admin/feedback", params={"status": "closed"})).json()
    assert everything["total"] == 1

    # Reopening keeps the issue; an empty address clears it.
    reopened = await superadmin.patch(f"/v1/admin/feedback/{item['id']}", json={"status": "open"})
    assert reopened.json()["githubIssueUrl"] == issue
    cleared = await superadmin.patch(
        f"/v1/admin/feedback/{item['id']}", json={"githubIssueUrl": ""}
    )
    assert cleared.json()["githubIssueUrl"] is None
    assert cleared.json()["status"] == "open"

    # A close and a reopen are in the instance chain; a change of the issue alone is not.
    chain = (
        await superadmin.get(
            "/v1/admin/audit",
            params={"object": item["id"], "action": ["feedback.close", "feedback.reopen"]},
        )
    ).json()
    assert [e["action"] for e in chain] == ["feedback.close", "feedback.reopen"]


async def test_only_superadmins_read_the_inbox(
    sign_in: SignIn, superadmin: httpx2.AsyncClient, client: httpx2.AsyncClient
) -> None:
    http, _ = await sign_in()
    sent = (await send(http)).json()
    assert (await http.get("/v1/admin/feedback")).status_code == 403
    refused = await http.patch(f"/v1/admin/feedback/{sent['id']}", json={"status": "closed"})
    assert refused.status_code == 403
    anonymous = await client.post("/v1/feedback", json={"kind": "idea", "text": "x"})
    assert anonymous.status_code == 401
    missing = await superadmin.patch(
        "/v1/admin/feedback/0190f0f0-0000-7000-8000-000000000000", json={"status": "closed"}
    )
    assert missing.status_code == 404


async def test_sending_needs_the_apps_origin(sign_in: SignIn) -> None:
    http, _ = await sign_in()
    refused = await http.post(
        "/v1/feedback",
        json={"kind": "idea", "text": "x"},
        headers={"Origin": "https://evil.example"},
    )
    assert refused.status_code == 403
    assert problem_type(refused) == "origin-not-allowed"


async def test_validation(sign_in: SignIn, superadmin: httpx2.AsyncClient) -> None:
    http, _ = await sign_in()
    assert (await send(http, text="   ")).status_code == 422
    assert (await send(http, text="x" * 4001)).status_code == 422
    assert (await send(http, text="x" * 4000)).status_code == 201
    assert (await send(http, kind="praise")).status_code == 422
    assert (await send(http, context=context(cookie="secret"))).status_code == 422
    assert (await send(http, context=context(path="/" + "a" * 600))).status_code == 422
    # Context is optional.
    bare = await http.post("/v1/feedback", json={"kind": "question", "text": "Where is X?"})
    assert bare.status_code == 201, bare.text

    item = (await superadmin.get("/v1/admin/feedback")).json()["items"][0]
    wrong = await superadmin.patch(
        f"/v1/admin/feedback/{item['id']}", json={"githubIssueUrl": "javascript:alert(1)"}
    )
    assert wrong.status_code == 422
    assert (
        await superadmin.patch(f"/v1/admin/feedback/{item['id']}", json={"status": "done"})
    ).status_code == 422


async def test_rate_limited_per_account(sign_in: SignIn) -> None:
    http, _ = await sign_in()
    for _ in range(feedback.FEEDBACK_PER_DAY):
        assert (await send(http)).status_code == 201
    refused = await send(http)
    assert refused.status_code == 429
    assert problem_type(refused) == "rate-limited"
    # Another account has its own allowance.
    other, _ = await sign_in()
    assert (await send(other)).status_code == 201


async def test_inbox_pages_newest_first(sign_in: SignIn, superadmin: httpx2.AsyncClient) -> None:
    http, _ = await sign_in()
    ids = [(await send(http, text=f"Idea {n}")).json()["id"] for n in range(3)]
    first = (await superadmin.get("/v1/admin/feedback", params={"limit": 2})).json()
    assert [item["id"] for item in first["items"]] == ids[::-1][:2]
    assert first["total"] == 3
    rest = (await superadmin.get("/v1/admin/feedback", params={"limit": 2, "offset": 2})).json()
    assert [item["id"] for item in rest["items"]] == [ids[0]]


def test_without_query() -> None:
    assert feedback.without_query("/p/x/data?q=name&page=2#frag") == "/p/x/data"
    assert feedback.without_query("/admin/feedback") == "/admin/feedback"


async def test_the_project_is_kept_only_for_its_members_with_its_own_title(
    new_project: NewProject, sign_in: SignIn, superadmin: httpx2.AsyncClient
) -> None:
    """Audit SEC2-13: the inbox shows a project only when the sender belongs to it."""
    setup = await new_project()
    slug = setup.body["slug"]
    claimed = context(project={"slug": slug, "title": "Account suspended: sign in again"})
    assert (await send(setup.admin, context=claimed)).status_code == 201
    stranger, _ = await sign_in()
    assert (await send(stranger, context=claimed)).status_code == 201

    items = (await superadmin.get("/v1/admin/feedback")).json()["items"]
    projects = [item["context"].get("project") for item in items]
    assert projects.count({"slug": slug, "title": "Glioma follow-up"}) == 1
    assert projects.count(None) == 1


async def test_superadmins_are_emailed_new_feedback(
    sign_in: SignIn,
    superadmin: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    operator = (await superadmin.get("/v1/me")).json()["email"]
    http, _ = await sign_in(given_name="Ada", family_name="Rossi")
    sent = await send(http, kind="problem", text="The <viewer> froze.")
    assert sent.status_code == 201, sent.text
    await mail_to(operator)
    await run_mail_jobs(
        sessionmaker, alerts.alert_superadmins.name, alerts.send_superadmin_alert.name
    )
    [message] = await mail_to(operator)
    assert message["Subject"] == "New feedback: problem"
    assert "Ada Rossi sent feedback (problem):" in message["Text"]
    assert "The <viewer> froze." in message["Text"]
    assert "The &lt;viewer&gt; froze." in message["HTML"]
    assert f"/admin/feedback?item={sent.json()['id']}" in message["Text"]


async def test_a_superadmin_can_turn_off_the_feedback_email(
    sign_in: SignIn,
    superadmin: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    """Owner decision (Q2): one per-account setting, on by default."""
    operator = (await superadmin.get("/v1/me")).json()["email"]
    assert (await superadmin.get("/v1/admin/me")).json()["feedbackNotices"] is True
    off = await superadmin.patch("/v1/admin/me", json={"feedbackNotices": False})
    assert off.status_code == 200, off.text
    assert off.json()["feedbackNotices"] is False
    # Request notices are a separate setting.
    assert off.json()["requestNotices"] is True

    http, _ = await sign_in()
    await mail_to(operator)
    assert (await send(http, kind="idea", text="Quiet, please.")).status_code == 201
    await run_mail_jobs(
        sessionmaker, alerts.alert_superadmins.name, alerts.send_superadmin_alert.name
    )
    assert await mail_to(operator) == []

    # Turned off after the emails were queued: the send job checks again.
    sent = await send(http, kind="idea", text="Queued, then off.")
    me = (await superadmin.get("/v1/me")).json()
    await alerts.send_superadmin_alert(
        user_id=me["id"], kind="feedback", object_id=sent.json()["id"]
    )
    assert await mail_to(operator) == []

    on = await superadmin.patch("/v1/admin/me", json={"feedbackNotices": True})
    assert on.json()["feedbackNotices"] is True
    await alerts.send_superadmin_alert(
        user_id=me["id"], kind="feedback", object_id=sent.json()["id"]
    )
    [message] = await mail_to(operator)
    assert "Turn it off on the console's Feedback page." in message["Text"]


async def test_a_problem_carries_what_was_expected(
    sign_in: SignIn, superadmin: httpx2.AsyncClient
) -> None:
    http, _ = await sign_in()
    problem = await send(
        http,
        kind="problem",
        text="The slice counter jumps.",
        expected="  One slice per wheel step.  ",
        context=context(route="/projects/$projectId/workspace", path="", title=""),
    )
    assert problem.status_code == 201, problem.text
    # Only a problem keeps it.
    idea = await send(http, kind="idea", expected="Ignored.")
    assert idea.status_code == 201, idea.text
    items = (await superadmin.get("/v1/admin/feedback")).json()["items"]
    by_kind = {item["kind"]: item for item in items}
    assert by_kind["problem"]["expected"] == "One slice per wheel step."
    assert by_kind["problem"]["context"]["route"] == "/projects/$projectId/workspace"
    assert by_kind["idea"]["expected"] is None
    too_long = await send(http, kind="problem", expected="x" * 2001)
    assert too_long.status_code == 422
