"""Whether this installation's privacy notice and terms of use are published (spec §16).

The landing site's build prints them from the operator's settings, and leaves out a text that lacks
one; the API reads the same settings to keep public sign-up closed meanwhile and to tell the
superadmins what is missing. The rule is `apps/landing/src/legal/notices.ts`'s, and its
`cases.json` holds both to it (`tests/test_legal_texts.py`).

A text with an address of its own (``YGG_PRIVACY_URL``, ``YGG_TERMS_URL``) is the operator's, and
complete. The bundled privacy notice is for an operator in the European Union: with
``YGG_PRIVACY_EU`` no, only an address will do. Unset, the question counts as answered yes, so an
installation that filled in the notice before it was asked stays complete.
"""

from collections.abc import Iterable

from ygg_api.settings import Settings

OPERATOR = ("operator", "operator_address", "operator_email", "operator_courts")
PRIVACY = (
    "privacy_dpo",
    "privacy_basis_research",
    "privacy_basis_accounts",
    "privacy_basis_requests",
    "privacy_basis_security",
    "privacy_account_retention",
    "privacy_log_retention",
    "privacy_backup_retention",
    "privacy_hosting",
    "privacy_email_provider",
)


def missing(settings: Settings) -> list[str]:
    """The settings the legal texts still wait for, by the names an operator sets."""
    wanted: list[str] = []
    if not settings.terms_url:
        wanted += OPERATOR
    if not settings.privacy_url:
        if settings.privacy_eu is False:
            return [*_unset(settings, wanted), "YGG_PRIVACY_URL"]
        # What a setting of the server states, the operator need not.
        stated = {
            "privacy_account_retention": settings.account_retention_apply
            and settings.account_retention_days,
            "privacy_backup_retention": settings.backup_retention_days,
        }
        wanted += [name for name in (*OPERATOR, *PRIVACY) if not stated.get(name)]
    return _unset(settings, dict.fromkeys(wanted))


def _unset(settings: Settings, names: Iterable[str]) -> list[str]:
    return [f"YGG_{name.upper()}" for name in names if not (getattr(settings, name) or "").strip()]


def sign_up_open(settings: Settings) -> bool:
    """Whether anyone may create a demo account: the operator turned it on, and whoever signs up
    can read what becomes of their data."""
    return settings.public_sign_up and not missing(settings)
