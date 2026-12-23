"""Project shells, membership-scoped reads, public fields, encrypted fields and sites."""

import base64
import uuid
from typing import Any

import httpx2
from conftest import NewProject, SignIn
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ygg_api.projects.models import Membership, MembershipState, Project, ProjectStatus


def problem_type(response: httpx2.Response) -> str:
    return str(response.json()["type"]).removeprefix("urn:ygg:problem:")


def encrypted(epoch: int) -> dict[str, Any]:
    return {
        "enc": base64.b64encode(b"\x01" * 48).decode(),
        "id": str(uuid.uuid7()),
        "epoch": epoch,
    }


async def set_project(
    sessionmaker: async_sessionmaker[AsyncSession], project_id: uuid.UUID, **values: Any
) -> None:
    async with sessionmaker() as db:
        await db.execute(update(Project).where(Project.id == project_id).values(**values))
        await db.commit()


async def test_superadmin_creates_a_shell_for_its_first_admin(
    superadmin: httpx2.AsyncClient, sign_in: SignIn, new_project: NewProject
) -> None:
    setup = await new_project(genesis=False, summary="Public summary", quotas={"members": 10})
    body = setup.body
    assert body["status"] == "shell"
    assert body["summary"] == "Public summary"
    assert body["quotas"] == {"storageBytes": 100 * 2**30, "members": 10, "processors": 5}
    assert body["manifestVersion"] is None and body["epoch"] == 0
    assert body["membership"] is None  # The superadmin is not a member.

    # The superadmin cannot read it as a member; the admin can.
    assert (await superadmin.get(setup.url)).status_code == 404
    mine = (await setup.admin.get(setup.url)).json()
    assert mine["membership"]["role"] == "admin"
    assert "manifest.edit" in mine["membership"]["permissions"]
    listed = (await setup.admin.get("/v1/projects")).json()
    assert [p["id"] for p in listed] == [str(setup.id)]

    # A slug is unique; only superadmins create; a superadmin may be the first admin.
    again = await superadmin.post(
        "/v1/admin/projects",
        json={
            "slug": body["slug"],
            "title": "Other",
            "adminEmail": "x@example.org",
            "encryption": "e2e",
        },
    )
    assert again.status_code == 409 and problem_type(again) == "slug-taken"
    other, _ = await sign_in()
    refused = await other.post(
        "/v1/admin/projects",
        json={"slug": "a-b", "title": "T", "adminEmail": "x@example.org", "encryption": "e2e"},
    )
    assert refused.status_code == 403
    me = (await superadmin.get("/v1/me")).json()
    slug = f"own-{uuid.uuid4().hex[:6]}"
    itself = await superadmin.post(
        "/v1/admin/projects",
        json={"slug": slug, "title": "T", "adminEmail": me["email"], "encryption": "e2e"},
    )
    assert itself.status_code == 201, itself.text
    own = (await superadmin.get(f"/v1/projects/{itself.json()['id']}")).json()
    assert own["membership"]["role"] == "admin"
    bad_slug = await superadmin.post(
        "/v1/admin/projects",
        json={"slug": "-ab", "title": "T", "adminEmail": "x@example.org", "encryption": "e2e"},
    )
    assert bad_slug.status_code == 422


async def test_non_members_see_nothing(new_project: NewProject, sign_in: SignIn) -> None:
    setup = await new_project()
    stranger, _ = await sign_in()
    assert (await stranger.get("/v1/projects")).json() == []
    for path in ("", "/sites", "/log", "/manifests", "/audit"):
        response = await stranger.get(setup.url + path)
        assert response.status_code == 404, path
    assert (await stranger.patch(setup.url, json={"title": "x"})).status_code == 404
    assert (await stranger.get(f"/v1/projects/{uuid.uuid7()}")).status_code == 404


async def test_admin_updates_public_and_encrypted_fields(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    setup = await new_project(site=False)
    changed = await setup.admin.patch(setup.url, json={"title": "New", "summary": "S"})
    assert changed.status_code == 200
    assert (changed.json()["title"], changed.json()["summary"]) == ("New", "S")
    assert (await setup.admin.patch(setup.url, json={"title": None})).status_code == 422

    # Encrypted fields need the current epoch; there is none before the project is keyed.
    stale = await setup.admin.patch(setup.url, json={"protocol": encrypted(1)})
    assert stale.status_code == 409 and problem_type(stale) == "stale-epoch"
    await set_project(sessionmaker, setup.id, epoch=2)
    assert (await setup.admin.patch(setup.url, json={"notes": encrypted(1)})).status_code == 409
    protocol = encrypted(2)
    stored = await setup.admin.patch(setup.url, json={"protocol": protocol})
    assert stored.status_code == 200 and stored.json()["protocol"] == protocol
    cleared = await setup.admin.patch(setup.url, json={"protocol": None})
    assert cleared.json()["protocol"] is None and cleared.json()["title"] == "New"

    events = (await setup.admin.get(f"{setup.url}/audit")).json()
    assert [e["action"] for e in events] == [
        "project.create",
        "project.genesis",
        "project.update",
        "project.update",
        "project.update",
    ]


async def test_admin_declares_before_keying(
    new_project: NewProject,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    setup = await new_project(genesis=False, site=False)
    url = f"{setup.url}/declarations"
    both = {"anonymization": True, "unrecoverableData": True}
    for partial in ({"anonymization": True}, {**both, "unrecoverableData": False}, {}):
        assert (await setup.admin.post(url, json=partial)).status_code == 422
    declared = await setup.admin.post(url, json=both)
    assert declared.status_code == 204, declared.text

    events = (await setup.admin.get(f"{setup.url}/audit")).json()
    assert [(e["action"], e["actorId"]) for e in events] == [
        ("project.create", events[0]["actorId"]),
        ("project.declare", str(setup.admin_id)),
    ]
    assert events[1]["objectId"] == str(setup.id)

    viewer, signed_in = await sign_in()
    async with sessionmaker() as db:
        db.add(
            Membership(
                project_id=setup.id,
                user_id=uuid.UUID(signed_in["user"]["id"]),
                role="viewer",
                state=MembershipState.ACTIVE,
            )
        )
        await db.commit()
    assert (await viewer.post(url, json=both)).status_code == 403


async def test_viewers_read_but_do_not_edit(
    new_project: NewProject,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    setup = await new_project()
    viewer, signed_in = await sign_in()
    async with sessionmaker() as db:
        db.add(
            Membership(
                project_id=setup.id,
                user_id=uuid.UUID(signed_in["user"]["id"]),
                role="viewer",
                state=MembershipState.ACTIVE,
            )
        )
        await db.commit()
    seen = (await viewer.get(setup.url)).json()
    assert seen["membership"]["permissions"] == ["data.read", "project.read"]
    refused = await viewer.patch(setup.url, json={"title": "x"})
    assert refused.status_code == 403 and problem_type(refused) == "forbidden"
    assert (await viewer.post(f"{setup.url}/sites", json={"name": "Modena"})).status_code == 403


async def test_status_gates_routes(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    setup = await new_project()
    await set_project(sessionmaker, setup.id, status=ProjectStatus.ARCHIVED)
    assert (await setup.admin.get(setup.url)).status_code == 200
    archived = await setup.admin.patch(setup.url, json={"title": "x"})
    assert archived.status_code == 409 and problem_type(archived) == "project-status"
    await set_project(
        sessionmaker,
        setup.id,
        status=ProjectStatus.SUSPENDED,
        resume_status=ProjectStatus.ARCHIVED,
    )
    assert (await setup.admin.get(setup.url)).status_code == 409
    # Listing still shows it, with its status.
    assert (await setup.admin.get("/v1/projects")).json()[0]["status"] == "suspended"


async def test_sites(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    setup = await new_project(site=False)
    sites = f"{setup.url}/sites"
    modena = (await setup.admin.post(sites, json={"name": "Modena"})).json()
    assert modena["name"] == "Modena" and modena["contact"] is None
    duplicate = await setup.admin.post(sites, json={"name": "Modena"})
    assert duplicate.status_code == 409 and problem_type(duplicate) == "site-name-taken"
    assert (
        await setup.admin.post(sites, json={"name": "B", "contact": encrypted(1)})
    ).status_code == 409

    await set_project(sessionmaker, setup.id, epoch=1)
    contact = encrypted(1)
    bologna = await setup.admin.post(sites, json={"name": "Bologna", "contact": contact})
    assert bologna.status_code == 201 and bologna.json()["contact"] == contact
    bologna_id = bologna.json()["id"]
    renamed = await setup.admin.patch(f"{sites}/{bologna_id}", json={"name": "Bologna S.O."})
    assert renamed.json()["name"] == "Bologna S.O." and renamed.json()["contact"] == contact
    taken = await setup.admin.patch(f"{sites}/{bologna_id}", json={"name": "Modena"})
    assert taken.status_code == 409
    cleared = await setup.admin.patch(f"{sites}/{bologna_id}", json={"contact": None})
    assert cleared.json()["contact"] is None
    listed = (await setup.admin.get(sites)).json()
    assert [s["name"] for s in listed] == ["Modena", "Bologna S.O."]

    # A site a member is scoped to cannot be deleted; others can.
    async with sessionmaker() as db:
        membership = await db.scalar(select(Membership).where(Membership.project_id == setup.id))
        assert membership is not None
        membership.site_id = uuid.UUID(modena["id"])
        await db.commit()
    in_use = await setup.admin.delete(f"{sites}/{modena['id']}")
    assert in_use.status_code == 409 and problem_type(in_use) == "site-in-use"
    assert (await setup.admin.delete(f"{sites}/{bologna_id}")).status_code == 204
    assert (await setup.admin.delete(f"{sites}/{bologna_id}")).status_code == 404

    # A site of another project is not found here.
    other = await new_project(site=False)
    foreign = (await other.admin.post(f"{other.url}/sites", json={"name": "Elsewhere"})).json()
    assert (
        await setup.admin.patch(f"{sites}/{foreign['id']}", json={"name": "x"})
    ).status_code == 404
