"""The server as an admin of a server-encrypted project's log (specs/ygg1 1.16): once an admin's app
made it one, nobody waits for another person but an admin who started over. And nothing of it
in an end-to-end encrypted project, also when this server's own columns lie about the kind."""

import base64
import uuid
from typing import Any

import httpx2
import pytest
from conftest import NewProject, SignIn, give_identity
from signing import Identity, b64, register
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_members import Keyring, Member, audit_actions, new_email, open_wrap, replay, set_keys
from test_open_projects import escrowed, invited, make_open, name_signer, run_jobs, state_of
from test_projects import problem_type
from test_requests_users import mail_to
from test_second_step import set_up

from ygg_api.admin import confirm_admin, reset_account_identity
from ygg_api.auth.models import User
from ygg_api.projects import escrow, log, notices, policy, server
from ygg_api.projects.models import KeyWrap, LogRecord, Membership, Project
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import (
    EpochWrap,
    LogState,
    Record,
    open_epoch_chain,
    sign_record,
)


async def server_keys(ring: Keyring) -> dict[str, bytes]:
    served = (await ring.admin.get(f"{ring.url}/escrow-key")).json()
    return {
        "x25519": base64.b64decode(served["publicKey"]),
        "ed25519": base64.b64decode(served["signer"]),
    }


async def records(ring: Keyring, *, signer: bool = False, **changed: Any) -> list[dict[str, str]]:
    """What an admin's app signs to make the server an admin; ``signer``: naming its key too."""
    keys = await server_keys(ring)
    invitation = str(uuid.uuid7())
    first = [ring.sign("escrow-signer", ed25519=keys["ed25519"])] if signer else []
    invited = {"invitationId": invitation, "email": "server", "role": "admin"}
    bound = {"userId": str(ring.setup.id), "invitationId": invitation, **keys}
    return [
        *first,
        ring.sign("invitation", **{**invited, **changed.get("invitation", {})}),
        ring.sign("member-key", **{**bound, **changed.get("binding", {})}),
    ]


async def join_server(ring: Keyring, *, signer: bool = False) -> None:
    response = await ring.admin.post(
        f"{ring.url}/server-admin", json={"records": await records(ring, signer=signer)}
    )
    assert response.status_code == 204, response.text
    # The server's own records (someone it let in) came after this admin's.
    await ring.resync()
    ring.recipients[ring.setup.id] = (await server_keys(ring))["x25519"]


async def server_project(new_project: NewProject, *, signer: bool = True) -> Keyring:
    """An open project before its conversion: keyed by its admin, with or without the
    `escrow-signer` record that projects made before 28 October 2026 lack."""
    ring = Keyring(await new_project())
    key = await make_open(ring)
    response = await ring.admin.post(f"{ring.url}/epochs", json=await escrowed(ring, key))
    assert response.status_code == 201, response.text
    if signer:
        await name_signer(ring)
    return ring


async def opens(ring: Keyring, member: Member) -> LogState:
    """The member's client opens the project: its log binds their keys, their wrap holds its key."""
    state = await replay(member.http, ring.url)
    assert state.members[str(member.id)].ed25519 == member.identity.ed25519
    response = await member.http.get(f"{ring.url}/wrap")
    assert response.status_code == 200, response.text
    keys = open_wrap(ring.setup.id, member.identity, response.json(), state)
    assert keys[ring.epoch].private_key == bytes(ring.epochs[ring.epoch])
    return state


async def start_over(
    http: httpx2.AsyncClient, user_id: uuid.UUID, sessionmaker: async_sessionmaker[AsyncSession]
) -> tuple[Identity, httpx2.Response]:
    async with sessionmaker() as db:
        previous = await db.scalar(
            update(User)
            .where(User.id == user_id)
            .values(keys_updated_at=func.coalesce(User.keys_updated_at, func.now()))
            .returning(User.keys_updated_at)
        )
        await db.commit()
    assert previous is not None
    fresh = Identity()
    response = await http.post(
        "/v1/me/keys/start-over",
        json={
            "x25519": b64(fresh.x25519),
            "ed25519": b64(fresh.ed25519),
            "bundle": b64(b"bundle"),
            "slots": [{"id": str(uuid.uuid7()), "kind": "device", "wrapped": b64(b"wrapped")}],
            "previous": previous.isoformat(),
        },
    )
    return fresh, response


@pytest.mark.parametrize("signer", [True, False], ids=["with-signer", "before-28-october"])
async def test_conversion_lets_in_everyone_who_waits(
    new_project: NewProject,
    sign_in: SignIn,
    sessionmaker: async_sessionmaker[AsyncSession],
    signer: bool,
) -> None:
    """One admin's app opens: whoever the project left waiting gets in, and is told."""
    ring = await server_project(new_project, signer=signer)
    assert (await ring.project())["serverAdmin"] is False
    admin = await invited(ring, sign_in, role="admin")
    member = await ring.join(sign_in, "annotator") if not signer else None
    if member is not None:
        member.identity, started = await start_over(member.http, member.id, sessionmaker)
        assert started.status_code == 200, started.text
        assert await state_of(ring, member.id) == "awaiting_key"
    assert await state_of(ring, admin.id) == "awaiting_key"
    await run_jobs()
    await mail_to(admin.email)
    async with sessionmaker() as db:  # Since a while ago.
        await db.execute(
            update(Membership)
            .where(Membership.user_id == admin.id)
            .values(updated_at=func.now() - notices.WAITED)
        )
        await db.commit()

    epoch = ring.epoch
    await join_server(ring, signer=not signer)
    project = await ring.project()
    assert project["serverAdmin"] is True
    # The conversion never changes the project key: what an open tab signs still verifies.
    assert project["epoch"] == epoch
    assert "project.server-admin" in await audit_actions(ring.admin, ring.url)
    state = await opens(ring, admin)
    assert state.server_is_admin() and state.members[str(admin.id)].role == "admin"
    if member is not None:
        await opens(ring, member)
    await run_jobs()
    [told] = await mail_to(admin.email)
    assert told["Subject"] == "You can now open Glioma follow-up"
    # Nobody is listed as the server: it is no person.
    people = (await ring.admin.get(f"{ring.url}/members")).json()
    assert str(ring.setup.id) not in {m["userId"] for m in people}

    # Another admin's app that lost the race changes nothing.
    again = await ring.admin.post(f"{ring.url}/server-admin", json={"records": await records(ring)})
    assert again.status_code == 204
    assert (await ring.state()).head_seq == state.head_seq


async def test_nobody_waits_in_a_converted_project(
    new_project: NewProject, sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    """Every account state and role: invited new or with an account, started over, reset by an
    operator, removed and invited again. None ever waits for a person, but an admin who started over
    (``policy.needs_confirmation``)."""
    ring = await server_project(new_project)
    await join_server(ring)

    for role in ("admin", "annotator", "viewer"):
        # A new address: in as they set up keys, no job run.
        new = await invited(ring, sign_in, role)
        await ring.resync()
        state = await opens(ring, new)
        assert state.members[str(new.id)].role == role
        # An address with an account: in as they are invited, with one email that says so.
        email = new_email()
        http, body = await sign_in(email)
        identity = Identity()
        await set_keys(http, identity)
        await run_jobs()
        await mail_to(email)
        response, invitation_id = await ring.invite(email, role)
        assert response.json()["state"] == "active", response.text
        old = Member(http, uuid.UUID(body["user"]["id"]), email, identity, invitation_id)
        register(http, old.id, identity)
        await ring.resync()
        await opens(ring, old)
        await run_jobs()
        [mail] = await mail_to(email)
        assert "Sign in at" in mail["Text"] and "it opens" in mail["Text"]
        assert "admins can let you in" not in mail["Text"]

        # They start over: in again at once, but for an admin, whom another lets back in.
        new.identity, started = await start_over(new.http, new.id, sessionmaker)
        assert started.status_code == 200, started.text
        if role == "admin":
            assert await state_of(ring, new.id) == "awaiting_key"
            admitted = await ring.admit(new, invitation=False)
            assert admitted.status_code == 200, admitted.text
        assert (await new.http.get("/v1/me/invitations")).json() == []
        state = await opens(ring, new)
        assert len(state.retired_keys[str(new.id)]) == 1
        await ring.resync()

        # Removed, then invited again.
        removal = ring.sign("removal", subjectId=str(new.id))
        removed = await ring.admin.post(f"{ring.url}/removals", json={"record": removal})
        assert removed.status_code == 200, removed.text
        assert (await new.http.get(f"{ring.url}/wrap")).status_code == 404
        response, _ = await ring.invite(new.email, role)
        assert response.json()["state"] == "active", response.text
        await ring.resync()
        await opens(ring, new)


async def test_an_operators_reset_waits_only_for_the_person(
    new_project: NewProject, sign_in: SignIn, settings: Settings
) -> None:
    ring = await server_project(new_project)
    await join_server(ring)
    member = await invited(ring, sign_in, "annotator")
    await reset_account_identity(settings, member.email)
    assert await state_of(ring, member.id) == "awaiting_key"
    member.http, _ = await sign_in(member.email)
    member.identity = Identity()
    await set_keys(member.http, member.identity)
    await opens(ring, member)


async def test_the_only_admin_starts_over(
    new_project: NewProject,
    superadmin: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    """The last-admin rule is an end-to-end encrypted project's (and an unconverted one's, which
    nobody else could let them back into): here a superadmin lets them back in, with one press."""
    ring = await server_project(new_project)
    _, refused = await start_over(ring.admin, ring.setup.admin_id, sessionmaker)
    assert (refused.status_code, problem_type(refused)) == (409, "last-admin")

    await join_server(ring)
    email = (await ring.admin.get("/v1/me")).json()["email"]
    fresh, started = await start_over(ring.admin, ring.setup.admin_id, sessionmaker)
    assert started.status_code == 200, started.text
    # Whoever holds the mailbox got no further: nothing opens, whatever they ask for next.
    head = (await opened_log(ring, sessionmaker)).head_seq
    await run_jobs()
    [waiting] = (await ring.admin.get("/v1/me/invitations")).json()
    assert (waiting["open"], waiting["needsConfirmation"]) == (True, True)
    for path in ("", "/wrap", "/log", "/members"):
        assert (await ring.admin.get(f"{ring.url}{path}")).status_code == 404
    assert (await opened_log(ring, sessionmaker)).head_seq == head

    console = f"/v1/admin/projects/{ring.setup.id}"
    [member] = (await superadmin.get(console)).json()["members"]
    assert (member["state"], member["needsConfirmation"]) == ("awaiting_key", True)
    url = f"{console}/members/{member['userId']}/confirm"
    # The press names the keys it was shown: not those of someone who started over since.
    stale = await superadmin.post(url, json={"keyGeneration": member["keyGeneration"] - 1})
    assert (stale.status_code, problem_type(stale)) == (409, "keys-changed")
    await run_jobs()
    await mail_to(email)
    confirmed = await superadmin.post(url, json={"keyGeneration": member["keyGeneration"]})
    assert confirmed.status_code == 200, confirmed.text
    await run_jobs()
    assert [mail["Subject"] for mail in await mail_to(email)] == [
        "You can open Glioma follow-up again"
    ]
    ring.setup.identity = fresh
    assert (await ring.project())["membership"]["role"] == "admin"
    me = Member(ring.admin, ring.setup.admin_id, "", fresh, uuid.uuid7())
    state = await opens(ring, me)
    assert state.members[str(me.id)].role == "admin"
    assert "member.confirm" in await audit_actions(ring.admin, ring.url)
    instance = (await superadmin.get("/v1/admin/audit?order=desc&limit=5")).json()
    assert "member.confirm" in {event["action"] for event in instance}
    # And manages the project with the new keys.
    await ring.resync()
    response, _ = await ring.invite(new_email(), "viewer")
    assert response.status_code == 201, response.text
    again = await superadmin.post(url, json={"keyGeneration": member["keyGeneration"]})
    assert (again.status_code, problem_type(again)) == (409, "nothing-to-confirm")


@pytest.mark.parametrize("proven", [True, False])
async def test_a_second_step_of_theirs_stands_in_for_the_confirmation(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession], proven: bool
) -> None:
    """An admin whose second sign-in step was on when they lost their keys is back in at once; one
    turned on with nothing but the mailbox changes nothing (``auth.assurance``)."""
    ring = await server_project(new_project)
    await join_server(ring)
    await set_up(ring.admin)
    async with sessionmaker() as db:
        await db.execute(
            update(User).where(User.id == ring.setup.admin_id).values(second_step_proven=proven)
        )
        await db.commit()
    _, started = await start_over(ring.admin, ring.setup.admin_id, sessionmaker)
    assert started.status_code == 200, started.text
    waiting = (await ring.admin.get("/v1/me/invitations")).json()
    assert [w["needsConfirmation"] for w in waiting] == ([] if proven else [True])


async def opened_log(ring: Keyring, sessionmaker: async_sessionmaker[AsyncSession]) -> LogState:
    async with sessionmaker() as db:
        state = await log.log_state(db, ring.setup.id)
    assert state is not None
    return state


async def test_who_may_let_an_admin_back_in(
    new_project: NewProject,
    sign_in: SignIn,
    superadmin: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
    settings: Settings,
) -> None:
    ring = await server_project(new_project)
    await join_server(ring)
    first_admin = (await ring.admin.get("/v1/me")).json()["email"]
    me = (await superadmin.get("/v1/me")).json()
    await give_identity(sessionmaker, uuid.UUID(me["id"]))
    console = f"/v1/admin/projects/{ring.setup.id}"
    appointed = await superadmin.post(f"{console}/admins", json={"email": me["email"]})
    assert appointed.status_code == 200, appointed.text
    await ring.resync()
    annotator = await invited(ring, sign_in, "annotator")

    async def generation(user_id: str) -> int:
        members = (await superadmin.get(console)).json()["members"]
        found = next(member for member in members if member["userId"] == user_id)
        assert found["needsConfirmation"] is (found["state"] == "awaiting_key")
        return int(found["keyGeneration"])

    # A superadmin who starts over is not the one who says it was them.
    _, started = await start_over(superadmin, uuid.UUID(me["id"]), sessionmaker)
    assert started.status_code == 200, started.text
    own = f"{console}/members/{me['id']}/confirm"
    body = {"keyGeneration": await generation(me["id"])}
    refused = await superadmin.post(own, json=body)
    assert (refused.status_code, problem_type(refused)) == (409, "own-account")
    # Nor does appointing themselves again get them in; nor may a project's admin use the Console.
    around = await superadmin.post(f"{console}/admins", json={"email": me["email"]})
    assert (around.status_code, problem_type(around)) == (409, "already-admin")
    assert (await ring.admin.post(own, json=body)).status_code == 403
    assert await state_of(ring, uuid.UUID(me["id"])) == "awaiting_key"
    [listed] = [
        member
        for member in (await ring.admin.get(f"{ring.url}/members")).json()
        if member["needsConfirmation"]
    ]
    assert listed["userId"] == me["id"]
    # The operator, on the server; the project's other admins are told.
    await run_jobs()
    await mail_to(first_admin)
    await confirm_admin(settings, ring.setup.body["slug"], me["email"])
    assert await state_of(ring, uuid.UUID(me["id"])) == "active"
    await run_jobs()
    [told] = await mail_to(first_admin)
    assert "is back in Glioma follow-up" in told["Subject"]

    # An annotator waits for nobody, so there is nothing to confirm.
    _, started = await start_over(annotator.http, annotator.id, sessionmaker)
    assert started.status_code == 200, started.text
    assert await state_of(ring, annotator.id) == "active"
    nothing = await superadmin.post(
        f"{console}/members/{annotator.id}/confirm",
        json={"keyGeneration": await generation(str(annotator.id))},
    )
    assert (nothing.status_code, problem_type(nothing)) == (409, "nothing-to-confirm")

    # Reset by an operator, an admin still waits: their email is all it takes to sign in again.
    await ring.resync()
    other = await invited(ring, sign_in, "admin")
    await reset_account_identity(settings, other.email)
    other.http, _ = await sign_in(other.email)
    await set_keys(other.http, Identity())
    assert await state_of(ring, other.id) == "awaiting_key"


async def test_a_superadmin_appoints_an_admin(
    new_project: NewProject, sign_in: SignIn, superadmin: httpx2.AsyncClient
) -> None:
    ring = await server_project(new_project)
    url = f"/v1/admin/projects/{ring.setup.id}/admins"
    email = new_email()
    # Not before one of its admins opened the app: the server could sign nothing.
    early = await superadmin.post(url, json={"email": email})
    assert (early.status_code, problem_type(early)) == (409, "server-not-admin")
    await join_server(ring)
    first_admin = (await ring.admin.get("/v1/me")).json()["email"]
    annotator = await invited(ring, sign_in, "annotator")
    await ring.resync()
    await run_jobs()
    for address in (first_admin, annotator.email):
        await mail_to(address)

    # Its admins cannot do it for themselves this way.
    assert (await ring.admin.post(url, json={"email": email})).status_code == 403

    # Someone without an account: invited as admin, in as they sign up.
    appointed = await superadmin.post(url, json={"email": email.upper()})
    assert appointed.status_code == 200, appointed.text
    await run_jobs()
    [told] = await mail_to(first_admin)
    assert told["Subject"] == "Glioma follow-up has a new admin" and email in told["Text"]
    [asked] = await mail_to(email)
    assert "An operator made you an admin" in asked["Text"] and "it opens" in asked["Text"]
    http, body = await sign_in(email)
    person = Member(http, uuid.UUID(body["user"]["id"]), email, Identity(), uuid.uuid7())
    await set_keys(http, person.identity)
    assert (await opens(ring, person)).members[str(person.id)].role == "admin"

    # A member: gets the role, and everyone who is an admin hears of it.
    promoted = await superadmin.post(url, json={"email": annotator.email})
    assert promoted.status_code == 200, promoted.text
    assert (await opens(ring, annotator)).members[str(annotator.id)].role == "admin"
    assert (await annotator.http.get(ring.url)).json()["membership"]["role"] == "admin"
    await run_jobs()
    [mine] = await mail_to(annotator.email)
    assert mine["Subject"] == "You are now an admin of Glioma follow-up"
    for admin in (first_admin, email):  # Each other admin, the one just appointed included.
        subjects = [mail["Subject"] for mail in await mail_to(admin)]
        assert subjects.count("Glioma follow-up has a new admin") == 1
    again = await superadmin.post(url, json={"email": annotator.email})
    assert (again.status_code, problem_type(again)) == (409, "already-admin")

    # Someone invited with another role and not in yet: that invitation gives way.
    await ring.resync()
    pending = new_email()
    response, old_invitation = await ring.invite(pending, "viewer")
    assert response.status_code == 201, response.text
    assert (await superadmin.post(url, json={"email": pending})).status_code == 200
    state = await ring.state()
    assert state.invitations[str(old_invitation)].status == "revoked"
    http, body = await sign_in(pending)
    late = Member(http, uuid.UUID(body["user"]["id"]), pending, Identity(), uuid.uuid7())
    await set_keys(http, late.identity)
    assert (await opens(ring, late)).members[str(late.id)].role == "admin"

    # Both chains say who did it.
    assert (await audit_actions(ring.admin, ring.url)).count("member.appoint") == 3
    instance = (await superadmin.get("/v1/admin/audit?order=desc&limit=10")).json()
    assert "member.appoint" in {event["action"] for event in instance}


async def test_the_server_shares_the_key_with_a_full_access_processor(
    new_project: NewProject,
    settings: Settings,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    """Whatever the log gives full access gets the key from the server, once, and only that."""
    ring = await server_project(new_project)
    keys = {access: Identity() for access in ("full-project", "per-job")}
    ids = {access: uuid.uuid7() for access in keys}
    async with sessionmaker() as db:
        project = await db.get_one(Project, ring.setup.id, with_for_update=True)
        for access, identity in keys.items():
            signed = ring.sign(
                "processor",
                processorId=str(ids[access]),
                entryId="seg",
                descriptorSha256=bytes(32),
                x25519=identity.x25519,
                ed25519=identity.ed25519,
                access=access,
            )
            body = log.SignedRecord.model_validate(signed)
            admin = await db.get_one(User, ring.setup.admin_id)
            state = await log.append(db, project, body, log.decode(body, project, admin))
        rules = policy.policy_of(state)
        await rules.share_with_processors(db, settings, project, state)
        await rules.share_with_processors(db, settings, project, state)
        await db.commit()
        wraps = {
            row.recipient_id: row.key
            for row in await db.scalars(select(KeyWrap).where(KeyWrap.project_id == project.id))
        }
    assert ids["per-job"] not in wraps
    opened = open_epoch_chain(
        ring.setup.id,
        bytes(keys["full-project"].encryption),
        EpochWrap(1, wraps[ids["full-project"]], []),
        state.epochs,
        root=state.root,
    )
    assert opened[1].private_key == bytes(ring.epochs[1])
    assert (await audit_actions(ring.admin, ring.url)).count("processor.wrap") == 1


async def test_only_the_records_that_make_the_server_an_admin(new_project: NewProject) -> None:
    ring = await server_project(new_project)
    other = Identity()
    for changed, status, slug in (
        ({"invitation": {"email": "someone@example.org"}}, 422, "record-rejected"),
        ({"invitation": {"role": "viewer"}}, 422, "record-rejected"),
        ({"binding": {"userId": str(uuid.uuid7())}}, 422, "record-rejected"),
        # Under the project's ID but with other keys: replay refuses.
        ({"binding": {"x25519": other.x25519, "ed25519": other.ed25519}}, 422, "record-rejected"),
    ):
        body = {"records": await records(ring, **changed)}
        refused = await ring.admin.post(f"{ring.url}/server-admin", json=body)
        assert (refused.status_code, problem_type(refused)) == (status, slug)
        await ring.resync()
    assert (await ring.project())["serverAdmin"] is False


# --- End-to-end encrypted projects ------------------------------------------------------------


async def test_the_server_is_no_admin_of_an_end_to_end_project(
    new_project: NewProject,
    sign_in: SignIn,
    superadmin: httpx2.AsyncClient,
    settings: Settings,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    """Nothing the server newly does works there, though every column says the project is open and
    the server is its admin."""
    ring = Keyring(await new_project())
    await ring.rotate()
    member = await ring.join(sign_in, "annotator")
    waiting = await invited(ring, sign_in, "annotator")
    admin = await invited(ring, sign_in, "admin")
    head = (await ring.state()).head_seq

    async def refuses() -> None:
        response = await ring.admin.post(
            f"{ring.url}/server-admin", json={"records": await records(ring)}
        )
        assert (response.status_code, problem_type(response)) == (409, "project-not-open")
        await ring.resync()
        appointed = await superadmin.post(
            f"/v1/admin/projects/{ring.setup.id}/admins", json={"email": new_email()}
        )
        assert (appointed.status_code, problem_type(appointed)) == (409, "project-not-open")
        for person in (waiting, admin):
            confirmed = await superadmin.post(
                f"/v1/admin/projects/{ring.setup.id}/members/{person.id}/confirm",
                json={"keyGeneration": 1},
            )
            assert (confirmed.status_code, problem_type(confirmed)) == (409, "project-not-open")
        # The only admin still cannot start over, and nobody who waits gets in.
        _, refused = await start_over(ring.admin, ring.setup.admin_id, sessionmaker)
        assert (refused.status_code, problem_type(refused)) == (409, "last-admin")
        await run_jobs()
        for person in (waiting, admin):
            await person.http.get("/v1/me/invitations")
            assert await state_of(ring, person.id) == "awaiting_key"
            assert (await person.http.get(f"{ring.url}/wrap")).status_code == 404

    await refuses()
    async with sessionmaker() as db:
        lie = {"encryption": "server", "open": True, "server_admin_at": func.now()}
        await db.execute(update(Project).where(Project.id == ring.setup.id).values(**lie))
        await db.commit()
    await refuses()

    # A member who starts over waits for an admin and a safety code, as before.
    _, started = await start_over(member.http, member.id, sessionmaker)
    assert started.status_code == 200, started.text
    await run_jobs()
    assert await state_of(ring, member.id) == "awaiting_key"
    late = await superadmin.post(
        f"/v1/admin/projects/{ring.setup.id}/members/{member.id}/confirm",
        json={"keyGeneration": 2},
    )
    assert (late.status_code, problem_type(late)) == (409, "project-not-open")
    # A removal still rotates, an admission still carries its wrap.
    removal = ring.sign("removal", advance=False, subjectId=str(member.id))
    response = await ring.admin.post(f"{ring.url}/removals", json={"record": removal})
    assert (response.status_code, problem_type(response)) == (422, "rotation-required")
    record = ring.sign(
        "member-key",
        advance=False,
        userId=str(waiting.id),
        invitationId=str(waiting.invitation_id),
        x25519=waiting.identity.x25519,
        ed25519=waiting.identity.ed25519,
    )
    response = await ring.admin.post(
        f"{ring.url}/members/{waiting.id}/key", json={"record": record}
    )
    assert (response.status_code, problem_type(response)) == (422, "wrap-required")

    # Records the server signs are refused by the log itself, before any client sees them.
    async with sessionmaker() as db:
        project = await db.get_one(Project, ring.setup.id, with_for_update=True)
        state = await log.log_state(db, project.id)
        assert state is not None
        seed = escrow.signer_seed(settings)
        assert seed is not None
        for type_, fields in (
            ("member-key", {"userId": str(member.id), "invitationId": None}),
            ("escrow-admission", {"userId": str(waiting.id)}),
        ):
            keys = {"x25519": waiting.identity.x25519, "ed25519": waiting.identity.ed25519}
            body = {**fields, **keys}
            if type_ == "escrow-admission":
                body["invitationId"] = str(waiting.invitation_id)
            forged = Record(
                type_, str(project.id), state.head_seq + 1, state.head_hash, str(project.id), body
            )
            data, signature = sign_record(seed, forged)
            signed = log.SignedRecord(record=data, signature=signature, signer=project.id)
            with pytest.raises(Exception, match=r"not an admin|no escrow signer"):
                await log.append(db, project, signed, forged)
        assert await server.admit_waiting(db, settings, project, state) is state
        assert await escrow.share_with_processors(db, settings, project, state) == []
        await db.rollback()
        stored = await db.scalar(
            select(func.count())
            .select_from(LogRecord)
            .where(LogRecord.project_id == ring.setup.id, LogRecord.signer_id.is_(None))
        )
        assert stored == 0
    assert (await ring.state()).head_seq == head


async def test_an_admin_cannot_convert_an_end_to_end_project_even_if_asked(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    """A keyed end-to-end encrypted log takes neither an `escrow` record nor the server as a
    member, so an app that signed them by mistake would change nothing."""
    ring = Keyring(await new_project())
    await ring.rotate()
    keys = await server_keys(ring)
    async with sessionmaker() as db:
        for kind in ("escrow", "escrow-signer", "server"):
            project = await db.get_one(Project, ring.setup.id)
            admin = await db.get_one(User, ring.setup.admin_id)
            if kind == "server":
                signed = await records(ring)
            elif kind == "escrow":
                signed = [ring.sign(kind, x25519=keys["x25519"])]
            else:
                signed = [ring.sign(kind, ed25519=keys["ed25519"])]
            with pytest.raises(Exception, match=r"keyed already|end-to-end|of an open"):
                for each in signed:
                    body = log.SignedRecord.model_validate(each)
                    await log.append(db, project, body, log.decode(body, project, admin))
            await db.rollback()
            await ring.resync()
    assert (await ring.state()).escrow is None


async def test_a_browsers_rotation_still_works(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    """It wraps the new key to the server as to any member of the log, though no membership row
    names the server."""
    ring = await server_project(new_project)
    await join_server(ring)
    async with sessionmaker() as db:
        rows = await db.scalar(
            select(func.count())
            .select_from(Membership)
            .where(Membership.project_id == ring.setup.id)
        )
    assert rows == 1
    body = await escrowed(ring, (await server_keys(ring))["x25519"])
    assert str(ring.setup.id) in {wrap["recipientId"] for wrap in body["wraps"]}
    response = await ring.admin.post(f"{ring.url}/epochs", json=body)
    assert response.status_code == 201, response.text
