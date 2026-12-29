"""Memberships, invitations, key epochs and wraps, driven like an admin's client would."""

import asyncio
import base64
import uuid
from dataclasses import dataclass, field
from typing import Any

import httpx2
import pytest
from conftest import NewProject, ProjectSetup, SignIn
from fastapi import FastAPI
from nacl.public import PrivateKey
from signing import Identity, Log, b64, register
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_projects import problem_type

from ygg_api import jobs
from ygg_api.admin import reset_account_identity
from ygg_api.audit import AuditEvent
from ygg_api.auth.keys import reset_identity
from ygg_api.auth.models import User
from ygg_api.auth.sessions import get_app_settings
from ygg_api.errors import ProblemError
from ygg_api.projects.models import KeyWrap
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import (
    ChainEntry,
    EpochKey,
    EpochWrap,
    LogState,
    Ygg1Error,
    open_epoch_chain,
    replay_log,
    seal_key,
)

MAILPIT = "http://127.0.0.1:8025/api/v1"


def new_email() -> str:
    return f"invitee-{uuid.uuid4().hex[:8]}@example.org"


@dataclass
class Member:
    http: httpx2.AsyncClient
    id: uuid.UUID
    email: str
    identity: Identity
    invitation_id: uuid.UUID


@dataclass
class Keyring:
    """An admin's client: its view of the log, the epoch keys and who holds them."""

    setup: ProjectSetup
    epochs: dict[int, PrivateKey] = field(default_factory=dict)
    recipients: dict[uuid.UUID, bytes] = field(default_factory=dict)
    """Members holding the project key: user ID → X25519 public key."""

    def __post_init__(self) -> None:
        self.recipients[self.setup.admin_id] = self.setup.identity.x25519

    @property
    def url(self) -> str:
        return self.setup.url

    @property
    def admin(self) -> httpx2.AsyncClient:
        return self.setup.admin

    @property
    def epoch(self) -> int:
        return len(self.epochs)

    def sign(self, type_: str, *, advance: bool = True, **fields: Any) -> dict[str, str]:
        return self.setup.log.sign(
            self.setup.identity, self.setup.admin_id, type_, advance=advance, **fields
        )

    def seal(self, recipient: bytes, key: PrivateKey, epoch: int, purpose: str) -> str:
        sealed = seal_key(
            recipient, bytes(key), purpose=purpose, subject_id=str(self.setup.id), epoch=epoch
        )
        return b64(sealed)

    def wrap(self, recipient: bytes) -> dict[str, Any]:
        return {
            "epoch": self.epoch,
            "key": self.seal(recipient, self.epochs[self.epoch], self.epoch, "epoch-key"),
        }

    def rotation(
        self, *, advance: bool = True, signer: Member | None = None, log: Log | None = None
    ) -> dict[str, Any]:
        """The next epoch, its chain entry and a wrap for every recipient."""
        epoch, key = self.epoch + 1, PrivateKey.generate()
        public = bytes(key.public_key)
        if signer is None:
            record = self.sign("epoch", advance=advance, epoch=epoch, publicKey=public)
        else:
            record = (log or Log(self.setup.id)).sign(
                signer.identity, signer.id, "epoch", epoch=epoch, publicKey=public
            )
        body: dict[str, Any] = {
            "record": record,
            "wraps": [
                {"recipientId": str(user), "key": self.seal(x25519, key, epoch, "epoch-key")}
                for user, x25519 in self.recipients.items()
            ],
        }
        if epoch > 1:
            body["chain"] = self.seal(public, self.epochs[epoch - 1], epoch - 1, "epoch-chain")
        if advance:
            self.epochs[epoch] = key
        return body

    async def rotate(self) -> None:
        response = await self.admin.post(f"{self.url}/epochs", json=self.rotation())
        assert response.status_code == 201, response.text

    async def invite(
        self, email: str, role: str = "viewer", *, advance: bool = True, **body: Any
    ) -> tuple[httpx2.Response, uuid.UUID]:
        invitation_id = uuid.uuid7()
        record = self.sign(
            "invitation",
            advance=advance,
            invitationId=str(invitation_id),
            email=email,
            role=role,
        )
        response = await self.admin.post(f"{self.url}/invitations", json={"record": record, **body})
        return response, invitation_id

    async def admit(self, member: Member, *, invitation: bool = True) -> httpx2.Response:
        record = self.sign(
            "member-key",
            userId=str(member.id),
            invitationId=str(member.invitation_id) if invitation else None,
            x25519=member.identity.x25519,
            ed25519=member.identity.ed25519,
        )
        body = {"record": record, "wrap": self.wrap(member.identity.x25519)}
        response = await self.admin.post(f"{self.url}/members/{member.id}/key", json=body)
        if response.status_code == 200:
            self.recipients[member.id] = member.identity.x25519
        return response

    async def join(self, sign_in: SignIn, role: str = "viewer") -> Member:
        """Invite someone, let them set up keys, and admit them."""
        email = new_email()
        invited, invitation_id = await self.invite(email, role)
        assert invited.status_code == 201, invited.text
        http, body = await sign_in(email)
        identity = Identity()
        await set_keys(http, identity)
        member = Member(http, uuid.UUID(body["user"]["id"]), email, identity, invitation_id)
        register(http, member.id, identity)
        admitted = await self.admit(member)
        assert admitted.status_code == 200, admitted.text
        return member

    async def resync(self) -> None:
        """Continue from the server's head, after a refused record."""
        state = await self.state()
        self.setup.log.seq, self.setup.log.head = state.head_seq, state.head_hash

    async def state(self) -> LogState:
        """The log as a member's client replays it."""
        return await replay(self.admin, self.url)

    async def project(self) -> dict[str, Any]:
        response = await self.admin.get(self.url)
        assert response.status_code == 200, response.text
        result: dict[str, Any] = response.json()
        return result


async def replay(http: httpx2.AsyncClient, url: str) -> LogState:
    entries = (await http.get(f"{url}/log")).json()
    assert [entry["seq"] for entry in entries] == list(range(1, len(entries) + 1))
    project_id = url.rsplit("/", 1)[1]
    return replay_log(
        project_id,
        [(base64.b64decode(e["record"]), base64.b64decode(e["signature"])) for e in entries],
    )


async def set_keys(http: httpx2.AsyncClient, identity: Identity) -> None:
    slot = {"id": str(uuid.uuid7()), "kind": "device", "wrapped": b64(b"wrapped")}
    body = {
        "x25519": b64(identity.x25519),
        "ed25519": b64(identity.ed25519),
        "bundle": b64(b"bundle"),
        "slots": [slot],
    }
    response = await http.put("/v1/me/keys", json=body)
    assert response.status_code == 200, response.text


def open_wrap(
    project_id: uuid.UUID, identity: Identity, wrap: dict[str, Any], state: LogState
) -> dict[int, EpochKey]:
    return open_epoch_chain(
        project_id,
        bytes(identity.encryption),
        EpochWrap(
            wrap["epoch"],
            base64.b64decode(wrap["key"]),
            [ChainEntry(c["epoch"], base64.b64decode(c["key"])) for c in wrap["chain"]],
        ),
        state.epochs,
    )


@pytest.fixture
async def keyed(new_project: NewProject) -> Keyring:
    """A project keyed with epoch 1 by its creator."""
    ring = Keyring(await new_project())
    await ring.rotate()
    return ring


async def audit_actions(http: httpx2.AsyncClient, url: str) -> list[str]:
    return [event["action"] for event in (await http.get(f"{url}/audit")).json()]


# --- The lifecycle ----------------------------------------------------------------------------


async def test_invite_keys_wrap_active(
    keyed: Keyring, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    ring = keyed
    project = await ring.project()
    assert (project["status"], project["epoch"]) == ("keyed", 1)

    email = new_email()
    invited, invitation_id = await ring.invite(email, "admin")
    assert invited.status_code == 201, invited.text
    member = invited.json()
    assert (member["state"], member["role"], member["keys"]) == ("invited", "admin", None)
    assert member["invitationId"] == str(invitation_id)
    assert member["recordSeq"] == ring.setup.log.seq
    async with sessionmaker() as db:
        queued = await db.scalar(
            text(
                "SELECT args FROM procrastinate_jobs WHERE task_name = "
                "'projects.send_invitation_email' AND args->>'to' = :to"
            ),
            {"to": email},
        )
    # The admin who sent it, by name when they have a profile, else by address.
    assert str(queued.pop("inviter")).endswith("@example.org")
    assert queued == {
        "to": email,
        "project_title": "Glioma follow-up",
        "role": "admin",
        "project_id": str(ring.setup.id),
        "user_id": member["userId"],
        "invitation_id": str(invitation_id),
        # The inviter's language, for an invitee who has chosen none.
        "locale": None,
    }

    # The invitee signs in: the invitation shows, the project does not yet.
    http, body = await sign_in(email)
    pending = (await http.get("/v1/me/invitations")).json()
    assert [(p["projectId"], p["state"]) for p in pending] == [(str(ring.setup.id), "invited")]
    assert (await http.get(ring.url)).status_code == 404
    assert (await http.get(f"{ring.url}/wrap")).status_code == 404

    # Setting up identity keys moves the invitation to awaiting_key.
    identity = Identity()
    await set_keys(http, identity)
    awaiting = (
        await ring.admin.get(f"{ring.url}/members", params={"state": "awaiting_key"})
    ).json()
    assert [m["email"] for m in awaiting] == [email]
    assert awaiting[0]["keys"]["x25519"] == b64(identity.x25519)
    [waiting] = (await http.get("/v1/me/invitations")).json()
    assert waiting["state"] == "awaiting_key"
    # The admins who hold keys, for the invitee's side of the safety code.
    [admin] = waiting["admins"]
    assert admin["keys"]["userId"] == str(ring.setup.admin_id)
    assert admin["keys"]["x25519"] == b64(ring.setup.identity.x25519)
    assert admin["keys"]["ed25519"] == b64(ring.setup.identity.ed25519)
    # Not a member yet: the project's admins list is closed to the invitee.
    assert (await http.get(f"{ring.url}/admins")).status_code == 404
    # The signed log is open to the invitee, whose client pins its root for the project safety
    # codes it shows (YGG1 §15.1, review finding G2-H1); the same records members read.
    invitation_log = f"/v1/me/invitations/{ring.setup.id}/log"
    seen = (await http.get(invitation_log)).json()
    logged = (await ring.admin.get(f"{ring.url}/log")).json()
    assert seen == logged and seen[0]["type"] == "genesis"
    assert (await http.get(invitation_log, params={"after": 1, "limit": 1})).json() == logged[1:2]
    # Not for another project, nor for anyone not invited.
    assert (await http.get(f"/v1/me/invitations/{uuid.uuid7()}/log")).status_code == 404

    # An admin's client binds the keys and wraps the epoch key to them.
    invitee = Member(http, uuid.UUID(body["user"]["id"]), email, identity, invitation_id)
    admitted = await ring.admit(invitee)
    assert admitted.status_code == 200, admitted.text
    assert admitted.json()["state"] == "active"
    assert (await http.get("/v1/me/invitations")).json() == []
    # A member reads the log as a member.
    assert (await http.get(invitation_log)).status_code == 404
    # Two admins now hold the key: the project accepts data.
    assert (await ring.project())["status"] == "active"
    # Any member lists the admins with keys, whom a trust reset compares a safety code with.
    admins = (await http.get(f"{ring.url}/admins")).json()
    assert email in {a["email"] for a in admins}
    # …and by name, once the account gave one: who imported an annotation is one of them.
    assert all({"givenName", "familyName"} <= a.keys() for a in admins)
    assert {a["keys"]["userId"] for a in admins} == {str(ring.setup.admin_id), body["user"]["id"]}
    entries = (await http.get(f"{ring.url}/log")).json()
    assert all(entry["loggedAt"] for entry in entries)

    wrap = (await http.get(f"{ring.url}/wrap")).json()
    assert (wrap["epoch"], wrap["chain"]) == (1, [])
    keys = open_wrap(ring.setup.id, identity, wrap, await replay(http, ring.url))
    assert keys[1].private_key == bytes(ring.epochs[1])

    actions = await audit_actions(ring.admin, ring.url)
    for action in ("project.epoch", "project.keyed", "member.invite", "member.key"):
        assert action in actions
    assert actions[-1] == "project.active"


async def test_first_admin_and_invitee_are_emailed(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    ring = Keyring(await new_project())
    email = new_email()
    invited, _ = await ring.invite(email, "annotator")
    assert invited.status_code == 201, invited.text
    async with sessionmaker() as db:
        rows = await db.scalars(
            text(
                "SELECT args->>'to' FROM procrastinate_jobs "
                "WHERE task_name = 'projects.send_invitation_email' ORDER BY id"
            )
        )
        recipients = list(rows)
        # Send only these through the worker.
        await db.execute(
            text(
                "DELETE FROM procrastinate_jobs WHERE task_name <> 'projects.send_invitation_email'"
            )
        )
        await db.commit()
    assert len(recipients) == 2 and recipients[1] == email

    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)

    async with httpx2.AsyncClient(base_url=MAILPIT) as mailpit:
        for to in recipients:
            found = (await mailpit.get("/search", params={"query": f'to:"{to}"'})).json()
            assert found["messages_count"] == 1
            message = (await mailpit.get(f"/message/{found['messages'][0]['ID']}")).json()
            await mailpit.request("DELETE", "/messages", json={"IDs": [message["ID"]]})
            assert "http://localhost:5173" in message["Text"]
            # The link opens the project.
            assert f"/projects/{ring.setup.id}" in message["Text"]
            # What joining agrees to, above the button (spec §7).
            assert "may contain personal data. By joining, you agree to" in " ".join(
                message["Text"].split()
            )
            if to == email:
                assert message["Subject"] == "Invitation to Glioma follow-up"
                assert "as an annotator." in message["Text"]
                # An invitee learns who invited them and that an admin may have to let them in.
                assert " invited you to " in message["Text"]
                assert "which admins can let you in" in message["Text"]
            else:
                # The first admin sets the project up: nobody else can share a key yet.
                assert message["Subject"] == "Set up your project Glioma follow-up"
                assert "You are its first admin" in message["Text"]
                assert "invite a second admin" in message["Text"]
                assert "shares the project key with you" not in message["Text"]


async def test_two_admins_make_a_project_active(keyed: Keyring, sign_in: SignIn) -> None:
    ring = keyed
    viewer = await ring.join(sign_in, "viewer")
    # One admin and a viewer hold the key: still keyed, so no data can be written.
    assert (await ring.project())["status"] == "keyed"
    promoted = await ring.admin.post(
        f"{ring.url}/members/{viewer.id}/role",
        json=ring.sign("role-change", userId=str(viewer.id), role="admin"),
    )
    assert promoted.status_code == 200, promoted.text
    assert promoted.json()["role"] == "admin"
    assert (await ring.project())["status"] == "active"
    # The promoted admin manages members now.
    assert (await viewer.http.get(f"{ring.url}/members")).status_code == 200


async def test_an_admin_without_a_wrap_does_not_count(
    new_project: NewProject, sign_in: SignIn
) -> None:
    ring = Keyring(await new_project())
    # Invited as admin while the project is a shell: no epoch, so no wrap and no admission.
    email = new_email()
    invited, invitation_id = await ring.invite(email, "admin")
    assert invited.status_code == 201
    http, body = await sign_in(email)
    identity = Identity()
    await set_keys(http, identity)
    member = Member(http, uuid.UUID(body["user"]["id"]), email, identity, invitation_id)
    ring.epochs[1] = PrivateKey.generate()  # A wrap of a key the server has never seen.
    response = await ring.admin.post(
        f"{ring.url}/members/{member.id}/key",
        json={
            "record": ring.sign(
                "member-key",
                advance=False,
                userId=str(member.id),
                invitationId=str(invitation_id),
                x25519=identity.x25519,
                ed25519=identity.ed25519,
            ),
            "wrap": ring.wrap(identity.x25519),
        },
    )
    assert response.status_code == 409 and problem_type(response) == "project-not-keyed"
    del ring.epochs[1]
    # Keying wraps to the log's members only: the creator. The invitee still waits.
    await ring.rotate()
    assert (await ring.project())["status"] == "keyed"
    assert (await ring.admit(member)).status_code == 200
    assert (await ring.project())["status"] == "active"


# --- Epochs -----------------------------------------------------------------------------------


async def test_epoch_checks(new_project: NewProject, sign_in: SignIn) -> None:
    ring = Keyring(await new_project())
    url = f"{ring.url}/epochs"

    def epoch_record(epoch: int) -> dict[str, str]:
        public = bytes(PrivateKey.generate().public_key)
        return ring.sign("epoch", advance=False, epoch=epoch, publicKey=public)

    first = ring.rotation(advance=False)
    # Not the epoch after the current one.
    response = await ring.admin.post(url, json={**first, "record": epoch_record(2)})
    assert response.status_code == 409 and problem_type(response) == "epoch-conflict"
    # Another record type.
    other = ring.sign("manifest", advance=False, version=1, sha256=bytes(32))
    response = await ring.admin.post(url, json={**first, "record": other})
    assert response.status_code == 422 and problem_type(response) == "record-rejected"
    # Epoch 1 has no chain entry.
    response = await ring.admin.post(url, json={**first, "chain": first["wraps"][0]["key"]})
    assert response.status_code == 422 and problem_type(response) == "chain-entry"
    # Wraps go to exactly the log's members.
    stranger = {"recipientId": str(uuid.uuid7()), "key": first["wraps"][0]["key"]}
    for wraps in ([stranger], [*first["wraps"], stranger], first["wraps"] * 2):
        response = await ring.admin.post(url, json={**first, "wraps": wraps})
        assert response.status_code == 422 and problem_type(response) == "wrap-recipients"
    response = await ring.admin.post(url, json={**first, "wraps": [{**stranger, "key": b64(b"x")}]})
    assert response.status_code == 422
    # Nothing above reached the log.
    assert (await ring.state()).head_seq == 1

    await ring.rotate()
    created = (await ring.admin.get(f"{ring.url}/log")).json()[-1]
    assert created["type"] == "epoch"
    project = await ring.project()
    assert (project["status"], project["epoch"]) == ("keyed", 1)

    second = ring.rotation(advance=False)
    response = await ring.admin.post(url, json={k: v for k, v in second.items() if k != "chain"})
    assert response.status_code == 422 and problem_type(response) == "chain-entry"
    await ring.rotate()
    assert (await ring.project())["epoch"] == 2

    # Members who are not admins cannot rotate.
    viewer = await ring.join(sign_in, "viewer")
    response = await viewer.http.post(url, json=ring.rotation(advance=False))
    assert response.status_code == 403


async def test_concurrent_rotations_one_wins(keyed: Keyring, sign_in: SignIn) -> None:
    ring = keyed
    other = await ring.join(sign_in, "admin")
    head = Log(ring.setup.id, ring.setup.log.seq, ring.setup.log.head)
    mine = ring.rotation(advance=False)
    theirs = ring.rotation(advance=False, signer=other, log=head)
    responses = await asyncio.gather(
        ring.admin.post(f"{ring.url}/epochs", json=mine),
        other.http.post(f"{ring.url}/epochs", json=theirs),
    )
    codes = sorted(r.status_code for r in responses)
    assert codes == [201, 409], [r.text for r in responses]
    loser = next(r for r in responses if r.status_code == 409)
    assert problem_type(loser) in {"epoch-conflict", "log-conflict"}
    state = await ring.state()
    assert state.epoch == 2
    assert [e["type"] for e in (await ring.admin.get(f"{ring.url}/log")).json()][-1] == "epoch"
    assert (await ring.project())["epoch"] == 2


async def test_wraps_and_chain_reach_only_their_recipient(
    keyed: Keyring, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    ring = keyed
    alice = await ring.join(sign_in, "annotator")
    bob = await ring.join(sign_in, "viewer")
    await ring.rotate()
    await ring.rotate()

    state = await replay(alice.http, ring.url)
    wraps = {}
    for member in (alice, bob):
        wrap = (await member.http.get(f"{ring.url}/wrap")).json()
        assert wrap["epoch"] == 3
        assert [c["epoch"] for c in wrap["chain"]] == [2, 1]
        keys = open_wrap(ring.setup.id, member.identity, wrap, state)
        assert {e: k.private_key for e, k in keys.items()} == {
            e: bytes(k) for e, k in ring.epochs.items()
        }
        wraps[member.id] = wrap
    # Each wrap is sealed to its recipient: Bob cannot open Alice's.
    with pytest.raises(Ygg1Error):
        open_wrap(ring.setup.id, bob.identity, wraps[alice.id], state)
    # Nobody else is served one; the member list carries no wraps.
    pending_email = new_email()
    await ring.invite(pending_email)
    pending, _ = await sign_in(pending_email)
    assert (await pending.get(f"{ring.url}/wrap")).status_code == 404
    listing = (await ring.admin.get(f"{ring.url}/members")).json()
    assert all(
        "wrap" not in m
        and set(m["keys"] or {}) <= {"userId", "x25519", "ed25519", "fingerprint", "keyGeneration"}
        for m in listing
    )
    async with sessionmaker() as db:
        count = await db.scalar(
            select(func.count()).select_from(KeyWrap).where(KeyWrap.project_id == ring.setup.id)
        )
    assert count == 3 * 3  # Three recipients, three epochs.


# --- Removal ----------------------------------------------------------------------------------


async def test_removal_needs_its_rotation(
    keyed: Keyring, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    ring = keyed
    viewer = await ring.join(sign_in, "viewer")
    url = f"{ring.url}/removals"

    alone = ring.sign("removal", advance=False, subjectId=str(viewer.id))
    response = await ring.admin.post(url, json={"record": alone})
    assert response.status_code == 422 and problem_type(response) == "rotation-required"
    # The rotation must leave the removed member out.
    removal = ring.sign("removal", subjectId=str(viewer.id))
    stale = ring.rotation(advance=False)
    response = await ring.admin.post(url, json={"record": removal, "rotation": stale})
    assert response.status_code == 422 and problem_type(response) == "wrap-recipients"
    assert (await ring.state()).head_seq == ring.setup.log.seq - 1

    del ring.recipients[viewer.id]
    response = await ring.admin.post(url, json={"record": removal, "rotation": ring.rotation()})
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "removed"
    state = await ring.state()
    assert str(viewer.id) not in state.members and state.epoch == 2
    assert (await ring.project())["epoch"] == 2
    assert (await viewer.http.get(ring.url)).status_code == 404
    async with sessionmaker() as db:
        left = await db.scalar(
            select(func.count()).select_from(KeyWrap).where(KeyWrap.recipient_id == viewer.id)
        )
    assert left == 0
    assert "member.remove" in await audit_actions(ring.admin, ring.url)

    # A removed member can be invited again.
    again, _ = await ring.invite(viewer.email)
    assert again.status_code == 201 and again.json()["state"] == "awaiting_key"


async def test_revoking_an_invitation_needs_no_rotation(keyed: Keyring, sign_in: SignIn) -> None:
    ring = keyed
    email = new_email()
    invited, invitation_id = await ring.invite(email)
    assert invited.status_code == 201
    http, _ = await sign_in(email)
    # The invitation's ID is the subject, not the user's.
    response = await ring.admin.post(
        f"{ring.url}/removals",
        json={"record": ring.sign("removal", advance=False, subjectId=str(uuid.uuid7()))},
    )
    assert response.status_code == 422 and problem_type(response) == "record-rejected"
    response = await ring.admin.post(
        f"{ring.url}/removals",
        json={"record": ring.sign("removal", subjectId=str(invitation_id))},
    )
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "removed"
    assert (await ring.project())["epoch"] == 1
    assert (await http.get("/v1/me/invitations")).json() == []
    assert (await ring.state()).invitations[str(invitation_id)].status == "revoked"
    assert "invitation.revoke" in await audit_actions(ring.admin, ring.url)


# --- Records and the log ----------------------------------------------------------------------


async def test_log_order_and_signature_checks(keyed: Keyring, sign_in: SignIn) -> None:
    ring = keyed
    viewer = await ring.join(sign_in, "viewer")
    email = new_email()

    # A bad signature, a stale head and a record signed by someone else are refused.
    record = ring.sign(
        "invitation", advance=False, invitationId=str(uuid.uuid7()), email=email, role="viewer"
    )
    tampered = {**record, "signature": b64(bytes(64))}
    response = await ring.admin.post(f"{ring.url}/invitations", json={"record": tampered})
    assert response.status_code == 422 and problem_type(response) == "record-signature"
    stale = Log(ring.setup.id).sign(
        ring.setup.identity,
        ring.setup.admin_id,
        "invitation",
        invitationId=str(uuid.uuid7()),
        email=email,
        role="viewer",
    )
    response = await ring.admin.post(f"{ring.url}/invitations", json={"record": stale})
    assert response.status_code == 409 and problem_type(response) == "log-conflict"
    by_viewer = Log(ring.setup.id, ring.setup.log.seq, ring.setup.log.head).sign(
        viewer.identity,
        viewer.id,
        "invitation",
        invitationId=str(uuid.uuid7()),
        email=email,
        role="viewer",
    )
    response = await ring.admin.post(f"{ring.url}/invitations", json={"record": by_viewer})
    assert response.status_code == 422 and problem_type(response) == "record-rejected"
    # Viewers cannot manage members at all.
    response = await viewer.http.post(f"{ring.url}/invitations", json={"record": by_viewer})
    assert response.status_code == 403
    # Records the log refuses: a role change to the same role.
    response = await ring.admin.post(
        f"{ring.url}/members/{viewer.id}/role",
        json=ring.sign("role-change", advance=False, userId=str(viewer.id), role="viewer"),
    )
    assert response.status_code == 422 and problem_type(response) == "record-rejected"

    entries = (await viewer.http.get(f"{ring.url}/log")).json()
    assert [e["type"] for e in entries] == ["genesis", "epoch", "invitation", "member-key"]
    assert [e["seq"] for e in entries] == [1, 2, 3, 4]
    state = await replay(viewer.http, ring.url)
    assert set(state.members) == {str(ring.setup.admin_id), str(viewer.id)}
    assert state.admins() == {str(ring.setup.admin_id): ring.setup.identity.ed25519}
    later = (await viewer.http.get(f"{ring.url}/log", params={"after": 2})).json()
    assert [e["seq"] for e in later] == [3, 4]


async def test_invitation_checks(
    new_project: NewProject, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    ring = Keyring(await new_project(quotas={"members": 3}))
    await ring.rotate()
    url = f"{ring.url}/invitations"
    site = (await ring.admin.post(f"{ring.url}/sites", json={"name": "Modena"})).json()

    response, _ = await ring.invite(new_email(), "owner", advance=False)
    assert response.status_code == 422 and problem_type(response) == "unknown-role"
    response, _ = await ring.invite("Someone@Example.org", advance=False)
    assert response.status_code == 422 and problem_type(response) == "record-rejected"
    # A malformed address is the client's mistake, not a server error.
    for malformed in ("not-an-email", "bad@@x.org", "a@b"):
        response, _ = await ring.invite(malformed, advance=False)
        assert response.status_code == 422 and problem_type(response) == "email-invalid"
    response, _ = await ring.invite(new_email(), advance=False, siteId=str(uuid.uuid7()))
    assert response.status_code == 422 and problem_type(response) == "unknown-site"
    response = await ring.admin.post(
        url, json={"record": ring.sign("epoch", advance=False, epoch=2, publicKey=bytes(32))}
    )
    assert response.status_code == 422 and problem_type(response) == "record-rejected"

    # An account that has keys already waits for its wrap right away.
    email = new_email()
    http, _ = await sign_in(email)
    await set_keys(http, Identity())
    profile = {
        "givenName": "Ada",
        "familyName": "Lovelace",
        "affiliation": "research",
        "institution": "Modena",
    }
    assert (await http.put("/v1/me/profile", json=profile)).status_code == 200
    response, _ = await ring.invite(
        email, "annotator", flags={"canUpload": True}, siteId=site["id"]
    )
    assert response.status_code == 201, response.text
    member = response.json()
    assert member["state"] == "awaiting_key"
    # Admins see the member's profile names (spec §4: profile names are plaintext).
    assert (member["givenName"], member["familyName"]) == ("Ada", "Lovelace")
    assert member["siteId"] == site["id"]
    assert member["flags"] == {
        "canUpload": True,
        "canRunProcessors": False,
    }
    response, _ = await ring.invite(email, advance=False)
    assert response.status_code == 409 and problem_type(response) == "already-member"
    creator = (await ring.admin.get("/v1/me")).json()["email"]
    response, _ = await ring.invite(creator, advance=False)
    assert response.status_code == 409 and problem_type(response) == "already-member"

    # Flags and site scope change without a record.
    changed = await ring.admin.patch(
        f"{ring.url}/members/{member['userId']}",
        json={"flags": {"canUpload": False}, "siteId": None},
    )
    assert changed.status_code == 200, changed.text
    assert changed.json()["flags"]["canUpload"] is False and changed.json()["siteId"] is None
    response = await ring.admin.patch(
        f"{ring.url}/members/{member['userId']}", json={"siteId": str(uuid.uuid7())}
    )
    assert response.status_code == 422

    # The quota counts every membership that is not removed: creator, invitee, and one more.
    response, _ = await ring.invite(new_email())
    assert response.status_code == 201
    response, _ = await ring.invite(new_email(), advance=False)
    assert response.status_code == 409 and problem_type(response) == "member-quota"


async def test_key_change_needs_a_new_member_key_record(
    keyed: Keyring, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    ring = keyed
    member = await ring.join(sign_in, "viewer")
    # An identity reset gives the account new keys.
    new = Identity()
    async with sessionmaker() as db:
        await db.execute(
            update(User)
            .where(User.id == member.id)
            .values(x25519_public=new.x25519, ed25519_public=new.ed25519, key_generation=2)
        )
        await db.commit()
    listed = (await ring.admin.get(f"{ring.url}/members")).json()
    assert next(m for m in listed if m["userId"] == str(member.id))["keys"]["keyGeneration"] == 2

    # A record binding the old keys is stale.
    stale = await ring.admit(member, invitation=False)
    assert stale.status_code == 409 and problem_type(stale) == "keys-changed"
    await ring.resync()  # The refused record never reached the log.
    # The invitation was used already; a key change carries none.
    member.identity = new
    reused = await ring.admin.post(
        f"{ring.url}/members/{member.id}/key",
        json={
            "record": ring.sign(
                "member-key",
                advance=False,
                userId=str(member.id),
                invitationId=str(member.invitation_id),
                x25519=new.x25519,
                ed25519=new.ed25519,
            ),
            "wrap": ring.wrap(new.x25519),
        },
    )
    assert reused.status_code == 422 and problem_type(reused) == "record-rejected"
    changed = await ring.admit(member, invitation=False)
    assert changed.status_code == 200, changed.text

    wrap = (await member.http.get(f"{ring.url}/wrap")).json()
    keys = open_wrap(ring.setup.id, new, wrap, await ring.state())
    assert keys[1].private_key == bytes(ring.epochs[1])
    assert (await ring.state()).members[str(member.id)].x25519 == new.x25519


async def test_identity_reset_waits_for_a_confirmed_key(
    keyed: Keyring,
    sign_in: SignIn,
    settings: Settings,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    ring = keyed
    member = await ring.join(sign_in, "annotator")
    await reset_account_identity(settings, member.email.upper())

    # The reset ended the member's sessions; signed in again, the keys are gone and the project
    # waits for a re-share.
    assert (await member.http.get("/v1/me")).status_code == 401
    member.http, _ = await sign_in(member.email)
    assert (await member.http.get("/v1/me/keys")).status_code == 404
    assert (await member.http.get(ring.url)).status_code == 404
    [pending] = (await member.http.get("/v1/me/invitations")).json()
    assert (pending["projectId"], pending["state"]) == (str(ring.setup.id), "awaiting_key")
    listed = (await ring.admin.get(f"{ring.url}/members", params={"state": "awaiting_key"})).json()
    assert [(m["userId"], m["keys"]) for m in listed] == [(str(member.id), None)]
    async with sessionmaker() as db:
        resets = await db.scalars(
            select(AuditEvent).where(AuditEvent.action == "user.identity-reset")
        )
        # In the instance chain and in the chain of the project that now waits.
        chains = {(event.project_id, event.object_id) for event in resets}
    assert chains == {(None, member.id), (ring.setup.id, member.id)}

    # New keys: a key change the admin confirms with a `member-key` record without invitation.
    member.identity = Identity()
    await set_keys(member.http, member.identity)
    [listed] = (
        await ring.admin.get(f"{ring.url}/members", params={"state": "awaiting_key"})
    ).json()
    assert listed["keys"]["keyGeneration"] == 2
    admitted = await ring.admit(member, invitation=False)
    assert admitted.status_code == 200, admitted.text
    assert (await member.http.get(ring.url)).status_code == 200

    with pytest.raises(ProblemError) as unknown:
        await reset_account_identity(settings, "nobody@example.org")
    assert unknown.value.slug == "not-found"


async def test_an_identity_reset_and_an_admission_do_not_interleave(
    keyed: Keyring, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    """Unconfirmed item 5 of the review: an admission must not bind keys a concurrent reset is
    clearing, which would leave an active membership wrapped to the discarded identity."""
    ring = keyed
    email = new_email()
    invited, invitation_id = await ring.invite(email, "annotator")
    assert invited.status_code == 201, invited.text
    http, body = await sign_in(email)
    identity = Identity()
    await set_keys(http, identity)
    member = Member(http, uuid.UUID(body["user"]["id"]), email, identity, invitation_id)

    # A superadmin's reset is under way (the account row locked, nothing committed) when the
    # admin's client admits the keys it saw.
    async with sessionmaker() as db:
        user = await db.scalar(select(User).where(User.id == member.id).with_for_update())
        assert user is not None
        await reset_identity(db, user, actor_id=None)
        await db.flush()
        admitting = asyncio.create_task(ring.admit(member))
        await asyncio.sleep(0.5)
        await db.commit()
    admitted = await admitting
    assert (admitted.status_code, problem_type(admitted)) == (409, "no-identity")
    [listed] = (
        await ring.admin.get(f"{ring.url}/members", params={"state": "awaiting_key"})
    ).json()
    assert (listed["userId"], listed["keys"]) == (str(member.id), None)
    async with sessionmaker() as db:
        wraps = await db.scalar(
            select(func.count()).select_from(KeyWrap).where(KeyWrap.recipient_id == member.id)
        )
    assert wraps == 0


async def test_the_only_admin_cannot_reset_their_identity(
    keyed: Keyring,
    sign_in: SignIn,
    settings: Settings,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    """Nobody could confirm the new keys of a project's only admin (the server never admits an
    admin, even in an open project), so the project would be left without one."""
    ring = keyed
    email = (await ring.admin.get("/v1/me")).json()["email"]
    title = (await ring.project())["title"]
    async with sessionmaker() as db:
        # The fixture's identity has no time of change; give it one.
        updated = await db.scalar(
            update(User)
            .where(User.id == ring.setup.admin_id)
            .values(keys_updated_at=func.now())
            .returning(User.keys_updated_at)
        )
        await db.commit()
    assert updated is not None
    fresh = Identity()
    body = {
        "x25519": b64(fresh.x25519),
        "ed25519": b64(fresh.ed25519),
        "bundle": b64(b"bundle"),
        "slots": [{"id": str(uuid.uuid7()), "kind": "device", "wrapped": b64(b"wrapped")}],
        "previous": updated.isoformat(),
    }
    refused = await ring.admin.post("/v1/me/keys/start-over", json=body)
    assert (refused.status_code, problem_type(refused)) == (409, "last-admin")
    assert title in refused.json()["detail"]
    with pytest.raises(ProblemError) as operator:
        await reset_account_identity(settings, email)
    assert operator.value.slug == "last-admin"
    async with sessionmaker() as db:
        user = await db.get_one(User, ring.setup.admin_id)
        assert user.x25519_public == ring.setup.identity.x25519

    # With a second admin, either may start over; the other confirms the new keys.
    await ring.join(sign_in, "admin")
    started = await ring.admin.post("/v1/me/keys/start-over", json=body)
    assert started.status_code == 200, started.text


async def test_invitations_are_limited_per_day(
    new_project: NewProject, app: FastAPI, settings: Settings
) -> None:
    """Audit SEC2-19: each invitation emails an address the admin chooses, so a project and an
    admin send a limited number a day (a refused one appends nothing to the log)."""
    ring = Keyring(await new_project())
    await ring.rotate()
    limited = settings.model_copy(update={"invitations_per_project_per_day": 2})
    app.dependency_overrides[get_app_settings] = lambda: limited
    try:
        for _ in range(2):
            response, _ = await ring.invite(new_email())
            assert response.status_code == 201, response.text
        refused, _ = await ring.invite(new_email(), advance=False)
        assert refused.status_code == 429 and problem_type(refused) == "rate-limited"
    finally:
        app.dependency_overrides.pop(get_app_settings)
