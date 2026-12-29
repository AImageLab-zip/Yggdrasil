"""Emails about projects, sent from background jobs: invitations, and the admins' notice that a
member waits for a project key that only an admin's app can share.

A queued email names its project and membership. The worker sends it only if both still exist
and the membership is not removed (unconfirmed item 7 of the review): a crypto-shred
deletes the project's queued emails, and an invitation revoked, or a project deleted, while the
job waited is not announced. Jobs queued before jobs named them name neither and are sent as before.
"""

import logging
import uuid

import procrastinate
from sqlalchemy import select

from ygg_api import jobs, mail
from ygg_api.auth.models import User
from ygg_api.auth.users import profile_of, terms_accepted_at
from ygg_api.i18n import catalog, pick
from ygg_api.projects import policy
from ygg_api.projects.authz import Role
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.settings import get_settings

INVITATION_TASK = "projects.send_invitation_email"

logger = logging.getLogger(__name__)

TEXTS = catalog(
    "invitation",
    {
        "en": {
            "subject": "Invitation to {title}",
            "invited": "You are invited to {title}",
            "invited-by": "{inviter} invited you to {title}",
            "join": "You join as {role}.",
            "sign-in": "Sign in at {url} with this email address. If the project does not open "
            "yet, that page says which admins can let you in, and opens it once one does.",
            "sign-in.open": "Sign in at {url} with this email address and it opens.",
            "first-visit": "On your first visit you give your name and affiliation and accept the "
            "research-use terms.",
            "private": "The project may contain personal data. By joining, you agree to keep it "
            "private.",
            "ignore": "If you did not expect this, ignore this email.",
            "button": "Join the project",
            "first.button": "Sign in",
            "role.admin": "an admin",
            "role.annotator": "an annotator",
            "role.viewer": "a viewer",
            "first.subject": "Set up your project {title}",
            "first.request": "Your request for {title} was approved",
            "first.created": "An operator created {title} for you",
            "appointed": "An operator made you an admin of {title}",
            "first.role": "You are its first admin: nobody else can open it yet.",
            "first.sign-in.server": "Sign in at {url} with this email address and set the project "
            "up: add its sites and tasks, and publish.",
            "first.sign-in.e2e": "Sign in at {url} with this email address and set the project "
            "up: add its sites and tasks, and invite a second admin, who can let you back in if "
            "you lose your devices.",
            "first.encryption.server": "It is server encrypted: files are stored encrypted. This "
            "server holds the key, so its operator can read them.",
            "first.encryption.e2e": "It is end-to-end encrypted: only members' devices can read "
            "the files. The operator cannot, and cannot recover them.",
        },
        "it": {
            "subject": "Invito a {title}",
            "invited": "Sei stato invitato a {title}",
            "invited-by": "{inviter} ti ha invitato a {title}",
            "join": "Partecipi come {role}.",
            "sign-in": "Accedi su {url} con questo indirizzo email. Se il progetto non si apre "
            "ancora, quella pagina dice quali amministratori possono farti entrare, e lo apre "
            "appena uno lo fa.",
            "sign-in.open": "Accedi su {url} con questo indirizzo email e si apre.",
            "first-visit": "Alla prima visita indichi nome e affiliazione e accetti le condizioni "
            "d'uso per la ricerca.",
            "private": "Il progetto può contenere dati personali. Partecipando, accetti di "
            "mantenerli riservati.",
            "ignore": "Se non te lo aspettavi, ignora questa email.",
            "button": "Partecipa al progetto",
            "first.button": "Accedi",
            "role.admin": "amministratore",
            "role.annotator": "annotatore",
            "role.viewer": "osservatore",
            "first.subject": "Configura il tuo progetto {title}",
            "first.request": "La tua richiesta per {title} è stata approvata",
            "first.created": "Un operatore ha creato {title} per te",
            "appointed": "Un gestore ti ha reso amministratore di {title}",
            "first.role": "Ne sei il primo amministratore: nessun altro può ancora aprirlo.",
            "first.sign-in.server": "Accedi su {url} con questo indirizzo email e configura il "
            "progetto: aggiungi centri e attività, e pubblica.",
            "first.sign-in.e2e": "Accedi su {url} con questo indirizzo email e configura il "
            "progetto: aggiungi centri e attività e invita un secondo amministratore, che può "
            "riammetterti se perdi i tuoi dispositivi.",
            "first.encryption.server": "È cifrato dal server: i file sono conservati cifrati. "
            "Questo server ha la chiave, quindi il suo gestore può leggerli.",
            "first.encryption.e2e": "È cifrato end-to-end: solo i dispositivi dei membri possono "
            "leggere i file. Il gestore non può, e non può recuperarli.",
        },
    },
)


async def _invited_to(project_id: str, user_id: str, invitation_id: str | None) -> Project | None:
    """The project the email announces, if the membership still exists for the same invitation."""
    async with jobs.session() as db:
        row = (
            await db.execute(
                select(Project, Membership)
                .join(Membership, Membership.project_id == Project.id)
                .where(
                    Project.id == uuid.UUID(project_id),
                    Membership.user_id == uuid.UUID(user_id),
                    Membership.state != MembershipState.REMOVED,
                )
            )
        ).one_or_none()
    if row is None:
        return None
    project, membership = row
    if invitation_id is not None and str(membership.invitation_id) != invitation_id:
        return None
    return project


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
    no inviter) is told to set it up, not to wait for an admin who does not exist; `appointed`
    is an admin a superadmin added to an existing project. The link opens the project, through
    sign-in: in a server-encrypted project at once, and the email says no more than that. It also
    says that the project may contain personal data, which who joins keeps private: joining is the
    agreement (spec §7)."""
    project = None
    if project_id is not None and user_id is not None:
        project = await _invited_to(project_id, user_id, invitation_id)
        if project is None:
            logger.info("Invitation email dropped: the invitation no longer exists")
            return
    async with jobs.session() as db:
        invitee = await db.scalar(select(User).where(User.email == to))
    chosen = invitee.locale if invitee else None
    # Someone who has not yet given a profile or accepted the terms in force is told what the
    # first visit asks; a demo account now says its affiliation (`auth.users.asks_affiliation`).
    profile = profile_of(invitee) if invitee else None
    first_visit = (
        invitee is None
        or profile is None
        or profile.affiliation is None
        or not terms_accepted_at(invitee)
    )
    settings = get_settings()
    language = pick(chosen, locale, settings.default_locale)
    texts = TEXTS[language]
    origin = settings.web_origins[0]
    url = f"{origin}/projects/{project_id}" if project_id else origin
    title = " ".join(project_title.split())  # No line breaks in headers.
    shown_role = texts.get(f"role.{role}", role)
    first = first_admin in ("request", "created") or (
        first_admin is None and inviter is None and role == Role.ADMIN.value
    )
    joins = texts["join"].format(role=shown_role)
    if first_admin in ("request", "created"):
        headline, joins = texts[f"first.{first_admin}"].format(title=title), ""
    elif first_admin == "appointed":
        headline, joins = texts["appointed"].format(title=title), ""
    elif inviter:
        who = " ".join(inviter.split())
        headline = texts["invited-by"].format(inviter=who, title=title)
    else:
        headline = texts["invited"].format(title=title)
    opens = project is not None and policy.is_open(project)
    kind = "server" if opens else "e2e"
    sign_key = f"first.sign-in.{kind}" if first else "sign-in.open" if opens else "sign-in"
    if first:
        encryption = texts[f"first.encryption.{kind}"]
        joins = " ".join(filter(None, (joins, texts["first.role"], encryption)))
    sign_in = texts[sign_key].format(url=url)
    lines = [sign_in, texts["first-visit"]] if first_visit else [sign_in]
    text = "\n\n".join([*filter(None, [joins]), texts["private"], *lines, texts["ignore"]]) + "\n"
    page = (
        (mail.p(joins) if joins else "")
        + mail.p(texts["private"])
        + mail.button(url, texts["first.button" if first else "button"])
        + mail.small(*mail.linked(texts[sign_key], url))
        + (mail.small(texts["first-visit"]) if first_visit else "")
        + mail.small(texts["ignore"])
    )
    subject = texts["first.subject" if first else "subject"].format(title=title)
    msg = mail.message(
        settings, to=to, subject=subject, headline=headline, text=text, html=page, locale=language
    )
    await mail.send(settings, msg)
    logger.info("Invitation email sent")
