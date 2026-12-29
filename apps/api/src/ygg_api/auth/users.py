"""Accounts: email normalization, lookup and creation, the profile and research-use terms
(``auth.profile`` serves their routes), and ``GET /v1/me``."""

import re
import uuid
from datetime import datetime
from email.utils import parseaddr
from enum import StrEnum
from typing import Annotated

from pydantic import AfterValidator, StringConstraints
from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth.assurance import SecondStepState
from ygg_api.auth.models import AccountTier, User
from ygg_api.i18n import Locale, pick
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.schema import ApiModel

# A strict subset of RFC 5322's addr-spec (review finding L13): a dot-atom local part and a host
# name of at least two labels. No comments, display names, quoted strings, lists or domain
# literals, so one mailbox has one spelling (apart from subaddresses, see `mailbox_key`) and the
# stored address is where mail goes. Matched after lower-casing.
_ATEXT = r"[a-z0-9!#$%&'*+/=?^_`{|}~-]"
_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_EMAIL = re.compile(rf"(?P<local>{_ATEXT}+(?:\.{_ATEXT}+)*)@(?P<domain>{_LABEL}(?:\.{_LABEL})+)")
MAX_EMAIL_LENGTH = 254
MAX_LOCAL_LENGTH = 64


def normalize_email(value: str) -> str:
    """Trim and lower-case; reject anything but a plain ``local@domain`` address.

    The whole address is lower-cased, not only the domain: mail servers treat local parts
    case-insensitively in practice, and two spellings of one mailbox would be two accounts and
    two subjects of the rate limits.
    """
    email = value.strip().lower()
    match = _EMAIL.fullmatch(email)
    if (
        match is None
        or len(email) > MAX_EMAIL_LENGTH
        or len(match["local"]) > MAX_LOCAL_LENGTH
        or match["domain"].rsplit(".", 1)[1].isdigit()
        # The standard library's parser must read the same single address back.
        or parseaddr(email, strict=True) != ("", email)
    ):
        raise ValueError("Not an email address")
    return email


def mailbox_key(email: str) -> str:
    """The mailbox a normalized address reaches, for per-address limits: subaddresses
    (``name+tag@domain``) count as their base address."""
    local, domain = email.rsplit("@", 1)
    base = local.split("+", 1)[0]
    return f"{base or local}@{domain}"


Email = Annotated[str, AfterValidator(normalize_email)]
"""An email address in request bodies, normalized."""


async def find_user(db: AsyncSession, email: str) -> User | None:
    return await db.scalar(select(User).where(User.email == normalize_email(email)))


async def get_or_create_user(db: AsyncSession, email: str) -> User:
    """The account for ``email``, created active if missing. The caller commits."""
    email = normalize_email(email)
    for _ in range(2):
        await db.execute(
            insert(User)
            .values(id=uuid.uuid7(), email=email)
            .on_conflict_do_nothing(index_elements=[User.email])
        )
        # Locked against its deletion only (`instance.unused_accounts`), so that what the caller
        # adds never lands on an account that is going; if it just went, it is made anew.
        user = await db.scalar(
            select(User).where(User.email == email).with_for_update(read=True, key_share=True)
        )
        if user is not None:
            return user
    raise RuntimeError("User row missing after insert")  # pragma: no cover


TERMS_VERSION = "2026-10"
"""The research-use terms in force: the web app shows their text (``TERMS_VERSION`` in
``apps/web/src/account/terms.ts``, which must match) and sends this version back on acceptance.
A new wording takes a new version."""


class Affiliation(StrEnum):
    RESEARCH = "research"
    COMPANY = "company"
    STUDENT = "student"
    CLINICAL = "clinical"


Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
Institution = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class AccountProfile(ApiModel):
    """Who the person is: plaintext account data (spec §4)."""

    given_name: Name
    family_name: Name
    affiliation: Affiliation | None = None
    """Research institution, company, student or clinical. Null for a demo account in no project,
    which is not asked (`asksAffiliation`)."""
    institution: Institution
    """The university, hospital, institute or company."""


def profile_of(user: User) -> AccountProfile | None:
    """The account's profile, or null until it is given."""
    if user.given_name is None or user.family_name is None or user.institution is None:
        return None
    return AccountProfile(
        given_name=user.given_name,
        family_name=user.family_name,
        affiliation=Affiliation(user.affiliation) if user.affiliation else None,
        institution=user.institution,
    )


async def asks_affiliation(db: AsyncSession, user: User) -> bool:
    """Whether the account has to say what kind of affiliation it has: everybody but a demo account
    that only visits (owner, 29 December 2026). One invited to a project says it then."""
    if user.tier is not AccountTier.DEMO:
        return True
    member = await db.scalar(
        select(Membership.project_id)
        .where(Membership.user_id == user.id, Membership.state != MembershipState.REMOVED)
        .limit(1)
    )
    return member is not None


def terms_accepted_at(user: User) -> datetime | None:
    """When the account accepted the terms in force; null if it has not (yet, or again)."""
    return user.terms_accepted_at if user.terms_version == TERMS_VERSION else None


class ProjectCreation(ApiModel):
    """Whether the account may create its own projects, and how many it has (spec §11)."""

    allowed: bool
    """A superadmin gave it the right (never to a demo account), or it is a superadmin."""
    created: int
    """Projects it created on its own (``POST /v1/projects``) that still exist."""
    limit: int | None
    """How many such projects it may have; null for a superadmin, who has no limit."""


async def projects_created(db: AsyncSession, user_id: uuid.UUID) -> int:
    """Projects the account created on its own that still exist: what its limit counts."""
    count = await db.scalar(
        select(func.count())
        .select_from(Project)
        .where(Project.creator_id == user_id, Project.self_created.is_(True))
    )
    return count or 0


async def project_creation(db: AsyncSession, user: User) -> ProjectCreation:
    created = await projects_created(db, user.id)
    if user.is_superadmin:
        return ProjectCreation(allowed=True, created=created, limit=None)
    allowed = user.may_create_projects and user.tier is not AccountTier.DEMO
    return ProjectCreation(allowed=allowed, created=created, limit=user.project_limit)


class UpdatesChoice(StrEnum):
    """What a person said about emails about updates (``auth.updates``)."""

    ASKED = "asked"
    """They asked for them, and that stands."""
    NONE = "none"
    """They never said anything."""
    STOPPED = "stopped"
    """They stopped them: nobody writes to them until they ask again."""

    @classmethod
    def of(cls, user: User) -> UpdatesChoice:
        given, withdrawn = user.updates_consented_at, user.updates_withdrawn_at
        if withdrawn is not None and (given is None or withdrawn >= given):
            return cls.STOPPED
        return cls.NONE if given is None else cls.ASKED


class UpdatesConsent(ApiModel):
    """The account's consent to emails about updates (``auth.updates``)."""

    wanted: bool = False
    """The consent stands: given, and not withdrawn since."""
    consented_at: datetime | None = None
    """When it was last given."""
    withdrawn_at: datetime | None = None
    """When it was last withdrawn, or refused by a person who never gave it."""

    @classmethod
    def of(cls, user: User) -> UpdatesConsent:
        return cls(
            wanted=UpdatesChoice.of(user) is UpdatesChoice.ASKED,
            consented_at=user.updates_consented_at,
            withdrawn_at=user.updates_withdrawn_at,
        )


class Me(ApiModel):
    """The signed-in account."""

    id: uuid.UUID
    email: str
    is_superadmin: bool
    tier: AccountTier = AccountTier.STANDARD
    """``demo``: the account signed up on its own (spec §9)."""
    has_keys: bool
    """The identity keys and key bundle are set."""
    key_generation: int
    """Identities this account has had; it grows when keys are set after a reset."""
    locale: Locale | None = None
    """The interface and email language the account chose; null: the browser's."""
    profile: AccountProfile | None = None
    """Who the person is; null until given (the web app asks before anything else)."""
    asks_affiliation: bool = False
    """The profile has to name the kind of affiliation too: every account but a demo one in no
    project."""
    updates: UpdatesConsent = UpdatesConsent()
    """Whether the account wants emails about updates."""
    terms_version: str = TERMS_VERSION
    """The research-use terms in force."""
    terms_accepted_at: datetime | None = None
    """When the account accepted the terms in force; null until it does (again, after a new
    version)."""
    keys_replaced_at: datetime | None = None
    """When the account's keys were replaced (started over elsewhere, or reset by an operator)
    since this session began: the app shows a notice. Null otherwise, and in the session that
    started over."""
    maintenance_dismissed: uuid.UUID | None = None
    """The maintenance window whose banner the account dismissed (on any device)."""
    project_creation: ProjectCreation | None = None
    """Whether the account may create its own projects and how many it has; null where it
    was not counted (`GET /v1/me` always counts)."""

    second_step: SecondStepState | None = None
    """The second sign-in step: on or off, and by when this admin has to turn it on. Null where
    it was not looked up (`GET /v1/me` always does)."""

    @classmethod
    def of(
        cls,
        user: User,
        *,
        session_id: uuid.UUID | None = None,
        session_started: datetime | None = None,
        creation: ProjectCreation | None = None,
        second_step: SecondStepState | None = None,
        asks_affiliation: bool = False,
    ) -> Me:
        replaced = user.keys_replaced_at
        if (
            replaced is None
            or session_started is None
            or replaced <= session_started
            or user.keys_replaced_session == session_id
        ):
            replaced = None
        return cls(
            id=user.id,
            email=user.email,
            is_superadmin=user.is_superadmin,
            tier=user.tier,
            has_keys=user.x25519_public is not None,
            key_generation=user.key_generation,
            keys_replaced_at=replaced,
            locale=pick(user.locale) if user.locale else None,
            profile=profile_of(user),
            asks_affiliation=asks_affiliation,
            updates=UpdatesConsent.of(user),
            terms_accepted_at=terms_accepted_at(user),
            maintenance_dismissed=user.maintenance_dismissed,
            project_creation=creation,
            second_step=second_step,
        )
