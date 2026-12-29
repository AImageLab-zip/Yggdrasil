import os
import re
import statistics
import time
import uuid

import httpx2
import pytest
from conftest import ClientFactory, CodeReader, SignIn, create_user
from mail_pages import shown
from sqlalchemy import event, func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ygg_api import jobs
from ygg_api.auth.models import OtpChallenge, UserStatus
from ygg_api.auth.otp import redeem_email_verification
from ygg_api.settings import Settings

MAILPIT = "http://127.0.0.1:8025/api/v1"


def new_email() -> str:
    return f"otp-{uuid.uuid4().hex[:10]}@example.org"


async def request_code(
    http: httpx2.AsyncClient, email: str, purpose: str = "sign-in"
) -> httpx2.Response:
    return await http.post("/v1/auth/otp", json={"email": email, "purpose": purpose})


async def verify(
    http: httpx2.AsyncClient, email: str, code: str, purpose: str = "sign-in"
) -> httpx2.Response:
    return await http.post(
        "/v1/auth/otp/verify", json={"email": email, "purpose": purpose, "code": code}
    )


def assert_invalid_code(response: httpx2.Response) -> None:
    assert response.status_code == 400, response.text
    assert response.json()["type"] == "urn:ygg:problem:otp-invalid"


def wrong(code: str) -> str:
    return f"{(int(code) + 1) % 10 ** len(code):0{len(code)}d}"


async def queued_jobs(sessionmaker: async_sessionmaker[AsyncSession], email: str) -> int:
    async with sessionmaker() as db:
        count = await db.scalar(
            text("SELECT count(*) FROM procrastinate_jobs WHERE args->>'to' = :to"), {"to": email}
        )
    return int(count or 0)


async def test_sign_in_happy_path_sets_session_cookies(
    client: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> None:
    email = new_email()
    await create_user(sessionmaker, email)

    assert (await request_code(client, email.upper() + " ")).status_code == 202
    response = await verify(client, email, await queued_code(email))

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["purpose"] == "sign-in"
    assert body["user"]["email"] == email
    assert body["user"]["hasKeys"] is False
    cookies = {c.split("=", 1)[0]: c for c in response.headers.get_list("set-cookie")}
    # `__Host-` names: browsers accept them only from this host, Secure, with Path=/ and
    # no Domain, so a sibling host cannot plant or shadow them.
    for name in ("__Host-ygg_access", "__Host-ygg_refresh"):
        attributes = [a.strip() for a in cookies[name].lower().split(";")]
        assert "path=/" in attributes
        assert "httponly" in attributes
        assert "secure" in attributes
        assert "samesite=strict" in attributes
        assert not any(a.startswith("domain") for a in attributes)

    me = await client.get("/v1/me")
    assert me.status_code == 200
    assert me.json()["email"] == email


async def test_code_email_arrives_in_mailpit(
    client: httpx2.AsyncClient, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    email = new_email()
    await create_user(sessionmaker, email)
    assert (await request_code(client, email)).status_code == 202

    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)

    async with httpx2.AsyncClient(base_url=MAILPIT) as mailpit:
        found = (await mailpit.get("/search", params={"query": f'to:"{email}"'})).json()
        assert found["messages_count"] == 1
        message = (await mailpit.get(f"/message/{found['messages'][0]['ID']}")).json()
        await mailpit.request("DELETE", "/messages", json={"IDs": [message["ID"]]})
    assert message["Subject"] == "Yggdrasil sign-in code"
    match = re.search(r"\b(\d{8})\b", message["Text"])
    assert match is not None
    # The page shows it as one run, and the logo is part of it: nothing is attached.
    assert match.group(1) in shown(message["HTML"]).split("\n")
    assert '<html lang="en"' in message["HTML"]
    assert message["Attachments"] == [] and len(message["Inline"]) == 1
    response = await verify(client, email, match.group(1))
    assert response.status_code == 200, response.text


async def test_unknown_email_gets_the_same_response(
    client: httpx2.AsyncClient, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    known, unknown = new_email(), new_email()
    await create_user(sessionmaker, known)

    for_known = await request_code(client, known)
    for_unknown = await request_code(client, unknown)

    assert (for_known.status_code, for_known.content) == (for_unknown.status_code, b"")
    assert for_known.content == b""
    ignored = {"x-request-id", "date"}
    assert {k: v for k, v in for_known.headers.items() if k not in ignored} == {
        k: v for k, v in for_unknown.headers.items() if k not in ignored
    }
    # Both queue the email job; it mails existing accounts only (see below).
    assert await queued_jobs(sessionmaker, known) == 1
    assert await queued_jobs(sessionmaker, unknown) == 1
    assert_invalid_code(await verify(client, unknown, "12345678"))


async def test_expired_code_is_refused(
    client: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> None:
    email = new_email()
    await create_user(sessionmaker, email)
    await request_code(client, email)
    async with sessionmaker() as db:
        await db.execute(
            update(OtpChallenge)
            .where(OtpChallenge.email == email)
            .values(expires_at=func.now() - text("interval '1 second'"))
        )
        await db.commit()

    assert_invalid_code(await verify(client, email, await queued_code(email)))


async def test_fifth_wrong_attempt_burns_the_code(
    client: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> None:
    email = new_email()
    await create_user(sessionmaker, email)
    await request_code(client, email)
    code = await queued_code(email)

    for _ in range(4):
        assert_invalid_code(await verify(client, email, wrong(code)))
    assert (await verify(client, email, code)).status_code == 200  # 4 misses leave it usable

    await request_code(client, email)
    code = await queued_code(email)
    for _ in range(5):
        assert_invalid_code(await verify(client, email, wrong(code)))
    assert_invalid_code(await verify(client, email, code))


async def test_code_is_single_use_and_replaced_by_a_new_one(
    client: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> None:
    email = new_email()
    await create_user(sessionmaker, email)
    await request_code(client, email)
    first = await queued_code(email)
    await request_code(client, email)
    second = await queued_code(email)

    if first != second:
        assert_invalid_code(await verify(client, email, first))
    assert (await verify(client, email, second)).status_code == 200
    assert_invalid_code(await verify(client, email, second))


async def test_requests_are_limited_per_email_and_network(
    make_client: ClientFactory, settings: Settings
) -> None:
    email = new_email()
    async with make_client(ip="192.0.2.1") as http:
        for _ in range(settings.otp_requests_per_email):
            assert (await request_code(http, email)).status_code == 202
        limited = await request_code(http, email)
        other = await request_code(http, new_email())
    assert limited.status_code == 429
    assert limited.json()["type"] == "urn:ygg:problem:rate-limited"
    assert 0 < int(limited.headers["retry-after"]) <= settings.rate_limit_window_seconds
    assert other.status_code == 202

    # Other networks have their own limit, up to the address's overall ceiling.
    sent = settings.otp_requests_per_email
    for i in range(2, 100):
        async with make_client(ip=f"192.0.2.{i}") as http:
            response = await request_code(http, email)
        if sent < settings.otp_requests_per_email_total:
            assert response.status_code == 202
            sent += 1
        else:
            assert response.status_code == 429
            break


async def test_requests_and_checks_are_limited_per_ip(
    make_client: ClientFactory, settings: Settings
) -> None:
    async with make_client(ip="198.51.100.7") as http:
        for _ in range(settings.auth_requests_per_ip):
            assert (await request_code(http, new_email())).status_code == 202
        assert (await request_code(http, new_email())).status_code == 429

        for _ in range(settings.auth_requests_per_ip):
            assert_invalid_code(await verify(http, new_email(), "00000000"))
        assert (await verify(http, new_email(), "00000000")).status_code == 429

    async with make_client(ip="198.51.100.8") as http:
        assert (await request_code(http, new_email())).status_code == 202


async def test_verify_email_works_without_an_account(
    client: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> None:
    email = new_email()
    assert (await request_code(client, email, "verify-email")).status_code == 202
    code = await queued_code(email)
    assert_invalid_code(await verify(client, email, code, "sign-in"))

    response = await verify(client, email, code, "verify-email")

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["purpose"] == "verify-email"
    assert "__Host-ygg_access" not in response.cookies
    async with sessionmaker() as db:
        assert await redeem_email_verification(db, body["verificationToken"]) == email
        await db.commit()
    async with sessionmaker() as db:
        assert await redeem_email_verification(db, body["verificationToken"]) is None


async def test_suspended_account_cannot_sign_in(
    client: httpx2.AsyncClient,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> None:
    email = new_email()
    await create_user(sessionmaker, email, status=UserStatus.SUSPENDED)
    await request_code(client, email)

    response = await verify(client, email, await queued_code(email))

    assert response.status_code == 403
    assert response.json()["type"] == "urn:ygg:problem:account-suspended"
    async with sessionmaker() as db:
        used = await db.scalar(select(OtpChallenge.used_at).where(OtpChallenge.email == email))
    assert used is not None


async def test_malformed_input_is_a_validation_problem(client: httpx2.AsyncClient) -> None:
    bad_code = await verify(client, new_email(), "12345a")
    bad_email = await request_code(client, "not-an-email")
    assert bad_code.status_code == bad_email.status_code == 422
    assert bad_code.json()["errors"][0]["pointer"] == "/body/code"
    assert bad_email.json()["errors"][0]["pointer"] == "/body/email"


# --- Sign-in abuse resistance (review findings M9, L2, L13, L15) --------------------------------

# Test values of the abuse-resistance settings (FIXED_SETTINGS in conftest.py repeats them).
FAILURES_PER_DAY = 10
REQUESTS_PER_EMAIL_TOTAL = 8


async def test_another_networks_requests_neither_void_nor_block_the_victims_code(
    make_client: ClientFactory,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
    settings: Settings,
) -> None:
    """L2: an attacker requesting codes for the victim's address from elsewhere."""
    email = new_email()
    await create_user(sessionmaker, email)
    async with make_client(ip="192.0.2.10") as victim:
        assert (await request_code(victim, email)).status_code == 202
        code = await queued_code(email)
        async with make_client(ip="198.51.100.20") as attacker:
            for _ in range(settings.otp_requests_per_email - 1):
                assert (await request_code(attacker, email)).status_code == 202

            assert (await verify(victim, email, code)).status_code == 200
            assert (await request_code(victim, email)).status_code == 202

            # The attacker's network has its own limit.
            assert (await request_code(attacker, email)).status_code == 202
            assert (await request_code(attacker, email)).status_code == 429


async def test_failed_verifications_across_codes_are_delayed(
    sign_in: SignIn,
    make_client: ClientFactory,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> None:
    """M9: a daily budget of failed verifications per address, across codes."""
    _, body = await sign_in()
    email = body["user"]["email"]

    # The budget is spent over three codes, requested from three networks: 4 + 4 + 3 failures
    # (a code burns at 5), one more than the budget.
    for network, misses in enumerate((4, 4, 3)):
        async with make_client(ip=f"203.0.113.{network + 1}") as attacker:
            await forget_request_limits(sessionmaker)  # not what this test is about
            assert (await request_code(attacker, email)).status_code == 202
            code = await queued_code(email)
            for _ in range(misses):
                assert_invalid_code(await verify(attacker, email, wrong(code)))

    # The newest code is still live, yet it is not checked until the delay has passed.
    async with make_client(ip="192.0.2.99") as victim:
        delayed = await verify(victim, email, code)
        assert delayed.status_code == 429, delayed.text
        assert delayed.json()["type"] == "urn:ygg:problem:rate-limited"
        first_wait = int(delayed.headers["retry-after"])
        assert 0 < first_wait <= 60

        # Once the delay has passed, a code is checked again; each further failure waits longer.
        await lift_delay(sessionmaker)
        assert_invalid_code(await verify(victim, email, wrong(code)))
        again = await verify(victim, email, code)
        assert again.status_code == 429
        assert int(again.headers["retry-after"]) > first_wait
        await lift_delay(sessionmaker)
        assert (await verify(victim, email, code)).status_code == 200


async def test_wrong_codes_from_elsewhere_do_not_keep_the_owner_out(
    make_client: ClientFactory,
    sessionmaker: async_sessionmaker[AsyncSession],
    queued_code: CodeReader,
) -> None:
    """Audit SEC2-04: a stranger spends the address's budget without asking for a code; the
    owner, who asks for one, still signs in with it. The stranger stays delayed."""
    email = new_email()
    await create_user(sessionmaker, email)
    async with make_client(ip="198.51.100.30") as stranger:
        for _ in range(FAILURES_PER_DAY + 1):
            assert_invalid_code(await verify(stranger, email, "00000000"))
        assert (await verify(stranger, email, "00000000")).status_code == 429
        async with make_client(ip="192.0.2.30") as owner:
            assert (await request_code(owner, email)).status_code == 202
            code = await queued_code(email)
            # The stranger cannot check the owner's code while delayed.
            assert (await verify(stranger, email, code)).status_code == 429
            # Nor can a network that asked for a code of its own check the owner's.
            async with make_client(ip="203.0.113.30") as other:
                assert (await request_code(other, email)).status_code == 202
                await queued_code(email)
                assert_invalid_code(await verify(other, email, code))
            assert (await verify(owner, email, code)).status_code == 200


async def forget_request_limits(sessionmaker: async_sessionmaker[AsyncSession]) -> None:
    async with sessionmaker() as db:
        await db.execute(text("DELETE FROM rate_limit_counters"))
        await db.commit()


async def lift_delay(sessionmaker: async_sessionmaker[AsyncSession]) -> None:
    async with sessionmaker() as db:
        await db.execute(text("UPDATE otp_guards SET next_at = now() - interval '1 second'"))
        await db.commit()


async def test_ipv6_clients_are_limited_per_64(
    make_client: ClientFactory, settings: Settings
) -> None:
    async with make_client(ip="2001:db8:1:2::1") as first:
        for _ in range(settings.auth_requests_per_ip):
            assert (await request_code(first, new_email())).status_code == 202
    async with make_client(ip="2001:db8:1:2:ffff:ffff:ffff:9") as same_64:
        assert (await request_code(same_64, new_email())).status_code == 429
    async with make_client(ip="2001:db8:1:3::1") as other_64:
        assert (await request_code(other_64, new_email())).status_code == 202


@pytest.mark.parametrize(
    "address",
    [
        "a(1)@x.org",
        '"x"<a@evil.co>',
        "a,b@x.org",
        "x <a@x.org>",
        '"a b"@x.org',
        "a..b@x.org",
        ".a@x.org",
        "a@x..org",
        "a@-x.org",
        "a@x.org.",
        "a@[192.0.2.1]",
        "a@x_y.org",
    ],
)
async def test_address_variants_are_refused(client: httpx2.AsyncClient, address: str) -> None:
    """L13: comments, display names, quotes and lists are not addresses."""
    response = await request_code(client, address)
    assert response.status_code == 422, response.text
    assert response.json()["errors"][0]["pointer"] == "/body/email"


async def test_plain_addresses_are_accepted_and_lower_cased(
    client: httpx2.AsyncClient, queued_code: CodeReader
) -> None:
    for address in ("First.Last+tag@Sub.Example.ORG", "o'neil_{x}@xn--bcher-kva.example"):
        assert (await request_code(client, address)).status_code == 202
        await queued_code(address.lower())


async def test_subaddresses_share_the_per_email_limits(
    client: httpx2.AsyncClient, settings: Settings
) -> None:
    """L13: `a+1@x.org` and `a+2@x.org` reach one mailbox, so they count as one address."""
    local = f"otp-{uuid.uuid4().hex[:10]}"
    for i in range(settings.otp_requests_per_email):
        assert (await request_code(client, f"{local}+{i}@example.org")).status_code == 202
    assert (await request_code(client, f"{local}+x@example.org")).status_code == 429
    assert (await request_code(client, f"{local}@example.org")).status_code == 429


async def test_requests_for_absent_accounts_do_the_same_work(
    client: httpx2.AsyncClient, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    """L15: one job each and the same queries; the job decides whether there is anyone to mail."""
    known, unknown = new_email(), new_email()
    await create_user(sessionmaker, known)
    engine = sessionmaker.kw["bind"].sync_engine
    statements: list[str] = []

    def record(*args: object) -> None:
        statements.append(str(args[2]).split(None, 1)[0])

    counts = []
    for email in (known, unknown):
        statements.clear()
        event.listen(engine, "before_cursor_execute", record)
        try:
            assert (await request_code(client, email)).status_code == 202
        finally:
            event.remove(engine, "before_cursor_execute", record)
        counts.append(list(statements))
    assert counts[0] == counts[1]
    assert await queued_jobs(sessionmaker, known) == 1
    assert await queued_jobs(sessionmaker, unknown) == 1

    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)
    async with httpx2.AsyncClient(base_url=MAILPIT) as mailpit:
        received = {}
        for email in (known, unknown):
            found = (await mailpit.get("/search", params={"query": f'to:"{email}"'})).json()
            received[email] = found["messages_count"]
            ids = [m["ID"] for m in found["messages"]]
            if ids:
                await mailpit.request("DELETE", "/messages", json={"IDs": ids})
    assert received == {known: 1, unknown: 0}


@pytest.mark.skipif(os.environ.get("YGG_PERF") != "1", reason="set YGG_PERF=1 (timing)")
async def test_request_timing_does_not_reveal_accounts(
    make_client: ClientFactory, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    """L15, by timing: medians over 30 accounts and 30 absent addresses within 1 ms."""
    known = [new_email() for _ in range(30)]
    for email in known:
        await create_user(sessionmaker, email)
    unknown = [new_email() for _ in range(30)]
    timings: dict[str, list[float]] = {"known": [], "unknown": []}
    for i, (a, b) in enumerate(zip(known, unknown, strict=True)):
        pairs = (("known", a), ("unknown", b))
        for kind, email in pairs if i % 2 else pairs[::-1]:
            async with make_client(ip=f"10.{i}.0.1") as http:
                start = time.perf_counter()
                assert (await request_code(http, email)).status_code == 202
                timings[kind].append(time.perf_counter() - start)
    medians = {kind: statistics.median(values) for kind, values in timings.items()}
    print(f"OTP request medians (ms): { {k: round(v * 1000, 2) for k, v in medians.items()} }")
    assert abs(medians["known"] - medians["unknown"]) < 0.001, timings
