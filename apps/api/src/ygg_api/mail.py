"""Outgoing email over SMTP (Mailpit in development).

Callers build a message with ``message()`` and send it from a background job with ``send()``,
never from a request: the request enqueues the job in its own transaction.
"""

import asyncio
import html as html_text
import smtplib
import ssl
from email.message import EmailMessage
from email.utils import make_msgid
from urllib.parse import urlsplit

from ygg_api.settings import Settings

SMTP_TIMEOUT_SECONDS = 30


# The brand (docs/brand): ash-600 for the wordmark and buttons, bark for canvas, lines and text.
_ASH_600 = "#12715B"
_ASH_50 = "#E8F5F1"
_BARK_50 = "#F7F8F8"
_BARK_200 = "#DDE3E1"
_BARK_600 = "#56625E"
_BARK_900 = "#1A2321"
_FONT = (
    "'IBM Plex Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"
)
_MONO = "'IBM Plex Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace"

# Client defaults for the fragments callers write (Gmail, Apple Mail and Outlook read a <style> in
# <head>; the inline styles on the layout's own cells carry the rest). Physical sides: many mail
# clients ignore logical properties, and the email locales (en, it) are left to right.
_STYLE = (
    f"p{{margin:0 0 16px}}a{{color:{_ASH_600}}}"
    f"ul{{margin:0 0 16px;padding-left:20px}}li{{margin:0 0 4px}}"
    f"blockquote{{margin:0 0 16px;padding:4px 0 4px 12px;border-left:3px solid {_BARK_200};"
    f"color:{_BARK_600}}}blockquote p{{margin:0}}"
)


_AT = {"en": "Yggdrasil at {name}", "it": "Yggdrasil presso {name}"}
"""The signature line in each email language (the email's body is in ``locale``)."""


def signature(settings: Settings, locale: str | None = None) -> tuple[str, str]:
    """The line every email ends with, as text and as HTML: the installation's institution
    (``YGG_INSTITUTION_NAME``) in the email's language, or nothing when it names none."""
    name = settings.institution_name
    if not name:
        return "", ""
    line = _AT.get(locale or "en", _AT["en"])
    return (
        f"\n-- \n{line.format(name=name)}\n",
        f'<p style="margin:0 0 4px">{line.format(name=html_text.escape(name))}</p>',
    )


def code(value: str) -> str:
    """A one-time code, large and spaced in a box of its own (the text part keeps it plain)."""
    return (
        f'<table role="presentation" cellpadding="0" cellspacing="0" border="0" '
        f'style="margin:0 0 16px"><tr><td style="background:{_ASH_50};border:1px solid {_BARK_200};'
        f"border-radius:6px;padding:12px 20px;font-family:{_MONO};font-size:28px;font-weight:600;"
        f'letter-spacing:6px;color:{_BARK_900}">{html_text.escape(value)}</td></tr></table>'
    )


def button(url: str, label: str) -> str:
    """The email's main link as a button. Callers keep the plain URL in a paragraph too, for
    clients that drop the styles."""
    return (
        f'<table role="presentation" cellpadding="0" cellspacing="0" border="0" '
        f'style="margin:0 0 16px"><tr><td style="background:{_ASH_600};border-radius:6px">'
        f'<a href="{html_text.escape(url)}" style="display:inline-block;padding:10px 20px;'
        f"font-family:{_FONT};font-size:15px;font-weight:600;color:#FFFFFF;"
        f'text-decoration:none;border-radius:6px">{html_text.escape(label)}</a></td></tr></table>'
    )


def layout(settings: Settings, body: str, locale: str | None = None) -> str:
    """The HTML every email is sent in: a centred card with the wordmark, ``body`` and a muted
    footer (the institution's signature, the installation's address). Tables and inline styles
    only, no images (no remote content, no attachments), plain colours that survive dark mode."""
    _, sign = signature(settings, locale)
    origin = settings.web_origins[0].rstrip("/")
    host = urlsplit(origin).netloc or origin
    footer = (
        f'{sign}<p style="margin:0"><a href="{html_text.escape(origin)}" '
        f'style="color:{_BARK_600}">{html_text.escape(host)}</a></p>'
    )
    lang = f' lang="{html_text.escape(locale)}"' if locale else ""
    return (
        f"<!doctype html><html{lang}><head>"
        '<meta charset="utf-8"><meta name="viewport" content="width=device-width">'
        '<meta name="color-scheme" content="light"><meta name="supported-color-schemes" '
        f'content="light"><style>{_STYLE}</style></head>'
        f'<body style="margin:0;padding:0;background:{_BARK_50}">'
        f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
        f'style="background:{_BARK_50}"><tr><td align="center" style="padding:24px 12px">'
        f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
        f'style="max-width:560px;background:#FFFFFF;border:1px solid {_BARK_200};'
        f'border-top:4px solid {_ASH_600};border-radius:8px">'
        f'<tr><td style="padding:20px 28px 0;font-family:{_FONT};font-size:20px;font-weight:700;'
        f'letter-spacing:0.2px;color:{_ASH_600}">Yggdrasil</td></tr>'
        f'<tr><td style="padding:16px 28px 8px;font-family:{_FONT};font-size:15px;'
        f'line-height:1.55;color:{_BARK_900}">{body}</td></tr>'
        f'<tr><td style="padding:14px 28px 18px;border-top:1px solid {_BARK_200};'
        f'font-family:{_FONT};font-size:12px;line-height:1.5;color:{_BARK_600}">{footer}</td></tr>'
        "</table></td></tr></table></body></html>"
    )


def message(
    settings: Settings,
    *,
    to: str,
    subject: str,
    text: str,
    html: str,
    locale: str | None = None,
) -> EmailMessage:
    """A plain-text message with an HTML alternative: the text ends with the signature, the HTML
    fragment ``html`` goes in the layout (``locale`` names its language)."""
    text_end, _ = signature(settings, locale)
    msg = EmailMessage()
    msg["From"] = settings.smtp_from
    msg["To"] = to
    msg["Subject"] = subject
    msg["Message-ID"] = make_msgid(domain=settings.app_host)
    msg.set_content(text + text_end)
    msg.add_alternative(layout(settings, html, locale), subtype="html")
    return msg


def _connect(settings: Settings, timeout: float) -> smtplib.SMTP:
    """An SMTP connection, secured and logged in as the settings say."""
    host, port = settings.smtp_host, settings.smtp_port
    smtp: smtplib.SMTP
    if settings.smtp_security == "tls":
        smtp = smtplib.SMTP_SSL(host, port, timeout=timeout, context=ssl.create_default_context())
    else:
        smtp = smtplib.SMTP(host, port, timeout=timeout)
    try:
        if settings.smtp_security == "starttls":
            smtp.starttls(context=ssl.create_default_context())
        if settings.smtp_username:
            password = settings.smtp_password.get_secret_value() if settings.smtp_password else ""
            smtp.login(settings.smtp_username, password)
    except BaseException:
        smtp.close()
        raise
    return smtp


def _send(settings: Settings, msg: EmailMessage) -> None:
    with _connect(settings, SMTP_TIMEOUT_SECONDS) as smtp:
        smtp.send_message(msg)


def _probe(settings: Settings, timeout: float) -> None:
    with _connect(settings, timeout) as smtp:
        code, _ = smtp.noop()
        if code != 250:
            raise smtplib.SMTPResponseException(code, b"NOOP refused")


async def send(settings: Settings, msg: EmailMessage) -> None:
    await asyncio.to_thread(_send, settings, msg)


async def probe(settings: Settings, socket_timeout: float) -> None:
    """Raise unless the SMTP server accepts a connection (and the login) and answers NOOP."""
    await asyncio.to_thread(_probe, settings, socket_timeout)
