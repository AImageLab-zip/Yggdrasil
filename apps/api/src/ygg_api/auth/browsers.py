"""The browsers an account knows, and the email about a new one (spec §9).

With an emailed code enough to sign in, whoever reads the mailbox opens the account. So the
account's address is told whenever it is opened on a browser it does not know, with a link that
signs that browser out, from any device and without signing in.

A browser is known by a random value in the ``__Host-ygg_browser`` cookie, set where the person
asked to be remembered; the server keeps its hash per account. It opens nothing. Browsers signed
in before this existed become known at their next refresh, so no email is sent about them. The
account's very first sign-in is not told.
"""

import hashlib
import hmac
import logging
import re
import uuid
from datetime import UTC, datetime

import procrastinate
from fastapi import Request, Response
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import jobs, mail
from ygg_api.auth.cookies import BROWSER_COOKIE, set_cookie
from ygg_api.auth.models import KnownBrowser, Session, User
from ygg_api.auth.tokens import new_token, token_hash
from ygg_api.i18n import Locale, catalog, format_datetime, pick
from ygg_api.settings import Settings, get_settings

COOKIE_MAX_AGE = 400 * 24 * 3600
"""The longest browsers keep a cookie; each sign-in there renews it."""

logger = logging.getLogger(__name__)


# --- Which browser this is ----------------------------------------------------------------------


async def _known(db: AsyncSession, user_id: uuid.UUID, token: str | None) -> KnownBrowser | None:
    if not token:
        return None
    return await db.scalar(
        select(KnownBrowser).where(
            KnownBrowser.user_id == user_id, KnownBrowser.token_hash == token_hash(token)
        )
    )


async def _remember(
    db: AsyncSession, response: Response, user_id: uuid.UUID, token: str | None
) -> uuid.UUID:
    """Make this browser known to the account, under the value it holds (it may serve several
    accounts) or a new one."""
    if token is None or re.fullmatch(r"[A-Za-z0-9_-]{43}", token) is None:
        token = new_token()
    now = datetime.now(UTC)
    browser_id: uuid.UUID = (
        await db.execute(
            insert(KnownBrowser)
            .values(
                id=uuid.uuid7(), user_id=user_id, token_hash=token_hash(token), last_seen_at=now
            )
            .on_conflict_do_update(
                index_elements=[KnownBrowser.user_id, KnownBrowser.token_hash],
                set_={"last_seen_at": now},
            )
            .returning(KnownBrowser.id)
        )
    ).scalar_one()
    set_cookie(response, BROWSER_COOKIE, token, max_age=COOKIE_MAX_AGE)
    return browser_id


async def opened(
    db: AsyncSession, request: Request, response: Response, user: User, session: Session
) -> None:
    """``session`` just opened: say which browser it runs in, make the browser known if the person
    asked to be remembered, and email the account if it was not. The caller commits."""
    token = request.cookies.get(BROWSER_COOKIE)
    browser = await _known(db, user.id, token)
    if session.remembered:
        session.browser_id = await _remember(db, response, user.id, token)
    elif browser is not None:
        session.browser_id = browser.id
    if browser is None and user.last_sign_in_at is not None:
        await jobs.defer(db, send_new_browser_email, session_id=str(session.id))


async def knows(db: AsyncSession, request: Request, email: str) -> uuid.UUID | None:
    """The account of ``email``, if it signed in on this browser before and asked to be remembered
    there: its cookie holds a value nobody can guess."""
    token = request.cookies.get(BROWSER_COOKIE)
    if not token:
        return None
    return await db.scalar(
        select(KnownBrowser.user_id)
        .join(User, User.id == KnownBrowser.user_id)
        .where(User.email == email, KnownBrowser.token_hash == token_hash(token))
    )


async def adopt(db: AsyncSession, request: Request, response: Response, session: Session) -> None:
    """A session from before browsers were remembered: its browser is known from now on."""
    if session.browser_id is not None or not session.remembered:
        return
    session.browser_id = await _remember(
        db, response, session.user_id, request.cookies.get(BROWSER_COOKIE)
    )


# --- The email ------------------------------------------------------------------------------------


def _mac(settings: Settings, session_id: uuid.UUID) -> str:
    key = hmac.digest(
        settings.auth_pepper.get_secret_value().encode(), b"new-browser", hashlib.sha256
    )
    return hmac.digest(key, session_id.bytes, hashlib.sha256).hex()


def sign_out_token(settings: Settings, session_id: uuid.UUID) -> str:
    """What the email's link carries: it ends that one session, and nothing else."""
    return f"{session_id}.{_mac(settings, session_id)}"


def session_to_end(settings: Settings, token: str) -> uuid.UUID | None:
    """The session a ``sign_out_token`` names, or None if this server did not make it."""
    name, _, mac = token.partition(".")
    try:
        session_id = uuid.UUID(name)
    except ValueError:
        return None
    return session_id if hmac.compare_digest(_mac(settings, session_id), mac) else None


_BROWSERS = (
    (r"^ygg/", "ygg"),
    (r"\bEdg(e|A|iOS)?/", "Edge"),
    (r"\b(OPR|Opera)/", "Opera"),
    (r"\b(Firefox|FxiOS)/", "Firefox"),
    (r"\b(HeadlessChrome|Chrome|CriOS|Chromium)/", "Chrome"),
    (r"\bVersion/[\d.]+.*\bSafari/", "Safari"),
)
_SYSTEMS = (
    (r"\b(iPhone|iPad|iPod)\b", "iOS"),
    (r"\bAndroid\b", "Android"),
    (r"\bCrOS\b", "ChromeOS"),
    (r"\bWindows\b", "Windows"),
    (r"\bMac OS X\b|\bMacintosh\b", "macOS"),
    (r"\bLinux\b", "Linux"),
)


def browser_name(user_agent: str | None, locale: Locale) -> str:
    """The browser and its system as people know them ("Chrome on Windows"), as the web app's
    ``account/browser.ts`` names them."""
    agent = user_agent or ""
    browser = next((name for pattern, name in _BROWSERS if re.search(pattern, agent)), None)
    system = next((name for pattern, name in _SYSTEMS if re.search(pattern, agent)), None)
    if browser == "ygg":
        browser = TEXTS[locale]["command-line"]
    named = browser or TEXTS[locale]["unknown"]
    return TEXTS[locale]["on"].format(browser=named, system=system) if system else named


TEXTS = catalog(
    "new-browser",
    {
        "en": {
            "subject": "Your Yggdrasil account was opened on a new browser",
            "headline": "Your account was opened on a new browser",
            "opened": "{browser}, {when}.",
            "you": "If this was you, nothing else is needed.",
            "not-you": "If it was not you, sign that browser out here. Then change the password "
            "of your email: someone else can read it.",
            "button": "Sign that browser out",
            "on": "{browser} on {system}",
            "unknown": "an unknown browser",
            "command-line": "the ygg command line",
        },
        "it": {
            "subject": "Il tuo account Yggdrasil è stato aperto su un nuovo browser",
            "headline": "Il tuo account è stato aperto su un nuovo browser",
            "opened": "{browser}, {when}.",
            "you": "Se sei stato tu, non serve altro.",
            "not-you": "Se non sei stato tu, disconnetti quel browser da qui. Poi cambia la "
            "password della tua email: qualcun altro può leggerla.",
            "button": "Disconnetti quel browser",
            "on": "{browser} su {system}",
            "unknown": "un browser sconosciuto",
            "command-line": "la riga di comando ygg",
        },
    },
)


@jobs.app.task(
    name="auth.send_new_browser_email",
    retry=procrastinate.RetryStrategy(max_attempts=4, wait=15),
)
async def send_new_browser_email(session_id: str) -> None:
    """Tell the account that ``session_id`` opened it on a browser it does not know."""
    settings = get_settings()
    async with jobs.session() as db:
        found = (
            await db.execute(
                select(Session, User.email, User.locale)
                .join(User, User.id == Session.user_id)
                .where(Session.id == uuid.UUID(session_id))
            )
        ).one_or_none()
    if found is None:
        logger.info("New-browser email dropped: the session no longer exists")
        return
    session, to, chosen = found
    locale = pick(chosen, settings.default_locale)
    texts = TEXTS[locale]
    opened_on = texts["opened"].format(
        browser=browser_name(session.user_agent, locale),
        when=format_datetime(session.created_at, locale),
    )
    opened_on = opened_on[0].upper() + opened_on[1:]  # "An unknown browser, …".
    # In the fragment, so the token reaches no server log on the way.
    url = f"{settings.web_origins[0]}/new-browser#{sign_out_token(settings, session.id)}"
    text = f"{opened_on}\n\n{texts['you']}\n\n{texts['not-you']}\n{url}\n"
    page = (
        mail.p(opened_on)
        + mail.p(texts["you"])
        + mail.p(texts["not-you"])
        + mail.button(url, texts["button"])
        + mail.small(mail.link(url))
    )
    msg = mail.message(
        settings,
        to=to,
        subject=texts["subject"],
        headline=texts["headline"],
        text=text,
        html=page,
        locale=locale,
    )
    await mail.send(settings, msg)
    logger.info("New-browser email sent")
