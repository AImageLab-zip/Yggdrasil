"""Emails about updates (spec §9, §13): the consent and the link that withdraws it, and what a
superadmin writes, tests on themselves and sends to the people who asked."""

import uuid
from datetime import UTC, datetime, timedelta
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
from ygg_api.instance.models import UpdateEmail
from ygg_api.instance.update_emails import PACE_SECONDS, TASK, TEXTS, as_html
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


async def try_out(http: httpx2.AsyncClient, body: dict[str, str] = NEWS) -> str:
    response = await http.post(f"{URL}/test", json=body)
    assert response.status_code == 200, response.text
    return str(response.json()["id"])


async def send(http: httpx2.AsyncClient, email_id: str, recipients: int) -> httpx2.Response:
    return await http.post(f"{URL}/{email_id}/send", json={"recipients": recipients})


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


def test_the_text_is_quoted_and_its_addresses_become_links() -> None:
    page = as_html('<b>Hi</b>\nsee https://a.example/x?y=1&z="2 (or https://b.example/).\n\nBye')
    assert page == (
        '<p>&lt;b&gt;Hi&lt;/b&gt;<br>see <a href="https://a.example/x?y=1&amp;z=">'
        "https://a.example/x?y=1&amp;z=</a>&quot;2 (or "
        '<a href="https://b.example/">https://b.example/</a>).</p><p>Bye</p>'
    )


async def test_a_message_goes_to_its_writer_first_then_once_to_who_wants_it(
    superadmin: httpx2.AsyncClient, sessionmaker: Sessions, settings: Settings
) -> None:
    writer = (await superadmin.get("/v1/me")).json()["email"]
    english = await reader(sessionmaker)
    italian = await reader(sessionmaker, locale="it")
    never = await create_user(sessionmaker, new_email("never"))
    await reader(sessionmaker, status=UserStatus.SUSPENDED)
    await reader(sessionmaker, updates_withdrawn_at=datetime.now(UTC) + timedelta(seconds=1))
    leaves = await reader(sessionmaker)
    for person in (writer, english.email, italian.email):
        await mail_to(person)

    assert (await superadmin.get(URL)).json() == {"recipients": 3, "sent": []}
    nowhere = await send(superadmin, str(uuid.uuid4()), 3)
    assert (nowhere.status_code, problem(nowhere)) == (404, "not-found")

    # The test goes to the writer only, though they never asked for updates, in both languages.
    email_id = await try_out(superadmin, {**NEWS, **ITALIAN})
    assert await try_out(superadmin, {**NEWS, **ITALIAN}) == email_id
    async with sessionmaker() as db:
        await db.execute(
            text(
                "DELETE FROM procrastinate_jobs WHERE id IN (SELECT max(id) FROM"
                " procrastinate_jobs GROUP BY args)"
            )
        )
        await db.commit()
    await run_mail_jobs(sessionmaker, TASK)
    tests = {m["Subject"] for m in await mail_to(writer)}
    assert tests == {"[Test] New viewer", "[Prova] Nuovo visualizzatore"}
    assert await mail_to(english.email) == []
    assert (await superadmin.get(URL)).json()["sent"] == []

    # The number on the page is the number it goes to.
    changed = await send(superadmin, email_id, 4)
    assert (changed.status_code, problem(changed)) == (409, "recipients-changed")
    done = await send(superadmin, email_id, 3)
    assert done.status_code == 200, done.text
    assert (done.json()["recipients"], done.json()["sentBy"]) == (3, writer)
    assert ("instance.update-email", email_id) in await instance_actions(superadmin)
    queue = [args for args in await queued(sessionmaker, TASK) if not args.get("test")]
    assert {args["user_id"] for args in queue} == {
        str(user.id) for user in (english, italian, leaves)
    }

    # One leaves before their email goes out.
    async with sessionmaker() as db:
        (await db.get_one(User, leaves.id)).updates_withdrawn_at = datetime.now(UTC)
        spread = await db.scalar(
            text(
                "SELECT extract(epoch FROM max(scheduled_at) - min(scheduled_at))"
                " FROM procrastinate_jobs WHERE task_name = 'instance.send_update_email'"
                " AND status = 'todo' AND queue_name = 'bulk'"
            )
        )
        assert round(spread) == 2 * PACE_SECONDS
        await db.execute(text("UPDATE procrastinate_jobs SET scheduled_at = NULL"))
        await db.commit()
    await run_mail_jobs(sessionmaker, TASK)

    source = message_from_bytes(await raw_mail(english.email))
    token = unsubscribe_token(settings, english.id)
    origin = settings.web_origins[0]
    assert source["List-Unsubscribe"] == f"<{origin}/v1/updates/unsubscribe/{token}>"
    assert source["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"
    [mine] = await mail_to(english.email)
    assert mine["Subject"] == "New viewer"
    assert "https://example.org/a?b=1&c=2." in mine["Text"]
    assert f"{origin}/unsubscribe#{token}" in mine["Text"]
    assert '<a href="https://example.org/a?b=1&amp;c=2">' in mine["HTML"]
    [theirs] = await mail_to(italian.email)
    assert theirs["Subject"] == "Nuovo visualizzatore"
    assert "Non ricevere più queste email" in theirs["Text"]
    assert await mail_to(leaves.email) == [] and await mail_to(never.email) == []

    [kept] = (await superadmin.get(URL)).json()["sent"]
    assert (kept["recipients"], kept["delivered"], kept["sentBy"]) == (3, 2, writer)
    # Never twice, by either way, nor with the Italian text changed.
    for again in (
        await send(superadmin, email_id, 2),
        await superadmin.post(f"{URL}/test", json={**NEWS, **ITALIAN}),
        await superadmin.post(f"{URL}/test", json=NEWS),
    ):
        assert (again.status_code, problem(again)) == (409, "already-sent")


async def test_only_the_tested_text_is_sent_and_only_with_a_new_code(
    superadmin: httpx2.AsyncClient, sessionmaker: Sessions
) -> None:
    await reader(sessionmaker)
    secret, _ = await set_up(superadmin)
    first = await try_out(superadmin)
    assert await try_out(superadmin, {**NEWS, "text": "Other words"}) != first
    await forget_step_up(sessionmaker)
    # Passing the step to come in is not enough: it takes a code of its own.
    refused = await send(superadmin, first, 1)
    assert (refused.status_code, problem(refused)) == (403, "second-step-required")
    async with sessionmaker() as db:
        assert list(await db.scalars(select(UpdateEmail.sent_at))) == [None, None]
    assert (await confirm(superadmin, totp(secret))).status_code == 204
    done = await send(superadmin, first, 1)
    assert done.status_code == 200, done.text
    assert done.json()["text"] == NEWS["text"]


async def test_nobody_wants_updates_so_nothing_is_sent(superadmin: httpx2.AsyncClient) -> None:
    assert (await superadmin.get(URL)).json()["recipients"] == 0
    assert (await send(superadmin, await try_out(superadmin), 0)).status_code == 422


async def test_emails_to_many_do_not_hold_back_a_sign_in_code(
    superadmin: httpx2.AsyncClient, sessionmaker: Sessions
) -> None:
    assert jobs.WORKERS[jobs.BULK_QUEUE] == 1
    assert jobs.app.tasks[TASK].queue == jobs.BULK_QUEUE
    await try_out(superadmin)
    async with sessionmaker() as db:
        queues = await db.execute(
            text("SELECT DISTINCT task_name, queue_name FROM procrastinate_jobs")
        )
        assert (TASK, jobs.BULK_QUEUE) in [tuple(row) for row in queues]


def test_a_long_address_in_a_header_is_not_folded(settings: Settings) -> None:
    """What `compose` relies on, for an installation with a long name."""
    msg = mail.message(settings, to="a@example.org", subject="s", text="t", html="h")
    msg.policy = msg.policy.clone(max_line_length=998)
    address = f"<https://{'long.' * 20}example.org/v1/updates/unsubscribe/{'a' * 97}>"
    msg["List-Unsubscribe"] = address
    assert f"List-Unsubscribe: {address}".encode() in msg.as_bytes()


def test_the_preview_ends_as_the_email_does() -> None:
    preview = Path(__file__).parents[2] / "web/src/admin/updateEmails.ts"
    shown = preview.read_text()
    for texts in TEXTS.values():
        assert f'"{texts["why"]}"' in shown and f'"{texts["stop"]}"' in shown
