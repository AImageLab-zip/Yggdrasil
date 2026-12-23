"""The emails about how an account is protected: its second sign-in step turned on, changed,
confirmed, reset or turned off, a recovery code used, a passkey added or removed. Whoever took the
mailbox reads them too, but so does its owner."""

import html
import logging
import uuid
from datetime import UTC, datetime
from typing import Literal

import procrastinate
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import jobs, mail
from ygg_api.auth.models import User
from ygg_api.i18n import catalog, format_datetime, pick
from ygg_api.settings import get_settings

Kind = Literal[
    "on",
    "changed",
    "proven",
    "confirmed",
    "reset",
    "off",
    "recovery-code",
    "passkey-added",
    "passkey-removed",
    "keys",
]

TEXTS = catalog(
    "second-step",
    {
        "en": {
            "on.subject": "Second sign-in step turned on",
            "on.body": "The second sign-in step of your Yggdrasil account was turned on, {when}. "
            "Your other browsers were signed out.",
            "changed.subject": "Second sign-in step changed",
            "changed.body": "Your Yggdrasil account got another authenticator app or new recovery "
            "codes, {when}. The earlier ones no longer work.",
            "proven.subject": "Second sign-in step confirmed",
            "proven.body": "The second sign-in step of your Yggdrasil account was confirmed with "
            "your keys, {when}. It has new recovery codes: the earlier ones no longer work. Your "
            "other browsers were signed out.",
            "confirmed.subject": "Second sign-in step confirmed",
            "confirmed.body": "An operator confirmed that the second sign-in step of your "
            "Yggdrasil account is yours, {when}.",
            "passkey-added.subject": "Passkey added",
            "passkey-added.body": "A passkey was added to your Yggdrasil account, {when}: {names}. "
            "It signs in without an emailed code.",
            "keys.subject": "Data password set up",
            "keys.body": "The keys of your Yggdrasil account were made, {when}. A data password "
            "or a remembered browser opens them.",
            "passkey-removed.subject": "Passkey removed",
            "passkey-removed.body": "A passkey was removed from your Yggdrasil account, {when}: "
            "{names}.",
            "dropped": "Passkeys removed, as they were not used to set it up: {names}. If one is "
            "yours, open your data and add it again.",
            "unnamed": "without a name",
            "reset.subject": "Second sign-in step reset",
            "reset.body": "An operator took away the second sign-in step of your Yggdrasil "
            "account, {when}. If you are an admin, you set it up again at your next sign-in.",
            "off.subject": "Second sign-in step turned off",
            "off.body": "The second sign-in step of your Yggdrasil account was turned off, {when}.",
            "recovery-code.subject": "A recovery code was used",
            "recovery-code.body": "Someone signed in to your Yggdrasil account with one of its "
            "recovery codes, {when}. Codes left: {left}.",
            "you": "If this was you, or you asked for it, nothing else is needed.",
            "not-you": "If not, change the password of your email, sign out the other browsers "
            "here and tell the operator of this installation:",
            "button": "See signed-in browsers",
        },
        "it": {
            "on.subject": "Secondo passaggio di accesso attivato",
            "on.body": "Il secondo passaggio di accesso del tuo account Yggdrasil è stato attivato "
            "il {when}. Gli altri tuoi browser sono stati disconnessi.",
            "changed.subject": "Secondo passaggio di accesso cambiato",
            "changed.body": "Il tuo account Yggdrasil ha un'altra app di autenticazione o nuovi "
            "codici di recupero dal {when}. Quelli di prima non funzionano più.",
            "proven.subject": "Secondo passaggio di accesso confermato",
            "proven.body": "Il secondo passaggio di accesso del tuo account Yggdrasil è stato "
            "confermato con le tue chiavi il {when}. Ha nuovi codici di recupero: quelli di prima "
            "non funzionano più. Gli altri tuoi browser sono stati disconnessi.",
            "confirmed.subject": "Secondo passaggio di accesso confermato",
            "confirmed.body": "Un gestore ha confermato che il secondo passaggio di accesso del "
            "tuo account Yggdrasil è tuo, il {when}.",
            "passkey-added.subject": "Passkey aggiunta",
            "passkey-added.body": "Una passkey è stata aggiunta al tuo account Yggdrasil il "
            "{when}: {names}. Permette di accedere senza un codice via email.",
            "keys.subject": "Password dei dati configurata",
            "keys.body": "Le chiavi del tuo account Yggdrasil sono state create il {when}. Si "
            "aprono con una password dei dati o da un browser ricordato.",
            "passkey-removed.subject": "Passkey rimossa",
            "passkey-removed.body": "Una passkey è stata rimossa dal tuo account Yggdrasil il "
            "{when}: {names}.",
            "dropped": "Passkey rimosse, perché non usate per configurarlo: {names}. Se una è tua, "
            "apri i tuoi dati e aggiungila di nuovo.",
            "unnamed": "senza nome",
            "reset.subject": "Secondo passaggio di accesso azzerato",
            "reset.body": "Un gestore ha tolto il secondo passaggio di accesso del tuo account "
            "Yggdrasil il {when}. Se sei amministratore, lo configuri di nuovo al prossimo "
            "accesso.",
            "off.subject": "Secondo passaggio di accesso disattivato",
            "off.body": "Il secondo passaggio di accesso del tuo account Yggdrasil è stato "
            "disattivato il {when}.",
            "recovery-code.subject": "È stato usato un codice di recupero",
            "recovery-code.body": "Qualcuno ha eseguito l'accesso al tuo account Yggdrasil con uno "
            "dei suoi codici di recupero il {when}. Codici rimasti: {left}.",
            "you": "Se sei stato tu, o l'hai chiesto tu, non serve altro.",
            "not-you": "Altrimenti cambia la password della tua email, disconnetti gli altri "
            "browser da qui e avvisa il gestore di questa installazione:",
            "button": "Vedi i browser connessi",
        },
    },
)

logger = logging.getLogger(__name__)


async def notify(
    db: AsyncSession,
    user: User,
    kind: Kind,
    *,
    left: int | None = None,
    names: list[str] | None = None,
) -> None:
    """Queue the email in the caller's transaction. ``names``: the passkeys it is about, empty for
    one without a name; for the other kinds, those removed with it."""
    await jobs.defer(
        db,
        send_second_step_email,
        user_id=str(user.id),
        kind=kind,
        at=datetime.now(UTC).isoformat(),
        left=left,
        names=names or [],
    )


@jobs.app.task(
    name="auth.send_second_step_email",
    retry=procrastinate.RetryStrategy(max_attempts=4, wait=15),
)
async def send_second_step_email(
    user_id: str,
    kind: str,
    at: str,
    left: int | None = None,
    names: list[str] | None = None,
) -> None:
    async with jobs.session() as db:
        found = (
            await db.execute(select(User.email, User.locale).where(User.id == uuid.UUID(user_id)))
        ).one_or_none()
    if found is None:
        logger.info("Second-step email dropped: the account no longer exists")
        return
    to, chosen = found
    settings = get_settings()
    locale = pick(chosen, settings.default_locale)
    texts = TEXTS[locale]
    when = format_datetime(datetime.fromisoformat(at), locale)
    listed = ", ".join(name or texts["unnamed"] for name in names or [])
    body = texts[f"{kind}.body"].format(when=when, left=left, names=listed)
    if listed and not kind.startswith("passkey-"):
        body = f"{body} {texts['dropped'].format(names=listed)}"
    url = f"{settings.web_origins[0]}/account/devices"
    text = f"{body}\n\n{texts['you']}\n\n{texts['not-you']} {url}\n"
    page = (
        f"<p>{html.escape(body)}</p><p>{html.escape(texts['you'])}</p>"
        f"<p>{html.escape(texts['not-you'])} "
        f'<a href="{html.escape(url)}">{html.escape(url)}</a></p>'
        f"{mail.button(url, texts['button'])}"
    )
    msg = mail.message(
        settings, to=to, subject=texts[f"{kind}.subject"], text=text, html=page, locale=locale
    )
    await mail.send(settings, msg)
    logger.info("Second-step email sent", extra={"kind": kind})
