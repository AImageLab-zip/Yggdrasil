"""Browsers an account knows, the email about a new one, and "Remember this browser" (spec §9)."""

import re
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2
import pytest
from conftest import WEB_ORIGIN, ClientFactory, CodeReader, SignIn
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_auth_keys import problem_type
from test_auth_passkeys import passkey_sign_in
from test_auth_passkeys import register as register_passkey
from test_second_step import emailed
from webauthn_soft import SoftAuthenticator

from ygg_api import jobs
from ygg_api.auth import browsers
from ygg_api.auth.models import KnownBrowser
from ygg_api.auth.models import Session as SessionRow
from ygg_api.settings import Settings

type Sessions = async_sessionmaker[AsyncSession]
BROWSER = "__Host-ygg_browser"
CHROME = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/143.0.0.0 Safari/537.36"
)


async def told(sessionmaker: Sessions) -> list[uuid.UUID]:
    """The sessions whose accounts are emailed about a new browser."""
    async with sessionmaker() as db:
        rows = await db.scalars(
            text(
                "SELECT args->>'session_id' FROM procrastinate_jobs "
                "WHERE task_name = 'auth.send_new_browser_email' ORDER BY id"
            )
        )
        return [uuid.UUID(row) for row in rows]


async def session_of(http: httpx2.AsyncClient) -> uuid.UUID:
    rows = (await http.get("/v1/me/sessions")).json()
    return uuid.UUID(next(row["id"] for row in rows if row["current"]))


async def test_a_new_browser_is_told_once_and_the_first_sign_in_never(
    sign_in: SignIn, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    http, body = await sign_in()
    email = body["user"]["email"]
    assert await told(sessionmaker) == []
    # Again on the same browser, after signing out: known.
    assert (await http.post("/v1/auth/logout")).status_code == 204
    assert (await emailed(http, email, queued_code)).status_code == 200
    assert await told(sessionmaker) == []
    # Another browser: told, once.
    async with make_client(ip="10.9.3.1") as other:
        assert (await emailed(other, email, queued_code)).status_code == 200
        assert await told(sessionmaker) == [await session_of(other)]
        await other.post("/v1/auth/logout")
        assert (await emailed(other, email, queued_code)).status_code == 200
        assert len(await told(sessionmaker)) == 1


async def test_a_browser_not_remembered_is_new_each_time_and_its_session_ends_with_it(
    sign_in: SignIn, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    _, body = await sign_in()
    email = body["user"]["email"]
    async with make_client(ip="10.9.3.2") as shared:
        opened = await emailed(shared, email, queued_code, remember=False)
        assert opened.status_code == 200, opened.text
        cookies = opened.headers.get_list("set-cookie")
        assert not any(c.startswith(BROWSER) for c in cookies)
        # Session cookies: no age, so the browser drops them when it closes.
        assert not any("max-age" in c.lower() or "expires" in c.lower() for c in cookies)
        refreshed = await shared.post("/v1/auth/refresh")
        assert refreshed.status_code == 204
        assert not any("max-age" in c.lower() for c in refreshed.headers.get_list("set-cookie"))
        assert BROWSER not in shared.cookies
        async with sessionmaker() as db:
            session = await db.get_one(SessionRow, await session_of(shared))
            assert session.expires_at - session.created_at <= timedelta(hours=12, seconds=1)
            # Half a day after it opened it is over, however often it was refreshed.
            await db.execute(
                update(SessionRow)
                .where(SessionRow.id == session.id)
                .values(created_at=datetime.now(UTC) - timedelta(hours=12, minutes=1))
            )
            await db.commit()
        assert (await shared.post("/v1/auth/refresh")).status_code == 401
        await emailed(shared, email, queued_code, remember=False)
        assert len(await told(sessionmaker)) == 2


async def test_browsers_signed_in_before_become_known_at_their_next_refresh(
    sign_in: SignIn, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    http, body = await sign_in()
    # As the upgrade finds it: a session, and no known browser.
    async with sessionmaker() as db:
        await db.execute(text("DELETE FROM known_browsers"))
        await db.commit()
    http.cookies.delete(BROWSER)
    assert (await http.post("/v1/auth/refresh")).status_code == 204
    assert BROWSER in http.cookies
    assert (await http.post("/v1/auth/refresh")).status_code == 204
    async with sessionmaker() as db:
        assert len(list(await db.scalars(select(KnownBrowser)))) == 1
    await http.post("/v1/auth/logout")
    assert (await emailed(http, body["user"]["email"], queued_code)).status_code == 200
    assert await told(sessionmaker) == []


async def test_a_passkey_on_a_new_browser_is_told_too(
    sign_in: SignIn, make_client: ClientFactory, sessionmaker: Sessions
) -> None:
    http, _ = await sign_in()
    authenticator = SoftAuthenticator(WEB_ORIGIN)
    await register_passkey(http, authenticator)
    async with make_client() as other:
        assert (await passkey_sign_in(other, authenticator)).status_code == 200
        assert await told(sessionmaker) == [await session_of(other)]


async def test_one_browser_used_by_two_accounts_is_known_to_each(
    sign_in: SignIn, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    http, first = await sign_in()
    _, second = await sign_in()
    token = http.cookies[BROWSER]
    await http.post("/v1/auth/logout")
    assert (await emailed(http, second["user"]["email"], queued_code)).status_code == 200
    assert http.cookies[BROWSER] == token
    assert len(await told(sessionmaker)) == 1  # new to the second account
    await http.post("/v1/auth/logout")
    assert (await emailed(http, first["user"]["email"], queued_code)).status_code == 200
    assert len(await told(sessionmaker)) == 1


async def read_mail(email: str) -> dict[str, Any]:
    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)
    async with httpx2.AsyncClient(base_url="http://127.0.0.1:8025/api/v1") as mailpit:
        found = (
            await mailpit.get("/search", params={"query": f'to:"{email}" subject:"new browser"'})
        ).json()
        assert found["messages_count"] == 1, found
        message: dict[str, Any] = (
            await mailpit.get(f"/message/{found['messages'][0]['ID']}")
        ).json()
        return message


async def test_the_emails_button_signs_that_browser_out_and_no_other(
    sign_in: SignIn, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    http, body = await sign_in()
    email = body["user"]["email"]
    async with make_client(ip="10.9.3.3") as other, make_client(ip="10.9.3.4") as phone:
        other.headers["User-Agent"] = CHROME
        assert (await emailed(other, email, queued_code)).status_code == 200
        message = await read_mail(email)
        assert "Chrome on Windows" in message["Text"]
        link = re.search(rf"{re.escape(WEB_ORIGIN)}/new-browser#(\S+)", message["Text"])
        assert link is not None
        assert link[1] in message["HTML"]
        # Opening the link (as mail scanners do) changes nothing: the button's request does.
        token = link[1]
        for broken in (f"{uuid.uuid4()}.{token.partition('.')[2]}", token[:-1], "x", ""):
            refused = await phone.post("/v1/auth/new-browser/sign-out", json={"token": broken})
            assert problem_type(refused) == "not-found"
        assert (await other.get("/v1/me")).status_code == 200
        for _ in range(2):
            done = await phone.post("/v1/auth/new-browser/sign-out", json={"token": token})
            assert done.status_code == 204, done.text
        assert (await other.get("/v1/me")).status_code == 401
        assert (await other.post("/v1/auth/refresh")).status_code == 401
        assert (await http.get("/v1/me")).status_code == 200


async def test_a_browser_signed_out_from_the_account_is_new_again(
    sign_in: SignIn, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    http, body = await sign_in()
    email = body["user"]["email"]
    async with make_client(ip="10.9.3.5") as other:
        assert (await emailed(other, email, queued_code)).status_code == 200
        ended = await http.delete(f"/v1/me/sessions/{await session_of(other)}")
        assert ended.status_code == 204
        assert (await emailed(other, email, queued_code)).status_code == 200
        assert len(await told(sessionmaker)) == 2
        assert (await http.post("/v1/me/sessions/sign-out-others")).status_code == 204
        async with sessionmaker() as db:
            assert len(list(await db.scalars(select(KnownBrowser)))) == 1


@pytest.mark.parametrize(
    ("agent", "en", "it"),
    [
        (CHROME, "Chrome on Windows", "Chrome su Windows"),
        (
            "ygg/4.0.0+c7c1e32d (Linux)",
            "the ygg command line on Linux",
            "la riga di comando ygg su Linux",
        ),
        (
            "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 "
            "(KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1",
            "Safari on iOS",
            "Safari su iOS",
        ),
        (None, "an unknown browser", "un browser sconosciuto"),
    ],
)
def test_a_browser_is_named_as_people_know_it(agent: str | None, en: str, it: str) -> None:
    assert browsers.browser_name(agent, "en") == en
    assert browsers.browser_name(agent, "it") == it


def test_a_link_signs_out_only_the_session_it_names(settings: Settings) -> None:
    session_id = uuid.uuid4()
    token = browsers.sign_out_token(settings, session_id)
    assert browsers.session_to_end(settings, token) == session_id
    assert browsers.session_to_end(settings, token.replace(".", "")) is None
