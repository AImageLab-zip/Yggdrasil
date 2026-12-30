"""How every email looks and is built (``ygg_api.mail``): the message's parts, the code, what is
quoted, and each email the app sends, in both languages.

``YGG_MAIL_SAMPLES=<folder>`` keeps the emails ``test_every_email`` makes there, as ``.eml`` files
to open in a mail program: made-up people, sent to nobody.
"""

import ast
import os
import re
import uuid
from datetime import UTC, date, datetime, timedelta
from email.message import EmailMessage
from html import unescape
from importlib import import_module
from pathlib import Path
from typing import Any

import pytest
from conftest import create_user
from mail_pages import parts, shown
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_i18n import EMAIL_MODULES

import ygg_api
from ygg_api import mail
from ygg_api.auth import browsers, otp, second_step_notices
from ygg_api.auth import notices as keys_notices
from ygg_api.auth.models import OtpPurpose, Session, SignInMethod, User
from ygg_api.auth.users import TERMS_VERSION
from ygg_api.exports import notify as exports
from ygg_api.exports.models import (
    Destination,
    Export,
    ExportCovers,
    ExportPurpose,
    ExportStatus,
)
from ygg_api.i18n import LOCALES, Locale
from ygg_api.instance import alerts, disk, legal, notices, requests, unused_accounts, update_emails
from ygg_api.instance.models import (
    EthicsStatus,
    Feedback,
    FeedbackKind,
    ProjectRequest,
    Support,
    UpdateEmail,
    UpdateEmailRecipient,
)
from ygg_api.plugins import notify as plugins
from ygg_api.plugins.models import PluginEntry
from ygg_api.processors.models import Deployment, Processor, ProcessorAccess, ProcessorKind
from ygg_api.projects import appointments, demo
from ygg_api.projects import notices as project_notices
from ygg_api.projects import notify as invitations
from ygg_api.projects.models import (
    Encryption,
    JoinRequest,
    LogRecord,
    Membership,
    MembershipState,
    Project,
    ProjectStatus,
)
from ygg_api.settings import Settings

type Sessions = async_sessionmaker[AsyncSession]

CODE = "48219035"
CLIP = 100_000
"""Gmail cuts a longer message, its end and the link that stops it with it."""


def build(settings: Settings, **fields: Any) -> EmailMessage:
    given = {"subject": "S", "headline": "H", "text": "Body\n", "html": mail.p("Body")}
    return mail.message(settings, to="a@example.org", **{**given, **fields})


def test_the_message_and_its_parts(settings: Settings) -> None:
    msg = build(settings, headline="What it is about")
    assert msg.get_content_type() == "multipart/alternative"
    text, page = msg.iter_parts()
    assert text.get_content_type() == "text/plain"  # First: the last one is what is shown.
    assert text.get_content() == "What it is about\n\nBody\n"
    assert page.get_content_type() == "multipart/related"
    assert page.get_param("type") == "text/html"
    assert isinstance(page, EmailMessage)
    body, logo = page.iter_parts()
    assert body.get_content_type() == "text/html"

    # The logo once, beside the page that names it, and nothing a program would list or fetch.
    assert logo.get_content_type() == "image/png"
    assert logo.get_content_disposition() == "inline"
    assert logo["Content-ID"] == f"<{mail.LOGO_CID}>"
    assert logo.get_content().startswith(b"\x89PNG")
    html = body.get_content()
    assert re.findall(r'src="([^"]*)"', html) == [f"cid:{mail.LOGO_CID}"]
    assert "url(" not in html and "@import" not in html
    assert all(part.get_content_disposition() != "attachment" for part in msg.walk())
    # Blocked, it leaves no word behind, and the name beside it is text.
    assert 'alt=""' in html and shown(html).startswith("Yggdrasil\nWhat it is about\nBody")


@pytest.mark.parametrize("value", [CODE, "123456", "12345", "ABCD-1234", "1234567"])
def test_a_code_is_one_run(settings: Settings, value: str) -> None:
    text, page = parts(build(settings, text=f"    {value}\n", html=mail.code(value)))
    assert value in shown(page).split("\n")
    assert re.search(rf"^ *{value}$", text, re.MULTILINE)


def test_what_people_wrote_is_quoted(settings: Settings) -> None:
    rude = '<img src=x> & "Knee"'
    link = 'https://example.org/?a=1&b="><script>'
    html = (
        mail.p(rude)
        + mail.small(rude, mail.link(link))
        + mail.quote(f"{rude}\nnext")
        + mail.bullets([rude])
        + mail.button(link, rude)
        + mail.code("<b>")
    )
    _, page = parts(build(settings, headline=rude, html=html))
    assert "<img src=x>" not in page and "<script>" not in page and "<b>" not in page
    assert page.count("&lt;img src=x&gt; &amp; &quot;Knee&quot;") == 7  # The title too.
    assert "&quot;Knee&quot;<br>next" in page
    assert shown(page).count(rude) == 6


def _contrast(one: str, other: str) -> float:
    def light(colour: str) -> float:
        parts = [int(colour[i : i + 2], 16) / 255 for i in (1, 3, 5)]
        r, g, b = (c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in parts)
        return 0.2126 * r + 0.7152 * g + 0.0722 * b

    low, high = sorted((light(one), light(other)))
    return (high + 0.05) / (low + 0.05)


def test_text_is_readable_in_both_themes() -> None:
    assert _contrast(mail._ON_BAND, mail._BAND) >= 4.5
    for theme in (mail._LIGHT, mail._DARK):
        for text, ground in (
            ("ink", "card"),
            ("muted", "card"),
            ("link", "card"),
            ("ink", "sub"),
            ("on-ink", "ink"),
        ):
            assert _contrast(theme[text], theme[ground]) >= 4.5, (text, ground)
        assert _contrast(theme["strong"], theme["card"]) >= 3


def test_a_long_headline_is_set_smaller(settings: Settings) -> None:
    assert 'class="h1"' in parts(build(settings, headline="Short"))[1]
    assert 'class="h1 h1-long"' in parts(build(settings, headline="A long one " * 8))[1]


def test_every_module_that_mails_is_listed() -> None:
    """A new sender joins ``EMAIL_MODULES``, so the emails below and the catalogs cover it."""
    root = Path(ygg_api.__file__).parent
    senders = set()
    for path in root.rglob("*.py"):
        calls = (n.func for n in ast.walk(ast.parse(path.read_text())) if isinstance(n, ast.Call))
        if any(
            isinstance(f, ast.Attribute)
            and f.attr == "message"
            and isinstance(f.value, ast.Name)
            and f.value.id == "mail"
            for f in calls
        ):
            senders.add("ygg_api." + ".".join(path.relative_to(root).with_suffix("").parts))
    assert senders == set(EMAIL_MODULES)


NEWS = {
    "en": (
        "New: hide names before you share",
        "You can now cover names and dates burned into pictures and scans before you export them. "
        "Your originals never change.\n\nTurn it on in your project's settings, then open "
        "Anonymize in the Workspace.\nhttps://app.example.org/docs/anonymize",
    ),
    "it": (
        "Novità: nascondi i nomi prima di condividere",
        "Ora puoi coprire nomi e date impressi nelle immagini e nelle scansioni prima di "
        "esportarle. Gli originali non cambiano mai.\n\nAttiva la funzione nelle impostazioni del "
        "progetto, poi apri Anonimizza nell'Area di lavoro.\n"
        "https://app.example.org/docs/anonymize",
    ),
}
LONG = (
    "Multicentre longitudinal cohort of temporomandibular joint degeneration in adolescents "
    "treated with functional appliances (JUVENILE-TMJ)"
)


def keep_sample(name: str, msg: EmailMessage) -> None:
    if folder := os.environ.get("YGG_MAIL_SAMPLES"):
        Path(folder).mkdir(parents=True, exist_ok=True)
        (Path(folder) / f"{name}.eml").write_bytes(msg.as_bytes())


class Emails:
    """Sends each email the app has, by its own task, and keeps them by name."""

    def __init__(self, sessions: Sessions, settings: Settings, locale: Locale) -> None:
        self.sessions, self.settings, self.locale = sessions, settings, locale
        self.found: dict[str, EmailMessage] = {}
        self.last: list[EmailMessage] = []

    async def take(self, settings: Settings, msg: EmailMessage) -> None:
        self.last.append(msg)

    def keep(self, name: str) -> None:
        assert len(self.last) == 1, (name, len(self.last))
        self.found[name] = self.last.pop()

    async def add(self, *rows: Any) -> None:
        async with self.sessions() as db:
            for row in rows:
                db.add(row)
                await db.flush()
            await db.commit()

    async def person(self, email: str, given: str, family: str, **fields: Any) -> User:
        values = {
            "given_name": given,
            "family_name": family,
            "institution": "Example University",
            "affiliation": "research",
            "terms_version": TERMS_VERSION,
            "terms_accepted_at": datetime.now(UTC),
            "locale": self.locale,
            **fields,
        }
        return await create_user(self.sessions, email, **values)

    async def make(self) -> None:
        now = datetime.now(UTC)
        operator = await self.person("operator@example.org", "Olga", "Neri", is_superadmin=True)
        you = await self.person("grace.bianchi@example.org", "Grace", "Bianchi")
        ada = await self.person("ada.rossi@example.org", "Ada", "Rossi")
        project = Project(
            slug="toothfairy4",
            title="ToothFairy4",
            quota_storage_bytes=1,
            quota_members=1,
            quota_processors=1,
            creator_id=ada.id,
            encryption=Encryption.SERVER,
            open=True,
            status=ProjectStatus.ACTIVE,
            manifest_version=3,
            epoch=1,
        )
        sealed = Project(
            slug="sealed",
            title="Retina atlas",
            quota_storage_bytes=1,
            quota_members=1,
            quota_processors=1,
            creator_id=ada.id,
            encryption=Encryption.E2E,
        )
        long = Project(
            slug="long",
            title=LONG,
            quota_storage_bytes=1,
            quota_members=1,
            quota_processors=1,
            creator_id=ada.id,
            encryption=Encryption.SERVER,
            open=True,
            epoch=1,
        )
        await self.add(project, sealed, long)
        membership = Membership(
            project_id=project.id, user_id=you.id, role="admin", state=MembershipState.ACTIVE
        )
        await self.add(
            membership,
            Membership(
                project_id=sealed.id, user_id=you.id, role="admin", state=MembershipState.ACTIVE
            ),
            Membership(
                project_id=long.id, user_id=you.id, role="admin", state=MembershipState.ACTIVE
            ),
        )

        # auth
        for purpose in OtpPurpose:
            code = otp.seal_code(self.settings, you.email, purpose, CODE)
            await otp.send_otp_email(you.email, purpose.value, code)
            self.keep(f"code-{purpose.value}")
        for kind in ("on", "changed", "reset", "off", "recovery-code", "keys"):
            await second_step_notices.send_second_step_email(
                str(you.id), kind, now.isoformat(), left=9
            )
            self.keep(f"second-step-{kind}")
        await keys_notices.send_keys_notice(str(you.id), now.isoformat(), started_over=True)
        self.keep("account-started-over")
        session = Session(
            user_id=you.id,
            method=SignInMethod.OTP,
            refresh_hash=uuid.uuid4().bytes,
            expires_at=now,
            last_seen_at=now,
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0 Safari/537.36",
        )
        await self.add(session)
        await browsers.send_new_browser_email(str(session.id))
        self.keep("new-browser")

        # projects
        async def invite(name: str, of: Project, role: str = "annotator", **how: Any) -> None:
            await invitations.send_invitation_email(
                you.email, of.title, role, str(of.id), str(you.id), **how
            )
            self.keep(f"invitation{name}")

        await invite("", project, inviter="Ada Rossi")
        await invite("-end-to-end", sealed, "viewer", inviter="Ada Rossi")
        await invite(
            "-long",
            long,
            inviter="Maria Antonietta Quattrocchi-Vandenberghe della Scala",
        )
        await invite("-appointed", project, "admin", first_admin="appointed")
        await invite("-first-admin-request", project, "admin", first_admin="request")
        await invite("-first-admin-created", sealed, "admin", first_admin="created")
        await invitations.send_invitation_email(
            "new.person@example.org", "ToothFairy4", "viewer", locale=self.locale
        )
        self.keep("invitation-no-inviter")

        async def notice(kind: str, **more: Any) -> None:
            await project_notices.send_project_notice(str(you.id), str(project.id), kind, **more)
            self.keep(f"project-{kind}")

        await notice("granted")
        await notice("appointed", person="Ada Rossi")
        await notice("appointed-you")
        await notice("confirmed", person="Ada Rossi")
        await notice("confirmed-you")
        await notice("settings", version=3, note="Two new labels: implant and crown.")
        for status in (ProjectStatus.SUSPENDED, ProjectStatus.ARCHIVED):
            project.status = status
            project.resume_status = (
                ProjectStatus.ACTIVE if status is ProjectStatus.SUSPENDED else None
            )
            async with self.sessions() as db:
                project = await db.merge(project)
                await db.commit()
            await notice(status.value, reason="The ethics approval expired.")
        await appointments.send_appointment_email(
            str(operator.id), str(project.id), str(ada.id), None, now.isoformat()
        )
        self.keep("admin-appointed")
        visitor = await self.person("visitor@example.org", "Emma", "Conti")
        await self.add(JoinRequest(project_id=project.id, user_id=visitor.id))
        await demo.send_join_request_email(str(project.id), str(visitor.id))
        self.keep("join-request")

        # exports and plugins
        worker = Processor(
            id=uuid.uuid4(),
            project_id=project.id,
            kind=ProcessorKind.EXPORT_WORKER,
            deployment=Deployment.EXTERNAL,
            entry_id="export",
            descriptor={},
            descriptor_sha256=b"",
            x25519_public=b"",
            ed25519_public=b"",
            access=ProcessorAccess.PER_JOB,
            log_seq=1,
            created_by=you.id,
        )
        record = LogRecord(project_id=project.id, seq=1, type="genesis", record=b"", signature=b"")
        await self.add(record, worker)
        for purpose_, name in ((ExportPurpose.SHARING, "share"), (ExportPurpose.INTERNAL, "own")):
            export = Export(
                project_id=project.id,
                created_by=you.id,
                worker_id=worker.id,
                operator_visible=True,
                destination=Destination.HOST,
                status=ExportStatus.READY,
                days=7,
                parameters={},
                purpose=purpose_,
                covers=ExportCovers.APPLY,
                expires_at=now + timedelta(days=7),
            )
            await self.add(export)
            await exports.send_ready_email(str(export.id))
            self.keep(f"release-ready-{name}")
        plugin = PluginEntry(
            plugin_id="org.example.rating",
            version="1.2.0",
            manifest={"name": "Image rating", "author": "Example Lab"},
            module=b"",
            module_size=0,
            integrity="sha384-",
            enabled_at=now,
        )
        await self.add(plugin)
        await plugins.send_enabled_notice(str(you.id), str(plugin.id))
        self.keep("plugin-enabled")

        # the console
        request = ProjectRequest(
            email="mario.verdi@example.org",
            requester_name="Mario Verdi",
            institution="Example Hospital",
            project_title="Knee MRI atlas",
            summary="Cartilage on 300 knees.\nTwo readers each.",
            modalities=["MRI", "CT"],
            data_volume="300 patients, about 200 GB",
            annotators=6,
            ethics=EthicsStatus.APPROVED,
            duration="2 years",
            support=Support.HOSTED,
            locale=self.locale,
        )
        await self.add(request)
        await notices.send_request_notice(str(operator.id), str(request.id))
        self.keep("request-new")
        async with self.sessions() as db:
            (await db.get_one(User, operator.id)).request_digest = True
            await db.commit()
        async with self.sessions() as db:
            assert await notices.send_digests(db, self.settings) == 1
        self.keep("request-digest")
        await requests.send_request_receipt(str(request.id))
        self.keep("request-received")
        for kind, words in (
            ("ask", "Which scanners do the sites use?\n\nHow many sites are there?"),
            ("decline", "We only host projects with an ethics approval."),
        ):
            await requests.send_request_email(
                request.email, kind, request.project_title, words, str(request.id), self.locale
            )
            self.keep(f"request-{kind}")
        day = date(2027, 3, 31).isoformat()
        await legal.send_legal_notice(str(you.id), "end", day, str(project.id))
        self.keep("project-ends")
        await legal.send_legal_notice(
            str(you.id), "terms", day, summary="Releases are kept 14 days at most."
        )
        self.keep("terms-change")
        boss = await self.person("ivo.galli@example.org", "Ivo", "Galli", is_superadmin=True)
        told = str(operator.id)
        await alerts.send_superadmin_alert(told, "superadmin", str(boss.id), told)
        self.keep("new-superadmin")
        feedback = Feedback(
            kind=FeedbackKind.PROBLEM,
            text="The viewer froze.\nIt was a large CT.",
            context={"user": {"name": "Ada Rossi"}},
        )
        await self.add(feedback)
        await alerts.send_superadmin_alert(told, "feedback", str(feedback.id))
        self.keep("feedback")
        await alerts.send_superadmin_alert(told, "disk")
        self.keep("disk-low")
        (subject, text), (subject_it, text_it) = NEWS["en"], NEWS["it"]
        news = UpdateEmail(subject=subject, text=text, subject_it=subject_it, text_it=text_it)
        await self.add(news)
        await self.add(UpdateEmailRecipient(email_id=news.id, user_id=you.id))
        await update_emails.send_update_email(str(news.id), str(you.id))
        self.keep("update")
        leaver = await self.person(
            "leo.marini@example.org", "Leo", "Marini", created_at=now - timedelta(days=400)
        )
        await self.add(
            Membership(
                project_id=project.id,
                user_id=leaver.id,
                role="annotator",
                state=MembershipState.REMOVED,
            )
        )
        await unused_accounts.send_deletion_warning(str(leaver.id))
        self.keep("unused-account")

        # Last: it ends the membership.
        async with self.sessions() as db:
            left = await db.get_one(Membership, (project.id, you.id))
            left.state = MembershipState.REMOVED
            await db.commit()
        await notice("removed")


@pytest.mark.parametrize("locale", LOCALES)
async def test_every_email(
    sessionmaker: Sessions, settings: Settings, monkeypatch: pytest.MonkeyPatch, locale: Locale
) -> None:
    """Each email says what it is about once, first, in its language, in the text and the page."""
    named = settings.model_copy(
        update={
            "web_origins": ["https://app.example.org"],
            "smtp_from": "Yggdrasil <no-reply@example.org>",
            "institution_name": "Example University",
            "site_url": "https://example.org",
            "terms_url": None,
            "project_requests_reply_to": "projects@example.org",
            "operator_email": "operator@example.org",
            "account_retention_days": 365,
            "account_retention_apply": True,
        }
    )
    emails = Emails(sessionmaker, named, locale)
    monkeypatch.setattr(mail, "send", emails.take)
    monkeypatch.setattr(
        disk,
        "measure",
        lambda _: disk.DiskHealth(status="low", free_bytes=12 * 2**30, total_bytes=100 * 2**30),
    )
    for module in map(import_module, EMAIL_MODULES):
        monkeypatch.setattr(module, "get_settings", lambda: named, raising=False)
    await emails.make()

    headlines = {}
    for name, msg in emails.found.items():
        text, page = parts(msg)
        first, _, body = text.partition("\n\n")
        lines = shown(page).split("\n")
        assert lines[:2] == ["Yggdrasil", first], name
        assert first and "{" not in first and not first.endswith("."), name
        assert first not in body, name
        assert f'<html lang="{locale}"' in page, name
        assert "None" not in shown(page), name
        assert len(page.encode()) < CLIP / 4, name
        # What the page says, the text says too.
        said = " ".join(text.split()).replace("https://", "")
        for line in lines[2:-1]:
            words = " ".join(line.split()).replace("https://", "")
            if words.startswith("app.example.org") or words in _labels(page):
                continue
            assert words.removeprefix("- ") in said, (name, words)
        headlines[name] = first
        keep_sample(f"{name}-{locale}", msg)
    expected = {
        "en": ("Your sign-in code", "Ada Rossi invited you to ToothFairy4"),
        "it": ("Il tuo codice di accesso", "Ada Rossi ti ha invitato a ToothFairy4"),
    }[locale]
    assert (headlines["code-sign-in"], headlines["invitation"]) == expected
    assert headlines["update"] == NEWS[locale][0] == emails.found["update"]["Subject"]


def _labels(page: str) -> set[str]:
    """The words on the buttons, which the text part has as addresses."""
    found = re.findall(r'class="btn".*?<a [^>]*>([^<]*)</a>', page)
    return {" ".join(unescape(label).split()) for label in found}
