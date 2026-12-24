import uuid
from datetime import timedelta

import httpx2
import pytest
from conftest import ClientFactory, SignIn
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_auth_keys import keys

from ygg_api.auth.models import AccessToken, Session, User, UserStatus
from ygg_api.settings import Settings

# The names are part of the contract with browsers: `__Host-` cookies cannot be set by a
# sibling host, nor with a Domain or a narrower Path.
ACCESS = "__Host-ygg_access"
REFRESH = "__Host-ygg_refresh"


def problem_type(response: httpx2.Response) -> str:
    slug: str = response.json()["type"]
    return slug.removeprefix("urn:ygg:problem:")


async def with_cookies(
    make_client: ClientFactory,
    url: str,
    cookies: dict[str, str] | list[tuple[str, str]],
    *,
    method: str = "POST",
) -> httpx2.Response:
    """A request carrying exactly these cookies, from a client with an empty jar."""
    pairs = cookies.items() if isinstance(cookies, dict) else cookies
    header = "; ".join(f"{k}={v}" for k, v in pairs)
    async with make_client() as http:
        return await http.request(method, url, headers={"Cookie": header})


async def test_refresh_rotates_both_tokens(sign_in: SignIn) -> None:
    http, _ = await sign_in()
    first_refresh = http.cookies[REFRESH]
    first_access = http.cookies[ACCESS]

    response = await http.post("/v1/auth/refresh")

    assert response.status_code == 204, response.text
    assert response.cookies[REFRESH] != first_refresh
    assert response.cookies[ACCESS] != first_access
    assert (await http.get("/v1/me")).status_code == 200


async def test_rotated_token_works_within_grace_without_rotating_again(
    sign_in: SignIn, make_client: ClientFactory
) -> None:
    http, _ = await sign_in()
    old = http.cookies[REFRESH]
    assert (await http.post("/v1/auth/refresh")).status_code == 204

    concurrent = await with_cookies(make_client, "/v1/auth/refresh", {REFRESH: old})

    assert concurrent.status_code == 204
    assert ACCESS in concurrent.cookies
    assert REFRESH not in concurrent.cookies  # the browser already holds the new one
    assert (await http.post("/v1/auth/refresh")).status_code == 204


async def test_reuse_after_grace_revokes_the_session(
    sign_in: SignIn,
    make_client: ClientFactory,
    sessionmaker: async_sessionmaker[AsyncSession],
) -> None:
    http, _ = await sign_in()
    old = http.cookies[REFRESH]
    assert (await http.post("/v1/auth/refresh")).status_code == 204
    async with sessionmaker() as db:
        await db.execute(update(Session).values(rotated_at=func.now() - timedelta(seconds=31)))
        await db.commit()

    reused = await with_cookies(make_client, "/v1/auth/refresh", {REFRESH: old})

    assert reused.status_code == 401
    assert problem_type(reused) == "refresh-token-reused"
    assert any(c.startswith(f'{REFRESH}=""') for c in reused.headers.get_list("set-cookie"))
    current = await http.post("/v1/auth/refresh")
    assert current.status_code == 401
    assert problem_type(current) == "session-expired"
    assert (await http.get("/v1/me")).status_code == 401


async def test_a_token_two_rotations_old_revokes_the_session(
    sign_in: SignIn, make_client: ClientFactory
) -> None:
    """Audit SEC2-02: a copy refreshed twice leaves the owner's token two rotations behind; it
    must still close the session, not just sign the owner out."""
    owner, _ = await sign_in()
    stolen = owner.cookies[REFRESH]
    copy = stolen
    for _ in range(2):
        rotated = await with_cookies(make_client, "/v1/auth/refresh", {REFRESH: copy})
        assert rotated.status_code == 204
        copy = rotated.cookies[REFRESH]
    access = rotated.cookies[ACCESS]
    me = await with_cookies(make_client, "/v1/me", {ACCESS: access}, method="GET")
    assert me.status_code == 200

    reused = await with_cookies(make_client, "/v1/auth/refresh", {REFRESH: stolen})

    assert reused.status_code == 401
    assert problem_type(reused) == "refresh-token-reused"
    me = await with_cookies(make_client, "/v1/me", {ACCESS: access}, method="GET")
    assert me.status_code == 401
    again = await with_cookies(make_client, "/v1/auth/refresh", {REFRESH: copy})
    assert problem_type(again) == "session-expired"


async def test_a_forged_session_token_revokes_nothing(
    sign_in: SignIn, make_client: ClientFactory
) -> None:
    http, _ = await sign_in()
    session_id = http.cookies[REFRESH].split(".", 1)[0]
    forged = f"{session_id}.{'A' * 43}.{'B' * 43}"
    refused = await with_cookies(make_client, "/v1/auth/refresh", {REFRESH: forged})
    assert problem_type(refused) == "session-expired"
    assert (await http.post("/v1/auth/refresh")).status_code == 204


async def test_a_session_ends_at_its_maximum_age_however_often_refreshed(
    sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession], settings: Settings
) -> None:
    """Audit SEC2-03: refreshes push the idle deadline, never past the absolute one."""
    http, me = await sign_in()
    user_id = me["user"]["id"]
    almost = timedelta(seconds=settings.session_max_ttl_seconds - 60)
    async with sessionmaker() as db:
        await db.execute(
            update(Session).where(Session.user_id == user_id).values(created_at=func.now() - almost)
        )
        await db.commit()

    assert (await http.post("/v1/auth/refresh")).status_code == 204
    async with sessionmaker() as db:
        row = await db.scalar(select(Session).where(Session.user_id == user_id))
        assert row is not None
        assert row.expires_at <= row.created_at + timedelta(
            seconds=settings.session_max_ttl_seconds
        )
        # Opened longer ago than the maximum, its idle deadline still ahead.
        await db.execute(
            update(Session)
            .where(Session.user_id == user_id)
            .values(created_at=func.now() - almost - timedelta(seconds=120))
        )
        await db.commit()
    expired = await http.post("/v1/auth/refresh")
    assert expired.status_code == 401
    assert problem_type(expired) == "session-expired"


async def test_unknown_refresh_token_is_refused(make_client: ClientFactory) -> None:
    async with make_client() as http:
        missing = await http.post("/v1/auth/refresh")
    forged = await with_cookies(make_client, "/v1/auth/refresh", {REFRESH: "forged"})
    assert missing.status_code == forged.status_code == 401
    assert problem_type(forged) == "session-expired"


async def test_expired_access_token_is_refused_until_refresh(
    sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    http, _ = await sign_in()
    async with sessionmaker() as db:
        await db.execute(update(AccessToken).values(expires_at=func.now()))
        await db.commit()

    expired = await http.get("/v1/me")
    assert expired.status_code == 401
    assert problem_type(expired) == "unauthenticated"
    assert (await http.post("/v1/auth/refresh")).status_code == 204
    assert (await http.get("/v1/me")).status_code == 200


async def test_logout_ends_the_session(sign_in: SignIn, make_client: ClientFactory) -> None:
    http, _ = await sign_in()
    refresh = http.cookies[REFRESH]

    response = await http.post("/v1/auth/logout")

    assert response.status_code == 204
    assert ACCESS not in http.cookies
    assert REFRESH not in http.cookies
    assert (await http.get("/v1/me")).status_code == 401
    refused = await with_cookies(make_client, "/v1/auth/refresh", {REFRESH: refresh})
    # Signed out by its person, not by an operator.
    assert (refused.status_code, refused.json()["type"]) == (401, "urn:ygg:problem:session-expired")
    assert (await http.post("/v1/auth/logout")).status_code == 204  # idempotent


async def test_devices_are_listed_and_revocable(sign_in: SignIn) -> None:
    laptop, body = await sign_in()
    phone, _ = await sign_in(body["user"]["email"])
    stranger, _ = await sign_in()

    listed = (await laptop.get("/v1/me/sessions")).json()
    assert len(listed) == 2
    assert [s["current"] for s in listed].count(True) == 1
    current = next(s for s in listed if s["current"])
    other = next(s for s in listed if not s["current"])
    assert current["ipPrefix"] == "127.0.0.0/24"
    assert current["userAgent"].startswith("python-httpx")

    assert (await stranger.delete(f"/v1/me/sessions/{other['id']}")).status_code == 404
    assert (await laptop.delete(f"/v1/me/sessions/{other['id']}")).status_code == 204
    assert (await phone.get("/v1/me")).status_code == 401
    assert (await phone.post("/v1/auth/refresh")).status_code == 401
    assert len((await laptop.get("/v1/me/sessions")).json()) == 1

    own = await laptop.delete(f"/v1/me/sessions/{current['id']}")
    assert own.status_code == 204
    assert ACCESS not in laptop.cookies
    assert (await laptop.get("/v1/me")).status_code == 401


async def test_a_session_records_the_device_slot_its_browser_holds(sign_in: SignIn) -> None:
    laptop, body = await sign_in()
    phone, _ = await sign_in(body["user"]["email"])
    stored = keys()
    assert (await laptop.put("/v1/me/keys", json=stored)).status_code == 200
    device, _, password = (slot["id"] for slot in stored["slots"])
    link = "/v1/me/sessions/current/device-slot"

    assert (await phone.put(link, json={"slotId": device})).status_code == 204
    listed = (await laptop.get("/v1/me/sessions")).json()
    assert {s["current"]: s["deviceSlotId"] for s in listed} == {False: device, True: None}

    # Only the account's own device slots: not a password's, not an unknown one.
    for slot in (password, str(uuid.uuid7())):
        refused = await phone.put(link, json={"slotId": slot})
        assert refused.status_code == 422 and problem_type(refused).endswith("slot-unknown")
    assert (await phone.put(link, json={"slotId": None})).status_code == 204
    listed = (await laptop.get("/v1/me/sessions")).json()
    assert all(s["deviceSlotId"] is None for s in listed)


@pytest.mark.parametrize("origin", [None, "https://evil.example", "http://localhost:5174"])
async def test_unsafe_methods_need_the_web_origin(
    make_client: ClientFactory, origin: str | None
) -> None:
    async with make_client(origin=origin) as http:
        refused = await http.post(
            "/v1/auth/otp", json={"email": "a@example.org", "purpose": "sign-in"}
        )
        allowed = await http.get("/v1/health")

    assert refused.status_code == 403
    assert refused.headers["content-type"] == "application/problem+json"
    assert problem_type(refused) == "origin-not-allowed"
    assert "x-request-id" in refused.headers
    assert allowed.status_code == 200


async def test_suspension_blocks_existing_sessions(
    sign_in: SignIn, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    http, body = await sign_in()
    async with sessionmaker() as db:
        await db.execute(
            update(User).where(User.email == body["user"]["email"]).values(status="suspended")
        )
        await db.commit()

    me = await http.get("/v1/me")
    refreshed = await http.post("/v1/auth/refresh")

    assert me.status_code == refreshed.status_code == 403
    assert problem_type(me) == problem_type(refreshed) == "account-suspended"
    async with sessionmaker() as db:
        status = await db.scalar(select(User.status).where(User.email == body["user"]["email"]))
    assert status is UserStatus.SUSPENDED


def set_cookie(response: httpx2.Response, name: str) -> str | None:
    """The response's Set-Cookie line for ``name``, lowercased, if any."""
    return next(
        (c.lower() for c in response.headers.get_list("set-cookie") if c.startswith(f"{name}=")),
        None,
    )


@pytest.mark.parametrize("planted_first", [True, False])
@pytest.mark.parametrize("name", [ACCESS, REFRESH])
async def test_a_duplicated_session_cookie_is_refused(
    sign_in: SignIn, make_client: ClientFactory, name: str, planted_first: bool
) -> None:
    """Two values for one session cookie mean one was planted (cookie tossing, finding H1)."""
    http, _ = await sign_in()
    own = [(ACCESS, http.cookies[ACCESS]), (REFRESH, http.cookies[REFRESH])]
    planted = (name, "planted")
    cookies = [planted, *own] if planted_first else [*own, planted]

    for method, url in (("GET", "/v1/me"), ("POST", "/v1/auth/refresh"), ("GET", "/v1/health")):
        refused = await with_cookies(make_client, url, cookies, method=method)
        assert refused.status_code == 401, (url, refused.text)
        assert problem_type(refused) == "duplicate-cookie"
        # The answer clears the host's own cookies, so the next request carries at most the
        # planted one, which matches no session.
        assert set_cookie(refused, ACCESS) is not None
        assert set_cookie(refused, REFRESH) is not None
    # The same value twice is refused too: the server cannot tell which one it is reading.
    twice = await with_cookies(make_client, "/v1/me", [*own, own[0]], method="GET")
    assert twice.status_code == 401
    assert (await http.get("/v1/me")).status_code == 200


async def test_legacy_cookie_names_no_longer_authenticate_and_are_cleared(
    sign_in: SignIn, make_client: ClientFactory
) -> None:
    http, _ = await sign_in()
    legacy = {"ygg_access": http.cookies[ACCESS], "ygg_refresh": http.cookies[REFRESH]}

    me = await with_cookies(make_client, "/v1/me", legacy, method="GET")
    refreshed = await with_cookies(make_client, "/v1/auth/refresh", legacy)

    assert me.status_code == refreshed.status_code == 401
    for response in (me, refreshed):
        for name, path in (("ygg_access", "/v1"), ("ygg_refresh", "/v1/auth")):
            cleared = set_cookie(response, name)
            assert cleared is not None, response.headers
            assert "max-age=0" in cleared
            assert f"path={path};" in cleared or cleared.endswith(f"path={path}")
    plain = await with_cookies(make_client, "/v1/health", {}, method="GET")
    assert set_cookie(plain, "ygg_access") is None


async def test_an_identity_reset_ends_every_session(
    sign_in: SignIn, superadmin: httpx2.AsyncClient, settings: Settings
) -> None:
    """L11: a thief's session does not outlive the reset meant to stop them."""
    from ygg_api.admin import reset_account_identity

    owner, body = await sign_in()
    thief, _ = await sign_in(body["user"]["email"])
    give = await owner.put("/v1/me/keys", json=keys())
    assert give.status_code == 200, give.text

    reset = await superadmin.post(f"/v1/admin/users/{body['user']['id']}/reset-identity")
    assert reset.status_code == 200, reset.text

    for http in (owner, thief):
        assert (await http.get("/v1/me")).status_code == 401
        assert (await http.post("/v1/auth/refresh")).status_code == 401
        assert (await http.put("/v1/me/keys", json=keys())).status_code == 401
    assert (await superadmin.get("/v1/me")).status_code == 200

    # The operator's command does the same.
    again, _ = await sign_in(body["user"]["email"])
    assert (await again.put("/v1/me/keys", json=keys())).status_code == 200
    await reset_account_identity(settings, body["user"]["email"])
    assert (await again.get("/v1/me")).status_code == 401


async def test_sign_out_everywhere_else(sign_in: SignIn) -> None:
    laptop, body = await sign_in()
    phone, _ = await sign_in(body["user"]["email"])
    tablet, _ = await sign_in(body["user"]["email"])
    stranger, _ = await sign_in()

    response = await laptop.post("/v1/me/sessions/sign-out-others")

    assert response.status_code == 204
    for http in (phone, tablet):
        assert (await http.get("/v1/me")).status_code == 401
        assert (await http.post("/v1/auth/refresh")).status_code == 401
    listed = (await laptop.get("/v1/me/sessions")).json()
    assert [s["current"] for s in listed] == [True]
    assert (await stranger.get("/v1/me")).status_code == 200
