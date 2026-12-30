"""Tables of accounts, sign-in and sessions.

Every column here is account data, not project data; spec §4 lists what is plaintext. The key
bundle and its slots are ciphertext only the user's own secrets open (specs/ygg1 §11).
"""

import uuid
from datetime import date, datetime
from enum import StrEnum
from typing import Any

from sqlalchemy import (
    ARRAY,
    BigInteger,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Index,
    LargeBinary,
    String,
    UniqueConstraint,
    false,
    func,
    true,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from ygg_api.db import Base, IdMixin, TimestampMixin, enum_column, one_of


class UserStatus(StrEnum):
    ACTIVE = "active"
    SUSPENDED = "suspended"


class SlotKind(StrEnum):
    PASSKEY_PRF = "passkey-prf"
    """Nothing makes or opens these since 24 December 2026 (``Passkey``). An account in no project
    that had no other way to its keys may still have one."""
    DEVICE = "device"
    PASSWORD = "password"  # noqa: S105 (a slot kind, not a secret)


class OtpPurpose(StrEnum):
    SIGN_IN = "sign-in"
    VERIFY_EMAIL = "verify-email"
    SIGN_UP = "sign-up"
    """Public sign-up (``auth.signup``): the code creates a demo account, or signs in to the
    address's account if it has one."""


class AccountTier(StrEnum):
    STANDARD = "standard"
    """Created by an invitation, a project request, an operator or the seed."""
    DEMO = "demo"
    """Signed up on its own through the public sign-up (``YGG_PUBLIC_SIGN_UP``)."""


class SignInMethod(StrEnum):
    OTP = "otp"
    PASSKEY = "passkey"
    """Past sessions only (``Passkey``)."""


class CeremonyKind(StrEnum):
    REGISTER = "register"
    AUTHENTICATE = "authenticate"


def _ts(*, nullable: bool = False) -> Any:
    return mapped_column(DateTime(timezone=True), nullable=nullable)


class User(IdMixin, TimestampMixin, Base):
    __tablename__ = "users"
    __table_args__ = (
        one_of("status", UserStatus),
        one_of("tier", AccountTier),
        CheckConstraint(
            "affiliation IN ('research', 'company', 'student', 'clinical')", name="affiliation"
        ),
        CheckConstraint("project_limit >= 0", name="project_limit"),
        CheckConstraint(
            "second_step_at IS NULL OR totp_secret IS NOT NULL", name="second_step_has_app"
        ),
        CheckConstraint("NOT (may_create_projects AND tier = 'demo')", name="demo_creates_none"),
        CheckConstraint(
            "(x25519_public IS NULL) = (ed25519_public IS NULL) "
            "AND (x25519_public IS NULL) = (key_bundle IS NULL)",
            name="identity_complete",
        ),
    )

    email: Mapped[str] = mapped_column(String(254), unique=True)
    """Normalized (trimmed, lowercase). A deleted account's (``deleted_at``) is no address, so
    nobody signs in with it and its own is free for a new account."""
    status: Mapped[UserStatus] = mapped_column(enum_column(UserStatus), default=UserStatus.ACTIVE)
    is_superadmin: Mapped[bool] = mapped_column(default=False)
    tier: Mapped[AccountTier] = mapped_column(
        enum_column(AccountTier),
        server_default=AccountTier.STANDARD.value,
        default=AccountTier.STANDARD,
    )
    """How the account came to be: ``demo`` when it signed up on its own (spec §9)."""
    last_sign_in_at: Mapped[datetime | None] = _ts(nullable=True)
    last_seen_at: Mapped[datetime | None] = _ts(nullable=True)
    """When a session of the account was last opened or refreshed, to the hour: sessions are deleted
    a month after they end, and an account is unused only since its last use."""
    deletion_warned_at: Mapped[datetime | None] = _ts(nullable=True)
    """When the email that this unused account will be deleted went out
    (``instance.unused_accounts``); cleared by the next use."""
    deletion_warning_refused_at: Mapped[datetime | None] = _ts(nullable=True)
    """When the mail server last refused that email for this address: the account is kept. The next
    use clears it."""
    deleted_at: Mapped[datetime | None] = _ts(nullable=True)
    """When the account was deleted while records still named it: everything personal is erased and
    the row stays, suspended and nameless, so that they keep their author."""

    # Public identity (specs/ygg1 §10) and key bundle (§11): all null until the client sets them.
    x25519_public: Mapped[bytes | None] = mapped_column(LargeBinary)
    ed25519_public: Mapped[bytes | None] = mapped_column(LargeBinary)
    key_bundle: Mapped[bytes | None] = mapped_column(LargeBinary)
    key_generation: Mapped[int] = mapped_column(default=0)
    """How many identities this account has had; an identity reset clears the keys and the
    next identity increments it."""
    keys_updated_at: Mapped[datetime | None] = _ts(nullable=True)
    keys_replaced_at: Mapped[datetime | None] = _ts(nullable=True)
    """When the account's identity was last replaced (started over, or reset by an operator): its
    other sessions show a notice."""
    keys_replaced_session: Mapped[uuid.UUID | None] = mapped_column(nullable=True)
    """The session that started over, which needs no notice; null after an operator's reset."""
    keys_vouched: Mapped[bool] = mapped_column(server_default=true(), default=True)
    """Whether more than the mailbox stands behind the account's current keys (``auth.assurance``):
    false once they replaced others from a session that only an emailed code opened. An admin of a
    server-encrypted project then waits for a person's confirmation (``projects.policy``)."""

    # The second sign-in step (spec §9, ``auth.second_step``), which admins need.
    second_step_at: Mapped[datetime | None] = _ts(nullable=True)
    """When the account's second step was turned on; null while it is off."""
    second_step_due: Mapped[datetime | None] = _ts(nullable=True)
    """From when this admin cannot go on without one; null for everybody else."""
    second_step_proven: Mapped[bool] = mapped_column(server_default=false(), default=False)
    """Unused since 24 December 2026: a step that is on counts. The release before still reads it
    while an upgrade runs (``deploy/upgrade.sh``), so a later migration drops it."""
    totp_secret: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The authenticator app's secret, encrypted under a key derived from the server's pepper."""
    totp_counter: Mapped[int | None] = mapped_column(BigInteger)
    """The 30-second step of the last code accepted: none is accepted twice."""

    # Superadmins' console settings.
    request_notices: Mapped[bool] = mapped_column(server_default=true(), default=True)
    """Email this superadmin when a verified project request arrives."""
    requests_seen_at: Mapped[datetime | None] = _ts(nullable=True)
    """When this superadmin last opened the requests inbox: newer open requests are unread."""
    request_digest: Mapped[bool] = mapped_column(server_default=false(), default=False)
    """Email this superadmin one daily digest of new requests instead of one email each."""
    request_digest_at: Mapped[datetime | None] = _ts(nullable=True)
    """When this superadmin's last digest was sent: it lists the requests that arrived since."""
    feedback_notices: Mapped[bool] = mapped_column(server_default=true(), default=True)
    """Email this superadmin when someone sends feedback."""

    maintenance_dismissed: Mapped[uuid.UUID | None] = mapped_column(nullable=True)
    """The maintenance window whose banner this account dismissed, on any device (spec §4)."""

    # In-page guides the account has seen (spec §12): first-run tour keys and roles
    # (`projects`, `project.admin`, …) and the last "what's new" entry, nothing about projects.
    guide_tours: Mapped[list[str]] = mapped_column(
        ARRAY(String(64)), server_default="{}", default=list
    )
    """First-run tours offered to this account (taken or declined), on any device."""
    guide_news: Mapped[str | None] = mapped_column(String(64))
    """The last "what's new" entry this account saw; null before its first visit."""

    locale: Mapped[str | None] = mapped_column(String(8))
    """The account's interface and email language (``en``, ``it``); null until chosen:
    the web app then follows the browser."""

    # Profile and research-use terms (``auth.profile``): null until the person gives them.
    given_name: Mapped[str | None] = mapped_column(String(100))
    family_name: Mapped[str | None] = mapped_column(String(100))
    affiliation: Mapped[str | None] = mapped_column(String(16))
    """``research``, ``company``, ``student`` or ``clinical`` (`profile.Affiliation`); demo
    accounts are not asked (``auth.users.asks_affiliation``)."""
    institution: Mapped[str | None] = mapped_column(String(200))
    terms_version: Mapped[str | None] = mapped_column(String(32))
    """The latest research-use terms version the account accepted (all are in
    ``terms_acceptances``)."""
    terms_accepted_at: Mapped[datetime | None] = _ts(nullable=True)

    # Emails about updates (``auth.updates``): the consent stands while it was given later than it
    # was withdrawn. The latest of each time is kept. Withdrawn alone: they stopped emails they
    # never asked for. Neither: they never said anything.
    updates_consented_at: Mapped[datetime | None] = _ts(nullable=True)
    updates_withdrawn_at: Mapped[datetime | None] = _ts(nullable=True)

    # Creating projects on its own (owner, 19 Dec 2026): granted by a superadmin, never to a
    # demo account. Superadmins create without it and without a limit.
    may_create_projects: Mapped[bool] = mapped_column(server_default=false(), default=False)
    """The account may create its own projects (``POST /v1/projects``)."""
    project_limit: Mapped[int] = mapped_column(server_default="3", default=3)
    """How many projects the account may have created that way (those that still exist)."""


class TermsAcceptance(Base):
    """An account's acceptance of one version of the research-use terms (spec §4): kept for
    every version it accepted, at the time of its first acceptance."""

    __tablename__ = "terms_acceptances"

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    version: Mapped[str] = mapped_column(String(32), primary_key=True)
    accepted_at: Mapped[datetime] = _ts()


class KeySlot(Base):
    """One way to open the key bundle (specs/ygg1 §11.2)."""

    __tablename__ = "key_slots"
    __table_args__ = (one_of("kind", SlotKind),)

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    """The client's slot ID, bound into `wrapped`."""
    kind: Mapped[SlotKind] = mapped_column(enum_column(SlotKind))
    wrapped: Mapped[bytes] = mapped_column(LargeBinary)
    credential_id: Mapped[bytes | None] = mapped_column(LargeBinary)
    """Raw WebAuthn credential ID of a passkey-prf slot, and of no other."""
    label: Mapped[str | None] = mapped_column(String(64))
    """Plaintext browser and system of a device slot ("Chrome · Linux"), display only: not
    part of the signed bundle (specs/ygg1 §11.5)."""


class DeviceApproval(Base):
    """A new device's request for the bundle key from a trusted device of the same account
    (specs/ygg1 §11.6). Public values and one HPKE ciphertext only; expired rows are deleted."""

    __tablename__ = "device_approvals"
    __table_args__ = (UniqueConstraint("user_id", "code"),)

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    """The request ID the new device drew, bound into its commitment and the sealed key."""
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("sessions.id", ondelete="CASCADE"))
    """The new device's session: only it reveals its key."""
    code: Mapped[str] = mapped_column(String(16))
    """The short code the person types on the trusted device (or opens through the QR code)."""
    commitment: Mapped[bytes] = mapped_column(LargeBinary)
    nonce: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The trusted device's nonce, sent after it read the commitment."""
    approver_session_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("sessions.id", ondelete="SET NULL")
    )
    public_key: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The new device's ephemeral X25519 key, revealed after the nonce."""
    wrapped: Mapped[bytes | None] = mapped_column(LargeBinary)
    """The bundle key sealed to ``public_key`` once the person confirmed the codes match."""
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at: Mapped[datetime] = _ts()


class KeyBundleVersion(IdMixin, Base):
    """Keys an account had before a change (specs/ygg1 §11.5): the last few, newest by ID, kept
    so an operator can restore them (``ygg-admin restore-keys``). Ciphertext and public keys
    only, as in ``users`` and ``key_slots``; an identity reset deletes them."""

    __tablename__ = "key_bundle_versions"

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    x25519_public: Mapped[bytes] = mapped_column(LargeBinary)
    ed25519_public: Mapped[bytes] = mapped_column(LargeBinary)
    key_bundle: Mapped[bytes] = mapped_column(LargeBinary)
    slots: Mapped[list[dict[str, Any]]] = mapped_column(JSONB)
    """The slots as the API lists them: `id`, `kind`, `wrapped` and `credentialId` (base64)."""
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    """When these keys were replaced."""


class OtpChallenge(IdMixin, Base):
    """An emailed code. Only its HMAC is stored."""

    __tablename__ = "otp_challenges"
    __table_args__ = (
        Index("ix_otp_challenges_email_purpose", "email", "purpose"),
        one_of("purpose", OtpPurpose),
    )

    email: Mapped[str] = mapped_column(String(254))
    purpose: Mapped[OtpPurpose] = mapped_column(enum_column(OtpPurpose))
    code_hash: Mapped[bytes] = mapped_column(LargeBinary)
    attempts: Mapped[int] = mapped_column(default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at: Mapped[datetime] = _ts()
    used_at: Mapped[datetime | None] = _ts(nullable=True)
    """Set when the code is accepted, burnt by too many attempts, or replaced by a new one."""
    grant_hash: Mapped[bytes | None] = mapped_column(LargeBinary, unique=True)
    """Hash of the single-use token proving a verified email (purpose verify-email)."""
    grant_expires_at: Mapped[datetime | None] = _ts(nullable=True)
    network_tag: Mapped[bytes | None] = mapped_column(LargeBinary)
    """HMAC of the requesting client's network: a new request replaces only the live codes
    requested from the same network (review finding L2). Null on codes from before it was
    recorded."""


class OtpGuard(Base):
    """Failed code verifications of one address in one UTC day (review finding M9).

    Past the daily budget each failure delays the next check of any code for the address. The
    address is keyed by HMAC, as the rate limits are. For authenticator codes from browsers an
    address does not know, ``day`` is the last one they count (``guard.strangers``).
    """

    __tablename__ = "otp_guards"

    subject: Mapped[bytes] = mapped_column(LargeBinary, primary_key=True)
    day: Mapped[date] = mapped_column(Date)
    failures: Mapped[int] = mapped_column(default=0)
    """Failed verifications on ``day``."""
    next_at: Mapped[datetime | None] = _ts(nullable=True)
    """No code for the address is checked before this time."""


class RecoveryCode(Base):
    """A one-time code that stands in for the second step (``auth.second_step``). Only its hash
    is stored; using it deletes the row."""

    __tablename__ = "recovery_codes"

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    code_hash: Mapped[bytes] = mapped_column(LargeBinary, primary_key=True)


class SecondStepChallenge(IdMixin, Base):
    """Unused since 29 December 2026: an emailed code opens the session (``auth.second_step``). The
    release before still writes it while an upgrade runs, so a later migration drops it."""

    __tablename__ = "second_step_challenges"

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    token_hash: Mapped[bytes] = mapped_column(LargeBinary, unique=True)
    """Hash of the token the page that passed the emailed code holds."""
    remember: Mapped[bool]
    attempts: Mapped[int] = mapped_column(default=0)
    expires_at: Mapped[datetime] = _ts()


class KnownBrowser(IdMixin, Base):
    """A browser the account signed in on and asked to be remembered: signing in on any other is
    told by email (``auth.browsers``)."""

    __tablename__ = "known_browsers"
    __table_args__ = (UniqueConstraint("user_id", "token_hash"),)

    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    token_hash: Mapped[bytes] = mapped_column(LargeBinary)
    """Hash of the random value in the browser's ``__Host-ygg_browser`` cookie."""
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_seen_at: Mapped[datetime] = _ts()


class SpentProof(Base):
    """A sign-up proof of work already used (``auth.signup``): each solves one code request.

    Kept until its challenge expires, after which the challenge is refused anyway.
    """

    __tablename__ = "spent_proofs"

    digest: Mapped[bytes] = mapped_column(LargeBinary, primary_key=True)
    """SHA-256 of the challenge's salt."""
    expires_at: Mapped[datetime] = _ts()


class RateLimitCounter(Base):
    """Requests per subject (an email or client network, keyed by HMAC) in one fixed window."""

    __tablename__ = "rate_limit_counters"

    bucket: Mapped[bytes] = mapped_column(LargeBinary, primary_key=True)
    window_start: Mapped[datetime] = mapped_column(DateTime(timezone=True), primary_key=True)
    count: Mapped[int]


class Session(IdMixin, Base):
    """A signed-in device: a rotating refresh token and the access tokens issued from it."""

    __tablename__ = "sessions"
    __table_args__ = (one_of("method", SignInMethod),)

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    method: Mapped[SignInMethod] = mapped_column(enum_column(SignInMethod))
    passkey_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("passkeys.id", ondelete="SET NULL"), index=True
    )
    """Unused (``Passkey``), and dropped with it."""
    refresh_hash: Mapped[bytes] = mapped_column(LargeBinary, unique=True)
    previous_refresh_hash: Mapped[bytes | None] = mapped_column(LargeBinary, index=True)
    rotated_at: Mapped[datetime | None] = _ts(nullable=True)
    expires_at: Mapped[datetime] = _ts()
    """Idle deadline, pushed back by every refresh, never past ``session_max_ttl_seconds``
    after ``created_at``."""
    user_agent: Mapped[str | None] = mapped_column(String(512))
    ip_prefix: Mapped[str | None] = mapped_column(String(64))
    """The client network (IPv4 /24, IPv6 /48), never the full address."""
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_seen_at: Mapped[datetime] = _ts()
    revoked_at: Mapped[datetime | None] = _ts(nullable=True)
    revoked_by_operator: Mapped[bool] = mapped_column(server_default=false(), default=False)
    """An operator ended it (a superadmin or `ygg-admin`): the next refresh says so, and the
    sign-in page tells the person why."""
    device_slot_id: Mapped[uuid.UUID | None] = mapped_column(default=None)
    """The account's device slot (`key_slots.id`) this session's browser holds, as the browser
    reported it: "Your devices" lists the browser once. Not a foreign key: a slot removed since
    is simply not listed."""
    remembered: Mapped[bool] = mapped_column(server_default=true(), default=True)
    """Whether the person asked to be remembered on this browser; if not, the session ends with
    the browser, and soon in any case (``session_forgotten_ttl_seconds``)."""
    browser_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("known_browsers.id", ondelete="SET NULL")
    )
    """The remembered browser it runs in."""
    second_step_at: Mapped[datetime | None] = _ts(nullable=True)
    """When this session last passed the second step: at sign-in, or to confirm a change."""
    step_confirmed_at: Mapped[datetime | None] = _ts(nullable=True)
    """When a code of its own last confirmed the second step in this session; never the code that
    signed in (``assurance.require_fresh``)."""


class ActivityHour(Base):
    """An account that used the service in an hour (UTC): a session opened or refreshed then.

    Superadmins read it to choose a quiet time for maintenance (`GET /v1/admin/activity`); it
    says nothing about what the account did. Kept for `ACTIVITY_RETENTION`
    (`auth.housekeeping`)."""

    __tablename__ = "activity_hours"

    hour: Mapped[datetime] = mapped_column(DateTime(timezone=True), primary_key=True)
    """The start of the hour, truncated in UTC."""
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )


class AccessToken(Base):
    __tablename__ = "access_tokens"

    token_hash: Mapped[bytes] = mapped_column(LargeBinary, primary_key=True)
    session_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("sessions.id", ondelete="CASCADE"), index=True
    )
    expires_at: Mapped[datetime] = _ts()


class Passkey(IdMixin, Base):
    """A WebAuthn credential, from when accounts could sign in with one: empty and unused since
    24 December 2026 (migration 0091). The release before reads and writes the table while an
    upgrade runs (``deploy/upgrade.sh``), so a later migration drops it, with
    ``webauthn_challenges``, ``sessions.passkey_id``, ``SignInMethod`` and the ``passkey-prf`` slot
    kind."""

    __tablename__ = "passkeys"

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    credential_id: Mapped[bytes] = mapped_column(LargeBinary, unique=True)
    public_key: Mapped[bytes] = mapped_column(LargeBinary)
    """COSE public key."""
    sign_count: Mapped[int]
    transports: Mapped[list[str]] = mapped_column(ARRAY(String(32)))
    aaguid: Mapped[str] = mapped_column(String(36))
    backed_up: Mapped[bool]
    prf: Mapped[bool]
    """The browser reported PRF support at registration (the key-unlock extension)."""
    name: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_used_at: Mapped[datetime | None] = _ts(nullable=True)
    session_id: Mapped[uuid.UUID | None]


class WebAuthnChallenge(IdMixin, Base):
    """Unused, and dropped with ``Passkey``."""

    __tablename__ = "webauthn_challenges"
    __table_args__ = (one_of("kind", CeremonyKind),)

    kind: Mapped[CeremonyKind] = mapped_column(enum_column(CeremonyKind))
    challenge: Mapped[bytes] = mapped_column(LargeBinary)
    user_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    expires_at: Mapped[datetime] = _ts()
