"""Outgoing email over SMTP (Mailpit in development).

Callers build a message with ``message()`` and send it from a background job with ``send()``,
never from a request: the request enqueues the job in its own transaction.

Every email has one look (DESIGN.md, "Emails"): a black band with the logo and a headline, then
its body, built with the pieces below, and a thin footer. The pieces quote what they are given;
only ``Html``, which they return, goes in as it is.
"""

import asyncio
import html as html_text
import smtplib
import ssl
from email.message import EmailMessage
from email.utils import make_msgid
from functools import cache
from importlib.resources import files
from typing import cast

from ygg_api.settings import Settings

SMTP_TIMEOUT_SECONDS = 30

# The design tokens (packages/ui/src/styles/tokens.css) as plain hex, light and dark: mail programs
# read neither variables nor ``light-dark()``. System fonts only, so nothing is fetched.
_BAND, _ON_BAND = "#000000", "#ffffff"  # The same in both themes.
_LIGHT = {
    "ink": "#0c0e12",
    "on-ink": "#ffffff",
    "muted": "#565c69",
    "link": "#00775b",
    "line": "#dfe2e8",
    "strong": "#737a88",
    "canvas": "#f5f6f8",
    "card": "#ffffff",
    "sub": "#eceef2",
}
_DARK = {
    "ink": "#f2f3f6",
    "on-ink": "#0c0e12",
    "muted": "#8d93a0",
    "link": "#36c9a1",
    "line": "#2f333c",
    "strong": "#686e7b",
    "canvas": "#0e1013",
    "card": "#15171b",
    "sub": "#21242b",
}
_SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"
_MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Courier New',monospace"
_TABLE = 'role="presentation" cellpadding="0" cellspacing="0" border="0"'
_WRAP = "word-break:break-word;overflow-wrap:anywhere"
_WIDTH = 560
_LONG_HEADLINE = 60
"""Characters from which a headline is set a step smaller (a long project title or name)."""

# Everything a client needs is inline; these blocks only refine it. Three, since Gmail throws away
# a whole block for one rule it does not take. Physical sides: many clients ignore logical ones,
# and the email locales (en, it) are left to right.
_PHONE = (
    ":root{color-scheme:light dark;supported-color-schemes:light dark}"
    # Digits a phone took for a number or a date keep the look of their text.
    "a[x-apple-data-detectors],.code a{color:inherit!important;text-decoration:none!important}"
    "@media (max-width:480px){.outer{padding:0!important}"
    ".card{border-left:0!important;border-right:0!important}"
    ".pad{padding-left:20px!important;padding-right:20px!important}"
    ".h1{font-size:26px!important;line-height:31px!important}"
    ".h1-long{font-size:22px!important;line-height:28px!important}"
    ".digits{font-size:34px!important;letter-spacing:2px!important}"
    ".btn-table{width:100%!important}"
    ".btn a{display:block!important;text-align:center!important}}"
)


def _dark_rules(text: str = "", ground: str = "") -> str:
    """The dark colours by class; ``text`` and ``ground`` go before the selectors of text and of
    backgrounds."""
    c = _DARK
    return (
        f"{ground}.canvas{{background-color:{c['canvas']}!important}}"
        f"{ground}.card{{background-color:{c['card']}!important;"
        f"border-color:{c['line']}!important}}"
        f"{ground}.sub{{background-color:{c['sub']}!important;"
        f"border-color:{c['strong']}!important}}"
        f"{ground}.btn{{background-color:{c['ink']}!important}}"
        f"{ground}.line{{border-color:{c['line']}!important}}"
        f"{text}.ink{{color:{c['ink']}!important}}"
        f"{text}.muted{{color:{c['muted']}!important}}"
        f"{text}.link{{color:{c['link']}!important}}"
        f"{text}.btn a{{color:{c['on-ink']}!important}}"
    )


_STYLES = (
    f"<style>{_PHONE}</style>"
    f"<style>@media (prefers-color-scheme:dark){{{_dark_rules()}}}</style>"
    # Outlook on the web and phones: it marks what it recoloured instead of the media query.
    f"<style>{_dark_rules('[data-ogsc] ', '[data-ogsb] ')}</style>"
    # Outlook with Word's engine: a font it knows, and pictures at their size on dense screens.
    "<!--[if mso]><style>body,table,td,p,a,h1,li{font-family:'Segoe UI',Arial,sans-serif!important}"
    ".digits,.digits span{font-family:Consolas,'Courier New',monospace!important}</style>"
    "<xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch>"
    "</o:OfficeDocumentSettings></xml><![endif]-->"
)


class Html(str):
    """Markup made here: whatever else reaches the pieces below is text, and quoted."""


def _quoted(*parts: str) -> str:
    return "".join(
        part if isinstance(part, Html) else html_text.escape(part).replace("\n", "<br>")
        for part in parts
    )


def _font(size: int, line: int, weight: int = 400) -> str:
    return (
        f"font-family:{_SANS};font-size:{size}px;line-height:{line}px;"
        f"mso-line-height-rule:exactly;font-weight:{weight}"
    )


def p(*parts: str) -> Html:
    """A paragraph."""
    return Html(
        f'<p class="ink" style="margin:0 0 14px;{_font(16, 25)};color:{_LIGHT["ink"]};{_WRAP}">'
        f"{_quoted(*parts)}</p>"
    )


def small(*parts: str) -> Html:
    """A paragraph of what matters less: the address behind the button, why the email came."""
    return Html(
        f'<p class="muted" style="margin:0 0 12px;{_font(13, 20)};color:{_LIGHT["muted"]};{_WRAP}">'
        f"{_quoted(*parts)}</p>"
    )


def strong(value: str) -> Html:
    return Html(f"<b>{_quoted(value)}</b>")


def link(url: str, label: str | None = None) -> Html:
    """A link, shown as its address without the scheme unless it has a ``label``."""
    shown = label if label is not None else url.partition("://")[2] or url
    return Html(
        f'<a href="{html_text.escape(url)}" class="link" style="color:{_LIGHT["link"]};'
        f'text-decoration:underline">{_quoted(shown)}</a>'
    )


def linked(template: str, url: str) -> tuple[str, Html, str]:
    """A sentence with ``{url}`` in it, as the parts of a paragraph with the link in its place."""
    before, _, after = template.partition("{url}")
    return before, link(url), after


def quote(value: str) -> Html:
    """What somebody wrote, set apart by a line beside it."""
    return Html(
        f'<table {_TABLE} width="100%" style="margin:0 0 14px"><tr><td class="line ink" '
        f'style="padding:2px 0 2px 14px;border-left:2px solid {_LIGHT["line"]};{_font(16, 25)};'
        f'color:{_LIGHT["ink"]};{_WRAP}">{_quoted(value)}</td></tr></table>'
    )


def bullets(items: list[str]) -> Html:
    listed = "".join(f'<li style="margin:0 0 6px">{_quoted(item)}</li>' for item in items)
    return Html(
        f'<ul class="ink" style="margin:0 0 14px;padding:0 0 0 20px;{_font(16, 25)};'
        f'color:{_LIGHT["ink"]};{_WRAP}">{listed}</ul>'
    )


def code(value: str) -> Html:
    """A one-time code, large, in a box as wide as the text. It is one run of characters: the gap
    in its middle is padding, so copying it gives the code and nothing else, and no half is long
    enough to be taken for a phone number. The text part has it plain."""
    middle = (len(value) + 1) // 2 if len(value) >= 6 else len(value)
    shown = f"<span>{_quoted(value[:middle])}</span>"
    if value[middle:]:
        shown += f'<span style="padding-left:14px">{_quoted(value[middle:])}</span>'
    c = _LIGHT
    return Html(
        f'<table {_TABLE} width="100%" style="margin:0 0 24px"><tr><td class="sub code" '
        f'align="center" bgcolor="{c["sub"]}" style="padding:20px 8px;'
        f'background-color:{c["sub"]};border:1px solid {c["strong"]}">'
        f'<span class="digits ink" style="font-family:{_MONO};font-size:42px;line-height:50px;'
        f'font-weight:600;letter-spacing:4px;white-space:nowrap;color:{c["ink"]}">{shown}</span>'
        "</td></tr></table>"
    )


def button(url: str, label: str) -> Html:
    """The email's main link as a button. Outlook's Word engine takes the padding from the cell,
    the others from the link, so that all of it can be pressed."""
    c = _LIGHT
    return Html(
        f'<table {_TABLE} class="btn-table" style="margin:4px 0 20px"><tr><td class="btn" '
        f'align="center" bgcolor="{c["ink"]}" style="background-color:{c["ink"]};'
        f'mso-padding-alt:13px 24px"><a href="{html_text.escape(url)}" style="display:inline-block;'
        f'padding:13px 24px;{_font(16, 20, 600)};color:{c["on-ink"]};text-decoration:none">'
        f"{_quoted(label)}</a></td></tr></table>"
    )


_AT = {"en": "Yggdrasil at {name}", "it": "Yggdrasil presso {name}"}
"""The signature line in each email language (the email's body is in ``locale``)."""


def signature(settings: Settings, locale: str | None = None) -> str:
    """The line every email ends with: the installation's institution
    (``YGG_INSTITUTION_NAME``) in the email's language, or nothing when it names none."""
    name = settings.institution_name
    return _AT.get(locale or "en", _AT["en"]).format(name=name) if name else ""


LOGO_CID = "logo@yggdrasil"


@cache
def _logo() -> bytes:
    """The logo in the green it has on black, 88 px for 26 on the page."""
    return (files("ygg_api") / "mail_logo.png").read_bytes()


def layout(settings: Settings, headline: str, body: str, locale: str | None = None) -> str:
    """The HTML every email is sent in: the band with the logo and ``headline``, ``body`` (made of
    the pieces above) and the footer. Tables, inline styles and ``bgcolor``, for Outlook's Word
    engine; a dark version for the clients that ask for one. The band is plain black under plain
    white, so a client that recolours by itself changes both or neither. Nothing is fetched: the
    logo travels with the message, and the name beside it is text."""
    origin = settings.web_origins[0].rstrip("/")
    sign = signature(settings, locale)
    foot = _quoted(*([sign, " · "] if sign else []), link(origin))
    lang = f' lang="{html_text.escape(locale)}"' if locale else ""
    title, c = _quoted(headline), _LIGHT
    if len(headline) > _LONG_HEADLINE:
        heading, size = "h1 h1-long", _font(24, 30, 700)
    else:
        heading, size = "h1", _font(30, 36, 700)
    return (
        f'<!doctype html><html{lang} xmlns:o="urn:schemas-microsoft-com:office:office"><head>'
        '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        '<meta name="color-scheme" content="light dark">'
        '<meta name="supported-color-schemes" content="light dark">'
        '<meta name="format-detection" content="telephone=no,date=no,address=no,email=no,url=no">'
        f"<title>{title}</title>{_STYLES}</head>"
        f'<body class="canvas" style="margin:0;padding:0;background-color:{c["canvas"]};'
        f'-webkit-text-size-adjust:100%">'
        f'<table {_TABLE} width="100%" class="canvas" bgcolor="{c["canvas"]}" '
        f'style="background-color:{c["canvas"]}"><tr><td class="outer" align="center" '
        'style="padding:24px 12px">'
        f'<!--[if mso]><table {_TABLE} width="{_WIDTH}" align="center"><tr><td><![endif]-->'
        f'<table {_TABLE} width="100%" class="card" bgcolor="{c["card"]}" '
        f'style="max-width:{_WIDTH}px;table-layout:fixed;background-color:{c["card"]};'
        f'border:1px solid {c["line"]}">'
        f'<tr><td class="pad" align="left" bgcolor="{_BAND}" '
        f'style="padding:26px 36px 32px;background-color:{_BAND}">'
        f'<table {_TABLE}><tr><td style="padding:0 10px 32px 0">'
        f'<img src="cid:{LOGO_CID}" width="26" height="26" alt="" style="display:block;border:0">'
        f'</td><td style="padding:0 0 32px;{_font(17, 26, 600)};color:{_ON_BAND}">Yggdrasil</td>'
        f'</tr></table><h1 class="{heading}" style="margin:0;{size};letter-spacing:-0.4px;'
        f'color:{_ON_BAND};{_WRAP};text-wrap:balance">{title}</h1></td></tr>'
        f'<tr><td class="pad" align="left" style="padding:28px 36px 14px">{body}</td></tr>'
        f'<tr><td class="pad line muted" align="left" style="padding:14px 36px 18px;'
        f'border-top:1px solid {c["line"]};{_font(12, 18)};color:{c["muted"]};{_WRAP}">'
        f"{foot}</td></tr></table>"
        "<!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>"
    )


def message(
    settings: Settings,
    *,
    to: str,
    subject: str,
    headline: str,
    text: str,
    html: str,
    locale: str | None = None,
) -> EmailMessage:
    """A plain-text message with an HTML alternative, the logo beside the HTML. Both say
    ``headline`` first, what the email is about in a few plain words, so ``text`` and ``html`` do
    not repeat it. The text ends with the signature; ``html`` is the body, made of the pieces above
    and put in the layout (``locale`` names its language)."""
    sign = signature(settings, locale)
    msg = EmailMessage()
    msg["From"] = settings.smtp_from
    msg["To"] = to
    msg["Subject"] = subject
    msg["Message-ID"] = make_msgid(domain=settings.app_host)
    msg.set_content(f"{headline}\n\n{text}" + (f"\n-- \n{sign}\n" if sign else ""))
    msg.add_alternative(layout(settings, headline, html, locale), subtype="html")
    page = cast(EmailMessage, msg.get_payload(1))
    page.add_related(
        _logo(),
        maintype="image",
        subtype="png",
        cid=f"<{LOGO_CID}>",
        disposition="inline",
        filename="yggdrasil.png",
    )
    page.set_param("type", "text/html")  # RFC 2387: which part is the page.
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
