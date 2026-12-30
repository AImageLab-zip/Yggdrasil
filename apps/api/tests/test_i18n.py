"""Emails in the recipient's language: complete catalogs and the account's choice."""

import importlib
import uuid

import httpx2
import pytest
from conftest import SignIn, create_user
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_auth_otp import MAILPIT

from ygg_api import jobs
from ygg_api.auth.models import User
from ygg_api.i18n import CATALOGS, LOCALES, fields, pick

EMAIL_MODULES = (
    "ygg_api.auth.otp",
    "ygg_api.auth.browsers",
    "ygg_api.auth.notices",
    "ygg_api.auth.second_step_notices",
    "ygg_api.instance.notices",
    "ygg_api.instance.legal",
    "ygg_api.instance.unused_accounts",
    "ygg_api.instance.update_emails",
    "ygg_api.instance.requests",
    "ygg_api.exports.notify",
    "ygg_api.projects.notify",
    "ygg_api.projects.demo",
    "ygg_api.instance.alerts",
    "ygg_api.plugins.notify",
    "ygg_api.projects.appointments",
    "ygg_api.projects.notices",
)

CATALOG_NAMES = {
    "otp",
    "keys-notice",
    "new-browser",
    "second-step",
    "request-notices",
    "legal-notices",
    "unused-account",
    "update-email",
    "project-request",
    "export-ready",
    "invitation",
    "join-request",
    "superadmin-alerts",
    "plugin-enabled",
    "appointments",
    "project-notices",
}
"""Every email the API sends: a new one is listed here (and its module above), so its catalog is
checked."""


def test_every_email_catalog_has_every_key_in_every_language() -> None:
    for module in EMAIL_MODULES:
        importlib.import_module(module)
    assert set(CATALOGS) == CATALOG_NAMES
    problems = []
    for name, catalog in CATALOGS.items():
        assert set(catalog) == set(LOCALES), name
        english = catalog["en"]
        for locale in LOCALES:
            texts = catalog[locale]
            problems += [f"{name}: {locale} lacks {key}" for key in english if key not in texts]
            problems += [f"{name}: {locale} has stale {key}" for key in texts if key not in english]
            problems += [
                f"{name}: {locale}.{key} fields differ"
                for key in english
                if key in texts and fields(texts[key]) != fields(english[key])
            ]
    assert problems == []


def test_pick_takes_the_first_supported_locale() -> None:
    assert pick(None, "it", "en") == "it"
    assert pick("fr", None) == "en"
    assert pick("en", "it") == "en"


async def test_the_account_language_follows_it(sign_in: SignIn) -> None:
    email = "lingua@example.org"
    laptop, _ = await sign_in(email)
    tablet, _ = await sign_in(email)
    assert (await laptop.get("/v1/me")).json()["locale"] is None

    response = await laptop.put("/v1/me/locale", json={"locale": "it"})

    assert response.status_code == 200, response.text
    assert (await tablet.get("/v1/me")).json()["locale"] == "it"
    assert (await tablet.put("/v1/me/locale", json={"locale": None})).json() == {"locale": None}
    assert (await laptop.get("/v1/me")).json()["locale"] is None


@pytest.mark.parametrize("bad", ["fr", "IT", "", "it-IT"])
async def test_only_known_languages(sign_in: SignIn, bad: str) -> None:
    http, _ = await sign_in()
    assert (await http.put("/v1/me/locale", json={"locale": bad})).status_code == 422


async def _code_subject(client: httpx2.AsyncClient, email: str, locale: str | None) -> str:
    body: dict[str, str] = {"email": email, "purpose": "sign-in"}
    if locale:
        body["locale"] = locale
    assert (await client.post("/v1/auth/otp", json=body)).status_code == 202
    await jobs.app.run_worker_async(wait=False, install_signal_handlers=False, listen_notify=False)
    async with httpx2.AsyncClient(base_url=MAILPIT) as mailpit:
        found = (await mailpit.get("/search", params={"query": f'to:"{email}"'})).json()
        assert found["messages_count"] == 1
        message = (await mailpit.get(f"/message/{found['messages'][0]['ID']}")).json()
        await mailpit.request("DELETE", "/messages", json={"IDs": [message["ID"]]})
    return str(message["Subject"])


async def test_code_emails_use_the_account_language_else_the_page_language(
    client: httpx2.AsyncClient, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    email = f"lingua-{uuid.uuid4().hex[:10]}@example.org"
    await create_user(sessionmaker, email)

    assert await _code_subject(client, email, None) == "Yggdrasil sign-in code"
    assert await _code_subject(client, email, "it") == "Codice di accesso a Yggdrasil"
    async with sessionmaker() as db:
        await db.execute(update(User).where(User.email == email).values(locale="en"))
        await db.commit()
    assert await _code_subject(client, email, "it") == "Yggdrasil sign-in code"
