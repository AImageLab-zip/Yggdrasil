"""Signing in with either code (owner decision of 29 December 2026): what the emailed one opens for
an account whose second step is on, what the authenticator app's does, and how little somebody who
knows only the address can try (``auth.assurance``, ``auth.second_step``)."""

import asyncio
import re
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2
import pytest
from conftest import ClientFactory, CodeReader, NewProject, SignIn, create_user
from fastapi import FastAPI
from signing import Identity
from sqlalchemy import event, func, select, update
from test_auth_keys import identity_keys
from test_authz_sweep import GATES, Gate, call, operations
from test_second_step import (
    Sessions,
    account,
    by_app,
    change,
    confirm,
    emailed,
    problem,
    queued,
    set_up,
    totp,
)

from ygg_api.auth import guard
from ygg_api.auth.housekeeping import cleanup
from ygg_api.auth.models import OtpGuard, UserStatus
from ygg_api.auth.models import Session as SessionRow
from ygg_api.projects.authz import ADMIN_ACTS, READS, Permission
from ygg_api.projects.models import Membership, Project, ProjectStatus

CONSOLE = "/v1/admin/users"


class Owner:
    """A superadmin with keys whose second step is on."""

    def __init__(self, http: httpx2.AsyncClient, email: str, secret: str, codes: list[str]) -> None:
        self.http, self.email, self.secret, self.codes = http, email, secret, codes


@pytest.fixture
async def owner(sign_in: SignIn) -> Owner:
    http, body = await sign_in(is_superadmin=True)
    kept = await http.put("/v1/me/keys", json=identity_keys(Identity()))
    assert kept.status_code == 200, kept.text
    return Owner(http, body["user"]["email"], *await set_up(http))


async def new_keys(http: httpx2.AsyncClient) -> dict[str, Any]:
    stored = (await http.get("/v1/me/keys")).json()
    return {**identity_keys(Identity()), "previous": stored["updatedAt"]}


# --- With the emailed code ------------------------------------------------------------------------


async def test_an_emailed_code_signs_in_and_the_console_asks_for_the_app_once(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    async with make_client() as fresh:
        opened = await emailed(fresh, owner.email, queued_code)
        assert opened.status_code == 200, opened.text
        assert opened.json()["purpose"] == "sign-in"
        state = opened.json()["user"]["secondStep"]
        assert (state["on"], state["passed"]) == (True, False)
        assert (await fresh.get("/v1/projects")).status_code == 200
        assert problem(await fresh.get(CONSOLE)) == "second-step-required"
        # A new access token does not pass it either.
        assert (await fresh.post("/v1/auth/refresh")).status_code == 204
        assert problem(await fresh.get(CONSOLE)) == "second-step-required"
        assert problem(await confirm(fresh, "000000")) == "second-step-invalid"
        assert (await confirm(fresh, totp(owner.secret))).status_code == 204
        assert (await fresh.get(CONSOLE)).status_code == 200
        assert (await fresh.get("/v1/me")).json()["secondStep"]["passed"] is True


async def test_an_older_ygg_which_expects_to_be_asked_signs_in_too(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    async with make_client() as old:
        opened = await emailed(old, owner.email, queued_code, secondStep=True)
        assert (opened.status_code, opened.json()["purpose"]) == (200, "sign-in")
        refused = await old.get(CONSOLE)
        assert "authenticator app" in refused.json()["detail"]


ASKED_BESIDES = {
    "projects_create_own_project",
    "me_start_authenticator",
    "me_set_authenticator",
    "me_renew_recovery_codes",
    "me_turn_off_mine",
    "me_put_keys",
    "me_start_over",
    "me_sign_out_others",
    "annotations_delete_annotation",
    "covers_remove_cover",
    "covers_dismiss_suggestion",
    "covers_restore_suggestion",
    "covers_check_picture",
    "covers_uncheck_picture",
}
"""What asks for the step though others may do it without: an admin's new project, what decides
whose account it is or keeps its owner out, and the changes that no key signs."""


async def test_what_an_admins_mailbox_alone_may_not_do(
    app: FastAPI,
    new_project: NewProject,
    make_client: ClientFactory,
    queued_code: CodeReader,
    sessionmaker: Sessions,
) -> None:
    """Every operation, by an admin of the project and superadmin signed in with the emailed code
    alone: the console and an admin's changes ask for the step, and nothing else does."""
    setup = await new_project()
    email = (await setup.admin.get("/v1/me")).json()["email"]
    await change(sessionmaker, email, is_superadmin=True)
    await set_up(setup.admin)
    async with sessionmaker() as db:
        await db.execute(update(Project).values(status=ProjectStatus.ACTIVE))
        await db.commit()
    async with make_client() as thief:
        assert (await emailed(thief, email, queued_code)).status_code == 200
        # An account whose keys were reset: whoever comes first would set them.
        asked, expected = set(), set(ASKED_BESIDES)
        await change(sessionmaker, email, x25519_public=None, ed25519_public=None, key_bundle=None)
        for op in operations(app):
            gate = GATES[op.id]
            if (
                gate
                in (
                    Gate.PUBLIC,
                    Gate.REFRESH,
                    Gate.PROCESSOR,
                    Gate.PROCESSOR_CLAIM,
                    Gate.INSTANCE_WORKER,
                )
                or op.id == "me_confirm"
            ):
                continue
            if gate is Gate.SUPERADMIN or (gate in ADMIN_ACTS and op.method != "get"):
                expected.add(op.id)
            url = op.path.replace("{project_id}", str(setup.id))
            url = re.sub(r"\{[^}]+\}", str(uuid.uuid4()), url)
            if problem(await call(thief, op, url)) == "second-step-required":
                asked.add(op.id)
        picture = f"{setup.url}/covers/pictures/{uuid.uuid4()}/checked"
        checked = await thief.put(picture, json={"files": "0" * 64})
        assert problem(checked) == "second-step-required"
    # These validate the body before they look at the account; tests here send them whole ones.
    assert expected - asked <= {
        "projects_create_own_project",
        "me_put_keys",
        "me_start_over",
        "me_set_authenticator",
        "covers_check_picture",
    }
    assert asked - expected == set()


def test_an_admins_acts_are_all_but_reading_annotating_and_what_comes_up_there() -> None:
    assert frozenset(Permission) - ADMIN_ACTS == READS | {
        Permission.ANNOTATIONS_WRITE,
        Permission.ANNOTATIONS_CONSENSUS,
        Permission.JOBS_RUN,
    }


async def test_a_mailbox_thief_does_not_sign_the_owner_out(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    async with make_client() as thief:
        await emailed(thief, owner.email, queued_code)
        [mine] = [s for s in (await thief.get("/v1/me/sessions")).json() if s["current"]]
        for session in (await thief.get("/v1/me/sessions")).json():
            if not session["current"]:
                ended = await thief.delete(f"/v1/me/sessions/{session['id']}")
                assert problem(ended) == "second-step-required"
        assert (await owner.http.get("/v1/me")).status_code == 200
        # Themselves they may.
        assert (await thief.delete(f"/v1/me/sessions/{mine['id']}")).status_code == 204


async def test_a_member_who_is_no_admin_is_never_asked(
    new_project: NewProject,
    make_client: ClientFactory,
    queued_code: CodeReader,
    sessionmaker: Sessions,
) -> None:
    """Somebody who was an admin when they turned it on, and uploads now by a flag."""
    setup = await new_project()
    email = (await setup.admin.get("/v1/me")).json()["email"]
    await set_up(setup.admin)
    async with sessionmaker() as db:
        await db.execute(update(Membership).values(role="annotator", can_upload=True))
        await db.execute(update(Project).values(status=ProjectStatus.ACTIVE))
        await db.commit()
    async with make_client() as fresh:
        await emailed(fresh, email, queued_code)
        gone = await fresh.delete(f"{setup.url}/patients/{uuid.uuid4()}")
        assert problem(gone) == "not-found"


async def test_nobody_is_let_in_from_a_session_that_may_not(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    async with make_client() as fresh:
        await emailed(fresh, owner.email, queued_code)
        assert (await fresh.get("/v1/me/admissions")).json() == []


# --- With the app ---------------------------------------------------------------------------------


async def test_the_app_signs_in_alone_and_each_code_once(
    owner: Owner, make_client: ClientFactory, sessionmaker: Sessions
) -> None:
    code = totp(owner.secret)
    async with make_client() as fresh:
        opened = await by_app(fresh, owner.email, f"{code[:3]} {code[3:]}")
        assert opened.status_code == 200, opened.text
        state = opened.json()["secondStep"]
        assert (state["on"], state["passed"]) == (True, True)
        assert (await fresh.get(CONSOLE)).status_code == 200
    # Somebody who saw it type it again.
    async with make_client(ip="10.8.0.2") as thief:
        assert problem(await by_app(thief, owner.email, code)) == "second-step-invalid"
        assert (await thief.get("/v1/me")).status_code == 401
    # The address is told of the new browser, as with an emailed code.
    assert len(await queued(sessionmaker, "auth.send_new_browser_email")) == 1


async def test_one_code_opens_one_session_however_many_ask_at_once(
    owner: Owner, make_client: ClientFactory
) -> None:
    code = totp(owner.secret)
    async with make_client() as one, make_client(ip="10.8.0.3") as two:
        answers = await asyncio.gather(
            by_app(one, owner.email, code), by_app(two, owner.email, code)
        )
    assert sorted(a.status_code for a in answers) == [200, 400]


async def test_a_recovery_code_does_not_sign_in(owner: Owner, make_client: ClientFactory) -> None:
    async with make_client() as fresh:
        assert problem(await by_app(fresh, owner.email, owner.codes[0])) == "second-step-invalid"
    assert (await owner.http.get("/v1/me/second-step")).json()["recoveryCodes"] == 8


async def test_not_remembered_the_session_ends_with_the_browser(
    owner: Owner, make_client: ClientFactory, sessionmaker: Sessions
) -> None:
    async with make_client() as shared:
        opened = await by_app(shared, owner.email, totp(owner.secret), remember=False)
        assert opened.status_code == 200, opened.text
        assert "__Host-ygg_browser" not in shared.cookies
    async with sessionmaker() as db:
        row = await db.scalar(select(SessionRow).order_by(SessionRow.created_at.desc()).limit(1))
        assert row is not None and row.remembered is False


async def test_a_suspended_account_stays_out(
    owner: Owner, make_client: ClientFactory, sessionmaker: Sessions
) -> None:
    await change(sessionmaker, owner.email, status=UserStatus.SUSPENDED)
    async with make_client() as fresh:
        assert problem(await by_app(fresh, owner.email, "123456")) == "second-step-invalid"
        right = await by_app(fresh, owner.email, totp(owner.secret))
        assert problem(right) == "account-suspended"
        assert (await fresh.get("/v1/me")).status_code == 401


# --- Guessing -------------------------------------------------------------------------------------


async def test_strangers_get_five_guesses_a_month_between_them_and_keep_nobody_out(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    async with make_client() as remembered:
        assert (await emailed(remembered, owner.email, queued_code)).status_code == 200
        assert (await remembered.post("/v1/auth/logout")).status_code == 204
        answers = []
        for ip in range(8):
            async with make_client(ip=f"10.8.1.{ip + 1}") as thief:
                answers.append(problem(await by_app(thief, owner.email, "111111")))
        assert answers == ["second-step-invalid"] * 5 + ["authenticator-closed"] * 3
        # Subaddresses are the same mailbox.
        async with make_client(ip="10.8.1.20") as thief:
            name, host = owner.email.split("@")
            again = await by_app(thief, f"{name}+x@{host}", "111111")
            assert problem(again) == "authenticator-closed"
            # Nor does the right code open it there, or the limit would tell which one is right.
            right = await by_app(thief, owner.email, totp(owner.secret))
            assert problem(right) == "authenticator-closed"
            assert "code by email" in right.json()["detail"]
        # The owner's browser is no stranger, nor are their open sessions, and on a new one there
        # is the emailed code.
        signed_in = await by_app(remembered, owner.email, totp(owner.secret))
        assert signed_in.status_code == 200, signed_in.text
    assert (await confirm(owner.http, owner.codes[0])).status_code == 204
    async with make_client(ip="10.8.1.30") as fresh:
        assert (await emailed(fresh, owner.email, queued_code)).status_code == 200

    # It outlasts the clean-up, and ends by itself.
    await cleanup(0)
    async with make_client(ip="10.8.1.40") as thief:
        assert problem(await by_app(thief, owner.email, "111111")) == "authenticator-closed"
        async with sessionmaker() as db:
            await db.execute(
                update(OtpGuard)
                .where(OtpGuard.failures == guard.STRANGER_FAILURES)
                .values(day=datetime.now(UTC).date() - timedelta(days=1))
            )
            await db.commit()
        assert problem(await by_app(thief, owner.email, "111111")) == "second-step-invalid"


async def test_guesses_at_once_share_the_limit(owner: Owner, make_client: ClientFactory) -> None:
    async def guess(ip: int) -> str:
        async with make_client(ip=f"10.8.2.{ip + 1}") as thief:
            return problem(await by_app(thief, owner.email, "111111"))

    answers = await asyncio.gather(*(guess(ip) for ip in range(12)))
    assert answers.count("second-step-invalid") == 5
    assert answers.count("authenticator-closed") == 7


async def test_on_a_remembered_browser_wrong_codes_count_with_the_accounts_others(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    async with make_client() as known:
        await emailed(known, owner.email, queued_code)
        for _ in range(6):
            assert problem(await confirm(known, "111111")) == "second-step-invalid"
        answers = [problem(await by_app(known, owner.email, "111111")) for _ in range(6)]
    assert answers == ["second-step-invalid"] * 5 + ["rate-limited"]


async def test_signing_in_and_confirming_at_once_wait_for_each_other(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader
) -> None:
    async with make_client() as known:
        await emailed(known, owner.email, queued_code)
        answers = await asyncio.gather(
            *(
                by_app(known, owner.email, "111111") if n % 2 else confirm(known, "111111")
                for n in range(16)
            )
        )
    assert {a.status_code for a in answers} <= {400, 429}


async def test_nothing_tells_who_has_an_account_or_an_app(
    owner: Owner, make_client: ClientFactory, sessionmaker: Sessions
) -> None:
    """Somebody with an app, somebody without one, somebody suspended and nobody: the same answers,
    from the first guess to the closed door, and the same statements to the database."""
    tag = uuid.uuid4().hex[:8]
    plain = (await create_user(sessionmaker, f"plain-{tag}@example.org")).email
    out = (
        await create_user(sessionmaker, f"out-{tag}@example.org", status=UserStatus.SUSPENDED)
    ).email
    engine = sessionmaker.kw["bind"].sync_engine
    seen = []
    for index, address in enumerate((owner.email, plain, out, f"nobody-{tag}@example.org")):
        statements: list[str] = []

        def note(*args: Any, into: list[str] = statements) -> None:
            into.append(args[2])

        event.listen(engine, "before_cursor_execute", note)
        try:
            answers = []
            async with make_client(ip=f"10.8.3.{index + 1}") as http:
                for _ in range(6):
                    wrong = await by_app(http, address, "000000")
                    headers = {k: v for k, v in wrong.headers.items() if k != "x-request-id"}
                    body = {k: v for k, v in wrong.json().items() if k != "requestId"}
                    answers.append((wrong.status_code, body, headers))
        finally:
            event.remove(engine, "before_cursor_execute", note)
        seen.append((answers, statements))
    assert seen[0][1], "the statements were not seen"
    assert seen[0] == seen[1] == seen[2] == seen[3]


# --- Whose account it is: a new code from the app ---------------------------------------------------


@pytest.mark.parametrize("way", ["email", "app"])
async def test_the_code_that_signed_in_neither_starts_over_nor_changes_the_step(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader, way: str
) -> None:
    """Whichever it was: a code of its own does, and never an emailed one."""
    async with make_client() as fresh:
        if way == "email":
            assert (await emailed(fresh, owner.email, queued_code)).status_code == 200
        else:
            assert (await by_app(fresh, owner.email, totp(owner.secret))).status_code == 200
        body = await new_keys(fresh)
        for method, path, sent in (
            ("POST", "/v1/me/keys/start-over", body),
            ("POST", "/v1/me/second-step/authenticator/options", None),
            ("POST", "/v1/me/second-step/authenticator", {"setup": "AAAA", "code": "123456"}),
            ("POST", "/v1/me/second-step/recovery-codes", None),
            ("DELETE", "/v1/me/second-step", None),
        ):
            answer = await fresh.request(method, path, json=sent)
            assert problem(answer) == "second-step-required", path
        assert (await confirm(fresh, owner.codes[0])).status_code == 204
        started = await fresh.post("/v1/me/keys/start-over", json=body)
        assert started.status_code == 200, started.text


async def test_a_code_confirmed_a_while_ago_is_not_now(
    owner: Owner, make_client: ClientFactory, sessionmaker: Sessions
) -> None:
    async with make_client() as fresh:
        assert (await by_app(fresh, owner.email, totp(owner.secret))).status_code == 200
        assert (await confirm(fresh, owner.codes[1])).status_code == 204
        async with sessionmaker() as db:
            await db.execute(
                update(SessionRow).values(
                    step_confirmed_at=datetime.now(UTC) - timedelta(minutes=11)
                )
            )
            await db.commit()
        late = await fresh.post("/v1/me/keys/start-over", json=await new_keys(fresh))
        assert problem(late) == "second-step-required"
    assert (await account(sessionmaker, owner.email)).keys_vouched is True


# --- What one code from a superadmin's app does -----------------------------------------------------


async def test_one_code_from_a_superadmins_app_makes_no_operator_and_lets_nobody_back_in(
    owner: Owner, sign_in: SignIn, make_client: ClientFactory
) -> None:
    _, other = await sign_in()
    user, code = other["user"], totp(owner.secret)
    async with make_client() as thief:
        assert (await by_app(thief, owner.email, code)).status_code == 200
        users, projects = "/v1/admin/users", "/v1/admin/projects"
        grant = {"superadmin": True, "confirmEmail": user["email"], "code": code}
        again = await thief.post(f"{users}/{user['id']}/superadmin", json=grant)
        assert problem(again) == "second-step-invalid"
        confirmed = await thief.post(
            f"{projects}/{uuid.uuid4()}/members/{user['id']}/confirm", json={"keyGeneration": 1}
        )
        assert problem(confirmed) == "second-step-required"


async def test_after_a_reset_of_the_keys_the_mailbox_alone_sets_none(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    await change(
        sessionmaker, owner.email, x25519_public=None, ed25519_public=None, key_bundle=None
    )
    async with make_client() as fresh:
        await emailed(fresh, owner.email, queued_code)
        keys = identity_keys(Identity())
        assert problem(await fresh.put("/v1/me/keys", json=keys)) == "second-step-required"
        assert (await confirm(fresh, totp(owner.secret))).status_code == 204
        assert (await fresh.put("/v1/me/keys", json=keys)).status_code == 200
    assert (await account(sessionmaker, owner.email)).keys_vouched is True


async def test_an_admins_new_project_takes_the_step(
    owner: Owner, make_client: ClientFactory, queued_code: CodeReader, sessionmaker: Sessions
) -> None:
    async with make_client() as fresh:
        await emailed(fresh, owner.email, queued_code)
        made = await fresh.post("/v1/projects", json={"title": "Mine"})
        assert problem(made) == "second-step-required", made.text
    async with sessionmaker() as db:
        assert await db.scalar(select(func.count()).select_from(Project)) == 0
