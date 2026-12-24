"""What the second sign-in step starts from: once an admin turns it on it counts, whoever did it,
and what an emailed code alone could have made before is gone (``auth.assurance``)."""

import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2
import pytest
from conftest import WEB_ORIGIN, ClientFactory, CodeReader, NewProject, SignIn
from signing import Identity
from sqlalchemy import select
from test_auth_keys import identity_keys, problem_type, signed_change
from test_auth_passkeys import passkey_sign_in
from test_auth_passkeys import register as register_passkey
from test_members import Keyring
from test_second_step import (
    Sessions,
    account,
    change,
    emailed,
    problem,
    queued,
    set_up,
    totp,
    unchanged,
)
from test_server_admin import start_over
from webauthn_soft import SoftAuthenticator

from ygg_api.auth import passkeys, sessions
from ygg_api.auth.models import RecoveryCode

CONSOLE = "/v1/admin/users"


def made_keys(identity: Identity) -> dict[str, Any]:
    """Keys as an app makes them first: opened by this browser alone."""
    body = identity_keys(identity)
    return {**body, "slots": [s for s in body["slots"] if s["kind"] == "device"]}


class Owner:
    """An admin with keys, signed in where they are unlocked."""

    def __init__(self, http: httpx2.AsyncClient, user: dict[str, Any]) -> None:
        self.http, self.id, self.email = http, str(user["id"]), str(user["email"])
        self.identity = Identity()

    async def set_keys(self) -> None:
        kept = await self.http.put("/v1/me/keys", json=made_keys(self.identity))
        assert kept.status_code == 200, kept.text

    async def proof(self) -> str:
        return unchanged(self.identity, self.id, (await self.http.get("/v1/me/keys")).json())


@pytest.fixture
async def owner(sign_in: SignIn) -> Owner:
    http, body = await sign_in(is_superadmin=True)
    found = Owner(http, body["user"])
    await found.set_keys()
    return found


async def overdue(sessionmaker: Sessions, email: str) -> None:
    await change(sessionmaker, email, second_step_due=datetime.now(UTC) - timedelta(minutes=1))


async def passes(
    http: httpx2.AsyncClient, email: str, queued_code: CodeReader, code: str
) -> httpx2.Response:
    needed = (await emailed(http, email, queued_code)).json()
    assert needed["purpose"] == "second-step", needed
    return await http.post("/v1/auth/second-step", json={"token": needed["token"], "code": code})


# --- Once it is on, it counts --------------------------------------------------------------------


async def test_past_the_deadline_nobody_is_asked_whose_step_it_is(
    new_project: NewProject, sessionmaker: Sessions
) -> None:
    """Turned on late and with the keys locked: the Console and the project answer at once."""
    ring = Keyring(await new_project())
    await ring.rotate()
    http = ring.admin
    email = (await http.get("/v1/me")).json()["email"]
    await change(sessionmaker, email, is_superadmin=True)
    await overdue(sessionmaker, email)
    assert problem(await http.get(CONSOLE)) == "second-step-setup"
    await set_up(http)
    assert (await http.get("/v1/me")).json()["secondStep"] == {
        "on": True,
        "due": None,
        "required": False,
    }
    for path in (CONSOLE, f"{ring.url}/members", f"{ring.url}/audit"):
        assert (await http.get(path)).status_code == 200


async def test_a_step_an_earlier_release_left_to_be_confirmed_counts(
    owner: Owner, sessionmaker: Sessions
) -> None:
    await change(
        sessionmaker,
        owner.email,
        second_step_at=datetime.now(UTC) - timedelta(days=2),
        second_step_due=datetime.now(UTC) - timedelta(days=1),
        second_step_proven=False,
    )
    assert (await owner.http.get(CONSOLE)).status_code == 200


async def test_in_an_end_to_end_encrypted_project_it_opens_nothing(
    new_project: NewProject, sign_in: SignIn, sessionmaker: Sessions
) -> None:
    """Whoever holds an admin's mailbox turns the step on and starts over: there, only another
    admin's app lets the new keys in, after comparing a safety code."""
    ring = Keyring(await new_project())
    await ring.rotate()
    second = await ring.join(sign_in, "admin")
    assert (await second.http.get(f"{ring.url}/wrap")).status_code == 200
    await set_up(second.http)
    _, started = await start_over(second.http, second.id, sessionmaker)
    assert started.status_code == 200, started.text
    assert (await account(sessionmaker, second.email)).keys_vouched is True
    [waiting] = (await second.http.get("/v1/me/invitations")).json()
    assert waiting["state"] == "awaiting_key"
    assert (await second.http.get(f"{ring.url}/wrap")).status_code == 404


# --- What was made before the owner turned it on -------------------------------------------------


async def test_a_passkey_the_owner_did_not_use_is_gone_once_the_step_is_on(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    theirs = SoftAuthenticator(WEB_ORIGIN)
    async with make_client(ip="10.7.0.3") as thief:
        await emailed(thief, owner.email, queued_code)
        assert (await register_passkey(thief, theirs)).status_code == 201
    # It is told as it happens.
    kinds = [s["kind"] for s in await queued(sessionmaker, "auth.send_second_step_email")]
    assert kinds == ["keys", "passkey-added"]
    await set_up(owner.http, keysProof=await owner.proof())
    async with make_client(ip="10.7.0.4") as thief:
        assert (await passkey_sign_in(thief, theirs)).status_code == 400


async def test_a_session_from_before_ends_once_the_step_is_on(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    theirs = SoftAuthenticator(WEB_ORIGIN)
    async with (
        make_client(ip="10.7.0.5") as mailbox,
        make_client(ip="10.7.0.6") as passkey,
    ):
        await emailed(mailbox, owner.email, queued_code)
        assert (await register_passkey(mailbox, theirs)).status_code == 201
        assert (await passkey_sign_in(passkey, theirs)).status_code == 200
        await set_up(owner.http, keysProof=await owner.proof())
        for thief in (mailbox, passkey):
            assert (await thief.get(CONSOLE)).status_code == 401
            assert (await thief.post("/v1/auth/refresh")).status_code == 401
    assert (await owner.http.get(CONSOLE)).status_code == 200


async def test_turning_it_on_with_a_passkey_takes_that_passkey(
    sign_in: SignIn, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    http, body = await sign_in(is_superadmin=True)
    email = body["user"]["email"]
    laptop, phone, theirs = (SoftAuthenticator(WEB_ORIGIN) for _ in range(3))
    for each in (laptop, phone):
        assert (await register_passkey(http, each)).status_code == 201
    async with make_client(ip="10.7.1.2") as other:
        await emailed(other, email, queued_code)
        assert (await register_passkey(other, theirs)).status_code == 201
        # Another session's passkeys are not this one's: it shows one, or uses its own.
        await http.post("/v1/auth/logout")
    async with make_client(ip="10.7.1.3") as back:
        await emailed(back, email, queued_code)
        refused = await back.post("/v1/me/second-step/passkey", json={})
        assert problem_type(refused) == "confirmation-required"
        started = (await back.post("/v1/me/passkeys/confirm/options")).json()
        assertion = {
            "challengeId": started["challengeId"],
            "credential": phone.authenticate(started["options"]),
        }
        on = await back.post("/v1/me/second-step/passkey", json={"assertion": assertion})
        assert on.status_code == 200, on.text
        assert on.json()["removedPasskeys"] == ["Laptop", "Laptop"]
        assert len((await back.get("/v1/me/passkeys")).json()) == 1
    for gone in (laptop, theirs):
        async with make_client(ip="10.7.1.4") as fresh:
            assert (await passkey_sign_in(fresh, gone)).status_code == 400
    async with make_client(ip="10.7.1.5") as fresh:
        assert (await passkey_sign_in(fresh, phone)).status_code == 200
    [mail] = [
        s for s in await queued(sessionmaker, "auth.send_second_step_email") if s["kind"] == "on"
    ]
    assert mail["names"] == ["Laptop", "Laptop"]


async def give_slot(
    http: httpx2.AsyncClient, identity: Identity, user_id: str, authenticator: SoftAuthenticator
) -> None:
    """Register a passkey that opens the keys, as the app does while they are unlocked."""
    registered = (await register_passkey(http, authenticator)).json()
    current = (await http.get("/v1/me/keys")).json()
    slot = {
        "id": str(uuid.uuid7()),
        "kind": "passkey-prf",
        "wrapped": current["slots"][0]["wrapped"],
        "credentialId": registered["credentialId"],
    }
    body = {k: current[k] for k in ("x25519", "ed25519", "bundle")}
    slots = [*current["slots"], slot]
    change = signed_change(identity, user_id, current, {**body, "slots": slots})
    kept = await http.put("/v1/me/keys", json=change)
    assert kept.status_code == 200, kept.text


async def test_a_passkey_that_opens_the_keys_and_its_sessions_stay(
    owner: Owner, make_client: ClientFactory
) -> None:
    """Only a change signed by the keys gives a passkey a slot, and this request shows the keys."""
    laptop = SoftAuthenticator(WEB_ORIGIN)
    await give_slot(owner.http, owner.identity, owner.id, laptop)
    async with make_client(ip="10.7.1.6") as desk:
        assert (await passkey_sign_in(desk, laptop)).status_code == 200
        await set_up(owner.http, keysProof=await owner.proof())
        assert (await desk.get("/v1/me")).status_code == 200


async def test_keys_somebody_else_made_first_keep_no_passkey_of_theirs(
    sign_in: SignIn, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    """An admin who has no keys: whoever reads their mailbox makes the first ones, and a passkey
    that opens them. The admin turns the step on without those keys, so nothing of theirs stays."""
    http, body = await sign_in(is_superadmin=True)
    user_id, email = body["user"]["id"], body["user"]["email"]
    passkey, mine = SoftAuthenticator(WEB_ORIGIN), Identity()
    async with make_client(ip="10.7.1.7") as thief:
        await emailed(thief, email, queued_code)
        assert (await thief.put("/v1/me/keys", json=made_keys(mine))).status_code == 200
        await give_slot(thief, mine, user_id, passkey)
    kinds = [s["kind"] for s in await queued(sessionmaker, "auth.send_second_step_email")]
    assert kinds == ["keys", "passkey-added"]
    await set_up(http)
    async with make_client(ip="10.7.1.8") as thief:
        assert (await passkey_sign_in(thief, passkey)).status_code == 400


async def test_only_admins_turn_it_on(
    sign_in: SignIn, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    """Nobody asks others for it, and a mailbox thief who turned it on would lock them out."""
    http, body = await sign_in()
    email, laptop = body["user"]["email"], SoftAuthenticator(WEB_ORIGIN)
    assert (await register_passkey(http, laptop)).status_code == 201
    async with make_client(ip="10.7.2.4") as thief:
        await emailed(thief, email, queued_code)
        for path in ("authenticator/options", "passkey"):
            refused = await thief.post(f"/v1/me/second-step/{path}", json={})
            assert problem(refused) == "second-step-admins-only"
    assert (await http.get("/v1/me")).status_code == 200
    async with make_client(ip="10.7.2.5") as fresh:
        assert (await passkey_sign_in(fresh, laptop)).status_code == 200
    # Somebody who was an admin when they turned it on goes on with it, and may change it.
    await change(sessionmaker, email, is_superadmin=True)
    await set_up(http)
    await change(sessionmaker, email, is_superadmin=False)
    secret, codes = await set_up(http)
    assert codes is None
    async with make_client(ip="10.7.2.6") as fresh:
        assert (await passes(fresh, email, queued_code, totp(secret))).status_code == 200


# --- Resets and races -----------------------------------------------------------------------------


async def test_a_reset_leaves_an_admin_no_time_without_it(
    owner: Owner,
    sign_in: SignIn,
    make_client: ClientFactory,
    queued_code: CodeReader,
    sessionmaker: Sessions,
) -> None:
    other, body = await sign_in(is_superadmin=True)
    await set_up(other)
    secret, _ = await set_up(owner.http, keysProof=await owner.proof())
    done = await owner.http.post(
        f"/v1/admin/users/{body['user']['id']}/second-step/reset", json={"code": totp(secret)}
    )
    assert done.status_code == 200, done.text
    async with make_client(ip="10.7.0.10") as thief:
        opened = (await emailed(thief, body["user"]["email"], queued_code)).json()
        assert opened["user"]["secondStep"]["required"] is True
        assert problem(await thief.get(CONSOLE)) == "second-step-setup"


async def test_two_set_ups_at_once_leave_one_working_set_of_codes(
    owner: Owner, sessionmaker: Sessions
) -> None:
    setups = [
        (await owner.http.post("/v1/me/second-step/authenticator/options")).json() for _ in range(2)
    ]
    answers = await asyncio.gather(
        *(
            owner.http.post(
                "/v1/me/second-step/authenticator",
                json={"setup": each["setup"], "code": totp(each["secret"])},
            )
            for each in setups
        )
    )
    shown = [a.json()["recoveryCodes"] for a in answers if a.status_code == 200]
    assert sum(codes is not None for codes in shown) == 1
    async with sessionmaker() as db:
        assert len(list(await db.scalars(select(RecoveryCode)))) == 8


@pytest.mark.parametrize("meanwhile", ["refreshes", "signs-in"])
async def test_turning_it_on_while_another_browser_refreshes_or_signs_in(
    sign_in: SignIn,
    make_client: ClientFactory,
    queued_code: CodeReader,
    monkeypatch: pytest.MonkeyPatch,
    meanwhile: str,
) -> None:
    """Everything locks the account first, then what belongs to it: nobody waits in a circle."""
    http, body = await sign_in(is_superadmin=True)
    laptop = SoftAuthenticator(WEB_ORIGIN)
    async with make_client(ip="10.7.3.1") as other:
        await emailed(other, body["user"]["email"], queued_code)
        assert (await register_passkey(other, laptop)).status_code == 201
        # The other browser's request has its rows; the set-up comes in between.
        where, step = (
            (sessions, "record_activity")
            if meanwhile == "refreshes"
            else (passkeys, "start_session")
        )
        unhurried, begun = getattr(where, step), asyncio.Event()

        async def slow(*args: Any, **kwargs: Any) -> Any:
            begun.set()
            await asyncio.sleep(0.3)
            return await unhurried(*args, **kwargs)

        started = (await http.post("/v1/me/second-step/authenticator/options")).json()
        monkeypatch.setattr(where, step, slow)

        async def turn_on() -> httpx2.Response:
            await begun.wait()
            return await http.post(
                "/v1/me/second-step/authenticator",
                json={"setup": started["setup"], "code": totp(started["secret"])},
            )

        request = (
            other.post("/v1/auth/refresh")
            if meanwhile == "refreshes"
            else passkey_sign_in(other, laptop)
        )
        first, second = await asyncio.gather(turn_on(), request)
        assert first.status_code == 200, first.text
        assert second.status_code < 500, second.text
        # Whichever came first, that browser is signed out: this set-up did not use its passkey.
        assert (await other.get("/v1/me")).status_code == 401


async def test_adding_a_passkey_again_never_replaces_the_one_that_opens_the_keys(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    """An authenticator keeps one passkey per account: making it again drops the one a key slot
    names, for some people the only way to their keys. It needs the keys open."""
    laptop = SoftAuthenticator(WEB_ORIGIN)
    async with make_client(ip="10.7.4.1") as desk:
        await emailed(desk, owner.email, queued_code)
        await give_slot(desk, owner.identity, owner.id, laptop)
    await set_up(owner.http)  # The keys are not shown: the passkey goes, its slot stays.
    options = "/v1/me/passkeys/options"
    assert problem(await owner.http.post(options)) == "unlock-first"
    junk = unchanged(Identity(), owner.id, (await owner.http.get("/v1/me/keys")).json())
    assert problem(await owner.http.post(options, json={"keysProof": junk})) == "unlock-first"
    again = await owner.http.post(options, json={"keysProof": await owner.proof()})
    assert again.status_code == 200, again.text
    assert again.json()["options"]["excludeCredentials"] == []
