"""The email that tells a person their keys were replaced.

When an account's identity is replaced (the person started over, or an operator reset it), the
account's address gets this notice, as its other sessions do (``Me.keys_replaced_at``): with the
email code the only factor of sign-in, someone who took over the mailbox could start over. In
end-to-end encrypted projects they open nothing until an admin confirmed the new keys with a safety
code (specs/ygg1 §14.3, §14.4), so the email says to warn the admins; server-encrypted projects open
again at once, but for its admins, whom another admin or the operator lets back in, so it says to
take the mailbox back and sign the other browsers out.
"""

import logging
import uuid
from datetime import datetime

import procrastinate
from sqlalchemy import select

from ygg_api import jobs, mail
from ygg_api.auth.models import User
from ygg_api.i18n import catalog, format_datetime, pick
from ygg_api.projects.authz import Role
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.settings import get_settings

KEYS_NOTICE_TASK = "auth.send_keys_notice"

TEXTS = catalog(
    "keys-notice",
    {
        "en": {
            "subject": "Your Yggdrasil account started over",
            "headline": "Your account started over",
            "started-over": "someone signed in to your account chose to start over",
            "reset": "an operator made your account start over",
            "replaced": "On {when}, {how}. Your earlier password and devices no longer open your "
            "data.",
            "you.open": "If this was you, your projects open as before.",
            "you.admin": "Where you are an admin of a server-encrypted project, another of its "
            "admins or this server's operator has to let you back in first.",
            "not-you.open": "If this was not you, someone else can read your email: change its "
            "password, then sign out the other browsers here:",
            "you": "If this was you, nothing else is needed: the admins of your end-to-end "
            "encrypted projects will call you to confirm it's you, then let you back in.",
            "not-you": "If this was not you, tell your project admins at once, and confirm "
            "nothing to anyone who calls you without your asking. Then check your account's "
            "signed-in devices:",
            "button": "Check signed-in devices",
        },
        "it": {
            "subject": "Il tuo account Yggdrasil ha ricominciato",
            "headline": "Il tuo account ha ricominciato",
            "started-over": "qualcuno che ha eseguito l'accesso al tuo account ha scelto di "
            "ricominciare",
            "reset": "un gestore ha fatto ricominciare il tuo account",
            "replaced": "Il {when} {how}. La password e i dispositivi di prima non aprono più i "
            "tuoi dati.",
            "you.open": "Se sei stato tu, i tuoi progetti si aprono come prima.",
            "you.admin": "Dove sei amministratore di un progetto cifrato dal server, deve prima "
            "riammetterti un altro dei suoi amministratori o il gestore di questo server.",
            "not-you.open": "Se non sei stato tu, qualcun altro legge la tua posta: cambiane la "
            "password, poi disconnetti gli altri browser da qui:",
            "you": "Se sei stato tu, non serve altro: gli amministratori dei tuoi progetti con "
            "cifratura end-to-end ti chiameranno per confermare che sei tu, poi ti riammetteranno.",
            "not-you": "Se non sei stato tu, avvisa subito gli amministratori dei tuoi progetti e "
            "non confermare nulla a chi ti chiama senza che tu l'abbia chiesto. Poi controlla i "
            "dispositivi connessi al tuo account:",
            "button": "Controlla i dispositivi connessi",
        },
    },
)

logger = logging.getLogger(__name__)


@jobs.app.task(name=KEYS_NOTICE_TASK, retry=procrastinate.RetryStrategy(max_attempts=4, wait=15))
async def send_keys_notice(user_id: str, replaced_at: str, started_over: bool) -> None:
    """Email the account that its keys were replaced at ``replaced_at`` (ISO 8601, UTC)."""
    async with jobs.session() as db:
        found = (
            await db.execute(select(User.email, User.locale).where(User.id == uuid.UUID(user_id)))
        ).one_or_none()
        places = (
            await db.execute(
                select(Project.open, Membership.role)
                .join(Membership, Membership.project_id == Project.id)
                .where(
                    Membership.user_id == uuid.UUID(user_id),
                    Membership.state != MembershipState.REMOVED,
                )
            )
        ).all()
    if found is None:
        logger.info("Keys notice dropped: the account no longer exists")
        return
    to, chosen = found
    settings = get_settings()
    locale = pick(chosen, settings.default_locale)
    texts = TEXTS[locale]
    when = format_datetime(datetime.fromisoformat(replaced_at), locale)
    how = texts["started-over" if started_over else "reset"]
    replaced = texts["replaced"].format(when=when, how=how)
    url = f"{settings.web_origins[0]}/account/devices"
    # End-to-end encrypted projects wait for an admin; the others for a person only where the one
    # who started over is an admin (``policy.needs_confirmation``).
    kind = ".open" if all(open_ for open_, _ in places) else ""
    you, not_you = texts[f"you{kind}"], texts[f"not-you{kind}"]
    if any(open_ and role == Role.ADMIN for open_, role in places):
        you = f"{you} {texts['you.admin']}"
    text = f"{replaced}\n\n{you}\n\n{not_you} {url}\n"
    page = (
        mail.p(replaced)
        + mail.p(you)
        + mail.p(not_you)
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
    logger.info("Keys notice sent")
