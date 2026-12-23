"""Project requests and user administration, against the compose Postgres and Mailpit."""

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2
import pytest
from conftest import (
    WEB_ORIGIN,
    ClientFactory,
    CodeReader,
    NewProject,
    SignIn,
    create_user,
    give_identity,
)
from fastapi import FastAPI
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_auth_keys import keys
from test_auth_passkeys import register
from test_projects import problem_type
from webauthn_soft import SoftAuthenticator

from ygg_api import audit, jobs
from ygg_api.auth.models import KeySlot, OtpChallenge, SlotKind, User
from ygg_api.auth.sessions import get_app_settings
from ygg_api.instance import alerts
from ygg_api.instance import requests as project_requests
from ygg_api.projects.models import Membership, MembershipState
from ygg_api.settings import Settings, get_settings

MAILPIT = "http://127.0.0.1:8025/api/v1"


def new_email() -> str:
    return f"requester-{uuid.uuid4().hex[:8]}@example.org"


async def verification_token(http: httpx2.AsyncClient, codes: CodeReader, email: str) -> str:
    """Verify an address as the request form does: a `verify-email` code, then its token."""
    asked = await http.post("/v1/auth/otp", json={"email": email, "purpose": "verify-email"})
    assert asked.status_code == 202, asked.text
    verified = await http.post(
        "/v1/auth/otp/verify",
        json={"email": email, "purpose": "verify-email", "code": await codes(email)},
    )
    assert verified.status_code == 200, verified.text
    token: str = verified.json()["verificationToken"]
    return token


def form(token: str, **overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "verificationToken": token,
        "requesterName": "Ada Rossi",
        "institution": "University of Modena",
        "projectTitle": "Glioma follow-up",
        "summary": "Segmentation of gliomas on longitudinal MRI.",
        "modalities": ["MRI", "CT"],
        "dataVolume": "300 patients, about 200 GB",
        "annotators": 6,
        "ethics": "approved",
        "duration": "2 years",
        "support": "hosted",
    }
    body.update(overrides)
    return body


async def submit(
    http: httpx2.AsyncClient, codes: CodeReader, email: str | None = None, **overrides: Any
) -> dict[str, Any]:
    email = email or new_email()
    token = await verification_token(http, codes, email)
    response = await http.post("/v1/project-requests", json=form(token, **overrides))
    assert response.status_code == 201, response.text
    body: dict[str, Any] = response.json()
    assert body["email"] == email
    return body


async def instance_actions(superadmin: httpx2.AsyncClient) -> list[tuple[str, str | None]]:
    response = await superadmin.get("/v1/admin/audit", params={"limit": 1000})
    assert response.status_code == 200, response.text
    return [(event["action"], event["objectId"]) for event in response.json()]


async def run_mail_jobs(sessionmaker: async_sessionmaker[AsyncSession], *tasks: str) -> None:
    """Send only the queued emails of ``tasks`` through a real worker."""
    async with sessionmaker() as db:
        await db.execute(
            text("DELETE FROM procrastinate_jobs WHERE NOT (task_name = ANY(:tasks))"),
            {"tasks": list(tasks)},
        )
        await db.commit()
    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)


async def mail_to(email: str) -> list[dict[str, Any]]:
    """The messages Mailpit holds for ``email``, removed from it."""
    async with httpx2.AsyncClient(base_url=MAILPIT) as mailpit:
        found = (await mailpit.get("/search", params={"query": f'to:"{email}"'})).json()
        messages = [
            (await mailpit.get(f"/message/{item['ID']}")).json() for item in found["messages"]
        ]
        if messages:
            await mailpit.request("DELETE", "/messages", json={"IDs": [m["ID"] for m in messages]})
    return messages


# --- The public form --------------------------------------------------------------------------


async def test_a_request_needs_a_fresh_verification_token(
    client: httpx2.AsyncClient,
    make_client: ClientFactory,
    queued_code: CodeReader,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    forged = await client.post("/v1/project-requests", json=form("not-a-token"))
    assert (forged.status_code, problem_type(forged)) == (400, "verification-invalid")

    email = new_email()
    token = await verification_token(client, queued_code, email)
    incomplete = await client.post("/v1/project-requests", json=form(token, annotators=0))
    assert incomplete.status_code == 422
    unknown = await client.post("/v1/project-requests", json=form(token, support="cloud"))
    assert unknown.status_code == 422
    # Refused bodies do not spend the token.
    sent = await client.post("/v1/project-requests", json=form(token))
    assert sent.status_code == 201, sent.text
    assert sent.json()["email"] == email
    replayed = await client.post("/v1/project-requests", json=form(token))
    assert (replayed.status_code, problem_type(replayed)) == (400, "verification-invalid")

    stale = await verification_token(client, queued_code, email)
    async with sessionmaker() as db:
        await db.execute(
            update(OtpChallenge)
            .where(OtpChallenge.email == email, OtpChallenge.grant_hash.is_not(None))
            .values(grant_expires_at=datetime.now(UTC) - timedelta(seconds=1))
        )
        await db.commit()
    expired = await client.post("/v1/project-requests", json=form(stale))
    assert (expired.status_code, problem_type(expired)) == (400, "verification-invalid")

    # The form is posted from the web app's origin only.
    token = await verification_token(client, queued_code, new_email())
    async with make_client(origin="https://evil.example") as foreign:
        refused = await foreign.post("/v1/project-requests", json=form(token))
    assert (refused.status_code, problem_type(refused)) == (403, "origin-not-allowed")


async def test_requests_are_limited_per_ip_and_per_email(
    app: FastAPI,
    make_client: ClientFactory,
    queued_code: CodeReader,
    settings: Settings,
) -> None:
    app.dependency_overrides[get_app_settings] = lambda: settings.model_copy(
        update={"project_requests_per_ip": 2, "project_requests_per_email": 1}
    )
    try:
        email = new_email()
        async with make_client(ip="192.0.2.10") as first, make_client(ip="192.0.2.11") as second:
            await submit(first, queued_code, email)
            token = await verification_token(second, queued_code, email)
            limited = await second.post("/v1/project-requests", json=form(token))
            assert (limited.status_code, problem_type(limited)) == (429, "rate-limited")
            assert int(limited.headers["retry-after"]) > 0
            # The refusal did not spend the token: it works once the window allows.
            async with app.state.sessionmaker() as db:
                grant = await db.scalar(
                    select(OtpChallenge.grant_hash).where(
                        OtpChallenge.email == email, OtpChallenge.grant_hash.is_not(None)
                    )
                )
            assert grant is not None

        async with make_client(ip="192.0.2.20") as http:
            await submit(http, queued_code)
            # Failed attempts count against the IP too.
            forged = await http.post("/v1/project-requests", json=form("forged"))
            assert problem_type(forged) == "verification-invalid"
            token = await verification_token(http, queued_code, new_email())
            limited = await http.post("/v1/project-requests", json=form(token))
            assert (limited.status_code, problem_type(limited)) == (429, "rate-limited")
        async with make_client(ip="192.0.2.21") as other:
            assert (await other.post("/v1/project-requests", json=form(token))).status_code == 201
    finally:
        app.dependency_overrides.pop(get_app_settings)


async def test_the_instance_links_its_legal_texts_on_the_landing_site(
    app: FastAPI, client: httpx2.AsyncClient, settings: Settings
) -> None:
    """The terms of use and the privacy notice live on the docs site (YGG_SITE_URL)."""
    app.dependency_overrides[get_app_settings] = lambda: settings.model_copy(
        update={"site_url": "https://www.ygg.example.org/"}
    )
    try:
        info = (await client.get("/v1/instance")).json()
    finally:
        app.dependency_overrides.pop(get_app_settings)
    assert info["termsUrl"] == "https://www.ygg.example.org/terms/"
    assert info["privacyUrl"] == "https://www.ygg.example.org/privacy/"
    assert info["siteUrl"] == "https://www.ygg.example.org"

    # An institution that publishes its own texts elsewhere links them instead.
    app.dependency_overrides[get_app_settings] = lambda: settings.model_copy(
        update={
            "site_url": "https://www.ygg.example.org/",
            "privacy_url": "https://www.example.edu/privacy/research-imaging",
        }
    )
    try:
        info = (await client.get("/v1/instance")).json()
    finally:
        app.dependency_overrides.pop(get_app_settings)
    assert info["termsUrl"] == "https://www.ygg.example.org/terms/"
    assert info["privacyUrl"] == "https://www.example.edu/privacy/research-imaging"


async def test_the_instance_names_its_operator_contact(
    app: FastAPI, client: httpx2.AsyncClient, settings: Settings
) -> None:
    app.dependency_overrides[get_app_settings] = lambda: settings.model_copy(
        update={"operator_email": "imaging-ops@example.edu"}
    )
    try:
        info = (await client.get("/v1/instance")).json()
    finally:
        app.dependency_overrides.pop(get_app_settings)
    assert info["operatorEmail"] == "imaging-ops@example.edu"
    assert Settings(operator_email="  ").operator_email is None
    with pytest.raises(ValueError):
        Settings(operator_email="not an address")


async def test_an_instance_without_requests_refuses_the_form_and_its_codes(
    app: FastAPI,
    client: httpx2.AsyncClient,
    queued_code: CodeReader,
    settings: Settings,
) -> None:
    info = await client.get("/v1/instance")
    assert info.json() == {
        "projectRequests": True,
        "publicSignUp": False,
        "termsUrl": None,
        "privacyUrl": None,
        "institutionName": None,
        "operatorEmail": None,
        "siteUrl": None,
    }
    token = await verification_token(client, queued_code, new_email())

    app.dependency_overrides[get_app_settings] = lambda: settings.model_copy(
        update={"project_requests": False}
    )
    try:
        assert (await client.get("/v1/instance")).json() == {
            "projectRequests": False,
            "publicSignUp": False,
            "termsUrl": None,
            "privacyUrl": None,
            "institutionName": None,
            "operatorEmail": None,
            "siteUrl": None,
        }
        closed = await client.post("/v1/project-requests", json=form(token))
        assert (closed.status_code, problem_type(closed)) == (404, "requests-closed")
        asked = await client.post(
            "/v1/auth/otp", json={"email": new_email(), "purpose": "verify-email"}
        )
        assert (asked.status_code, problem_type(asked)) == (404, "requests-closed")
        # Sign-in codes are not affected.
        signing_in = await client.post(
            "/v1/auth/otp", json={"email": new_email(), "purpose": "sign-in"}
        )
        assert signing_in.status_code == 202
    finally:
        app.dependency_overrides.pop(get_app_settings)
    # The token was not spent: the form works again once requests reopen.
    assert (await client.post("/v1/project-requests", json=form(token))).status_code == 201


# --- Authorization ----------------------------------------------------------------------------


async def test_inbox_and_users_are_for_superadmins_with_a_passkey_session(
    superadmin: httpx2.AsyncClient,
    sign_in: SignIn,
    make_client: ClientFactory,
    queued_code: CodeReader,
) -> None:
    async with make_client() as public:
        request_id = (await submit(public, queued_code))["id"]
    member, signed_in = await sign_in()
    user_id = signed_in["user"]["id"]
    base = f"/v1/admin/project-requests/{request_id}"
    routes: list[tuple[str, str, Any]] = [
        ("GET", "/v1/admin/project-requests", None),
        ("GET", base, None),
        ("POST", f"{base}/ask", {"message": "Which scanners?"}),
        ("POST", f"{base}/approve", {"encryption": "e2e", "slug": f"r-{uuid.uuid4().hex[:8]}"}),
        ("GET", "/v1/admin/users", None),
        ("GET", f"/v1/admin/users/{user_id}", None),
        ("POST", f"/v1/admin/users/{user_id}/reset-identity", None),
        ("POST", f"/v1/admin/users/{user_id}/status", {"status": "suspended"}),
    ]
    async with make_client() as anonymous:
        for method, path, body in routes:
            refused = await anonymous.request(method, path, json=body)
            assert (refused.status_code, problem_type(refused)) == (401, "unauthenticated"), path
            other = await member.request(method, path, json=body)
            assert (other.status_code, problem_type(other)) == (403, "forbidden"), path

    for method, path, body in routes:
        allowed = await superadmin.request(method, path, json=body)
        assert allowed.status_code == 200, (path, allowed.text)
    missing = await superadmin.get(f"/v1/admin/project-requests/{uuid.uuid7()}")
    assert (missing.status_code, problem_type(missing)) == (404, "not-found")


# --- The inbox --------------------------------------------------------------------------------


async def test_approving_creates_the_shell_and_invites_the_requester(
    superadmin: httpx2.AsyncClient,
    client: httpx2.AsyncClient,
    new_project: NewProject,
    queued_code: CodeReader,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    existing = await new_project(genesis=False)
    email = new_email()
    sent = await submit(client, queued_code, email, support="on-prem", modalities=[])
    other = await submit(client, queued_code)

    pending = await superadmin.get("/v1/admin/project-requests", params={"status": "pending"})
    assert [r["id"] for r in pending.json()] == [sent["id"], other["id"]]
    listed = pending.json()[0]
    assert listed | {"createdAt": None, "updatedAt": None} == {
        "id": sent["id"],
        "email": email,
        "requesterName": "Ada Rossi",
        "institution": "University of Modena",
        "projectTitle": "Glioma follow-up",
        "summary": "Segmentation of gliomas on longitudinal MRI.",
        "modalities": [],
        "dataVolume": "300 patients, about 200 GB",
        "annotators": 6,
        "ethics": "approved",
        "duration": "2 years",
        "support": "on-prem",
        "status": "pending",
        "handledBy": None,
        "handledAt": None,
        "reply": None,
        "projectId": None,
        "createdAt": None,
        "updatedAt": None,
    }
    after = await superadmin.get("/v1/admin/project-requests", params={"after": sent["id"]})
    assert [r["id"] for r in after.json()] == [other["id"]]

    url = f"/v1/admin/project-requests/{sent['id']}"
    clash = await superadmin.post(
        f"{url}/approve", json={"encryption": "e2e", "slug": existing.body["slug"]}
    )
    assert (clash.status_code, problem_type(clash)) == (409, "slug-taken")
    assert (await superadmin.get(url)).json()["status"] == "pending"
    slug = f"glioma-{uuid.uuid4().hex[:6]}"
    approved = await superadmin.post(
        f"{url}/approve",
        json={
            "encryption": "e2e",
            "slug": slug,
            "quotas": {"storageBytes": 2**40, "members": 12, "processors": 2},
        },
    )
    assert approved.status_code == 200, approved.text
    body = approved.json()
    assert body["status"] == "approved" and body["handledAt"] is not None
    project_id = body["projectId"]

    detail = (await superadmin.get(f"/v1/admin/projects/{project_id}")).json()
    assert (detail["slug"], detail["title"], detail["status"]) == (
        slug,
        "Glioma follow-up",
        "shell",
    )
    assert detail["quotas"] == {"storageBytes": 2**40, "members": 12, "processors": 2}
    async with sessionmaker() as db:
        account = await db.scalar(select(User).where(User.email == email))
        assert account is not None
        membership = await db.get(Membership, (uuid.UUID(project_id), account.id))
        assert membership is not None
        assert (membership.role, membership.state) == ("admin", MembershipState.ACTIVE)
        assert detail["creatorId"] == str(account.id)

    events = await instance_actions(superadmin)
    assert ("project.create", project_id) in events
    assert events[-1] == ("project-request.approve", sent["id"])

    again = await superadmin.post(
        f"{url}/approve", json={"encryption": "e2e", "slug": f"x-{uuid.uuid4().hex[:6]}"}
    )
    assert (again.status_code, problem_type(again)) == (409, "request-closed")
    declined = await superadmin.post(f"{url}/decline", json={})
    assert (declined.status_code, problem_type(declined)) == (409, "request-closed")

    await mail_to(email)
    await run_mail_jobs(sessionmaker, "projects.send_invitation_email")
    [invitation] = await mail_to(email)
    assert invitation["Subject"] == "Set up your project Glioma follow-up"
    assert "Your request for the Yggdrasil project" in invitation["Text"]
    assert "was approved" in invitation["Text"]
    assert "http://localhost:5173" in invitation["Text"]
    assert 'href="http://localhost:5173"' in invitation["HTML"]


async def test_the_approved_title_and_an_existing_account(
    superadmin: httpx2.AsyncClient,
    client: httpx2.AsyncClient,
    sign_in: SignIn,
    queued_code: CodeReader,
) -> None:
    requester, signed_in = await sign_in()
    email = signed_in["user"]["email"]
    sent = await submit(client, queued_code, email)
    url = f"/v1/admin/project-requests/{sent['id']}"
    approved = await superadmin.post(
        f"{url}/approve",
        json={"encryption": "e2e", "slug": f"t-{uuid.uuid4().hex[:6]}", "title": "Glioma cohort"},
    )
    assert approved.status_code == 200, approved.text
    # The requester's existing account becomes the first admin and sees the shell.
    projects = (await requester.get("/v1/projects")).json()
    assert [(p["id"], p["title"]) for p in projects] == [
        (approved.json()["projectId"], "Glioma cohort")
    ]

    me = (await superadmin.get("/v1/me")).json()
    by_superadmin = await submit(client, queued_code, me["email"])
    own = await superadmin.post(
        f"/v1/admin/project-requests/{by_superadmin['id']}/approve",
        json={"encryption": "e2e", "slug": f"s-{uuid.uuid4().hex[:6]}"},
    )
    assert own.status_code == 200, own.text
    mine = (await superadmin.get(f"/v1/projects/{own.json()['projectId']}")).json()
    assert mine["membership"]["role"] == "admin"


async def test_asking_for_details_and_declining_email_the_requester(
    superadmin: httpx2.AsyncClient,
    client: httpx2.AsyncClient,
    queued_code: CodeReader,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    email = new_email()
    sent = await submit(client, queued_code, email, projectTitle="Knee <MRI>")
    url = f"/v1/admin/project-requests/{sent['id']}"
    me = (await superadmin.get("/v1/me")).json()

    empty = await superadmin.post(f"{url}/ask", json={"message": "  "})
    assert empty.status_code == 422
    asked = await superadmin.post(
        f"{url}/ask", json={"message": "Which scanners do the sites use?\n\nAnd how many sites?"}
    )
    assert asked.status_code == 200, asked.text
    assert asked.json()["status"] == "details-requested"
    assert asked.json()["handledBy"] == me["id"]
    assert asked.json()["reply"].startswith("Which scanners")
    listed = await superadmin.get(
        "/v1/admin/project-requests", params={"status": "details-requested"}
    )
    assert [r["id"] for r in listed.json()] == [sent["id"]]

    declined = await superadmin.post(f"{url}/decline", json={"message": "Out of scope."})
    assert declined.status_code == 200, declined.text
    assert (declined.json()["status"], declined.json()["reply"]) == ("declined", "Out of scope.")
    history = declined.json()["history"]
    assert [(step["kind"], step["message"]) for step in history] == [
        ("ask", "Which scanners do the sites use?\n\nAnd how many sites?"),
        ("decline", "Out of scope."),
    ]
    assert {step["authorEmail"] for step in history} == {me["email"]}
    fetched = (await superadmin.get(url)).json()
    assert fetched["history"] == history
    assert declined.json()["projectId"] is None
    closed = await superadmin.post(f"{url}/ask", json={"message": "One more thing"})
    assert (closed.status_code, problem_type(closed)) == (409, "request-closed")

    events = await instance_actions(superadmin)
    assert events[-2:] == [
        ("project-request.ask", sent["id"]),
        ("project-request.decline", sent["id"]),
    ]

    # A decision without a message is emailed too.
    silent = await submit(client, queued_code, email)
    quiet = await superadmin.post(f"/v1/admin/project-requests/{silent['id']}/decline", json={})
    assert quiet.status_code == 200 and quiet.json()["reply"] is None

    await mail_to(email)
    await run_mail_jobs(sessionmaker, project_requests.send_request_email.name)
    messages = sorted(await mail_to(email), key=lambda m: m["Subject"])
    assert [m["Subject"] for m in messages] == [
        "More details needed: Knee <MRI>",
        "Project request declined: Glioma follow-up",
        "Project request declined: Knee <MRI>",
    ]
    ask, quiet_decline, decline = messages
    assert "Which scanners do the sites use?\r\n\r\nAnd how many sites?" in ask["Text"]
    assert "Knee &lt;MRI&gt;" in ask["HTML"]
    assert "Out of scope." in decline["Text"]
    assert "We cannot offer it." in quiet_decline["Text"]
    # A question names where answers go; a decision asks for no answer.
    reply_to = get_settings().project_requests_reply_to
    assert reply_to and [a["Address"] for a in ask["ReplyTo"]] == [reply_to]
    assert "Reply to this email to answer." in ask["Text"]
    for declined_mail in (decline, quiet_decline):
        assert declined_mail["ReplyTo"] == []
        assert "Reply to this email" not in declined_mail["Text"]


async def test_asking_needs_a_reply_address(
    app: FastAPI,
    superadmin: httpx2.AsyncClient,
    client: httpx2.AsyncClient,
    queued_code: CodeReader,
    settings: Settings,
) -> None:
    sent = await submit(client, queued_code)
    url = f"/v1/admin/project-requests/{sent['id']}"
    app.dependency_overrides[get_app_settings] = lambda: settings.model_copy(
        update={"project_requests_reply_to": None}
    )
    try:
        me = await superadmin.get("/v1/admin/me")
        assert me.json()["requestReplyTo"] is None
        refused = await superadmin.post(f"{url}/ask", json={"message": "Which scanners?"})
        assert (refused.status_code, problem_type(refused)) == (409, "no-reply-address")
    finally:
        app.dependency_overrides.pop(get_app_settings)
    unchanged = await superadmin.get(url)
    assert (unchanged.json()["status"], unchanged.json()["reply"]) == ("pending", None)
    me = await superadmin.get("/v1/admin/me")
    assert me.json()["requestReplyTo"] == settings.project_requests_reply_to
    assert me.json()["openRequests"] >= 1


async def test_the_requester_gets_a_copy_of_the_request(
    client: httpx2.AsyncClient,
    queued_code: CodeReader,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    email = new_email()
    await submit(client, queued_code, email, projectTitle="Knee <MRI>", locale="it")
    await mail_to(email)
    await run_mail_jobs(sessionmaker, project_requests.send_request_receipt.name)
    [receipt] = await mail_to(email)
    assert receipt["Subject"] == "Richiesta ricevuta: Knee <MRI>"
    assert "Numero di annotatori: 6" in receipt["Text"]
    assert "Modalità di imaging: MRI, CT" in receipt["Text"]
    assert "Knee &lt;MRI&gt;" in receipt["HTML"]


# --- Users ------------------------------------------------------------------------------------


async def test_users_are_searched_by_email(
    superadmin: httpx2.AsyncClient,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    tag = uuid.uuid4().hex[:8]
    _, first = await sign_in(f"ana.{tag}@example.org")
    _, second = await sign_in(f"bo_{tag}@example.org")
    await sign_in(f"bob{tag}@example.org")

    found = (await superadmin.get("/v1/admin/users", params={"email": f"  {tag.upper()}"})).json()
    assert len(found) == 3
    # `_` and `%` match themselves.
    underscore = (await superadmin.get("/v1/admin/users", params={"email": f"_{tag}"})).json()
    assert [u["id"] for u in underscore] == [second["user"]["id"]]
    assert (await superadmin.get("/v1/admin/users", params={"email": "%"})).json() == []
    # The same field finds a name.
    async with sessionmaker() as db:
        await db.execute(
            update(User)
            .where(User.id == uuid.UUID(first["user"]["id"]))
            .values(given_name="Ana", family_name=f"Quintero{tag}")
        )
        await db.commit()
    by_name = (await superadmin.get("/v1/admin/users", params={"email": f"quintero{tag}"})).json()
    assert [u["id"] for u in by_name] == [first["user"]["id"]]

    row = next(u for u in found if u["id"] == first["user"]["id"])
    assert row | {"createdAt": None, "lastSignInAt": None} == {
        "id": first["user"]["id"],
        "email": f"ana.{tag}@example.org",
        "status": "active",
        "isSuperadmin": False,
        "tier": "standard",
        "createdAt": None,
        "lastSignInAt": None,
        "hasKeys": False,
        "keyGeneration": 0,
        "keysUpdatedAt": None,
        "passkeyCount": 0,
        "projectCount": 0,
        "mayCreateProjects": False,
        "projectLimit": 3,
        "projectsCreated": 0,
        "secondStep": False,
        "secondStepDue": None,
        "secondStepUnproven": None,
        "profile": None,
        "termsVersion": None,
        "termsAcceptedAt": None,
    }
    assert row["lastSignInAt"] is not None
    paged = (
        await superadmin.get(
            "/v1/admin/users", params={"email": tag, "after": found[0]["id"], "limit": 1}
        )
    ).json()
    assert [u["id"] for u in paged] == [found[1]["id"]]


async def test_suspension_stops_sessions_and_reinstating_needs_a_new_sign_in(
    superadmin: httpx2.AsyncClient,
    sign_in: SignIn,
    client: httpx2.AsyncClient,
    queued_code: CodeReader,
) -> None:
    http, signed_in = await sign_in()
    user_id = signed_in["user"]["id"]
    email = signed_in["user"]["email"]
    url = f"/v1/admin/users/{user_id}"

    detail = (await superadmin.get(url)).json()
    [session] = detail["sessions"]
    assert session["active"] and session["method"] == "otp" and session["revokedAt"] is None

    suspended = await superadmin.post(f"{url}/status", json={"status": "suspended"})
    assert suspended.status_code == 200, suspended.text
    assert suspended.json()["status"] == "suspended"
    [ended] = suspended.json()["sessions"]
    assert not ended["active"] and ended["revokedAt"] is not None
    assert (await http.get("/v1/me")).status_code == 401
    found = await superadmin.get("/v1/admin/users", params={"status": "suspended"})
    assert [u["id"] for u in found.json()] == [user_id]

    await client.post("/v1/auth/otp", json={"email": email, "purpose": "sign-in"})
    refused = await client.post(
        "/v1/auth/otp/verify",
        json={"email": email, "purpose": "sign-in", "code": await queued_code(email)},
    )
    assert (refused.status_code, problem_type(refused)) == (403, "account-suspended")

    # Suspending twice changes nothing and audits nothing.
    assert (await superadmin.post(f"{url}/status", json={"status": "suspended"})).is_success
    reinstated = await superadmin.post(f"{url}/status", json={"status": "active"})
    assert reinstated.json()["status"] == "active"
    assert (await http.get("/v1/me")).status_code == 401  # the old session stays closed
    again, _ = await sign_in(email)
    assert (await again.get("/v1/me")).status_code == 200
    history = (await superadmin.get(url)).json()["sessions"]
    assert [s["active"] for s in history] == [True, False]

    events = await instance_actions(superadmin)
    mine = [action for action, object_id in events if object_id == user_id]
    assert mine == ["user.suspend", "user.reinstate"]

    me = (await superadmin.get("/v1/me")).json()
    own = await superadmin.post(f"/v1/admin/users/{me['id']}/status", json={"status": "suspended"})
    assert (own.status_code, problem_type(own)) == (409, "own-account")
    bad = await superadmin.post(f"{url}/status", json={"status": "deleted"})
    assert bad.status_code == 422
    missing = await superadmin.post(
        f"/v1/admin/users/{uuid.uuid7()}/status", json={"status": "suspended"}
    )
    assert (missing.status_code, problem_type(missing)) == (404, "not-found")


async def confirm(http: httpx2.AsyncClient, authenticator: SoftAuthenticator) -> dict[str, Any]:
    """A step-up assertion by `authenticator` for the account of `http`."""
    started = await http.post("/v1/me/passkeys/confirm/options")
    assert started.status_code == 200, started.text
    body = started.json()
    return {
        "assertion": {
            "challengeId": body["challengeId"],
            "credential": authenticator.authenticate(body["options"]),
        }
    }


async def test_a_superadmin_makes_another_one_and_stops_it(
    superadmin: httpx2.AsyncClient,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    http, signed_in = await sign_in()
    user_id = signed_in["user"]["id"]
    url = f"/v1/admin/users/{user_id}"
    assert (await http.get("/v1/admin/users")).status_code == 403

    # Granting needs the account's email typed and a fresh confirmation by the caller's passkey.
    email = signed_in["user"]["email"]
    authenticator = SoftAuthenticator(WEB_ORIGIN)
    assert (await register(superadmin, authenticator)).status_code == 201
    unconfirmed = await superadmin.post(
        f"{url}/superadmin", json={"superadmin": True, "confirmEmail": email}
    )
    assert (unconfirmed.status_code, problem_type(unconfirmed)) == (403, "confirmation-required")
    mistyped = await superadmin.post(
        f"{url}/superadmin",
        json={
            "superadmin": True,
            "confirmEmail": "other@example.org",
            **await confirm(superadmin, authenticator),
        },
    )
    assert (mistyped.status_code, problem_type(mistyped)) == (422, "email-mismatch")
    # Another account's passkey does not confirm for the caller.
    stranger = SoftAuthenticator(WEB_ORIGIN)
    assert (await register(http, stranger)).status_code == 201
    started = (await superadmin.post("/v1/me/passkeys/confirm/options")).json()
    foreign = {
        "challengeId": started["challengeId"],
        "credential": stranger.authenticate(started["options"]),
    }
    borrowed = await superadmin.post(
        f"{url}/superadmin",
        json={"superadmin": True, "confirmEmail": email, "assertion": foreign},
    )
    assert (borrowed.status_code, problem_type(borrowed)) == (400, "passkey-invalid")
    assertion = await confirm(superadmin, authenticator)
    granted = await superadmin.post(
        f"{url}/superadmin",
        json={"superadmin": True, "confirmEmail": f" {email.upper()} ", **assertion},
    )
    assert granted.status_code == 200, granted.text
    # An assertion confirms one action.
    replayed = await superadmin.post(
        f"/v1/admin/users/{user_id}/superadmin",
        json={"superadmin": True, "confirmEmail": email, **assertion},
    )
    assert replayed.status_code == 200  # already a superadmin: nothing to confirm
    assert granted.json()["isSuperadmin"] is True
    # Every superadmin, the new one included, is told.
    acting = (await superadmin.get("/v1/me")).json()["email"]
    await run_mail_jobs(
        sessionmaker, alerts.alert_superadmins.name, alerts.send_superadmin_alert.name
    )
    for recipient in (acting, email):
        told = await mail_to(recipient)
        assert [m["Subject"] for m in told] == [f"New superadmin: {email}"]
        assert f"{acting} made {email} a superadmin" in told[0]["Text"]
    # Superadmin at once, in the email-code session it already has.
    assert (await http.get("/v1/admin/users")).status_code == 200
    assert (await http.get("/v1/me")).json()["isSuperadmin"] is True

    # Granting twice changes nothing and audits nothing.
    assert (await superadmin.post(f"{url}/superadmin", json={"superadmin": True})).is_success
    revoked = await superadmin.post(f"{url}/superadmin", json={"superadmin": False})
    assert revoked.json()["isSuperadmin"] is False
    refused = await http.get("/v1/admin/users")
    assert (refused.status_code, problem_type(refused)) == (403, "forbidden")
    events = await instance_actions(superadmin)
    mine = [action for action, object_id in events if object_id == user_id]
    assert mine == ["user.superadmin-grant", "user.superadmin-revoke"]

    me = (await superadmin.get("/v1/me")).json()
    own = await superadmin.post(
        f"/v1/admin/users/{me['id']}/superadmin", json={"superadmin": False}
    )
    assert (own.status_code, problem_type(own)) == (409, "own-account")
    missing = await superadmin.post(
        f"/v1/admin/users/{uuid.uuid7()}/superadmin", json={"superadmin": True}
    )
    assert (missing.status_code, problem_type(missing)) == (404, "not-found")

    # Never a demo account, nor a suspended one.
    async with sessionmaker() as db:
        await db.execute(update(User).where(User.id == uuid.UUID(user_id)).values(tier="demo"))
        await db.commit()
    demo = await superadmin.post(f"{url}/superadmin", json={"superadmin": True})
    assert (demo.status_code, problem_type(demo)) == (409, "demo-account")
    async with sessionmaker() as db:
        await db.execute(update(User).where(User.id == uuid.UUID(user_id)).values(tier="standard"))
        await db.commit()
    await superadmin.post(f"{url}/status", json={"status": "suspended"})
    suspended = await superadmin.post(f"{url}/superadmin", json={"superadmin": True})
    assert (suspended.status_code, problem_type(suspended)) == (409, "suspended")


async def test_an_identity_reset_ends_sessions_and_waits_for_a_key(
    superadmin: httpx2.AsyncClient,
    new_project: NewProject,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    setup = await new_project()
    admin = setup.admin
    # A slot for the identity the fixture set.
    async with sessionmaker() as db:
        db.add(
            KeySlot(
                user_id=setup.admin_id,
                id=uuid.uuid7(),
                kind=SlotKind.DEVICE,
                wrapped=b"wrapped",
            )
        )
        await db.commit()

    url = f"/v1/admin/users/{setup.admin_id}"
    before = (await superadmin.get(url)).json()
    assert before["hasKeys"] and before["projectCount"] == 1
    assert before["memberships"] == [
        {
            "projectId": str(setup.id),
            "slug": setup.body["slug"],
            "title": "Glioma follow-up",
            "projectStatus": "shell",
            "open": False,
            "role": "admin",
            "state": "active",
        }
    ]

    # The project's only admin: nobody could confirm the new keys.
    refused = await superadmin.post(f"{url}/reset-identity")
    assert (refused.status_code, problem_type(refused)) == (409, "last-admin")
    async with sessionmaker() as db:
        other = User(email=f"co-admin-{uuid.uuid4().hex[:8]}@example.org")
        db.add(other)
        await db.flush()
        db.add(
            Membership(
                project_id=setup.id,
                user_id=other.id,
                role="admin",
                state=MembershipState.ACTIVE,
            )
        )
        await db.commit()

    reset = await superadmin.post(f"{url}/reset-identity")
    assert reset.status_code == 200, reset.text
    after = reset.json()
    assert not after["hasKeys"] and after["keyGeneration"] == 1
    assert [m["state"] for m in after["memberships"]] == ["awaiting_key"]

    # The old session ended. Signed in again, the keys are gone and the project waits for a key.
    assert (await admin.get("/v1/me")).status_code == 401
    admin, _ = await sign_in(before["email"])
    me = (await admin.get("/v1/me")).json()
    assert (me["hasKeys"], me["keyGeneration"]) == (False, 1)
    gone = await admin.get("/v1/me/keys")
    assert (gone.status_code, problem_type(gone)) == (404, "keys-not-set")
    assert (await admin.get(setup.url)).status_code == 404
    invitations = (await admin.get("/v1/me/invitations")).json()
    assert [i["projectId"] for i in invitations] == [str(setup.id)]
    async with sessionmaker() as db:
        slots = await db.scalar(
            text("SELECT count(*) FROM key_slots WHERE user_id = :id"), {"id": setup.admin_id}
        )
        assert slots == 0
    assert before["keyGeneration"] == 1

    # A new identity is accepted and counted.
    second_keys = keys()
    renewed = await admin.put("/v1/me/keys", json=second_keys)
    assert renewed.status_code == 200, renewed.text
    assert renewed.json()["keyGeneration"] == 2
    assert (await admin.get("/v1/me/keys")).json()["x25519"] == second_keys["x25519"]
    assert (await admin.get(f"/v1/users/{setup.admin_id}/public-keys")).json()[
        "x25519"
    ] == second_keys["x25519"]

    # Audited in the instance chain and in the project's.
    events = await instance_actions(superadmin)
    assert events[-1] == ("user.identity-reset", str(setup.admin_id))
    chain = await superadmin.get(f"/v1/admin/projects/{setup.id}/audit", params={"limit": 1000})
    assert chain.json()[-1]["action"] == "user.identity-reset"
    assert chain.json()[-1]["actorId"] == (await superadmin.get("/v1/me")).json()["id"]

    missing = await superadmin.post(f"/v1/admin/users/{uuid.uuid7()}/reset-identity")
    assert (missing.status_code, problem_type(missing)) == (404, "not-found")


async def test_an_account_never_used_is_deleted_and_others_are_refused(
    superadmin: httpx2.AsyncClient,
    new_project: NewProject,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    setup = await new_project()

    async def account(state: MembershipState | None = None, **fields: object) -> str:
        user = await create_user(sessionmaker, f"unused-{uuid.uuid4().hex[:8]}@example.org")
        async with sessionmaker() as db:
            if fields:
                await db.execute(update(User).where(User.id == user.id).values(**fields))
            if state is not None:
                db.add(
                    Membership(project_id=setup.id, user_id=user.id, role="annotator", state=state)
                )
            await db.commit()
        return str(user.id)

    async def delete(user_id: str) -> httpx2.Response:
        return await superadmin.delete(f"/v1/admin/users/{user_id}")

    # Invited by mistake, the invitation revoked, then suspended: deleted with the membership.
    mistaken = await account(MembershipState.REMOVED, status="suspended")
    deleted = await delete(mistaken)
    assert deleted.status_code == 204, deleted.text
    gone = await superadmin.get(f"/v1/admin/users/{mistaken}")
    assert (gone.status_code, problem_type(gone)) == (404, "not-found")
    async with sessionmaker() as db:
        left = await db.scalar(
            text("SELECT count(*) FROM memberships WHERE user_id = :id"), {"id": mistaken}
        )
        assert left == 0
        assert (await audit.verify_chain(db)).valid
    assert (await instance_actions(superadmin))[-1] == ("user.delete", mistaken)
    again = await delete(mistaken)
    assert (again.status_code, problem_type(again)) == (404, "not-found")

    # Refused: still invited, signed in, keys set once, a superadmin, the caller.
    invited = await account(MembershipState.INVITED)
    refused = await delete(invited)
    assert (refused.status_code, problem_type(refused)) == (409, "account-member")
    _, signed_in = await sign_in()
    used = await delete(signed_in["user"]["id"])
    assert (used.status_code, problem_type(used)) == (409, "account-used")
    reset = await account(key_generation=1)
    assert problem_type(await delete(reset)) == "account-used"
    superadmin_id = await account(is_superadmin=True)
    assert problem_type(await delete(superadmin_id)) == "superadmin"
    me = (await superadmin.get("/v1/me")).json()
    assert problem_type(await delete(me["id"])) == "own-account"

    # A row that refers to the account without a cascade keeps it.
    creator = await account()
    async with sessionmaker() as db:
        await db.execute(
            text("UPDATE projects SET creator_id = :user WHERE id = :project"),
            {"user": creator, "project": setup.id},
        )
        await db.commit()
    referenced = await delete(creator)
    assert (referenced.status_code, problem_type(referenced)) == (409, "account-referenced")
    assert (await superadmin.get(f"/v1/admin/users/{creator}")).status_code == 200
    actions = [action for action, _ in await instance_actions(superadmin)]
    assert actions.count("user.delete") == 1


# --- Public keys ------------------------------------------------------------------------------


async def test_public_keys_are_for_co_members_and_invitees(
    new_project: NewProject,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    setup = await new_project()
    stranger, _ = await sign_in()
    invitee, invited = await sign_in()
    invitee_id = uuid.UUID(invited["user"]["id"])
    await give_identity(sessionmaker, invitee_id)
    admin_keys = f"/v1/users/{setup.admin_id}/public-keys"
    invitee_keys = f"/v1/users/{invitee_id}/public-keys"

    assert (await setup.admin.get(admin_keys)).status_code == 200  # one's own
    for path in (admin_keys, invitee_keys):
        refused = await stranger.get(path)
        assert (refused.status_code, problem_type(refused)) == (404, "not-found"), path
    assert (await setup.admin.get(invitee_keys)).status_code == 404

    async with sessionmaker() as db:
        db.add(
            Membership(
                project_id=setup.id,
                user_id=invitee_id,
                role="annotator",
                state=MembershipState.AWAITING_KEY,
            )
        )
        await db.commit()
    # The admin wraps to the invitee; the invitee checks the admin's safety code.
    assert (await setup.admin.get(invitee_keys)).json()["userId"] == str(invitee_id)
    assert (await invitee.get(admin_keys)).json()["userId"] == str(setup.admin_id)
    assert (await stranger.get(admin_keys)).status_code == 404

    async with sessionmaker() as db:
        await db.execute(
            update(Membership)
            .where(Membership.user_id == invitee_id)
            .values(state=MembershipState.REMOVED)
        )
        await db.commit()
    assert (await setup.admin.get(invitee_keys)).status_code == 404
    assert (await invitee.get(admin_keys)).status_code == 404


async def test_direction_controls_are_dropped_from_requests(
    client: httpx2.AsyncClient, superadmin: httpx2.AsyncClient, queued_code: CodeReader
) -> None:
    sent = await submit(
        client,
        queued_code,
        projectTitle="Knee ‮IRM‬ study",
        requesterName="Ada ⁧Rossi⁩",
    )
    stored = (await superadmin.get(f"/v1/admin/project-requests/{sent['id']}")).json()
    assert (stored["projectTitle"], stored["requesterName"]) == ("Knee IRM study", "Ada Rossi")
    token = await verification_token(client, queued_code, new_email())
    refused = await client.post("/v1/project-requests", json=form(token, projectTitle="‮‬"))
    assert refused.status_code == 422
