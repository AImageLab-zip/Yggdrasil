"""Emails about updates (spec §9, §13): the consent and the link that withdraws it, and what a
superadmin writes and sends to the people they pick."""

import re
import uuid
from datetime import UTC, datetime
from email import message_from_bytes
from pathlib import Path
from typing import Any

import httpx2
import pytest
from conftest import ClientFactory, SignIn, create_user
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_requests_users import MAILPIT, instance_actions, mail_to, run_mail_jobs
from test_second_step import confirm, forget_step_up, problem, queued, set_up, totp

from ygg_api import jobs, mail
from ygg_api.auth.models import User, UserStatus
from ygg_api.auth.updates import unsubscribe_token
from ygg_api.instance.models import UpdateEmail, UpdateEmailRecipient
from ygg_api.instance.update_emails import PACE_SECONDS, TASK, TEXTS, as_html
from ygg_api.projects.models import Encryption, Membership, MembershipState, Project
from ygg_api.settings import Settings

type Sessions = async_sessionmaker[AsyncSession]

URL = "/v1/admin/update-emails"
NEWS = {"subject": "New viewer", "text": "Hello,\n\nread https://example.org/a?b=1&c=2.\nBye"}
ITALIAN = {"subjectIt": "Nuovo visualizzatore", "textIt": "Ciao"}


def new_email(name: str = "reader") -> str:
    return f"{name}-{uuid.uuid4().hex[:10]}@example.org"


async def reader(sessionmaker: Sessions, **fields: Any) -> User:
    """An account that asked for updates."""
    fields = {"updates_consented_at": datetime.now(UTC), **fields}
    return await create_user(sessionmaker, new_email(), **fields)


async def wanted(sessionmaker: Sessions, user: User) -> tuple[datetime | None, datetime | None]:
    async with sessionmaker() as db:
        row = await db.get_one(User, user.id)
        return row.updates_consented_at, row.updates_withdrawn_at


async def send(
    http: httpx2.AsyncClient, *people: User, body: dict[str, str] = NEWS
) -> httpx2.Response:
    ids = [str(person.id) for person in people]
    return await http.post(f"{URL}/send", json={**body, "userIds": ids})


async def deliver(sessionmaker: Sessions) -> None:
    """Run the emails waiting, at once instead of spread out."""
    async with sessionmaker() as db:
        await db.execute(text("UPDATE procrastinate_jobs SET scheduled_at = NULL"))
        await db.commit()
    await run_mail_jobs(sessionmaker, TASK)


async def change(sessionmaker: Sessions, user: User, **fields: Any) -> None:
    async with sessionmaker() as db:
        row = await db.get_one(User, user.id)
        for name, value in fields.items():
            setattr(row, name, value)
        await db.commit()


async def raw_mail(email: str) -> bytes:
    async with httpx2.AsyncClient(base_url=MAILPIT) as mailpit:
        found = (await mailpit.get("/search", params={"query": f'to:"{email}"'})).json()
        return (await mailpit.get(f"/message/{found['messages'][0]['ID']}/raw")).content


# --- The consent ----------------------------------------------------------------------------------


async def test_nobody_is_asked_for_until_they_ask_and_both_times_are_kept(sign_in: SignIn) -> None:
    http, body = await sign_in()
    assert body["user"]["updates"] == {"wanted": False, "consentedAt": None, "withdrawnAt": None}
    given = (await http.put("/v1/me/updates", json={"wanted": True})).json()
    assert given["wanted"] is True and given["withdrawnAt"] is None
    # What stands keeps its time.
    assert (await http.put("/v1/me/updates", json={"wanted": True})).json() == given
    stopped = (await http.put("/v1/me/updates", json={"wanted": False})).json()
    assert stopped["wanted"] is False
    assert stopped["consentedAt"] == given["consentedAt"] < stopped["withdrawnAt"]
    assert (await http.get("/v1/me")).json()["updates"] == stopped
    again = (await http.put("/v1/me/updates", json={"wanted": True})).json()
    assert again["wanted"] is True and again["withdrawnAt"] == stopped["withdrawnAt"]


async def test_the_link_stops_the_emails_without_signing_in(
    make_client: ClientFactory, sessionmaker: Sessions, settings: Settings
) -> None:
    user, other = await reader(sessionmaker), await reader(sessionmaker)
    token = unsubscribe_token(settings, user.id)
    async with make_client(ip="10.7.0.1") as anyone:
        swapped = f"{other.id.hex}.{token.rpartition('.')[2]}"
        for wrong in ("", "x", ".", f"{token}0", swapped, "é.é"):
            refused = await anyone.post("/v1/updates/unsubscribe", json={"token": wrong})
            assert (refused.status_code, problem(refused)) == (404, "not-found"), wrong
        assert (await wanted(sessionmaker, user))[1] is None
        assert (
            await anyone.post("/v1/updates/unsubscribe", json={"token": token})
        ).status_code == 204
        withdrawn = (await wanted(sessionmaker, user))[1]
        assert withdrawn is not None
        # Twice changes nothing, and nobody else's stopped.
        assert (
            await anyone.post("/v1/updates/unsubscribe", json={"token": token})
        ).status_code == 204
        assert (await wanted(sessionmaker, user))[1] == withdrawn
        assert (await wanted(sessionmaker, other))[1] is None
        # The link of a deleted account answers the same.
        gone = unsubscribe_token(settings, uuid.uuid7())
        assert (
            await anyone.post("/v1/updates/unsubscribe", json={"token": gone})
        ).status_code == 204


async def test_a_no_is_kept_from_who_never_asked(
    make_client: ClientFactory, sessionmaker: Sessions, settings: Settings, sign_in: SignIn
) -> None:
    user = await create_user(sessionmaker, new_email("never"))
    async with make_client() as anyone:
        token = unsubscribe_token(settings, user.id)
        done = await anyone.post("/v1/updates/unsubscribe", json={"token": token})
        assert done.status_code == 204
        given, withdrawn = await wanted(sessionmaker, user)
        assert given is None and withdrawn is not None
        await anyone.post("/v1/updates/unsubscribe", json={"token": token})
        assert await wanted(sessionmaker, user) == (None, withdrawn)
    # Asking afterwards works as for anybody.
    http, _ = await sign_in(email=user.email)
    again = (await http.put("/v1/me/updates", json={"wanted": True})).json()
    assert again["wanted"] is True


async def test_a_mail_programs_own_button_posts_without_an_origin(
    make_client: ClientFactory, sessionmaker: Sessions, settings: Settings
) -> None:
    user = await reader(sessionmaker)
    token = unsubscribe_token(settings, user.id)
    url = f"/v1/updates/unsubscribe/{token}"
    async with make_client(origin=None) as program:
        # Opened as a page, by a scanner or an older program: nothing changes.
        opened = await program.get(url)
        assert opened.status_code == 303
        assert opened.headers["location"] == f"{settings.web_origins[0]}/unsubscribe#{token}"
        assert (await wanted(sessionmaker, user))[1] is None
        assert (await program.post(f"{url}0")).status_code == 404
        done = await program.post(url, data={"List-Unsubscribe": "One-Click"})
        assert done.status_code == 204, done.text
        # Only this address does without an origin.
        page = await program.post("/v1/updates/unsubscribe", json={"token": token})
        assert problem(page) == "origin-not-allowed"
    assert (await wanted(sessionmaker, user))[1] is not None


# --- Writing, testing, sending --------------------------------------------------------------------


@pytest.mark.parametrize(
    "change",
    [
        {"subject": "Two\nlines"},
        {"subject": "Hidden\r\nBcc: someone@example.org"},
        {"subject": "Broken\N{LINE SEPARATOR}line"},
        {"subject": "  "},
        {"subject": "x" * 151},
        {"text": " \n "},
        {"text": "nul \x00"},
        {"subjectIt": "Solo l'oggetto"},
        {"textIt": "Solo il testo"},
    ],
)
async def test_what_is_written_cannot_break_an_email(
    superadmin: httpx2.AsyncClient, change: dict[str, str]
) -> None:
    refused = await superadmin.post(f"{URL}/test", json={**NEWS, **change})
    assert refused.status_code == 422, refused.text
    user_ids = [str(uuid.uuid4())]
    refused = await superadmin.post(f"{URL}/send", json={**NEWS, **change, "userIds": user_ids})
    assert refused.status_code == 422, refused.text


def test_the_text_is_quoted_and_its_addresses_become_links() -> None:
    page = as_html('<b>Hi</b>\nsee https://a.example/x?y=1&z="2 (or https://b.example/).\n\nBye')
    # Without how it looks: what is quoted, and what is a link.
    assert re.sub(r' (class|style)="[^"]*"', "", page) == (
        '<p>&lt;b&gt;Hi&lt;/b&gt;<br>see <a href="https://a.example/x?y=1&amp;z=">'
        "https://a.example/x?y=1&amp;z=</a>&quot;2 (or "
        '<a href="https://b.example/">https://b.example/</a>).</p><p>Bye</p>'
    )


async def test_the_accounts_say_what_they_are_and_what_they_said(
    superadmin: httpx2.AsyncClient, sessionmaker: Sessions
) -> None:
    never = await create_user(sessionmaker, new_email("never"))
    asked = await reader(sessionmaker)
    stopped = await reader(sessionmaker)
    await change(sessionmaker, stopped, updates_withdrawn_at=datetime.now(UTC))
    refused = await create_user(
        sessionmaker, new_email("refused"), updates_withdrawn_at=datetime.now(UTC)
    )
    listed = {row["id"]: row for row in (await superadmin.get("/v1/admin/users")).json()}
    said = [listed[str(user.id)]["updates"] for user in (never, asked, stopped, refused)]
    assert said == ["none", "asked", "stopped", "stopped"]
    assert listed[str(never.id)]["projects"] == []

    async with sessionmaker() as db:
        project = Project(
            slug=f"p-{uuid.uuid4().hex[:8]}",
            title="Knees",
            encryption=Encryption.E2E,
            creator_id=asked.id,
            quota_storage_bytes=1,
            quota_members=9,
            quota_processors=0,
        )
        db.add(project)
        await db.flush()
        for user, role, state in (
            (asked, "admin", MembershipState.ACTIVE),
            (never, "viewer", MembershipState.REMOVED),
        ):
            db.add(Membership(project_id=project.id, user_id=user.id, role=role, state=state))
        await db.commit()
    listed = {row["id"]: row for row in (await superadmin.get("/v1/admin/users")).json()}
    mine = [{"id": str(project.id), "title": "Knees", "role": "admin"}]
    assert listed[str(asked.id)]["projects"] == mine
    assert listed[str(never.id)]["projects"] == []
    assert (await superadmin.get(f"/v1/admin/users/{asked.id}")).json()["projects"] == mine


async def test_it_goes_to_who_is_picked_but_never_to_who_stopped_them(
    superadmin: httpx2.AsyncClient, sessionmaker: Sessions, settings: Settings
) -> None:
    writer = (await superadmin.get("/v1/me")).json()["email"]
    english = await reader(sessionmaker)
    italian = await reader(sessionmaker, locale="it")
    never = await create_user(sessionmaker, new_email("never"))
    mai = await create_user(sessionmaker, new_email("mai"), locale="it")
    leaves = await create_user(sessionmaker, new_email("leaves"))
    unpicked = await reader(sessionmaker)
    suspended = await reader(sessionmaker, status=UserStatus.SUSPENDED)
    stopped = await reader(sessionmaker)
    await change(sessionmaker, stopped, updates_withdrawn_at=datetime.now(UTC))
    refused = await create_user(
        sessionmaker, new_email("refused"), updates_withdrawn_at=datetime.now(UTC)
    )
    assert (await superadmin.get(URL)).json() == []

    # Nobody is left of them: nothing is sent, nor kept.
    none = await send(superadmin, suspended, stopped, refused)
    assert (none.status_code, problem(none)) == (409, "nobody-left")
    assert (await send(superadmin)).status_code == 422
    assert (await superadmin.get(URL)).json() == []

    # No test was needed. Whoever cannot get it is left out and counted.
    people = (english, italian, never, mai, leaves)
    done = await send(
        superadmin, *people, english, suspended, stopped, refused, body={**NEWS, **ITALIAN}
    )
    assert done.status_code == 200, done.text
    email_id = done.json()["id"]
    assert (done.json()["recipients"], done.json()["skipped"]) == (5, 3)
    assert done.json()["sentBy"] == writer
    assert ("instance.update-email", email_id) in await instance_actions(superadmin)
    queue = await queued(sessionmaker, TASK)
    assert sorted(args["user_id"] for args in queue) == sorted(str(user.id) for user in people)
    async with sessionmaker() as db:
        spread = await db.scalar(
            text(
                "SELECT extract(epoch FROM max(scheduled_at) - min(scheduled_at))"
                " FROM procrastinate_jobs WHERE task_name = 'instance.send_update_email'"
                " AND status = 'todo' AND queue_name = 'bulk'"
            )
        )
        assert round(spread) == 4 * PACE_SECONDS

    # One stops them before their email goes out.
    await change(sessionmaker, leaves, updates_withdrawn_at=datetime.now(UTC))
    await deliver(sessionmaker)

    source = message_from_bytes(await raw_mail(never.email))
    token = unsubscribe_token(settings, never.id)
    origin = settings.web_origins[0]
    assert source["List-Unsubscribe"] == f"<{origin}/v1/updates/unsubscribe/{token}>"
    assert source["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"
    # One person's address on each, and nobody else's anywhere in it.
    raw = (await raw_mail(english.email)).decode()
    assert message_from_bytes(raw.encode()).get_all("To") == [english.email]
    assert source.get_all("Cc") is None and source.get_all("Bcc") is None
    assert not any(user.email in raw for user in people if user.id != english.id)

    [mine] = await mail_to(english.email)
    assert mine["Subject"] == "New viewer"
    assert "https://example.org/a?b=1&c=2." in mine["Text"]
    assert '<a href="https://example.org/a?b=1&amp;c=2" ' in mine["HTML"]
    [theirs] = await mail_to(italian.email)
    assert theirs["Subject"] == "Nuovo visualizzatore"
    # The reason is the true one, for each, in both parts.
    asked, account = "because you asked", "because you have an account on Yggdrasil"
    [unasked] = await mail_to(never.email)
    [senza] = await mail_to(mai.email)
    for part in ("Text", "HTML"):
        assert asked in mine[part] and account not in mine[part]
        assert account in unasked[part] and asked not in unasked[part]
        assert f"{origin}/unsubscribe#{token}" in unasked[part]
        assert "hai chiesto" in theirs[part] and "hai un account" not in theirs[part]
        assert "hai un account" in senza[part] and "hai chiesto" not in senza[part]
    for person in (leaves, unpicked, suspended, stopped, refused):
        assert await mail_to(person.email) == []

    [kept] = (await superadmin.get(URL)).json()
    assert (kept["recipients"], kept["delivered"], kept["sentBy"]) == (5, 4, writer)
    got = (await superadmin.get(f"{URL}/{email_id}/people")).json()
    assert {row["email"]: (row["sentAt"] is not None, row["waiting"]) for row in got} == {
        **{user.email: (True, False) for user in people},
        leaves.email: (False, False),
    }


async def test_a_text_goes_to_other_people_later_and_to_nobody_twice(
    superadmin: httpx2.AsyncClient, sessionmaker: Sessions
) -> None:
    first, second, third = [await reader(sessionmaker) for _ in range(3)]
    assert (await send(superadmin, first)).status_code == 200
    # Already while it waits; the Italian version and the spaces do not make it another text.
    again = await send(superadmin, first, body={**NEWS, **ITALIAN, "text": NEWS["text"] + " \n"})
    assert (again.status_code, problem(again)) == (409, "nobody-left")
    await deliver(sessionmaker)

    more = await send(superadmin, first, second)
    assert more.status_code == 200, more.text
    assert (more.json()["recipients"], more.json()["skipped"]) == (1, 1)
    await deliver(sessionmaker)
    assert [len(await mail_to(user.email)) for user in (first, second)] == [1, 1]
    assert [row["recipients"] for row in (await superadmin.get(URL)).json()] == [1, 1]
    # A job that runs again sends nothing.
    await jobs.app.tasks[TASK].func(email_id=more.json()["id"], user_id=str(second.id))
    assert await mail_to(second.email) == []
    # Other words are another email.
    assert (await send(superadmin, first, body={**NEWS, "text": "Other"})).status_code == 200

    # Who stopped them before theirs went out, and asks again, never got it.
    assert (await send(superadmin, third)).status_code == 200
    await change(sessionmaker, third, updates_withdrawn_at=datetime.now(UTC))
    await deliver(sessionmaker)
    await change(sessionmaker, third, updates_consented_at=datetime.now(UTC))
    assert (await send(superadmin, third)).json()["recipients"] == 1

    # What is kept of a person goes with their account; the numbers stay.
    async with sessionmaker() as db:
        await db.delete(await db.get_one(User, second.id))
        await db.commit()
        left = await db.scalars(
            select(UpdateEmailRecipient.user_id).where(UpdateEmailRecipient.user_id == second.id)
        )
        assert left.all() == []
    sent = {row["id"]: row for row in (await superadmin.get(URL)).json()}
    assert sent[more.json()["id"]]["delivered"] == 1


async def test_a_test_goes_to_its_writer_alone(
    superadmin: httpx2.AsyncClient, sessionmaker: Sessions
) -> None:
    writer = (await superadmin.get("/v1/me")).json()["email"]
    other = await reader(sessionmaker)
    await mail_to(writer)
    tried = await superadmin.post(f"{URL}/test", json={**NEWS, **ITALIAN})
    assert tried.status_code == 204, tried.text
    await deliver(sessionmaker)
    tests = await mail_to(writer)
    assert {m["Subject"] for m in tests} == {"[Test] New viewer", "[Prova] Nuovo visualizzatore"}
    # They never asked for updates, and it says so to them too.
    assert not any("because you asked" in m["Text"] for m in tests)
    assert await mail_to(other.email) == []
    assert (await superadmin.get(URL)).json() == []


async def test_only_superadmins_send_and_only_with_a_new_code(
    superadmin: httpx2.AsyncClient, sessionmaker: Sessions, sign_in: SignIn
) -> None:
    person = await reader(sessionmaker)
    ordinary, _ = await sign_in()
    assert (await send(ordinary, person)).status_code == 403
    assert (await ordinary.get(f"{URL}/{uuid.uuid4()}/people")).status_code == 403

    secret, _ = await set_up(superadmin)
    await forget_step_up(sessionmaker)
    # Passing the step to come in is not enough: it takes a code of its own.
    refused = await send(superadmin, person)
    assert (refused.status_code, problem(refused)) == (403, "second-step-required")
    async with sessionmaker() as db:
        assert (await db.scalars(select(UpdateEmail.id))).all() == []
    assert (await confirm(superadmin, totp(secret))).status_code == 204
    done = await send(superadmin, person)
    assert done.status_code == 200, done.text


async def test_emails_to_many_do_not_hold_back_a_sign_in_code(
    superadmin: httpx2.AsyncClient, sessionmaker: Sessions
) -> None:
    assert jobs.WORKERS[jobs.BULK_QUEUE] == 1
    assert jobs.app.tasks[TASK].queue == jobs.BULK_QUEUE
    assert (await superadmin.post(f"{URL}/test", json=NEWS)).status_code == 204
    async with sessionmaker() as db:
        queues = await db.execute(
            text("SELECT DISTINCT task_name, queue_name FROM procrastinate_jobs")
        )
        assert (TASK, jobs.BULK_QUEUE) in [tuple(row) for row in queues]


def test_a_long_address_in_a_header_is_not_folded(settings: Settings) -> None:
    """What `compose` relies on, for an installation with a long name."""
    msg = mail.message(settings, to="a@example.org", subject="s", headline="h", text="t", html="h")
    msg.policy = msg.policy.clone(max_line_length=998)
    address = f"<https://{'long.' * 20}example.org/v1/updates/unsubscribe/{'a' * 97}>"
    msg["List-Unsubscribe"] = address
    assert f"List-Unsubscribe: {address}".encode() in msg.as_bytes()


def test_the_preview_ends_as_the_email_does() -> None:
    preview = Path(__file__).parents[2] / "web/src/admin/updateEmails.ts"
    shown = preview.read_text()
    for texts in TEXTS.values():
        assert all(f'"{texts[key]}"' in shown for key in ("why", "why_account", "stop"))
