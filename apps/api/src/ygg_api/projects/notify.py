"""Emails about projects, sent from background jobs: invitations, and the admins' notice that a
member waits for a project key that only an admin's app can share.

A queued email names its project and membership. The worker sends it only if both still exist
and the membership is not removed (unconfirmed item 7 of the review): a crypto-shred
deletes the project's queued emails, and an invitation revoked, or a project deleted, while the
job waited is not announced. Jobs queued before jobs named them name neither and are sent as before.
"""

import html
import logging
import uuid

import procrastinate
from sqlalchemy import select

from ygg_api import jobs, mail
from ygg_api.auth.models import User
from ygg_api.auth.users import profile_of, terms_accepted_at
from ygg_api.i18n import catalog, pick
from ygg_api.projects.authz import Role
from ygg_api.projects.models import Membership, MembershipState
from ygg_api.settings import get_settings

INVITATION_TASK = "projects.send_invitation_email"

logger = logging.getLogger(__name__)

TEXTS = catalog(
    "invitation",
    {
        "en": {
            "subject": "Invitation to {title}",
            "invited": "You have been invited to the Yggdrasil project “{title}” as {role}.",
            "invited-by": "{inviter} invited you to the Yggdrasil project “{title}” as {role}.",
            "sign-in": "Sign in at {url} with this email address. If the project does not open "
            "yet, that page says which admins can let you in, and opens it once one does.",
            "first-visit": "On your first visit you give your name and affiliation and accept the "
            "research-use terms.",
            "ignore": "If you did not expect this, ignore this email.",
            "button": "Sign in",
            "role.admin": "admin",
            "role.annotator": "annotator",
            "role.viewer": "viewer",
            "first.subject": "Set up your project {title}",
            "first.request": "Your request for the Yggdrasil project “{title}” was approved.",
            "first.created": "An operator created the Yggdrasil project “{title}” for you.",
            "first.role": "You are its first admin: nobody else can open it yet.",
            "first.sign-in": "Sign in at {url} with this email address and set the project up: "
            "turn on encryption, add its sites and tasks, and invite a second admin, who can let "
            "you back in if you lose your devices.",
        },
        "it": {
            "subject": "Invito a {title}",
            "invited": "Sei stato invitato al progetto Yggdrasil “{title}” come {role}.",
            "invited-by": "{inviter} ti ha invitato al progetto Yggdrasil “{title}” come {role}.",
            "sign-in": "Accedi su {url} con questo indirizzo email. Se il progetto non si apre "
            "ancora, quella pagina dice quali amministratori possono farti entrare, e lo apre "
            "appena uno lo fa.",
            "first-visit": "Alla prima visita indichi nome e affiliazione e accetti le condizioni "
            "d'uso per la ricerca.",
            "ignore": "Se non te lo aspettavi, ignora questa email.",
            "button": "Accedi",
            "role.admin": "amministratore",
            "role.annotator": "annotatore",
            "role.viewer": "osservatore",
            "first.subject": "Configura il tuo progetto {title}",
            "first.request": "La tua richiesta per il progetto Yggdrasil “{title}” è stata "
            "approvata.",
            "first.created": "Un operatore ha creato per te il progetto Yggdrasil “{title}”.",
            "first.role": "Ne sei il primo amministratore: nessun altro può ancora aprirlo.",
            "first.sign-in": "Accedi su {url} con questo indirizzo email e configura il "
            "progetto: attiva la cifratura, aggiungi centri e attività e invita un secondo "
            "amministratore, che può riammetterti se perdi i tuoi dispositivi.",
        },
    },
)


async def _still_invited(project_id: str, user_id: str, invitation_id: str | None) -> bool:
    """Whether the membership the email announces still exists, for the same invitation."""
    async with jobs.session() as db:
        membership = await db.scalar(
            select(Membership).where(
                Membership.project_id == uuid.UUID(project_id),
                Membership.user_id == uuid.UUID(user_id),
                Membership.state != MembershipState.REMOVED,
            )
        )
    if membership is None:
        return False
    return invitation_id is None or str(membership.invitation_id) == invitation_id


@jobs.app.task(
    name=INVITATION_TASK,
    retry=procrastinate.RetryStrategy(max_attempts=4, wait=15),
)
async def send_invitation_email(
    to: str,
    project_title: str,
    role: str,
    project_id: str | None = None,
    user_id: str | None = None,
    invitation_id: str | None = None,
    locale: str | None = None,
    inviter: str | None = None,
    first_admin: str | None = None,
) -> None:
    """Tell someone they were made a member of a project (invited, or named its first admin),
    unless the project or the invitation is gone by now. In the invitee's language, else the
    inviter's or the request form's (``locale``). ``inviter`` names the admin who invited them
    (their name, else their address). A new project's first admin (``first_admin``: `request`
    when their request was approved, `created` when an operator created it; or an admin with
    no inviter) is told to set it up, not to wait for an admin who does not exist. The link
    opens the project, through sign-in."""
    if (
        project_id is not None
        and user_id is not None
        and not await _still_invited(project_id, user_id, invitation_id)
    ):
        logger.info("Invitation email dropped: the invitation no longer exists")
        return
    async with jobs.session() as db:
        invitee = await db.scalar(select(User).where(User.email == to))
    chosen = invitee.locale if invitee else None
    # Someone who has not yet given a profile or accepted the terms in force is told what the
    # first visit asks.
    first_visit = invitee is None or profile_of(invitee) is None or not terms_accepted_at(invitee)
    settings = get_settings()
    language = pick(chosen, locale, settings.default_locale)
    texts = TEXTS[language]
    origin = settings.web_origins[0]
    url = f"{origin}/projects/{project_id}" if project_id else origin
    title = " ".join(project_title.split())  # No line breaks in headers.
    shown_role = texts.get(f"role.{role}", role)
    first = first_admin in ("request", "created") or (inviter is None and role == Role.ADMIN.value)
    if first:
        lead = (
            texts[f"first.{first_admin}"].format(title=title)
            if first_admin in ("request", "created")
            else texts["invited"].format(title=title, role=shown_role)
        )
        invited = " ".join((lead, texts["first.role"]))
    elif inviter:
        who = " ".join(inviter.split())
        invited = texts["invited-by"].format(inviter=who, title=title, role=shown_role)
    else:
        invited = texts["invited"].format(title=title, role=shown_role)
    sign_key = "first.sign-in" if first else "sign-in"
    sign_in = texts[sign_key].format(url=url)
    lines = [sign_in, texts["first-visit"]] if first_visit else [sign_in]
    text = "\n\n".join([invited, *lines, texts["ignore"]]) + "\n"
    # The URL goes in as a link: the rest of the sentence is escaped around it.
    before, _, after = texts[sign_key].partition("{url}")
    link = f'<a href="{html.escape(url)}">{html.escape(url)}</a>'
    linked = f"{html.escape(before)}{link}{html.escape(after)}"
    page = (
        f"<p>{html.escape(invited)}</p>{mail.button(url, texts['button'])}"
        f"<p>{linked}</p>"
        + (f"<p>{html.escape(texts['first-visit'])}</p>" if first_visit else "")
        + f"<p>{html.escape(texts['ignore'])}</p>"
    )
    subject = texts["first.subject" if first else "subject"].format(title=title)
    msg = mail.message(settings, to=to, subject=subject, text=text, html=page, locale=language)
    await mail.send(settings, msg)
    logger.info("Invitation email sent")
