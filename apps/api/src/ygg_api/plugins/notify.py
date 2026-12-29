"""Project admins' email when a superadmin enables a catalog plugin (spec §13).

An enabled plugin runs in every member's app, so every project's admins are told; there is no
per-project choice. Enabling queues one job, ``plugins.notify_enabled``; it queues one email per
active account that is an active admin of at least one project, and each email checks again,
when it sends, that the entry is still enabled (a plugin disabled meanwhile is not announced)
and that the recipient still administers a project.
"""

import logging
import uuid

import procrastinate
from sqlalchemy import ColumnElement, select

from ygg_api import jobs, mail
from ygg_api.auth.models import User, UserStatus
from ygg_api.i18n import catalog, pick
from ygg_api.plugins.models import PluginEntry
from ygg_api.projects.authz import Role
from ygg_api.projects.models import Membership, MembershipState
from ygg_api.settings import get_settings

logger = logging.getLogger(__name__)

NOTIFY_TASK = "plugins.notify_enabled"
SEND_TASK = "plugins.send_enabled_notice"

TEXTS = catalog(
    "plugin-enabled",
    {
        "en": {
            "subject": "New plugin: {name}",
            "body": "The operator turned on the plugin “{name}” ({version}) for this Yggdrasil "
            "installation. It runs in the app of every member of your projects, from their "
            "next visit.",
            "author": "Made by {author}.",
            "why": "You get this email as an admin of a project here. Questions go to the "
            "operator.",
            "button": "Open Yggdrasil",
        },
        "it": {
            "subject": "Nuovo plugin: {name}",
            "body": "Il gestore ha attivato il plugin “{name}” ({version}) per questa "
            "installazione di Yggdrasil. Funziona nell'app di ogni membro dei tuoi progetti, "
            "dalla prossima visita.",
            "author": "Realizzato da {author}.",
            "why": "Ricevi questa email come amministratore di un progetto. Per domande "
            "rivolgiti al gestore.",
            "button": "Apri Yggdrasil",
        },
    },
)


def _admins() -> list[ColumnElement[bool]]:
    """Active accounts that are an active admin of a project."""
    return [
        User.status == UserStatus.ACTIVE,
        User.id.in_(
            select(Membership.user_id).where(
                Membership.role == Role.ADMIN, Membership.state == MembershipState.ACTIVE
            )
        ),
    ]


@jobs.app.task(name=NOTIFY_TASK, retry=procrastinate.RetryStrategy(max_attempts=4, wait=15))
async def notify_enabled(entry_id: str) -> None:
    """Queue one notice per project admin about the enabled entry ``entry_id``."""
    async with jobs.session() as db:
        recipients = list(await db.scalars(select(User.id).where(*_admins())))
        for user_id in recipients:
            await jobs.defer(db, send_enabled_notice, user_id=str(user_id), entry_id=entry_id)
        await db.commit()
    logger.info("Plugin notices queued", extra={"recipients": len(recipients)})


@jobs.app.task(name=SEND_TASK, retry=procrastinate.RetryStrategy(max_attempts=4, wait=15))
async def send_enabled_notice(user_id: str, entry_id: str) -> None:
    """Email one project admin, unless the plugin was disabled or removed meanwhile."""
    async with jobs.session() as db:
        entry = await db.get(PluginEntry, uuid.UUID(entry_id))
        found = (
            await db.execute(
                select(User.email, User.locale).where(User.id == uuid.UUID(user_id), *_admins())
            )
        ).one_or_none()
    if entry is None or entry.enabled_at is None or found is None:
        logger.info("Plugin notice dropped: the plugin is off or the recipient is no admin")
        return
    to, chosen = found
    settings = get_settings()
    locale = pick(chosen, settings.default_locale)
    texts = TEXTS[locale]
    name = " ".join(str(entry.manifest.get("name") or entry.plugin_id).split())
    author = entry.manifest.get("author")
    body = texts["body"].format(name=name, version=entry.version)
    by = texts["author"].format(author=author) if isinstance(author, str) else ""
    url = settings.web_origins[0]
    text = f"{body}\n" + (f"{by}\n" if by else "") + f"\n{url}\n\n{texts['why']}\n"
    page = (
        mail.p(body)
        + (mail.p(by) if by else "")
        + mail.button(url, texts["button"])
        + mail.small(texts["why"])
    )
    subject = texts["subject"].format(name=name)
    msg = mail.message(
        settings, to=to, subject=subject, headline=subject, text=text, html=page, locale=locale
    )
    await mail.send(settings, msg)
    logger.info("Plugin notice sent")
