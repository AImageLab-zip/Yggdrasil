"""Public sign-up (spec §9, ``auth.signup``): off by default, a proof of work per code request,
an emailed code, a demo account within daily limits."""

import hashlib
import re
import uuid
from collections.abc import Iterator
from datetime import timedelta
from typing import Any

import httpx2
import pytest
from conftest import ClientFactory, CodeReader, SignIn, create_user
from fastapi import FastAPI
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ygg_api import jobs
from ygg_api.auth import signup
from ygg_api.auth.models import AccountTier, UserStatus
from ygg_api.auth.sessions import get_app_settings, now
from ygg_api.auth.users import TERMS_VERSION
from ygg_api.settings import Settings

MAILPIT = "http://127.0.0.1:8025/api/v1"


OPEN = {
    "public_sign_up": True,
    "sign_up_proof_difficulty": 2000,
    # The texts people are shown: without them, sign-up stays closed (``test_legal_texts``).
    "privacy_url": "https://example.org/privacy",
    "terms_url": "https://example.org/terms",
}


def new_email() -> str:
    return f"signup-{uuid.uuid4().hex[:10]}@example.org"


@pytest.fixture
def sign_up_open(app: FastAPI, settings: Settings) -> Iterator[Settings]:
    """Sign-up on, with an easy proof of work."""
    changed = settings.model_copy(update=OPEN)
    app.dependency_overrides[get_app_settings] = lambda: changed
    yield changed
    app.dependency_overrides.pop(get_app_settings)


def solve(challenge: dict[str, Any]) -> dict[str, Any]:
    """What the browser does: try every number up to `maxNumber`."""
    assert challenge["algorithm"] == "SHA-256"
    salt = challenge["salt"]
    for number in range(challenge["maxNumber"] + 1):
        if hashlib.sha256(f"{salt}{number}".encode()).hexdigest() == challenge["challenge"]:
            return {"salt": salt, "number": number, "signature": challenge["signature"]}
    raise AssertionError("unsolvable challenge")


async def proof(http: httpx2.AsyncClient) -> dict[str, Any]:
    response = await http.get("/v1/auth/sign-up/challenge")
    assert response.status_code == 200, response.text
    return solve(response.json())


async def ask_code(
    http: httpx2.AsyncClient, email: str, proof: dict[str, Any] | None
) -> httpx2.Response:
    body: dict[str, Any] = {"email": email, "purpose": "sign-up"}
    if proof is not None:
        body["proof"] = proof
    return await http.post("/v1/auth/otp", json=body)


async def sign_up(http: httpx2.AsyncClient, email: str, queued_code: CodeReader) -> httpx2.Response:
    assert (await ask_code(http, email, await proof(http))).status_code == 202
    return await http.post(
        "/v1/auth/otp/verify",
        json={"email": email, "purpose": "sign-up", "code": await queued_code(email)},
    )


def problem(response: httpx2.Response) -> str:
    return str(response.json()["type"]).removeprefix("urn:ygg:problem:")


async def test_sign_up_is_closed_by_default(client: httpx2.AsyncClient) -> None:
    info = await client.get("/v1/instance")
    assert info.json()["publicSignUp"] is False
    challenge = await client.get("/v1/auth/sign-up/challenge")
    assert challenge.status_code == 404
    assert problem(challenge) == "sign-up-closed"
    fake = {"salt": f"{'0' * 24}.1700000000", "number": 0, "signature": "0" * 64}
    refused = await ask_code(client, new_email(), fake)
    assert refused.status_code == 404
    assert problem(refused) == "sign-up-closed"


async def test_a_new_address_gets_a_demo_account(
    sign_up_open: Settings,
    client: httpx2.AsyncClient,
    queued_code: CodeReader,
    superadmin: httpx2.AsyncClient,
) -> None:
    assert (await client.get("/v1/instance")).json()["publicSignUp"] is True
    email = new_email()
    response = await sign_up(client, email, queued_code)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["purpose"] == "sign-up"
    assert body["created"] is True
    assert body["user"]["tier"] == "demo"
    # The web app asks for the profile and the terms next.
    assert body["user"]["profile"] is None
    assert body["user"]["termsAcceptedAt"] is None
    me = (await client.get("/v1/me")).json()
    assert me["email"] == email
    assert me["tier"] == "demo"
    # Demo accounts see only projects they are invited to: none.
    assert (await client.get("/v1/projects")).json() == []
    listed = await superadmin.get("/v1/admin/users", params={"tier": "demo"})
    assert [user["email"] for user in listed.json()] == [email]


FORM = {
    "givenName": " Ada ",
    "familyName": "Lovelace",
    "institution": "University of Modena",
    "termsVersion": TERMS_VERSION,
}


async def test_the_page_asked_for_everything_before_the_code(
    sign_up_open: Settings, client: httpx2.AsyncClient, queued_code: CodeReader
) -> None:
    """The profile, the terms and the box about updates go to the account once the code opened its
    session; the kind of affiliation is not asked."""
    body = (await sign_up(client, new_email(), queued_code)).json()
    assert body["user"]["asksAffiliation"] is False
    old = await client.post("/v1/me/sign-up", json={**FORM, "termsVersion": "2020-01"})
    assert (old.status_code, problem(old)) == (409, "terms-outdated")
    assert (await client.get("/v1/me")).json()["profile"] is None

    done = await client.post("/v1/me/sign-up", json=FORM)
    assert done.status_code == 200, done.text
    me = done.json()
    assert me == (await client.get("/v1/me")).json()
    assert me["profile"] == {
        "givenName": "Ada",
        "familyName": "Lovelace",
        "affiliation": None,
        "institution": "University of Modena",
    }
    assert me["termsAcceptedAt"] is not None
    # Left unticked, the box about updates gives no consent.
    assert me["updates"] == {"wanted": False, "consentedAt": None, "withdrawnAt": None}

    # Sent again (a retry), it changes nothing; ticked, it gives the consent.
    again = {**FORM, "givenName": "Eve", "updates": True}
    later = (await client.post("/v1/me/sign-up", json=again)).json()
    assert later["profile"]["givenName"] == "Ada"
    assert later["termsAcceptedAt"] == me["termsAcceptedAt"]
    assert later["updates"]["wanted"] is True


async def test_an_account_that_existed_keeps_its_profile(
    sign_up_open: Settings,
    client: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> None:
    email = new_email()
    given = now() - timedelta(days=3)
    await create_user(
        sessionmaker,
        email,
        given_name="Grace",
        family_name="Hopper",
        affiliation="clinical",
        institution="Policlinico",
        updates_consented_at=given,
    )
    assert (await sign_up(client, email, queued_code)).json()["created"] is False
    me = (await client.post("/v1/me/sign-up", json=FORM)).json()
    assert me["profile"]["givenName"] == "Grace"
    assert me["profile"]["affiliation"] == "clinical"
    # An unticked box withdraws nothing.
    assert me["updates"]["wanted"] is True and me["updates"]["withdrawnAt"] is None


async def test_the_code_email_reaches_an_address_without_account(
    sign_up_open: Settings, client: httpx2.AsyncClient
) -> None:
    email = new_email()
    assert (await ask_code(client, email, await proof(client))).status_code == 202
    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)
    async with httpx2.AsyncClient(base_url=MAILPIT) as mailpit:
        found = (await mailpit.get("/search", params={"query": f'to:"{email}"'})).json()
        assert found["messages_count"] == 1
        message = (await mailpit.get(f"/message/{found['messages'][0]['ID']}")).json()
        await mailpit.request("DELETE", "/messages", json={"IDs": [message["ID"]]})
    assert message["Subject"] == "Yggdrasil sign-up code"
    assert re.search(r"\b\d{8}\b", message["Text"])


async def test_each_code_request_needs_its_own_proof(
    sign_up_open: Settings, client: httpx2.AsyncClient
) -> None:
    email = new_email()
    missing = await ask_code(client, email, None)
    assert missing.status_code == 400
    assert problem(missing) == "proof-invalid"
    solved = await proof(client)
    wrong = {**solved, "number": solved["number"] + 1}
    assert problem(await ask_code(client, email, wrong)) == "proof-invalid"
    forged = {**solved, "signature": "0" * 64}
    assert problem(await ask_code(client, email, forged)) == "proof-invalid"
    assert (await ask_code(client, email, solved)).status_code == 202
    reused = await ask_code(client, email, solved)
    assert reused.status_code == 400
    assert problem(reused) == "proof-invalid"


async def test_an_expired_challenge_is_refused(
    sign_up_open: Settings, client: httpx2.AsyncClient
) -> None:
    salt = f"{'a' * 24}.{int((now() - timedelta(seconds=1)).timestamp())}"
    challenge = hashlib.sha256(f"{salt}7".encode()).hexdigest()
    stale = {"salt": salt, "number": 7, "signature": signup._sign(sign_up_open, salt, challenge)}
    refused = await ask_code(client, new_email(), stale)
    assert refused.status_code == 400
    assert problem(refused) == "proof-invalid"


async def test_a_spliced_salt_is_refused(
    sign_up_open: Settings, client: httpx2.AsyncClient
) -> None:
    """Audit SEC2-01: moving digits of the number to the salt keeps SHA-256(salt ‖ number), but
    gives another salt (another spent digest) and an expiry far ahead. The signature binds the
    salt, so only the issued one is accepted."""
    solved: dict[str, Any] = {}
    # Two digits at least, the second not 0 (a leading zero would not survive as a number).
    while len(str(solved.get("number", 0))) < 2 or str(solved["number"])[1] == "0":
        solved = await proof(client)
    digits = str(solved["number"])
    spliced = {**solved, "salt": solved["salt"] + digits[0], "number": int(digits[1:])}
    assert problem(await ask_code(client, new_email(), spliced)) == "validation"
    # Were the salt's form not checked, the signature would still not match: it covers the salt.
    same = signup._hash(spliced["salt"], spliced["number"])
    assert same == signup._hash(solved["salt"], solved["number"])
    assert signup._sign(sign_up_open, spliced["salt"], same) != solved["signature"]
    # A salt the server signed whose expiry lies further ahead than a challenge lives is refused.
    far = f"{'b' * 24}.{int((now() + timedelta(days=1)).timestamp())}"
    challenge = hashlib.sha256(f"{far}7".encode()).hexdigest()
    ahead = {"salt": far, "number": 7, "signature": signup._sign(sign_up_open, far, challenge)}
    assert problem(await ask_code(client, new_email(), ahead)) == "proof-invalid"
    assert (await ask_code(client, new_email(), solved)).status_code == 202


async def test_an_existing_account_is_signed_in_unchanged(
    sign_up_open: Settings,
    client: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> None:
    email = new_email()
    await create_user(sessionmaker, email)
    response = await sign_up(client, email, queued_code)
    assert response.status_code == 200, response.text
    assert response.json()["created"] is False
    assert response.json()["user"]["tier"] == "standard"


async def test_a_suspended_account_stays_out(
    sign_up_open: Settings,
    client: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> None:
    email = new_email()
    await create_user(sessionmaker, email, status=UserStatus.SUSPENDED)
    response = await sign_up(client, email, queued_code)
    assert response.status_code == 403
    assert problem(response) == "account-suspended"


async def test_demo_accounts_are_limited_per_network_and_per_day(
    app: FastAPI,
    settings: Settings,
    make_client: ClientFactory,
    queued_code: CodeReader,
) -> None:
    limited = settings.model_copy(
        update={
            **OPEN,
            "sign_up_per_ip": 1,
            "sign_up_per_day": 2,
        }
    )
    app.dependency_overrides[get_app_settings] = lambda: limited
    try:
        async with make_client(ip="198.51.100.1") as first:
            assert (await sign_up(first, new_email(), queued_code)).status_code == 200
            again = await sign_up(first, new_email(), queued_code)
            assert again.status_code == 429
            assert problem(again) == "rate-limited"
        async with make_client(ip="198.51.100.2") as second:
            assert (await sign_up(second, new_email(), queued_code)).status_code == 200
        async with make_client(ip="198.51.100.3") as third:
            full = await sign_up(third, new_email(), queued_code)
            assert full.status_code == 429
    finally:
        app.dependency_overrides.pop(get_app_settings)


async def test_sign_in_codes_still_go_to_accounts_only(
    sign_up_open: Settings, sign_in: SignIn
) -> None:
    """Sign-up does not change sign-in: a demo account signs in like any other."""
    http, body = await sign_in(tier=AccountTier.DEMO)
    assert body["user"]["tier"] == "demo"
    assert (await http.get("/v1/me")).json()["tier"] == "demo"
