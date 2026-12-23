"""Plain notices about a project, emailed one job per recipient: a member let in or removed, a
project suspended or archived by the operators, or given an admin by them (to its admins), and
new settings published (to its members).

Each job names the recipient, the project and what happened (plaintext metadata, spec §4; a
superadmin's reason and an admin's note are what they typed to be emailed). The worker checks,
when it runs, that the notice still holds: a member admitted and then removed meanwhile is not
told they were let in, nor is an admin who is no longer one told of a suspension. Emails name
the project by its plaintext title and carry no patient data.
"""

import html
import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Literal

import procrastinate
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import jobs, mail
from ygg_api.auth.models import User, UserStatus
from ygg_api.auth.users import profile_of
from ygg_api.i18n import catalog, pick
from ygg_api.projects.authz import Role
from ygg_api.projects.models import Membership, MembershipState, Project, ProjectStatus
from ygg_api.settings import get_settings

logger = logging.getLogger(__name__)

TASK = "projects.send_project_notice"

Kind = Literal[
    "granted",
    "removed",
    "suspended",
    "archived",
    "settings",
    "appointed",
    "appointed-you",
    "confirmed",
    "confirmed-you",
    "step-confirmed",
    "step-confirmed-you",
]

TEXTS = catalog(
    "project-notices",
    {
        "en": {
            "granted.subject": "You can now open {title}",
            "granted.body": "You now have access to the Yggdrasil project “{title}”.",
            "appointed.subject": "{title} has a new admin",
            "appointed.body": "An operator made {person} an admin of the Yggdrasil project "
            "“{title}”.",
            "appointed-you.subject": "You are now an admin of {title}",
            "appointed-you.body": "An operator made you an admin of the Yggdrasil project "
            "“{title}”.",
            "confirmed.subject": "{person} is back in {title}",
            "confirmed.body": "{person}, an admin of the Yggdrasil project “{title}”, started over "
            "after losing access. An operator confirmed it was them and let them back in.",
            "confirmed-you.subject": "You can open {title} again",
            "confirmed-you.body": "An operator let you back in to the Yggdrasil project “{title}”, "
            "as an admin, after your account started over.",
            "step-confirmed.subject": "{person} acts as an admin of {title} again",
            "step-confirmed.body": "An admin of the Yggdrasil project “{title}” confirmed that the "
            "second sign-in step of {person} is theirs.",
            "step-confirmed-you.subject": "You act as an admin of {title} again",
            "step-confirmed-you.body": "Another admin of the Yggdrasil project “{title}” "
            "confirmed that your second sign-in step is yours.",
            "removed.subject": "You were removed from {title}",
            "removed.body": "An admin removed you from the Yggdrasil project “{title}”. You can "
            "no longer open it.",
            "removed.ask": "If this is a mistake, ask one of its admins.",
            "suspended.subject": "{title} is suspended",
            "suspended.body": "The operators suspended the Yggdrasil project “{title}”. Nobody "
            "can open it until they resume it.",
            "archived.subject": "{title} is archived",
            "archived.body": "The operators archived the Yggdrasil project “{title}”. Members "
            "can still view and export its data; nothing else can change.",
            "reason": "Reason: {reason}",
            "settings.subject": "New settings for {title}",
            "settings.body": "An admin published version {version} of the settings of the "
            "Yggdrasil project “{title}”.",
            "note": "Note: {note}",
            "button": "Open the project",
            "why.admin": "You get this email as an admin of this project.",
            "why.member": "You get this email as a member of this project.",
        },
        "it": {
            "granted.subject": "Ora puoi aprire {title}",
            "granted.body": "Ora hai accesso al progetto Yggdrasil “{title}”.",
            "appointed.subject": "{title} ha un nuovo amministratore",
            "appointed.body": "Un gestore ha reso {person} amministratore del progetto Yggdrasil "
            "“{title}”.",
            "appointed-you.subject": "Ora sei amministratore di {title}",
            "appointed-you.body": "Un gestore ti ha reso amministratore del progetto Yggdrasil "
            "“{title}”.",
            "confirmed.subject": "{person} è di nuovo in {title}",
            "confirmed.body": "{person}, che amministra il progetto Yggdrasil “{title}”, ha "
            "ricominciato dopo aver perso l'accesso. Un gestore ha verificato che fosse davvero "
            "questa persona e l'ha riammessa.",
            "confirmed-you.subject": "Puoi di nuovo aprire {title}",
            "confirmed-you.body": "Un gestore ti ha riammesso al progetto Yggdrasil “{title}”, "
            "come amministratore, dopo che il tuo account ha ricominciato.",
            "step-confirmed.subject": "{person} amministra di nuovo {title}",
            "step-confirmed.body": "Un amministratore del progetto Yggdrasil “{title}” ha "
            "confermato che il secondo passaggio di accesso di {person} è suo.",
            "step-confirmed-you.subject": "Amministri di nuovo {title}",
            "step-confirmed-you.body": "Un altro amministratore del progetto Yggdrasil “{title}” "
            "ha confermato che il tuo secondo passaggio di accesso è tuo.",
            "removed.subject": "Sei stato rimosso da {title}",
            "removed.body": "Un amministratore ti ha rimosso dal progetto Yggdrasil “{title}”. "
            "Non puoi più aprirlo.",
            "removed.ask": "Se è un errore, chiedi a uno dei suoi amministratori.",
            "suspended.subject": "{title} è sospeso",
            "suspended.body": "I gestori hanno sospeso il progetto Yggdrasil “{title}”. Nessuno "
            "può aprirlo finché non lo riattivano.",
            "archived.subject": "{title} è archiviato",
            "archived.body": "I gestori hanno archiviato il progetto Yggdrasil “{title}”. I "
            "membri possono ancora vederne ed esportarne i dati; nient'altro può cambiare.",
            "reason": "Motivo: {reason}",
            "settings.subject": "Nuove impostazioni per {title}",
            "settings.body": "Un amministratore ha pubblicato la versione {version} delle "
            "impostazioni del progetto Yggdrasil “{title}”.",
            "note": "Nota: {note}",
            "button": "Apri il progetto",
            "why.admin": "Ricevi questa email come amministratore di questo progetto.",
            "why.member": "Ricevi questa email come membro di questo progetto.",
        },
    },
)

WAITED = timedelta(minutes=10)
"""How long someone waits to be let in before they are emailed that they are."""
MAX_NOTE = 1000
"""Characters of an admin's note to members on new settings."""


async def notify_admins(
    db: AsyncSession,
    project: Project,
    kind: Kind,
    *,
    reason: str | None = None,
    person: str | None = None,
    except_id: uuid.UUID | None = None,
) -> None:
    """Queue ``kind`` for each active admin of ``project`` but ``except_id`` (in the caller's
    transaction)."""
    admins = await db.scalars(
        select(Membership.user_id).where(
            Membership.project_id == project.id,
            Membership.role == Role.ADMIN,
            Membership.state == MembershipState.ACTIVE,
        )
    )
    for user_id in sorted(set(admins) - {except_id}):
        await notify(db, project.id, user_id, kind, reason=reason, person=person)


async def notify_members(
    db: AsyncSession, project: Project, *, version: int, note: str | None, except_id: uuid.UUID
) -> None:
    """Queue the new-settings notice for each active member but ``except_id`` (who published)."""
    members = await db.scalars(
        select(Membership.user_id).where(
            Membership.project_id == project.id,
            Membership.state == MembershipState.ACTIVE,
            Membership.user_id != except_id,
        )
    )
    for user_id in sorted(set(members)):
        await notify(db, project.id, user_id, "settings", version=version, note=note)


def person_name(user: User) -> str:
    """How an email names someone: their name, else their address."""
    profile = profile_of(user)
    return f"{profile.given_name} {profile.family_name}" if profile else user.email


async def let_in(db: AsyncSession, membership: Membership) -> None:
    """Tell a person who is being let in, if they have waited a while (call it before the
    membership changes). One let in at once has the invitation's email or the page in front of
    them already: one email, not two."""
    if datetime.now(UTC) - membership.updated_at >= WAITED:
        await notify(db, membership.project_id, membership.user_id, "granted")


async def notify(
    db: AsyncSession,
    project_id: uuid.UUID,
    user_id: uuid.UUID,
    kind: Kind,
    *,
    reason: str | None = None,
    version: int | None = None,
    note: str | None = None,
    person: str | None = None,
) -> None:
    """Queue one notice (in the caller's transaction, so it goes only if the action commits)."""
    await jobs.defer(
        db,
        send_project_notice,
        user_id=str(user_id),
        project_id=str(project_id),
        kind=kind,
        reason=reason,
        version=version,
        note=note,
        person=person,
    )


def _holds(kind: str, project: Project, membership: Membership | None, version: int | None) -> bool:
    """Whether the notice is still true when the job runs."""
    if membership is None:
        return False
    if kind == "removed":
        return membership.state is MembershipState.REMOVED
    if membership.state is not MembershipState.ACTIVE:
        return False
    if kind in ("suspended", "archived"):
        return membership.role == Role.ADMIN and project.status is ProjectStatus(kind)
    if kind.startswith(("appointed", "confirmed", "step-confirmed")):
        return membership.role == Role.ADMIN
    if kind == "settings":
        return (project.manifest_version or 0) >= (version or 0)
    return kind == "granted"


@jobs.app.task(name=TASK, retry=procrastinate.RetryStrategy(max_attempts=4, wait=15))
async def send_project_notice(
    user_id: str,
    project_id: str,
    kind: str,
    reason: str | None = None,
    version: int | None = None,
    note: str | None = None,
    person: str | None = None,
) -> None:
    """One notice to one person, unless it no longer holds (``_holds``) or their account is no
    longer active."""
    async with jobs.session() as db:
        row = (
            await db.execute(
                select(Project, User)
                .join(User, User.id == uuid.UUID(user_id))
                .where(Project.id == uuid.UUID(project_id), User.status == UserStatus.ACTIVE)
            )
        ).one_or_none()
        if row is None:
            logger.info("Project notice dropped: the project or the account is gone")
            return
        project, user = row
        membership = await db.get(Membership, (project.id, user.id))
        if not _holds(kind, project, membership, version):
            logger.info("Project notice dropped: it no longer holds", extra={"kind": kind})
            return
        to, chosen, title = user.email, user.locale, project.title
        admin = membership is not None and membership.role == Role.ADMIN
    settings = get_settings()
    locale = pick(chosen, settings.default_locale)
    texts = TEXTS[locale]
    name = " ".join(title.split())  # No line breaks in headers.
    lines = [texts[f"{kind}.body"].format(title=name, version=version, person=person)]
    if kind == "removed":
        lines.append(texts["removed.ask"])
    if reason:
        lines.append(texts["reason"].format(reason=reason))
    if note:
        lines.append(texts["note"].format(note=note))
    lines.append(texts["why.admin" if admin else "why.member"])
    url = f"{settings.web_origins[0]}/projects/{project_id}"
    button = kind not in ("removed", "suspended")
    text = "\n\n".join([*lines[:-1], *([url] if button else []), lines[-1]]) + "\n"
    page = "".join(f"<p>{html.escape(line)}</p>" for line in lines[:-1])
    if button:
        page += mail.button(url, texts["button"])
    page += f"<p>{html.escape(lines[-1])}</p>"
    subject = texts[f"{kind}.subject"].format(title=name, person=person)
    msg = mail.message(settings, to=to, subject=subject, text=text, html=page, locale=locale)
    await mail.send(settings, msg)
    logger.info("Project notice sent", extra={"kind": kind})
