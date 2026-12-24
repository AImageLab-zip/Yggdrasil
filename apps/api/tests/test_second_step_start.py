"""What the second sign-in step starts from: once an admin turns it on it counts, whoever did it,
and what an emailed code alone could have made before is gone (``auth.assurance``)."""

import asyncio
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2
import pytest
from conftest import ClientFactory, CodeReader, NewProject, SignIn
from signing import Identity
from sqlalchemy import select
from test_auth_keys import identity_keys
from test_members import Keyring
from test_second_step import (
    Sessions,
    account,
    change,
    emailed,
    problem,
    set_up,
    totp,
)
from test_server_admin import start_over

from ygg_api.auth import otp, sessions
from ygg_api.auth.models import RecoveryCode

CONSOLE = "/v1/admin/users"


class Owner:
    """An admin with keys, signed in where they are unlocked."""

    def __init__(self, http: httpx2.AsyncClient, user: dict[str, Any]) -> None:
        self.http, self.id, self.email = http, str(user["id"]), str(user["email"])

    async def set_keys(self) -> None:
        kept = await self.http.put("/v1/me/keys", json=identity_keys(Identity()))
        assert kept.status_code == 200, kept.text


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
        "replacesPasskey": False,
    }
    for path in (CONSOLE, f"{ring.url}/members", f"{ring.url}/audit"):
        assert (await http.get(path)).status_code == 200


async def test_a_step_an_earlier_release_left_to_be_confirmed_counts(
    owner: Owner, sessionmaker: Sessions
) -> None:
    await set_up(owner.http)
    assert (await account(sessionmaker, owner.email)).second_step_proven is False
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


async def test_a_session_from_before_ends_once_the_step_is_on(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    async with make_client(ip="10.7.0.5") as thief:
        await emailed(thief, owner.email, queued_code)
        await set_up(owner.http)
        assert (await thief.get(CONSOLE)).status_code == 401
        assert (await thief.post("/v1/auth/refresh")).status_code == 401
    assert (await owner.http.get(CONSOLE)).status_code == 200


async def test_only_admins_turn_it_on(
    sign_in: SignIn, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    """Nobody asks others for it, and a mailbox thief who turned it on would lock them out."""
    http, body = await sign_in()
    email = body["user"]["email"]
    async with make_client(ip="10.7.2.4") as thief:
        await emailed(thief, email, queued_code)
        refused = await thief.post("/v1/me/second-step/authenticator/options")
        assert problem(refused) == "second-step-admins-only"
    assert (await http.get("/v1/me")).status_code == 200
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
    secret, _ = await set_up(owner.http)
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
    email = body["user"]["email"]
    async with make_client(ip="10.7.3.1") as other:
        if meanwhile == "refreshes":
            await emailed(other, email, queued_code)
        # The other browser's request has its rows; the set-up comes in between.
        where, step = (
            (sessions, "record_activity") if meanwhile == "refreshes" else (otp, "start_session")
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
            else emailed(other, email, queued_code)
        )
        first, second = await asyncio.gather(turn_on(), request)
        assert first.status_code == 200, first.text
        assert second.status_code < 500, second.text
        # That browser is signed out: the emailed code alone had opened it.
        assert (await other.get("/v1/me")).status_code == 401
