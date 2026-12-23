"""The second sign-in step (spec §9): who needs it and by when, passing it, setting it up, changing
and resetting it, and what an emailed code alone still opens."""

import base64
import re
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any, get_args
from urllib.parse import parse_qs, urlsplit

import httpx2
import pytest
from conftest import WEB_ORIGIN, ClientFactory, CodeReader, NewProject, SignIn, create_user
from cryptography.hazmat.primitives.hashes import SHA1
from cryptography.hazmat.primitives.twofactor.totp import TOTP
from fastapi import FastAPI
from signing import Identity
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_auth_keys import b64, identity_keys, problem_type, stored
from test_auth_passkeys import passkey_sign_in
from test_auth_passkeys import register as register_passkey
from test_authz_sweep import GATES, Gate, Operation, call, operations
from webauthn_soft import SoftAuthenticator

from ygg_api import audit, jobs
from ygg_api.admin import reset_account_second_step
from ygg_api.auth import second_step, second_step_notices
from ygg_api.auth.models import OtpGuard, RecoveryCode, User
from ygg_api.auth.models import Session as SessionRow
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import bundle_update_message, keys_digest

type Sessions = async_sessionmaker[AsyncSession]


def totp(secret: str, *, steps: int = 0) -> str:
    """The code an authenticator app shows now (``steps`` half-minutes away)."""
    # Not in a half-minute's last second, or the server may already be in the next one.
    if time.time() % 30 > 28:
        time.sleep(2)
    app = TOTP(base64.b32decode(secret), 6, SHA1(), 30)  # noqa: S303 (RFC 6238's HMAC)
    return app.generate(int(time.time()) + 30 * steps).decode()


async def emailed(
    http: httpx2.AsyncClient, email: str, queued_code: CodeReader, **fields: Any
) -> httpx2.Response:
    """What the emailed code opens, as the web app asks."""
    asked = await http.post("/v1/auth/otp", json={"email": email, "purpose": "sign-in"})
    assert asked.status_code == 202, asked.text
    body = {
        "email": email,
        "purpose": "sign-in",
        "code": await queued_code(email),
        "secondStep": True,
        **fields,
    }
    return await http.post("/v1/auth/otp/verify", json=body)


async def set_up(http: httpx2.AsyncClient, **proof: str) -> tuple[str, list[str]]:
    """Turn the second step on with an authenticator app: its secret and the recovery codes."""
    options = await http.post("/v1/me/second-step/authenticator/options")
    assert options.status_code == 200, options.text
    secret = options.json()["secret"]
    on = await http.post(
        "/v1/me/second-step/authenticator",
        # The step before, so that the current code is still unused at the next sign-in.
        json={"setup": options.json()["setup"], "code": totp(secret, steps=-1), **proof},
    )
    assert on.status_code == 200, on.text
    assert on.json()["secondStep"]["on"] is True
    return secret, on.json()["recoveryCodes"]


async def account(sessionmaker: Sessions, email: str) -> User:
    async with sessionmaker() as db:
        user = await db.scalar(select(User).where(User.email == email))
        assert user is not None
        return user


async def change(sessionmaker: Sessions, email: str, **values: Any) -> None:
    async with sessionmaker() as db:
        await db.execute(update(User).where(User.email == email).values(**values))
        await db.commit()


async def queued(sessionmaker: Sessions, task: str) -> list[dict[str, Any]]:
    async with sessionmaker() as db:
        rows = await db.scalars(
            text("SELECT args FROM procrastinate_jobs WHERE task_name = :task ORDER BY id"),
            {"task": task},
        )
        return list(rows)


type Admin = tuple[httpx2.AsyncClient, str]


@pytest.fixture
async def admin(sign_in: SignIn) -> Admin:
    http, body = await sign_in(is_superadmin=True)
    return http, body["user"]["email"]


# --- Who needs it, and by when --------------------------------------------------------------------


async def test_only_admins_are_asked_and_their_time_starts_when_they_become_one(
    sign_in: SignIn, new_project: NewProject, sessionmaker: Sessions
) -> None:
    _, reader = await sign_in()
    assert reader["user"]["secondStep"] == {
        "on": False,
        "due": None,
        "required": False,
        "unproven": False,
        "byKeys": False,
        "withheld": False,
    }

    # The first admin of a new project was signed in before it existed: the clock starts at the
    # next refresh, and stops once they are no longer an admin.
    setup = await new_project()
    assert (await setup.admin.post("/v1/auth/refresh")).status_code == 204
    me = (await setup.admin.get("/v1/me")).json()
    due = datetime.fromisoformat(me["secondStep"]["due"])
    assert abs(due - datetime.now(UTC) - timedelta(days=30)) < timedelta(minutes=1)
    assert me["secondStep"]["required"] is False
    async with sessionmaker() as db:
        await db.execute(text("UPDATE memberships SET role = 'annotator'"))
        await db.commit()
    assert (await setup.admin.post("/v1/auth/refresh")).status_code == 204
    assert (await setup.admin.get("/v1/me")).json()["secondStep"]["due"] is None
    assert (await account(sessionmaker, me["email"])).second_step_due is None


SETTING_UP = {
    "me_get_me",
    "me_set_locale",
    "me_list_sessions",
    "me_revoke_session",
    "me_sign_out_others",
    "me_list_passkeys",
    "me_start_passkey_registration",
    "me_register_passkey",
    "me_start_passkey_confirmation",
    "me_get_second_step",
    "me_start_authenticator",
    "me_set_authenticator",
    "me_use_passkeys",
    "me_renew_recovery_codes",
    "me_confirm",
    "me_prove_second_step",
    "me_turn_off_mine",
    "me_get_keys",
    "me_put_keys",
    "me_start_over",
    "me_link_device_slot",
    "me_create_approval",
    "me_lookup_approval",
    "me_get_approval",
    "me_send_nonce",
    "me_reveal_key",
    "me_approve",
    "me_cancel_approval",
}
"""What an admin past their time may still do: say who and where they are, unlock the account's own
keys, and set it up. Nothing of a project."""


async def test_past_their_time_an_admin_can_only_set_it_up_and_does_so_on_the_spot(
    app: FastAPI, admin: Admin, sessionmaker: Sessions
) -> None:
    http, email = admin
    await change(sessionmaker, email, second_step_due=datetime.now(UTC) - timedelta(minutes=1))
    refused: set[str] = set()
    swept: set[str] = set()
    for op in operations(app):
        gate = GATES[op.id]
        if gate in (Gate.PUBLIC, Gate.REFRESH, Gate.PROCESSOR, Gate.PROCESSOR_CLAIM) or (
            gate is Gate.INSTANCE_WORKER
        ):
            continue
        swept.add(op.id)
        url = re.sub(r"\{[^}]+\}", str(uuid.uuid4()), op.path)
        response = await call(http, Operation(op.id, op.method, op.path, op.body), url)
        if problem(response) == "second-step-setup":
            refused.add(op.id)
    assert swept - refused == SETTING_UP
    me = (await http.get("/v1/me")).json()
    assert me["secondStep"]["required"] is True

    # Nobody is locked out: the same session goes on once it is set up, but for what only an admin
    # may do. This account has no keys to show, so a person makes sure of them first.
    await set_up(http)
    state = (await http.get("/v1/me")).json()["secondStep"]
    assert (state["on"], state["required"]) == (True, False)
    assert (state["unproven"], state["withheld"]) == (True, True)
    assert (await http.get("/v1/projects")).status_code == 200
    assert problem(await http.get("/v1/admin/users")) == "second-step-unproven"


def problem(response: httpx2.Response) -> str:
    try:
        slug: str = response.json().get("type", "")
    except ValueError, AttributeError:
        return ""
    return slug.removeprefix("urn:ygg:problem:")


async def test_until_then_everything_works_without_it(admin: Admin) -> None:
    http, _ = admin
    assert (await http.get("/v1/admin/users")).status_code == 200


# --- Signing in -----------------------------------------------------------------------------------


async def test_the_emailed_code_then_the_authenticator_code_open_a_session(
    admin: Admin, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    http, email = admin
    secret, _ = await set_up(http)
    async with make_client() as fresh:
        first = await emailed(fresh, email, queued_code)
        assert first.status_code == 200, first.text
        needed = first.json()
        assert needed["purpose"] == "second-step"
        assert (needed["authenticator"], needed["passkey"]) == (True, False)
        assert "__Host-ygg_access" not in fresh.cookies
        assert (await fresh.get("/v1/me")).status_code == 401

        wrong = await fresh.post(
            "/v1/auth/second-step", json={"token": needed["token"], "code": "000000"}
        )
        assert problem_type(wrong) == "second-step-invalid"
        code = totp(secret)
        opened = await fresh.post(
            "/v1/auth/second-step",
            json={"token": needed["token"], "code": f"{code[:3]} {code[3:]}"},
        )
        assert opened.status_code == 200, opened.text
        assert opened.json()["email"] == email
        assert (await fresh.get("/v1/admin/users")).status_code == 200

    # The same code again, from somebody who saw it, and the spent challenge: refused.
    async with make_client(ip="10.9.0.2") as thief:
        needed = (await emailed(thief, email, queued_code)).json()
        again = await thief.post(
            "/v1/auth/second-step", json={"token": needed["token"], "code": code}
        )
        assert problem_type(again) == "second-step-invalid"
    # The browser signed in before is asked nothing.
    assert (await http.get("/v1/admin/users")).status_code == 200


async def test_a_challenge_takes_five_wrong_codes_and_an_account_ten_a_day(
    admin: Admin, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    http, email = admin
    secret, codes = await set_up(http)
    answers = []
    for ip in ("10.9.1.1", "10.9.1.2", "10.9.1.3"):
        async with make_client(ip=ip) as thief:
            token = (await emailed(thief, email, queued_code)).json()["token"]
            for _ in range(6):
                wrong = await thief.post(
                    "/v1/auth/second-step", json={"token": token, "code": "111111"}
                )
                answers.append(problem_type(wrong))
    assert answers[:6] == ["second-step-invalid"] * 5 + ["second-step-expired"]
    assert answers[6:12] == ["second-step-invalid"] * 5 + ["second-step-expired"]
    # The eleventh wrong code of the day delays the next, whatever the challenge.
    assert answers[12:] == ["second-step-invalid"] + ["rate-limited"] * 5
    async with sessionmaker() as db:
        assert await db.scalar(select(OtpGuard).where(OtpGuard.failures == 11)) is not None

    # The owner is not kept out: the right code waits, a recovery code or a passkey does not.
    async with make_client(ip="10.9.1.9") as owner:
        token = (await emailed(owner, email, queued_code)).json()["token"]
        late = await owner.post("/v1/auth/second-step", json={"token": token, "code": totp(secret)})
        assert problem_type(late) == "rate-limited"
        assert int(late.headers["retry-after"]) > 0
        opened = await owner.post("/v1/auth/second-step", json={"token": token, "code": codes[0]})
        assert opened.status_code == 200, opened.text


async def test_recovery_codes_work_once_and_are_stored_hashed(
    admin: Admin, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    http, email = admin
    _, codes = await set_up(http)
    assert len(codes) == 8
    assert all(re.fullmatch(r"([0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}", c) for c in codes)
    user = await account(sessionmaker, email)
    async with sessionmaker() as db:
        hashes = set(await db.scalars(select(RecoveryCode.code_hash)))
    assert hashes == {second_step._recovery_hash(user.id, c.replace("-", "")) for c in codes}
    dump = b"".join(hashes)
    assert not any(c.replace("-", "").encode() in dump for c in codes)

    results = []
    for typed in (codes[3].lower().replace("-", " "), codes[3]):
        async with make_client() as fresh:
            token = (await emailed(fresh, email, queued_code)).json()["token"]
            answer = await fresh.post("/v1/auth/second-step", json={"token": token, "code": typed})
            results.append(answer.status_code)
    assert results == [200, 400]
    assert (await http.get("/v1/me/second-step")).json()["recoveryCodes"] == 7
    sent = await queued(sessionmaker, "auth.send_second_step_email")
    assert [(s["kind"], s["left"]) for s in sent] == [("on", None), ("recovery-code", 7)]


async def test_a_passkey_is_the_whole_sign_in(
    admin: Admin, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    http, email = admin
    authenticator = SoftAuthenticator(WEB_ORIGIN)
    assert (await register_passkey(http, authenticator)).status_code == 201
    on = await http.post("/v1/me/second-step/passkey", json={})
    assert on.status_code == 200, on.text
    codes = on.json()["recoveryCodes"]
    assert len(codes) == 8
    async with make_client() as fresh:
        assert (await passkey_sign_in(fresh, authenticator)).status_code == 200
        assert (await fresh.get("/v1/admin/users")).status_code == 200
    # An emailed code alone no longer opens the account; a recovery code goes on from it.
    async with make_client() as fresh:
        needed = (await emailed(fresh, email, queued_code)).json()
        assert (needed["authenticator"], needed["passkey"]) == (False, True)
        opened = await fresh.post(
            "/v1/auth/second-step", json={"token": needed["token"], "code": codes[0]}
        )
        assert opened.status_code == 200, opened.text


async def test_a_client_that_knows_no_second_step_is_told_to_update(
    admin: Admin, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    http, email = admin
    await set_up(http)
    async with make_client() as old:
        refused = await emailed(old, email, queued_code, secondStep=False)
        assert refused.status_code == 403
        assert problem_type(refused) == "second-step-unsupported"
        assert "update ygg" in refused.json()["detail"]


async def test_before_the_emailed_code_nothing_tells_the_second_step(
    admin: Admin, make_client: ClientFactory, sessionmaker: Sessions
) -> None:
    http, email = admin
    await set_up(http)
    plain = (await create_user(sessionmaker, f"plain-{uuid.uuid4().hex[:8]}@example.org")).email
    nobody = f"nobody-{uuid.uuid4().hex[:8]}@example.org"
    answers = []
    for index, address in enumerate((email, plain, nobody)):
        async with make_client(ip=f"10.9.2.{index + 1}") as http:
            asked = await http.post("/v1/auth/otp", json={"email": address, "purpose": "sign-in"})
            wrong = await http.post(
                "/v1/auth/otp/verify",
                json={
                    "email": address,
                    "purpose": "sign-in",
                    "code": "00000000",
                    "secondStep": True,
                },
            )
            headers = {k: v for k, v in wrong.headers.items() if k != "x-request-id"}
            body = {k: v for k, v in wrong.json().items() if k != "requestId"}
            answers.append((asked.status_code, asked.content, wrong.status_code, body, headers))
    assert answers[0] == answers[1] == answers[2]


# --- What is stored and logged --------------------------------------------------------------------


async def test_the_secret_is_stored_encrypted_and_never_logged(
    admin: Admin,
    sessionmaker: Sessions,
    settings: Settings,
    make_client: ClientFactory,
    queued_code: CodeReader,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level("DEBUG")
    http, email = admin
    secret, codes = await set_up(http)
    raw = base64.b32decode(secret)
    user = await account(sessionmaker, email)
    assert user.totp_secret is not None
    assert raw not in user.totp_secret
    assert secret.encode() not in user.totp_secret
    assert second_step._open(settings, "totp-secret", user.id, user.totp_secret) == raw
    # Bound to the account: another one's row does not open it.
    assert second_step._open(settings, "totp-secret", uuid.uuid4(), user.totp_secret) is None
    async with make_client() as fresh:
        token = (await emailed(fresh, email, queued_code)).json()["token"]
        await fresh.post("/v1/auth/second-step", json={"token": token, "code": codes[0]})
    logged = "\n".join(f"{r.getMessage()} {r.__dict__}" for r in caplog.records)
    for told in (secret, token, *codes, *(c.replace("-", "") for c in codes)):
        assert told not in logged
    # Nor in the job table, where the emails wait.
    async with sessionmaker() as db:
        jobs_text = str(list(await db.scalars(text("SELECT args::text FROM procrastinate_jobs"))))
    assert not any(c in jobs_text for c in (secret, *codes))


async def test_the_set_up_shows_what_authenticator_apps_read(admin: Admin) -> None:
    http, email = admin
    options = (await http.post("/v1/me/second-step/authenticator/options")).json()
    uri = urlsplit(options["uri"])
    assert (uri.scheme, uri.netloc) == ("otpauth", "totp")
    assert uri.path == f"/Yggdrasil:{email}"
    assert parse_qs(uri.query) == {"secret": [options["secret"]], "issuer": ["Yggdrasil"]}
    # A wrong first code turns nothing on; somebody else's set-up is refused.
    wrong = await http.post(
        "/v1/me/second-step/authenticator", json={"setup": options["setup"], "code": "123456"}
    )
    assert problem_type(wrong) == "second-step-invalid"
    assert (await http.get("/v1/me/second-step")).json()["on"] is False


# --- Changing it ----------------------------------------------------------------------------------


async def forget_step_up(sessionmaker: Sessions) -> None:
    async with sessionmaker() as db:
        await db.execute(
            update(SessionRow).values(second_step_at=datetime.now(UTC) - timedelta(minutes=11))
        )
        await db.commit()


async def test_changing_how_the_account_is_protected_needs_the_second_step_again(
    admin: Admin, sessionmaker: Sessions
) -> None:
    http, _email = admin
    authenticator = SoftAuthenticator(WEB_ORIGIN)
    assert (await register_passkey(http, authenticator)).status_code == 201
    secret, codes = await set_up(http)
    passkey = (await http.get("/v1/me/passkeys")).json()[0]["id"]
    async with sessionmaker() as db:
        await db.execute(update(SessionRow).values(method="passkey"))
        await db.commit()
    await forget_step_up(sessionmaker)

    changes: list[Callable[[], Awaitable[httpx2.Response]]] = [
        lambda: http.post("/v1/me/second-step/authenticator/options"),
        lambda: http.post(
            "/v1/me/second-step/authenticator", json={"setup": "AAAA", "code": "123456"}
        ),
        lambda: http.post("/v1/me/second-step/passkey", json={}),
        lambda: http.post("/v1/me/second-step/recovery-codes"),
        lambda: http.post("/v1/me/passkeys/options"),
        lambda: http.delete(f"/v1/me/passkeys/{passkey}"),
        lambda: http.delete("/v1/me/second-step"),
    ]
    for ask in changes:
        assert problem_type(await ask()) == "second-step-required"

    # Passed again with a code: new recovery codes, and the earlier ones are gone.
    assert (
        await http.post("/v1/me/second-step/confirm", json={"code": "222222"})
    ).status_code == 400
    passed = await http.post("/v1/me/second-step/confirm", json={"code": totp(secret)})
    assert passed.status_code == 204, passed.text
    renewed = (await http.post("/v1/me/second-step/recovery-codes")).json()["recoveryCodes"]
    assert set(renewed).isdisjoint(codes)
    await forget_step_up(sessionmaker)
    # Or with a passkey.
    started = (await http.post("/v1/me/passkeys/confirm/options")).json()
    assertion = {
        "challengeId": started["challengeId"],
        "credential": authenticator.authenticate(started["options"]),
    }
    passed = await http.post("/v1/me/second-step/confirm", json={"assertion": assertion})
    assert passed.status_code == 204, passed.text
    # An admin moves to another authenticator app, and cannot turn it off.
    moved, no_codes = await set_up(http)
    assert moved != secret
    assert no_codes is None
    off = await http.delete("/v1/me/second-step")
    assert problem_type(off) == "second-step-needed"


async def test_the_only_passkey_of_a_second_step_without_an_app_stays(
    admin: Admin, sessionmaker: Sessions
) -> None:
    http, _email = admin
    assert (await register_passkey(http, SoftAuthenticator(WEB_ORIGIN))).status_code == 201
    assert (await http.post("/v1/me/second-step/passkey", json={})).status_code == 200
    async with sessionmaker() as db:
        await db.execute(update(SessionRow).values(method="passkey"))
        await db.commit()
    passkey = (await http.get("/v1/me/passkeys")).json()[0]["id"]
    kept = await http.delete(f"/v1/me/passkeys/{passkey}")
    assert problem_type(kept) == "last-second-step"
    await set_up(http)
    assert (await http.delete(f"/v1/me/passkeys/{passkey}")).status_code == 204


async def test_somebody_who_is_no_admin_may_turn_it_off(
    sign_in: SignIn, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    http, body = await sign_in(is_superadmin=True)
    await set_up(http)
    await change(sessionmaker, body["user"]["email"], is_superadmin=False)
    assert (await http.get("/v1/me/second-step")).json()["mayTurnOff"] is True
    assert (await http.delete("/v1/me/second-step")).status_code == 204
    async with make_client() as fresh:
        assert (await emailed(fresh, body["user"]["email"], queued_code)).json()[
            "purpose"
        ] == "sign-in"


# --- Reset, and superadmins' acts -----------------------------------------------------------------


async def test_a_superadmin_resets_another_persons_with_a_step_up_of_their_own(
    admin: Admin,
    sign_in: SignIn,
    sessionmaker: Sessions,
    make_client: ClientFactory,
    queued_code: CodeReader,
) -> None:
    http, _ = admin
    other, body = await sign_in(is_superadmin=True)
    user_id = body["user"]["id"]
    await set_up(other)
    await change(
        sessionmaker, body["user"]["email"], second_step_due=datetime.now(UTC) - timedelta(days=1)
    )
    url = f"/v1/admin/users/{user_id}/second-step/reset"
    assert problem_type(await http.post(url, json={})) == "confirmation-required"
    secret, codes = await set_up(http)
    assert (await http.post(url, json={"code": "333333"})).status_code == 400
    # A recovery code is for getting in, not for acts.
    assert (await http.post(url, json={"code": codes[0]})).status_code == 400
    done = await http.post(url, json={"code": totp(secret)})
    assert done.status_code == 200, done.text
    assert done.json()["secondStep"] is False
    async with sessionmaker() as db:
        actions = list(
            await db.scalars(
                select(audit.AuditEvent.action)
                .where(audit.AuditEvent.object_id == uuid.UUID(user_id))
                .order_by(audit.AuditEvent.seq)
            )
        )
    assert actions == ["user.second-step-on", "user.second-step-reset"]
    kinds = [
        s["kind"]
        for s in await queued(sessionmaker, "auth.send_second_step_email")
        if s["user_id"] == user_id
    ]
    assert kinds == ["on", "reset"]
    # They get in with the emailed code, and set it up before anything else.
    async with make_client() as fresh:
        opened = (await emailed(fresh, body["user"]["email"], queued_code)).json()
        assert opened["user"]["secondStep"]["required"] is True
        assert problem(await fresh.get("/v1/admin/users")) == "second-step-setup"
        await set_up(fresh)
        assert problem(await fresh.get("/v1/admin/users")) == "second-step-unproven"
        # The superadmin says once more that it is them, now that it is on.
        since = (await http.get(f"/v1/admin/users/{user_id}")).json()["secondStepUnproven"]
        confirm = f"/v1/admin/users/{user_id}/second-step/confirm"
        assert problem_type(await http.post(confirm, json={"since": since})) == (
            "confirmation-required"
        )
        told = await http.post(confirm, json={"since": since, "code": totp(secret, steps=1)})
        assert told.status_code == 200, told.text
        assert (await fresh.get("/v1/admin/users")).status_code == 200
    own = await http.post(
        f"/v1/admin/users/{(await http.get('/v1/me')).json()['id']}/second-step/reset", json={}
    )
    assert problem_type(own) == "own-account"


async def test_ygg_admin_resets_a_locked_out_superadmin(
    admin: Admin,
    settings: Settings,
    make_client: ClientFactory,
    queued_code: CodeReader,
) -> None:
    http, email = admin
    await set_up(http)
    await reset_account_second_step(settings, email)
    async with make_client() as fresh:
        assert (await emailed(fresh, email, queued_code)).json()["purpose"] == "sign-in"


async def test_making_a_superadmin_takes_an_authenticator_code_too(
    admin: Admin, sign_in: SignIn
) -> None:
    http, _ = admin
    _, body = await sign_in()
    url = f"/v1/admin/users/{body['user']['id']}/superadmin"
    ask = {"superadmin": True, "confirmEmail": body["user"]["email"]}
    secret, _ = await set_up(http)
    assert problem_type(await http.post(url, json=ask)) == "confirmation-required"
    granted = await http.post(url, json={**ask, "code": totp(secret)})
    assert granted.status_code == 200, granted.text
    assert granted.json()["isSuperadmin"] is True


async def test_the_console_does_not_take_a_second_step_away_by_removing_its_passkey(
    admin: Admin, sign_in: SignIn
) -> None:
    http, _ = admin
    other, body = await sign_in(is_superadmin=True)
    assert (await register_passkey(other, SoftAuthenticator(WEB_ORIGIN))).status_code == 201
    assert (await other.post("/v1/me/second-step/passkey", json={})).status_code == 200
    passkey = (await other.get("/v1/me/passkeys")).json()[0]["id"]
    user = f"/v1/admin/users/{body['user']['id']}"
    refused = await http.delete(f"{user}/passkeys/{passkey}")
    assert problem_type(refused) == "last-second-step"
    refused = await http.post(f"{user}/reset-identity", json={"removePasskeys": True})
    assert problem_type(refused) == "last-second-step"
    assert len((await other.get("/v1/me/passkeys")).json()) == 1


# --- What stands behind it ------------------------------------------------------------------------


def unchanged(identity: Identity, user_id: str, keys: dict[str, Any]) -> str:
    """The identity's signature of its stored keys, unchanged: that they are unlocked."""
    digest = keys_digest(stored(user_id, keys))
    message = bundle_update_message(user_id, digest, digest)
    return b64(identity.signing.sign(message).signature)


async def test_a_mailbox_alone_can_turn_it_on_but_it_then_vouches_for_nothing(
    sign_in: SignIn, make_client: ClientFactory, sessionmaker: Sessions, queued_code: CodeReader
) -> None:
    """Somebody who took an admin's mailbox signs in before the admin did it, turns the second step
    on and starts over: their new keys must still wait for a person (``projects.policy``)."""
    http, body = await sign_in(is_superadmin=True)
    user_id, email = body["user"]["id"], body["user"]["email"]
    identity = Identity()
    kept = await http.put("/v1/me/keys", json=identity_keys(identity))
    assert kept.status_code == 200, kept.text
    async with make_client() as thief:
        assert (await emailed(thief, email, queued_code)).json()["purpose"] == "sign-in"
        junk = b64(Identity().signing.sign(b"x").signature)
        await set_up(thief, keysProof=junk)
        assert (await account(sessionmaker, email)).second_step_proven is False
        new = {**identity_keys(Identity()), "previous": kept.json()["updatedAt"]}
        started = await thief.post("/v1/me/keys/start-over", json=new)
        assert started.status_code == 200, started.text
        user = await account(sessionmaker, email)
        assert user.keys_vouched is False
        # Nor do the new keys vouch for a second step moved after them.
        proof = unchanged(Identity(), user_id, started.json())
        await set_up(thief, keysProof=proof)
        assert (await account(sessionmaker, email)).second_step_proven is False


async def test_with_the_keys_unlocked_it_vouches_for_a_later_start_over(
    sign_in: SignIn, make_client: ClientFactory, sessionmaker: Sessions, queued_code: CodeReader
) -> None:
    http, body = await sign_in(is_superadmin=True)
    user_id, email = body["user"]["id"], body["user"]["email"]
    identity = Identity()
    kept = (await http.put("/v1/me/keys", json=identity_keys(identity))).json()
    secret, _ = await set_up(http, keysProof=unchanged(identity, user_id, kept))
    assert (await account(sessionmaker, email)).second_step_proven is True
    async with make_client() as fresh:
        token = (await emailed(fresh, email, queued_code)).json()["token"]
        opened = await fresh.post(
            "/v1/auth/second-step", json={"token": token, "code": totp(secret)}
        )
        assert opened.status_code == 200, opened.text
        new = {**identity_keys(Identity()), "previous": kept["updatedAt"]}
        assert (await fresh.post("/v1/me/keys/start-over", json=new)).status_code == 200
    assert (await account(sessionmaker, email)).keys_vouched is True


async def test_an_account_without_keys_has_nothing_to_prove(
    admin: Admin, sessionmaker: Sessions
) -> None:
    http, email = admin
    await set_up(http)
    assert (await account(sessionmaker, email)).second_step_proven is True


def test_every_kind_of_email_has_its_texts() -> None:
    kinds = get_args(second_step_notices.Kind)
    for texts in second_step_notices.TEXTS.values():
        assert all(f"{kind}.{part}" in texts for kind in kinds for part in ("subject", "body"))


async def test_the_emails_go_out(admin: Admin, sessionmaker: Sessions) -> None:
    http, email = admin
    await change(sessionmaker, email, locale="it")
    await set_up(http)
    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)
    async with httpx2.AsyncClient(base_url="http://127.0.0.1:8025/api/v1") as mailpit:
        found = (await mailpit.get("/search", params={"query": f'to:"{email}"'})).json()
        subjects = {m["Subject"] for m in found["messages"]}
        await mailpit.request(
            "DELETE", "/messages", json={"IDs": [m["ID"] for m in found["messages"]]}
        )
    assert "Secondo passaggio di accesso attivato" in subjects
