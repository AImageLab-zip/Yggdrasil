"""The account's language: the web app's interface and the emails it is sent.

A plaintext account setting (spec §4), like the guides it has seen: the language follows the
account to every device. Null until the person chooses one; the web app then follows the
browser, and emails the language of the request that caused them (or ``YGG_DEFAULT_LOCALE``).
"""

from fastapi import APIRouter
from sqlalchemy import update

from ygg_api.auth.models import User
from ygg_api.auth.sessions import SettingUpAuth
from ygg_api.db import Session
from ygg_api.i18n import Locale
from ygg_api.schema import ApiModel

router = APIRouter(prefix="/me/locale", tags=["me"])


class LocaleChange(ApiModel):
    locale: Locale | None
    """The language to use from now on; null forgets the choice (the browser's again)."""


class LocaleState(ApiModel):
    locale: Locale | None


@router.put("")
async def set_locale(body: LocaleChange, auth: SettingUpAuth, db: Session) -> LocaleState:
    """Choose the account's language (an account setting: not audited)."""
    await db.execute(update(User).where(User.id == auth.user.id).values(locale=body.locale))
    await db.commit()
    return LocaleState(locale=body.locale)
