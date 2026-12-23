"""Open projects, not end-to-end encrypted (spec §8, specs/ygg1 1.10): the `escrow` record, the
escrow wrap of every epoch, and wraps the server makes from it; since 1.11 the server admits
their invitees itself, and a member's removal needs no rotation. End-to-end encrypted projects
keep every guarantee: no escrow signer, no server admission, a rotation on every removal."""

import base64
import uuid
from typing import Any

import pytest
from conftest import NewProject, SignIn
from nacl.public import PrivateKey
from signing import Identity, b64, register
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_members import Keyring, Member, audit_actions, new_email, open_wrap, replay, set_keys
from test_projects import problem_type
from test_requests_users import mail_to

from ygg_api import jobs
from ygg_api.admin import set_encryption
from ygg_api.projects import escrow as server_escrow
from ygg_api.projects import log as server_log
from ygg_api.projects import server
from ygg_api.projects.models import Encryption, KeyEpoch, KeyWrap, Project
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import open_key, public_key_of, seal_key


async def escrow_key(ring: Keyring) -> bytes:
    response = await ring.admin.get(f"{ring.url}/escrow-key")
    assert response.status_code == 200, response.text
    return base64.b64decode(response.json()["publicKey"])


async def make_open(ring: Keyring) -> bytes:
    """Open, by its admin's hand: as a project created before superadmins chose the encryption, or
    one an operator marked server-encrypted since."""
    await set_encryption(ring.setup.settings, ring.setup.body["slug"], Encryption.SERVER)
    key = await escrow_key(ring)
    record = ring.sign("escrow", x25519=key)
    response = await ring.admin.post(f"{ring.url}/escrow", json=record)
    assert response.status_code == 204, response.text
    return key


async def escrowed(ring: Keyring, key: bytes, *, advance: bool = True) -> dict[str, Any]:
    """The next rotation with the new epoch key sealed to the escrow key, bound to the root."""
    body = ring.rotation(advance=advance)
    epoch = ring.epoch if advance else ring.epoch + 1
    assert ring.setup.log.root is not None
    private = ring.epochs[epoch] if advance else PrivateKey.generate()
    body["escrow"] = b64(
        seal_key(
            key,
            bytes(private),
            purpose="bound-epoch-key",
            subject_id=str(ring.setup.id),
            epoch=epoch,
            root=ring.setup.log.root,
        )
    )
    return body


async def invited(ring: Keyring, sign_in: SignIn, role: str = "annotator") -> Member:
    email = new_email()
    response, invitation_id = await ring.invite(email, role)
    assert response.status_code == 201, response.text
    http, body = await sign_in(email)
    identity = Identity()
    await set_keys(http, identity)
    member = Member(http, uuid.UUID(body["user"]["id"]), email, identity, invitation_id)
    register(http, member.id, identity)
    return member


async def test_an_open_project_escrows_every_epoch(
    new_project: NewProject,
    settings: Settings,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    ring = Keyring(await new_project())
    assert (await ring.project())["open"] is False
    key = await make_open(ring)
    assert settings.open_projects_key is not None
    server = bytes.fromhex(settings.open_projects_key.get_secret_value())
    assert key == public_key_of(server)
    assert (await ring.project())["open"] is True
    assert (await ring.state()).escrow == key
    assert "project.open" in await audit_actions(ring.admin, ring.url)

    # Every epoch carries its key sealed to the escrow key, which the server checks.
    plain = ring.rotation(advance=False)
    response = await ring.admin.post(f"{ring.url}/epochs", json=plain)
    assert response.status_code == 422 and problem_type(response) == "escrow-required"
    await ring.resync()
    wrong = await escrowed(ring, key, advance=False)
    response = await ring.admin.post(f"{ring.url}/epochs", json=wrong)
    assert response.status_code == 422 and problem_type(response) == "escrow-rejected"
    await ring.resync()
    response = await ring.admin.post(f"{ring.url}/epochs", json=await escrowed(ring, key))
    assert response.status_code == 201, response.text

    async with sessionmaker() as db:
        stored = await db.scalar(
            select(KeyEpoch.escrow).where(KeyEpoch.project_id == ring.setup.id)
        )
    assert stored is not None
    opened = open_key(
        server,
        stored,
        purpose="bound-epoch-key",
        subject_id=str(ring.setup.id),
        epoch=1,
        root=ring.setup.log.root,
    )
    assert opened == bytes(ring.epochs[1])

    # Once open, for good: a second escrow record is refused.
    again = ring.sign("escrow", advance=False, x25519=key)
    response = await ring.admin.post(f"{ring.url}/escrow", json=again)
    assert response.status_code == 409 and problem_type(response) == "project-keyed"


async def test_an_end_to_end_project_stays_so(new_project: NewProject) -> None:
    ring = Keyring(await new_project())
    key = await escrow_key(ring)
    # Another key than the server's is refused.
    other = ring.sign("escrow", advance=False, x25519=bytes(PrivateKey.generate().public_key))
    response = await ring.admin.post(f"{ring.url}/escrow", json=other)
    assert response.status_code == 422 and problem_type(response) == "escrow-rejected"
    # An escrow wrap without the record is refused, and the project keys as before.
    response = await ring.admin.post(
        f"{ring.url}/epochs", json=await escrowed(ring, key, advance=False)
    )
    assert response.status_code == 422 and problem_type(response) == "escrow-rejected"
    await ring.resync()
    await ring.rotate()
    # A keyed project can no longer become open.
    late = ring.sign("escrow", advance=False, x25519=key)
    response = await ring.admin.post(f"{ring.url}/escrow", json=late)
    assert response.status_code == 409 and problem_type(response) == "project-keyed"
    assert (await ring.project())["open"] is False
    assert (await ring.state()).escrow is None


async def test_one_admin_activates_an_open_project(new_project: NewProject) -> None:
    """The escrow copy keeps an open project's key, so its one admin's key activates it; an
    end-to-end encrypted project waits for a second admin (spec §8)."""
    ring = Keyring(await new_project())
    key = await make_open(ring)
    response = await ring.admin.post(f"{ring.url}/epochs", json=await escrowed(ring, key))
    assert response.status_code == 201, response.text
    assert (await ring.project())["status"] == "active"

    sealed = Keyring(await new_project())
    await sealed.rotate()
    assert (await sealed.project())["status"] == "keyed"


async def test_the_server_wraps_the_key_to_members_of_an_open_project(
    new_project: NewProject, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    ring = Keyring(await new_project())
    key = await make_open(ring)
    response = await ring.admin.post(f"{ring.url}/epochs", json=await escrowed(ring, key))
    assert response.status_code == 201, response.text

    # Admitted without a wrap: the server makes it from the escrow.
    member = await invited(ring, sign_in)
    record = ring.sign(
        "member-key",
        userId=str(member.id),
        invitationId=str(member.invitation_id),
        x25519=member.identity.x25519,
        ed25519=member.identity.ed25519,
    )
    response = await ring.admin.post(f"{ring.url}/members/{member.id}/key", json={"record": record})
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "active"
    ring.recipients[member.id] = member.identity.x25519
    wrap = (await member.http.get(f"{ring.url}/wrap")).json()
    keys = open_wrap(ring.setup.id, member.identity, wrap, await replay(member.http, ring.url))
    assert keys[1].private_key == bytes(ring.epochs[1])

    # A member without a wrap of the current epoch gets one when asking for it.
    async with sessionmaker() as db:
        await db.execute(delete(KeyWrap).where(KeyWrap.recipient_id == member.id))
        await db.commit()
    wrap = (await member.http.get(f"{ring.url}/wrap")).json()
    assert wrap["epoch"] == 1
    keys = open_wrap(ring.setup.id, member.identity, wrap, await replay(member.http, ring.url))
    assert keys[1].private_key == bytes(ring.epochs[1])

    # An admin's rotation still wraps the new key to every member: the server's escrow is in
    # addition to the admins' wraps, never instead of them.
    partial = await escrowed(ring, key, advance=False)
    partial["wraps"] = [w for w in partial["wraps"] if w["recipientId"] != str(member.id)]
    response = await ring.admin.post(f"{ring.url}/epochs", json=partial)
    assert response.status_code == 422 and problem_type(response) == "wrap-recipients"

    # A removal may still rotate, with the new key escrowed too.
    removal = ring.sign("removal", subjectId=str(member.id))
    del ring.recipients[member.id]
    rotation = await escrowed(ring, key)
    response = await ring.admin.post(
        f"{ring.url}/removals", json={"record": removal, "rotation": rotation}
    )
    assert response.status_code == 200, response.text


async def test_an_end_to_end_project_needs_the_admins_wrap(
    new_project: NewProject, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    ring = Keyring(await new_project())
    await ring.rotate()
    member = await invited(ring, sign_in)
    record = ring.sign(
        "member-key",
        advance=False,
        userId=str(member.id),
        invitationId=str(member.invitation_id),
        x25519=member.identity.x25519,
        ed25519=member.identity.ed25519,
    )
    response = await ring.admin.post(f"{ring.url}/members/{member.id}/key", json={"record": record})
    assert response.status_code == 422 and problem_type(response) == "wrap-required"
    admitted = await ring.admit(member)
    assert admitted.status_code == 200, admitted.text
    # Without its wrap, the server makes none.
    async with sessionmaker() as db:
        await db.execute(delete(KeyWrap).where(KeyWrap.recipient_id == member.id))
        await db.commit()
    response = await member.http.get(f"{ring.url}/wrap")
    assert response.status_code == 404 and problem_type(response) == "no-wrap"


async def run_jobs() -> None:
    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)


async def state_of(ring: Keyring, user_id: uuid.UUID) -> str:
    members = (await ring.admin.get(f"{ring.url}/members")).json()
    return str(next(m["state"] for m in members if m["userId"] == str(user_id)))


async def name_signer(ring: Keyring) -> bytes:
    response = await ring.admin.get(f"{ring.url}/escrow-key")
    signer = base64.b64decode(response.json()["signer"])
    record = ring.sign("escrow-signer", ed25519=signer)
    response = await ring.admin.post(f"{ring.url}/escrow-signer", json=record)
    assert response.status_code == 204, response.text
    return signer


async def test_the_server_admits_invitees_of_an_open_project(
    new_project: NewProject, sign_in: SignIn, settings: Settings
) -> None:
    ring = Keyring(await new_project())
    key = await make_open(ring)
    response = await ring.admin.post(f"{ring.url}/epochs", json=await escrowed(ring, key))
    assert response.status_code == 201, response.text

    # Before the log names the server's signing key, invitees wait for an admin as before.
    early = await invited(ring, sign_in)
    await run_jobs()
    assert await state_of(ring, early.id) == "awaiting_key"

    # Only this server's key may be named, and once.
    other = ring.sign("escrow-signer", advance=False, ed25519=bytes(32))
    response = await ring.admin.post(f"{ring.url}/escrow-signer", json=other)
    assert response.status_code == 422 and problem_type(response) == "escrow-rejected"
    signer = await name_signer(ring)
    assert signer == server_escrow.signer_public_key(settings)
    assert "project.escrow-signer" in await audit_actions(ring.admin, ring.url)

    # Naming it admitted the waiting invitee: a server-signed record, a wrap from the escrow.
    assert await state_of(ring, early.id) == "active"
    entries = (await ring.admin.get(f"{ring.url}/log")).json()
    admission = entries[-1]
    assert admission["type"] == "escrow-admission"
    assert admission["signer"] == str(ring.setup.id)
    state = await replay(early.http, ring.url)
    assert state.escrow_signer == signer
    assert state.members[str(early.id)].x25519 == early.identity.x25519
    wrap = (await early.http.get(f"{ring.url}/wrap")).json()
    assert open_wrap(ring.setup.id, early.identity, wrap, state)[1].private_key == bytes(
        ring.epochs[1]
    )
    await ring.resync()
    ring.recipients[early.id] = early.identity.x25519
    assert "member.key" in await audit_actions(ring.admin, ring.url)

    # An invitee who sets up keys later is admitted as the keys are stored, one who has keys
    # as they are invited: no job, no admin.
    later = await invited(ring, sign_in, role="annotator")
    assert await state_of(ring, later.id) == "active"
    await ring.resync()
    email = new_email()
    http, _ = await sign_in(email)
    identity = Identity()
    await set_keys(http, identity)
    response, _ = await ring.invite(email, "annotator")
    assert response.status_code == 201, response.text
    assert response.json()["state"] == "active"
    await ring.resync()

    # Never an invitee as admin: an admin's client binds admins.
    admin = await invited(ring, sign_in, role="admin")
    await run_jobs()
    assert await state_of(ring, admin.id) == "awaiting_key"
    # Their page speaks of access being set up, not of keys, since the server holds this one.
    [waiting] = (await admin.http.get("/v1/me/invitations")).json()
    assert waiting["open"] is True

    # Never a key change: a member who starts over waits for an admin and a safety code.
    keys = (await later.http.get("/v1/me/keys")).json()
    fresh = Identity()
    response = await later.http.post(
        "/v1/me/keys/start-over",
        json={
            "x25519": b64(fresh.x25519),
            "ed25519": b64(fresh.ed25519),
            "bundle": b64(b"bundle"),
            "slots": [{"id": str(uuid.uuid7()), "kind": "device", "wrapped": b64(b"wrapped")}],
            "previous": keys["updatedAt"],
        },
    )
    assert response.status_code == 200, response.text
    await run_jobs()
    assert await state_of(ring, later.id) == "awaiting_key"
    state = await ring.state()
    assert state.members[str(later.id)].x25519 == later.identity.x25519

    # In an open project a member's removal needs no rotation (YGG1 1.11).
    await ring.resync()
    removal = ring.sign("removal", subjectId=str(early.id))
    response = await ring.admin.post(f"{ring.url}/removals", json={"record": removal})
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "removed"
    assert (await early.http.get(f"{ring.url}/wrap")).status_code == 404


async def test_an_invitee_by_email_is_in_as_soon_as_they_sign_up(
    new_project: NewProject, sign_in: SignIn, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The IOP-Compass report (9 Dec 2026): an admin of a project with server-managed keys
    invites a new address as Annotator; the invitee signs in, sets up keys and must be in at
    once, with no job and no admin's browser. One who was left waiting (the job ran in a worker
    without the escrow key) is admitted at their next request."""
    ring = Keyring(await new_project())
    key = await make_open(ring)
    response = await ring.admin.post(f"{ring.url}/epochs", json=await escrowed(ring, key))
    assert response.status_code == 201, response.text
    await name_signer(ring)

    # Invited by email before the account exists; signs up; sets up keys: in, no job run.
    giovanni = await invited(ring, sign_in, role="annotator")
    assert await state_of(ring, giovanni.id) == "active"
    assert (await giovanni.http.get("/v1/me/invitations")).json() == []
    state = await replay(giovanni.http, ring.url)
    wrap = (await giovanni.http.get(f"{ring.url}/wrap")).json()
    assert open_wrap(ring.setup.id, giovanni.identity, wrap, state)[1].private_key == bytes(
        ring.epochs[1]
    )
    await ring.resync()

    # Left waiting as before this fix: the next look at their invitations lets them in.
    async def nothing(*_: object) -> bool:
        return False

    with monkeypatch.context() as patched:
        patched.setattr(server, "admit_me", nothing)
        stuck = await invited(ring, sign_in, role="annotator")
    assert await state_of(ring, stuck.id) == "awaiting_key"
    assert (await stuck.http.get("/v1/me/invitations")).json() == []
    assert await state_of(ring, stuck.id) == "active"
    assert (await stuck.http.get(f"{ring.url}/wrap")).status_code == 200


async def test_an_end_to_end_project_gets_no_server_admission(
    new_project: NewProject,
    sign_in: SignIn,
    settings: Settings,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    ring = Keyring(await new_project())
    await ring.rotate()
    signer = server_escrow.signer_public_key(settings)
    assert signer is not None
    # No escrow signer without an escrow record: refused by the route and by replay.
    record = ring.sign("escrow-signer", advance=False, ed25519=signer)
    response = await ring.admin.post(f"{ring.url}/escrow-signer", json=record)
    assert response.status_code == 409 and problem_type(response) == "project-not-open"
    member = await invited(ring, sign_in)
    await run_jobs()
    assert await state_of(ring, member.id) == "awaiting_key"
    async with sessionmaker() as db:
        project = await db.get_one(Project, ring.setup.id, with_for_update=True)
        state = await server_log.log_state(db, project.id)
        assert state is not None and state.escrow is None
        project.open = True  # Even with the column set, the log has no escrow signer.
        after = await server.admit_waiting(db, settings, project, state)
        assert after is state
        await db.rollback()
    assert await state_of(ring, member.id) == "awaiting_key"
    # A member's removal still rotates.
    admitted = await ring.admit(member)
    assert admitted.status_code == 200, admitted.text
    removal = ring.sign("removal", advance=False, subjectId=str(member.id))
    response = await ring.admin.post(f"{ring.url}/removals", json={"record": removal})
    assert response.status_code == 422 and problem_type(response) == "rotation-required"


async def test_nobody_is_emailed_while_someone_waits_for_a_key(
    new_project: NewProject,
    sign_in: SignIn,
) -> None:
    # Owner's decision (1 Dec 2026): inviting someone is the admin's whole say, so no "waiting to
    # join" email goes out. An open project's annotator gets in at once; an invitee as admin, an
    # end-to-end encrypted project's invitee and a member who starts over wait for an admin's
    # app, which lets them in when it next opens (Needs you and People show them meanwhile).
    ring = Keyring(await new_project())
    admin_email = (await ring.admin.get("/v1/me")).json()["email"]
    key = await make_open(ring)
    response = await ring.admin.post(f"{ring.url}/epochs", json=await escrowed(ring, key))
    assert response.status_code == 201, response.text
    await name_signer(ring)
    await run_jobs()  # the creation's own emails first
    await mail_to(admin_email)
    annotator = await invited(ring, sign_in)
    await run_jobs()
    assert await state_of(ring, annotator.id) == "active"
    await ring.resync()
    admin = await invited(ring, sign_in, role="admin")
    await run_jobs()
    assert await state_of(ring, admin.id) == "awaiting_key"
    assert await mail_to(admin_email) == []

    e2e = Keyring(await new_project())
    await e2e.rotate()
    await run_jobs()
    e2e_admin = (await e2e.admin.get("/v1/me")).json()["email"]
    await mail_to(e2e_admin)
    member = await invited(e2e, sign_in)
    await run_jobs()
    assert await state_of(e2e, member.id) == "awaiting_key"
    assert await mail_to(e2e_admin) == []
    admitted = await e2e.admit(member)
    assert admitted.status_code == 200, admitted.text
    keys = (await member.http.get("/v1/me/keys")).json()
    fresh = Identity()
    response = await member.http.post(
        "/v1/me/keys/start-over",
        json={
            "x25519": b64(fresh.x25519),
            "ed25519": b64(fresh.ed25519),
            "bundle": b64(b"bundle"),
            "slots": [{"id": str(uuid.uuid7()), "kind": "device", "wrapped": b64(b"wrapped")}],
            "previous": keys["updatedAt"],
        },
    )
    assert response.status_code == 200, response.text
    await run_jobs()
    assert await state_of(e2e, member.id) == "awaiting_key"
    assert await mail_to(e2e_admin) == []
