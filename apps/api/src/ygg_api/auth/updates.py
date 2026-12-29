"""Consent to emails about updates to Yggdrasil, and the link that withdraws it (spec §9).

People ask for them with a box on the sign-up page, unticked, or a switch on the Profile page,
whatever the account. The account keeps when the consent was last given and last withdrawn
(``updates_consented_at`` and ``updates_withdrawn_at``), so three things are told apart
(``UpdatesChoice``): who asked, who stopped them, and who never said anything. A superadmin may
write to the last ones too (``instance.update_emails``): the email then does not say that they
asked, and its link records their no. Nobody writes to who stopped them.

Every such email carries a link that withdraws it without signing in. The link holds the account's
ID and the server's MAC of it, and is good for nothing else; it does not expire, as an old email's
link must still work. Two ways lead to the same change:

- the link in the text opens ``/unsubscribe#<token>``, a page with one button: the token is in the
  fragment, and only the button sends it, since mail scanners open links;
- the ``List-Unsubscribe`` header, for the button mail programs show themselves (RFC 8058). They
  post to its address from their own servers, without ``Origin`` or cookies, so the token is in the
  path.
  Opened as a page, that address leads to the page above and changes nothing.

Neither is limited per client: many people's requests come from one mail provider's address, and a
MAC cannot be guessed.
"""

import hashlib
import hmac
import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Path, Response
from fastapi.responses import RedirectResponse
from pydantic import StringConstraints
from sqlalchemy import ColumnElement, and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth.models import User
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.auth.users import UpdatesChoice, UpdatesConsent
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings

ONE_CLICK_PREFIX = "/v1/updates/unsubscribe/"
MAX_TOKEN = 200

me_router = APIRouter(prefix="/me/updates", tags=["me"])
router = APIRouter(prefix="/updates/unsubscribe", tags=["updates"])


# --- The consent ----------------------------------------------------------------------------------


def stopped() -> ColumnElement[bool]:
    """Whether the person of a ``users`` row stopped the emails (``UpdatesChoice.STOPPED``)."""
    return and_(
        User.updates_withdrawn_at.is_not(None),
        or_(
            User.updates_consented_at.is_(None),
            User.updates_withdrawn_at >= User.updates_consented_at,
        ),
    )


def consent(user: User, *, wanted: bool) -> None:
    """Give or withdraw it now; what already stands keeps its time. A no from a person who never
    asked is kept too. The caller commits."""
    choice = UpdatesChoice.of(user)
    if wanted and choice is not UpdatesChoice.ASKED:
        user.updates_consented_at = datetime.now(UTC)
    elif not wanted and choice is not UpdatesChoice.STOPPED:
        user.updates_withdrawn_at = datetime.now(UTC)


async def _change(db: AsyncSession, user_id: uuid.UUID, *, wanted: bool) -> User | None:
    user = await db.scalar(
        select(User)
        .where(User.id == user_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if user is not None:
        consent(user, wanted=wanted)
    await db.commit()
    return user


class UpdatesChange(ApiModel):
    wanted: bool


@me_router.put("")
async def set_updates(body: UpdatesChange, auth: CurrentAuth, db: Session) -> UpdatesConsent:
    """Ask to be emailed about updates, or stop it (an account setting: not audited)."""
    user = await _change(db, auth.user.id, wanted=body.wanted)
    if user is None:  # pragma: no cover - the session refers to it
        raise ProblemError(404, "not-found", "No such account.")
    await db.refresh(user)
    return UpdatesConsent.of(user)


# --- The link -------------------------------------------------------------------------------------


def _mac(settings: Settings, body: str) -> str:
    key = hmac.digest(
        settings.auth_pepper.get_secret_value().encode(), b"updates-unsubscribe", hashlib.sha256
    )
    return hmac.digest(key, body.encode(), hashlib.sha256).hex()


def unsubscribe_token(settings: Settings, user_id: uuid.UUID) -> str:
    return f"{user_id.hex}.{_mac(settings, user_id.hex)}"


def unsubscribe_page(settings: Settings, token: str) -> str:
    """The page with the button. In the fragment, so the token reaches no server log on the way."""
    return f"{settings.web_origins[0]}/unsubscribe#{token}"


def one_click_url(settings: Settings, token: str) -> str:
    return f"{settings.web_origins[0]}{ONE_CLICK_PREFIX}{token}"


async def _unsubscribe(db: AsyncSession, settings: Settings, token: str) -> Response:
    named, _, mac = token.rpartition(".")
    if not hmac.compare_digest(_mac(settings, named).encode(), mac.encode()):
        raise ProblemError(404, "not-found", "This link is not valid.")
    # An account deleted since gets no email either: the same answer.
    await _change(db, uuid.UUID(named), wanted=False)
    return Response(status_code=204)


class Unsubscribe(ApiModel):
    token: Annotated[str, StringConstraints(max_length=MAX_TOKEN)]
    """What the link at the end of the email carries."""


Token = Annotated[str, Path(max_length=MAX_TOKEN)]


@router.post("", status_code=204, response_class=Response)
async def unsubscribe(body: Unsubscribe, db: Session, settings: AppSettings) -> Response:
    """Stop the emails about updates, signed in or not. The link of any of them is the credential
    (404 when it is not the server's). Again, it changes nothing."""
    return await _unsubscribe(db, settings, body.token)


@router.post("/{token}", status_code=204, response_class=Response)
async def unsubscribe_one_click(token: Token, db: Session, settings: AppSettings) -> Response:
    """The same, as mail programs send it (RFC 8058): from no page of ours, with the token in the
    address of the email's `List-Unsubscribe` header."""
    return await _unsubscribe(db, settings, token)


@router.get("/{token}", status_code=303, response_class=RedirectResponse)
async def open_unsubscribe(token: Token, settings: AppSettings) -> Response:
    """That address opened as a page, by a mail program that does not post to it or a scanner: the
    page with the button. Nothing changes."""
    known = token if token.replace(".", "").isalnum() and token.isascii() else ""
    return RedirectResponse(
        unsubscribe_page(settings, known),
        status_code=303,
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
    )
