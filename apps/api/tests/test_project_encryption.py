"""A project's encryption is chosen when it is created, by a superadmin or always `server` for a
person's own (spec §8, §11): the server founds a server-encrypted project, active at once; an
end-to-end encrypted one stays a shell its first admin's app keys, and never changes kind."""

import base64
import uuid
from typing import Any

import httpx2
import pytest
from conftest import NewProject, SignIn, give_identity
from signing import Identity, register
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_members import Keyring, Member, new_email, open_wrap, replay, set_keys
from test_open_projects import run_jobs
from test_projects import problem_type
from test_requests_users import mail_to

from ygg_api.admin import create_project, main, set_encryption
from ygg_api.errors import ProblemError
from ygg_api.projects import escrow
from ygg_api.projects.models import Encryption, Project
from ygg_api.projects.routes import CreateProject
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import decode_record


async def create(superadmin: httpx2.AsyncClient, email: str, encryption: str) -> dict[str, Any]:
    created = await superadmin.post(
        "/v1/admin/projects",
        json={
            "slug": f"p-{uuid.uuid4().hex[:10]}",
            "title": "Knees",
            "adminEmail": email,
            "encryption": encryption,
        },
    )
    assert created.status_code == 201, created.text
    body: dict[str, Any] = created.json()
    return body


async def test_a_server_encrypted_project_is_ready_at_once(
    superadmin: httpx2.AsyncClient, sign_in: SignIn, settings: Settings
) -> None:
    """Its log is the server's from the first record; the first admin, whose account is new, is in
    as they set up keys and has nothing to turn on."""
    email = new_email()
    project = await create(superadmin, email, "server")
    assert (project["encryption"], project["open"], project["serverAdmin"]) == (
        "server",
        True,
        True,
    )
    assert (project["status"], project["epoch"]) == ("active", 1)
    await run_jobs()
    [mail] = await mail_to(email)
    assert "It is server encrypted" in mail["Text"] and "operator can read" in mail["Text"]
    assert "second admin" not in mail["Text"] and "encryption" not in mail["Text"]

    http, body = await sign_in(email)
    admin = Member(http, uuid.UUID(body["user"]["id"]), email, Identity(), uuid.uuid7())
    register(http, admin.id, admin.identity)
    url = f"/v1/projects/{project['id']}"
    assert (await http.get(url)).status_code == 404  # No keys to share it with yet.
    await set_keys(http, admin.identity)
    assert (await http.get(url)).json()["membership"]["role"] == "admin"

    entries = (await http.get(f"{url}/log")).json()
    assert [entry["type"] for entry in entries] == [
        "genesis",
        "escrow",
        "escrow-signer",
        "epoch",
        "invitation",
        "member-key",
    ]
    assert {entry["signer"] for entry in entries} == {project["id"]}
    state = await replay(http, url)
    assert state.server_is_admin() and state.escrow == escrow.public_key(settings)
    assert state.members[str(admin.id)].role == "admin"
    wrap = (await http.get(f"{url}/wrap")).json()
    assert open_wrap(uuid.UUID(project["id"]), admin.identity, wrap, state)[1].epoch == 1
    actions = [event["action"] for event in (await http.get(f"{url}/audit")).json()]
    assert {"project.genesis", "project.open", "project.epoch", "project.active"} <= set(actions)


async def test_each_project_has_a_key_of_its_own(
    superadmin: httpx2.AsyncClient, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    http, body = await sign_in()
    await give_identity(sessionmaker, uuid.UUID(body["user"]["id"]))
    keys = set()
    for _ in range(2):
        project = await create(superadmin, body["user"]["email"], "server")
        state = await replay(http, f"/v1/projects/{project['id']}")
        keys.add(state.epochs[1].public_key)
    assert len(keys) == 2


async def test_an_end_to_end_project_is_its_admins_to_found(
    new_project: NewProject,
    superadmin: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    ring = Keyring(await new_project(genesis=False))
    project = await ring.project()
    assert (project["encryption"], project["open"], project["serverAdmin"]) == ("e2e", False, False)
    assert (project["status"], project["epoch"]) == ("shell", 0)
    assert (await ring.admin.get(f"{ring.url}/log")).json() == []
    await run_jobs()
    mails = await mail_to((await ring.admin.get("/v1/me")).json()["email"])
    [mail] = [mail for mail in mails if mail["Subject"].startswith("Set up your project")]
    assert "end-to-end encrypted" in mail["Text"] and "second admin" in mail["Text"]

    identity = ring.setup.identity
    genesis = ring.sign("genesis", x25519=identity.x25519, ed25519=identity.ed25519)
    assert (await ring.admin.post(f"{ring.url}/genesis", json=genesis)).status_code == 201
    # An app that still offers the choice cannot turn it into the other kind.
    served = (await ring.admin.get(f"{ring.url}/escrow-key")).json()
    record = ring.sign("escrow", advance=False, x25519=base64.b64decode(served["publicKey"]))
    refused = await ring.admin.post(f"{ring.url}/escrow", json=record)
    assert (refused.status_code, problem_type(refused)) == (409, "encryption-mismatch")
    await ring.resync()
    await ring.rotate()
    assert (await ring.project())["status"] == "keyed"  # Two admins, as ever.
    assert (await ring.state()).escrow is None


async def test_a_server_encrypted_shell_is_never_keyed_end_to_end(
    new_project: NewProject, settings: Settings
) -> None:
    """A project from before the choice was a superadmin's: its admin's app makes it what it is
    now marked, and no other kind."""
    ring = Keyring(await new_project())
    slug = ring.setup.body["slug"]
    await set_encryption(settings, slug, Encryption.SERVER)
    plain = await ring.admin.post(f"{ring.url}/epochs", json=ring.rotation(advance=False))
    assert (plain.status_code, problem_type(plain)) == (409, "encryption-mismatch")
    await ring.resync()
    # Marked end-to-end encrypted instead, before it has a key; never after.
    await set_encryption(settings, slug, Encryption.E2E)
    await ring.rotate()
    with pytest.raises(ProblemError) as late:
        await set_encryption(settings, slug, Encryption.SERVER)
    assert late.value.slug == "project-keyed"
    assert (await ring.project())["encryption"] == "e2e"


async def test_only_a_superadmin_chooses(
    superadmin: httpx2.AsyncClient,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    missing = await superadmin.post(
        "/v1/admin/projects", json={"slug": "a-b", "title": "T", "adminEmail": "x@example.org"}
    )
    assert (missing.status_code, problem_type(missing)) == (422, "validation")

    http, body = await sign_in()
    user_id = body["user"]["id"]
    await give_identity(sessionmaker, uuid.UUID(user_id))
    allowed = await superadmin.post(
        f"/v1/admin/users/{user_id}/project-creation", json={"allowed": True}
    )
    assert allowed.status_code == 200, allowed.text
    own = await http.post("/v1/projects", json={"title": "Mine"})
    assert (own.json()["encryption"], own.json()["status"]) == ("server", "active")
    # Theirs from the start: an own project is an ordinary one, opened with their keys.
    assert (await http.get(f"/v1/projects/{own.json()['id']}/wrap")).status_code == 200
    refused = await http.post("/v1/projects", json={"title": "Mine", "encryption": "e2e"})
    assert (refused.status_code, problem_type(refused)) == (403, "encryption-choice")
    chosen = await superadmin.post("/v1/projects", json={"title": "Ours", "encryption": "e2e"})
    assert (chosen.json()["encryption"], chosen.json()["status"]) == ("e2e", "shell")


async def test_a_server_without_a_key_founds_nothing(
    settings: Settings, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    keyless = settings.model_copy(update={"open_projects_key": None})
    body = {"slug": "no-key", "title": "T", "admin_email": "a@example.org"}
    with pytest.raises(ProblemError) as refused:
        await create_project(keyless, CreateProject(encryption=Encryption.SERVER, **body))
    assert refused.value.slug == "open-projects-off"
    await create_project(keyless, CreateProject(encryption=Encryption.E2E, **body))
    async with sessionmaker() as db:
        projects = list(await db.scalars(select(Project)))
    assert [(p.slug, p.encryption) for p in projects] == [("no-key", Encryption.E2E)]


async def test_what_the_admin_declares(
    new_project: NewProject,
    superadmin: httpx2.AsyncClient,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    """That the data is lost with its admins is true of an end-to-end encrypted project only. An
    app from before 24 December 2026 also states that the data is anonymized, in either kind: it
    is still answered as it expects."""
    anonymized = {"anonymization": True}
    e2e = Keyring(await new_project())
    refused = await e2e.admin.post(f"{e2e.url}/declarations", json=anonymized)
    assert (refused.status_code, problem_type(refused)) == (422, "declaration-required")
    http, body = await sign_in()
    await give_identity(sessionmaker, uuid.UUID(body["user"]["id"]))
    project = await create(superadmin, body["user"]["email"], "server")
    declared = await http.post(f"/v1/projects/{project['id']}/declarations", json=anonymized)
    assert declared.status_code == 204, declared.text


def test_the_command_line_offers_the_choice(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit):
        main(["create-project", "--help"])
    assert "--encryption {server,e2e}" in capsys.readouterr().out


async def test_a_founded_log_names_only_the_servers_keys(
    superadmin: httpx2.AsyncClient, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    """The first three records bind one pair of keys, so a client that reads the log can tell the
    server from anyone else."""
    http, body = await sign_in()
    user_id = uuid.UUID(body["user"]["id"])
    identity = await give_identity(sessionmaker, user_id)
    project = await create(superadmin, body["user"]["email"], "server")
    url = f"/v1/projects/{project['id']}"
    entries = [
        decode_record(base64.b64decode(entry["record"]))
        for entry in (await http.get(f"{url}/log")).json()
    ]
    genesis, named, signer = entries[:3]
    assert genesis.fields["x25519"] == named.fields["x25519"]
    assert genesis.fields["ed25519"] == signer.fields["ed25519"]
    state = await replay(http, url)
    assert set(state.members) == {project["id"], str(user_id)}
    assert state.members[str(user_id)].x25519 == identity.x25519
