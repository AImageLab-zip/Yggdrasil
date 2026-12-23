"""Accounts that create their own projects, and a project's brief (owner, 19 Dec 2026)."""

import uuid
from typing import Any

import httpx2
import pytest
from conftest import CodeReader, NewProject, SignIn, give_identity
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_authz import add_member
from test_projects import problem_type
from test_requests_users import submit

from ygg_api.auth.models import AccountTier, User
from ygg_api.projects.routes import slugify

GIB = 2**30


async def instance_events(superadmin: httpx2.AsyncClient) -> list[dict[str, Any]]:
    response = await superadmin.get("/v1/admin/audit", params={"limit": 1000})
    assert response.status_code == 200, response.text
    events: list[dict[str, Any]] = response.json()
    return events


async def grant(
    superadmin: httpx2.AsyncClient, user_id: str, allowed: bool = True, **body: Any
) -> httpx2.Response:
    return await superadmin.post(
        f"/v1/admin/users/{user_id}/project-creation", json={"allowed": allowed, **body}
    )


def test_slugs_follow_the_consoles_rule() -> None:
    assert slugify("Glioma follow-up") == "glioma-follow-up"
    assert slugify("  Ça va, über  Ärzte!! ") == "ca-va-uber-arzte"
    assert slugify("Studio 2026 / fase II") == "studio-2026-fase-ii"
    assert slugify("脳腫瘍") == ""
    assert len(slugify("x" * 100)) == 63


async def test_a_superadmin_grants_changes_and_revokes_the_right(
    superadmin: httpx2.AsyncClient, sign_in: SignIn
) -> None:
    http, signed_in = await sign_in()
    user_id = signed_in["user"]["id"]
    assert signed_in["user"]["projectCreation"] == {"allowed": False, "created": 0, "limit": 3}
    me = (await http.get("/v1/me")).json()
    assert me["projectCreation"] == {"allowed": False, "created": 0, "limit": 3}
    refused = await http.post("/v1/projects", json={"title": "Mine"})
    assert (refused.status_code, problem_type(refused)) == (403, "not-allowed-to-create")
    # Only superadmins change it.
    self_grant = await grant(http, user_id)
    assert self_grant.status_code == 403, self_grant.text

    granted = await grant(superadmin, user_id)
    assert granted.status_code == 200, granted.text
    detail = granted.json()
    assert (detail["mayCreateProjects"], detail["projectLimit"], detail["projectsCreated"]) == (
        True,
        3,
        0,
    )
    assert (await http.get("/v1/me")).json()["projectCreation"] == {
        "allowed": True,
        "created": 0,
        "limit": 3,
    }
    listed = await superadmin.get("/v1/admin/users", params={"email": signed_in["user"]["email"]})
    assert [u["mayCreateProjects"] for u in listed.json()] == [True]

    raised = await grant(superadmin, user_id, limit=5)
    assert raised.json()["projectLimit"] == 5
    same = await grant(superadmin, user_id, limit=5)  # nothing changes, nothing is recorded
    assert same.status_code == 200
    invalid = await grant(superadmin, user_id, limit=0)
    assert invalid.status_code == 422
    revoked = await grant(superadmin, user_id, allowed=False)
    assert revoked.json()["mayCreateProjects"] is False
    assert (await http.get("/v1/me")).json()["projectCreation"]["allowed"] is False

    events = [
        (e["action"], e["note"])
        for e in await instance_events(superadmin)
        if e["objectId"] == user_id
    ]
    assert events == [
        ("user.projects-grant", "limit 3"),
        ("user.project-limit", "3 -> 5"),
        ("user.projects-revoke", None),
    ]


async def test_demo_accounts_and_superadmins_are_refused(
    superadmin: httpx2.AsyncClient, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    demo, signed_in = await sign_in(tier=AccountTier.DEMO)
    refused = await grant(superadmin, signed_in["user"]["id"])
    assert (refused.status_code, problem_type(refused)) == (409, "demo-account")
    assert (await demo.get("/v1/me")).json()["projectCreation"]["allowed"] is False
    # Even with the column set behind the API's back, the database refuses it.
    async with sessionmaker() as db:
        with pytest.raises(Exception, match="demo_creates_none"):
            await db.execute(
                text("UPDATE users SET may_create_projects = true WHERE id = :id"),
                {"id": signed_in["user"]["id"]},
            )
    me = (await superadmin.get("/v1/me")).json()
    own = await grant(superadmin, me["id"])
    assert (own.status_code, problem_type(own)) == (409, "superadmin-account")
    assert me["projectCreation"] == {"allowed": True, "created": 0, "limit": None}


async def test_an_allowed_account_creates_its_own_projects_up_to_its_limit(
    superadmin: httpx2.AsyncClient,
    sign_in: SignIn,
    new_project: NewProject,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    http, signed_in = await sign_in()
    user_id = signed_in["user"]["id"]
    await give_identity(sessionmaker, uuid.UUID(user_id))
    assert (await grant(superadmin, user_id, limit=2)).status_code == 200

    created = await http.post(
        "/v1/projects", json={"title": "  Glioma follow-up ", "summary": "Longitudinal MRI."}
    )
    assert created.status_code == 201, created.text
    project = created.json()
    assert (project["slug"], project["title"], project["summary"], project["status"]) == (
        "glioma-follow-up",
        "Glioma follow-up",
        "Longitudinal MRI.",
        "active",
    )
    assert (project["encryption"], project["open"], project["serverAdmin"]) == ("server",) + (
        True,
    ) * 2
    assert project["membership"]["role"] == "admin"
    # The installation's default quotas, as the console's API has them.
    assert project["quotas"] == {"storageBytes": 100 * GIB, "members": 50, "processors": 5}
    assert project["brief"] is None
    listed = (await http.get("/v1/projects")).json()
    assert [p["id"] for p in listed] == [project["id"]]

    # Another project with that slug: the next free one.
    again = await http.post("/v1/projects", json={"title": "Glioma follow-up"})
    assert again.status_code == 201, again.text
    assert again.json()["slug"] == "glioma-follow-up-2"
    assert (await http.get("/v1/me")).json()["projectCreation"] == {
        "allowed": True,
        "created": 2,
        "limit": 2,
    }
    full = await http.post("/v1/projects", json={"title": "Third"})
    assert (full.status_code, problem_type(full)) == (409, "project-limit-reached")
    assert "2 projects" in full.json()["detail"]

    # A project a superadmin made for the account does not count against its limit.
    async with sessionmaker() as db:
        await db.execute(
            text("UPDATE projects SET self_created = false WHERE id = :id"), {"id": project["id"]}
        )
        await db.commit()
    third = await http.post("/v1/projects", json={"title": "脳腫瘍"})
    assert third.status_code == 201, third.text
    assert third.json()["slug"] == "project"

    for title in ("", "   ", "x" * 201, "‮⁦"):
        bad = await http.post("/v1/projects", json={"title": title})
        assert (bad.status_code, problem_type(bad)) == (422, "validation"), title

    # No invitation email: the creator is the one who asked.
    async with sessionmaker() as db:
        queued = await db.scalar(
            text(
                "SELECT count(*) FROM procrastinate_jobs "
                "WHERE task_name = 'projects.send_invitation_email'"
            )
        )
    assert queued == 0

    events = [
        (e["action"], e["actorId"], e["note"])
        for e in await instance_events(superadmin)
        if e["action"] == "project.create"
    ]
    assert events == [("project.create", user_id, "self, server")] * 3

    # Superadmins have no limit and need no grant.
    for n in range(4):
        made = await superadmin.post("/v1/projects", json={"title": f"Operator {n}"})
        assert made.status_code == 201, made.text
    assert (await superadmin.get("/v1/me")).json()["projectCreation"]["created"] == 4
    # Projects made by a superadmin for someone else keep the shell path and its email.
    other = await new_project(genesis=False)
    assert other.body["slug"].startswith("p-")
    async with sessionmaker() as db:
        account = await db.get(User, uuid.UUID(user_id))
        assert account is not None and account.project_limit == 2


async def test_an_account_without_the_right_or_revoked_cannot_create(
    superadmin: httpx2.AsyncClient, sign_in: SignIn
) -> None:
    http, signed_in = await sign_in()
    user_id = signed_in["user"]["id"]
    await grant(superadmin, user_id)
    assert (await http.post("/v1/projects", json={"title": "One"})).status_code == 201
    await grant(superadmin, user_id, allowed=False)
    refused = await http.post("/v1/projects", json={"title": "Two"})
    assert (refused.status_code, problem_type(refused)) == (403, "not-allowed-to-create")
    me = (await http.get("/v1/me")).json()["projectCreation"]
    assert me == {"allowed": False, "created": 1, "limit": 3}
    console = await superadmin.get(f"/v1/admin/users/{user_id}")
    assert console.json()["projectsCreated"] == 1


async def test_approval_copies_the_request_into_the_brief_for_its_admins(
    superadmin: httpx2.AsyncClient,
    client: httpx2.AsyncClient,
    sign_in: SignIn,
    queued_code: CodeReader,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    email = f"requester-{uuid.uuid4().hex[:8]}@example.org"
    sent = await submit(client, queued_code, email, summary="Gliomas.\nTwo readers each.")
    approved = await superadmin.post(
        f"/v1/admin/project-requests/{sent['id']}/approve",
        json={"encryption": "e2e", "slug": f"g-{uuid.uuid4().hex[:6]}"},
    )
    assert approved.status_code == 200, approved.text
    project_id = approved.json()["projectId"]

    admin, _ = await sign_in(email)
    seen = (await admin.get(f"/v1/projects/{project_id}")).json()
    assert seen["brief"] == (
        "Project title: Glioma follow-up\n"
        "Summary: Gliomas.\nTwo readers each.\n"
        "Imaging modalities: MRI, CT\n"
        "Estimated data volume: 300 patients, about 200 GB\n"
        "Number of annotators: 6\n"
        "Ethics approval: approved\n"
        "Expected duration: 2 years"
    )
    for private in ("Ada Rossi", "University of Modena", email):
        assert private not in seen["brief"]
    assert [p["brief"] for p in (await admin.get("/v1/projects")).json()] == [seen["brief"]]

    # Other members, and superadmins who are not members, do not get it.
    member = await add_member(sessionmaker, uuid.UUID(project_id), "annotator")
    annotator, _ = await sign_in(member.email)
    as_annotator = await annotator.get(f"/v1/projects/{project_id}")
    assert as_annotator.status_code == 200, as_annotator.text
    assert as_annotator.json()["brief"] is None
    console = (await superadmin.get(f"/v1/admin/projects/{project_id}")).json()
    assert "brief" not in console

    # The form's language is the brief's.
    italian = await submit(client, queued_code, locale="it", modalities=[], ethics="not-required")
    approved = await superadmin.post(
        f"/v1/admin/project-requests/{italian['id']}/approve",
        json={"encryption": "e2e", "slug": f"i-{uuid.uuid4().hex[:6]}"},
    )
    async with sessionmaker() as db:
        brief = await db.scalar(
            text("SELECT brief FROM projects WHERE id = :id"),
            {"id": approved.json()["projectId"]},
        )
    assert brief is not None
    assert "Titolo del progetto: Glioma follow-up" in brief
    assert "Modalità di imaging: nessuna" in brief
    assert "Approvazione etica: non necessaria" in brief


async def test_the_console_may_write_a_brief(
    superadmin: httpx2.AsyncClient, sign_in: SignIn
) -> None:
    admin, signed_in = await sign_in()
    created = await superadmin.post(
        "/v1/admin/projects",
        json={
            "slug": "with-brief",
            "title": "With a brief",
            "adminEmail": signed_in["user"]["email"],
            "encryption": "e2e",
            "brief": "  CT of the chest, two readers.  ",
        },
    )
    assert created.status_code == 201, created.text
    seen = (await admin.get(f"/v1/projects/{created.json()['id']}")).json()
    assert seen["brief"] == "CT of the chest, two readers."
    blank = await superadmin.post(
        "/v1/admin/projects",
        json={
            "slug": "no-brief",
            "title": "No brief",
            "adminEmail": signed_in["user"]["email"],
            "encryption": "e2e",
            "brief": "   ",
        },
    )
    seen = (await admin.get(f"/v1/projects/{blank.json()['id']}")).json()
    assert seen["brief"] is None
    rows = await admin.get("/v1/projects")
    assert sorted(p["slug"] for p in rows.json()) == ["no-brief", "with-brief"]
