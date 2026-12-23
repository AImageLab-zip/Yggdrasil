"""User administration for superadmins (spec §8, §13): search, suspension, sign-in history,
identity reset, and who else is a superadmin.

Everything returned is the plaintext account data of spec §4 (email, profile, accepted
research-use terms, status, sign-in times, sessions' user agent and coarse network, passkeys' PRF
support, key generation): never a key
bundle, a slot or a public key.

**Suspension** sets `users.status`: every route refuses the account at once and sign-in is
refused. It also ends the account's sessions, so reinstating needs a fresh sign-in.

**Identity reset** (``auth.keys.reset_identity``) is for a person who lost every way to unlock
their keys, once a superadmin has verified them out of band. Their keys, bundle and slots are
cleared, their active memberships wait for a key again and their sessions end (and, on request,
their passkeys go). The person sets up a new identity, and a project admin re-shares each
project key after comparing safety codes with them (spec §8 option D; architecture §15,
deviation 2).

**Superadmins** make another account a superadmin, or stop it being one (never their own, so
an installation keeps at least one). A demo account is never made one. From then on the person
signs in with a passkey to reach the console (an email-code session may only register one), as
`ygg-admin create-superadmin` makes them; both changes are audited in the instance chain.

**The second sign-in step** (``auth.second_step``) of a person who lost their authenticator app,
passkeys and recovery codes is taken away, with the superadmin's own step-up; they set it up again
at their next sign-in if they are an admin. Audited, and emailed to them.

**Revocation** cuts off a lost device without suspending its owner: ending every
session of the account, or removing one passkey (with the sessions it opened). Both are
audited in the instance chain and refused for the superadmin's own account.

**Project creation** (owner, 19 Dec 2026): people outside only request a project, but a
superadmin may let an account create its own (`POST /v1/projects`), up to a limit (3 unless
changed). Never a demo account, and never a superadmin's (who creates without the right or a
limit). Granting, revoking and each change of the limit apply at once and are audited in the
instance chain (`user.projects-grant`, `user.projects-revoke`, `user.project-limit`).

**Deletion** removes an account that was never used, such as one invited by mistake (owner's
review, 5 Nov 2026): it never signed in, never had identity keys (`key_generation` 0, so it
never signed a log record nor received a key), is not a superadmin, and has no membership but
revoked invitations (`removed`), which go with it. Anything else is refused (409): an account
that was used is suspended instead, and a pending invitation is revoked by a project admin
first. Sessions, passkeys, challenges and terms acceptances cascade; a row that still refers to
the account without a cascade makes the delete fail (409 `account-referenced`). Audit events
keep the account's ID (they have no foreign key), so the chains stay valid; the deletion is
recorded in the instance chain (`user.delete`).
"""

import uuid
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query
from pydantic import Field
from sqlalchemy import delete, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth import second_step, second_step_notices
from ygg_api.auth.keys import reset_identity
from ygg_api.auth.models import (
    AccountTier,
    Passkey,
    SignInMethod,
    TermsAcceptance,
    User,
    UserStatus,
)
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.passkeys import PasskeyAssertion, names_of
from ygg_api.auth.second_step import Code, StepUp, step_up
from ygg_api.auth.sessions import (
    AppSettings,
    Superadmin,
    revoke_passkey_sessions,
    revoke_user_sessions,
)
from ygg_api.auth.users import AccountProfile, profile_of
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.instance import alerts
from ygg_api.projects.models import Membership, MembershipState, Project, ProjectStatus
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings

router = APIRouter(prefix="/admin/users", tags=["admin"])

MAX_SESSIONS = 200
"""Sign-in history rows returned; ended sessions are kept 30 days (`auth.housekeeping`)."""


class AdminUser(ApiModel):
    """An account as the console lists it."""

    id: uuid.UUID
    email: str
    status: UserStatus
    is_superadmin: bool
    tier: AccountTier
    """``demo``: signed up on its own (spec §9)."""
    created_at: datetime
    last_sign_in_at: datetime | None
    has_keys: bool
    """The identity keys and key bundle are set."""
    key_generation: int
    """Identities the account has had; it grows when keys are set after a reset."""
    keys_updated_at: datetime | None
    passkey_count: int
    project_count: int
    """Projects the account is a member of or invited to (removed memberships excluded)."""
    may_create_projects: bool = False
    """A superadmin let the account create its own projects (superadmins need not be)."""
    project_limit: int = 3
    """How many projects it may have created on its own."""
    projects_created: int = 0
    """Projects it created on its own that still exist."""
    second_step: bool = False
    """Its second sign-in step is on."""
    second_step_unproven: datetime | None = None
    """When it was turned on, while nothing but the mailbox stands behind it: a superadmin who made
    sure of the person confirms it (`POST …/second-step/confirm`). An admin whose time is over has
    none of an admin's powers until then."""
    second_step_due: datetime | None = None
    """An admin without it has to turn it on by then."""
    profile: AccountProfile | None = None
    """Who the person said they are; null until given."""
    terms_version: str | None = None
    """The latest research-use terms version the account accepted."""
    terms_accepted_at: datetime | None = None


class AdminMembership(ApiModel):
    project_id: uuid.UUID
    slug: str
    title: str
    project_status: ProjectStatus
    open: bool
    """Server-encrypted (spec §8): after an identity reset the person is back in as they sign in;
    an end-to-end encrypted project waits for one of its admins."""
    role: str
    state: MembershipState


class AdminPasskey(ApiModel):
    id: uuid.UUID
    name: str | None
    prf: bool
    """The passkey can unlock keys (WebAuthn PRF)."""
    backed_up: bool
    created_at: datetime
    last_used_at: datetime | None


class AdminSession(ApiModel):
    """A sign-in: open, ended or revoked."""

    id: uuid.UUID
    method: SignInMethod
    user_agent: str | None
    ip_prefix: str | None
    """Coarse network of the last refresh: IPv4 /24 or IPv6 /48."""
    created_at: datetime
    """The sign-in time."""
    last_seen_at: datetime
    expires_at: datetime
    revoked_at: datetime | None
    active: bool
    """Still usable: neither revoked nor idle past its deadline."""


class AdminTermsAcceptance(ApiModel):
    version: str
    accepted_at: datetime


class AdminUserDetail(AdminUser):
    terms_acceptances: list[AdminTermsAcceptance]
    """Every research-use terms version the account accepted, newest first."""
    memberships: list[AdminMembership]
    passkeys: list[AdminPasskey]
    sessions: list[AdminSession]
    """Sign-in history, newest first: open sessions and those ended in the last 30 days."""


def _columns() -> list[Any]:
    """`User` with its passkey and project counts, as `_user_out` reads them."""
    return [
        User,
        select(func.count())
        .select_from(Passkey)
        .where(Passkey.user_id == User.id)
        .correlate(User)
        .scalar_subquery(),
        select(func.count())
        .select_from(Membership)
        .where(Membership.user_id == User.id, Membership.state != MembershipState.REMOVED)
        .correlate(User)
        .scalar_subquery(),
        select(func.count())
        .select_from(Project)
        .where(Project.creator_id == User.id, Project.self_created.is_(True))
        .correlate(User)
        .scalar_subquery(),
    ]


def _user_out(user: User, passkeys: int, projects: int, created: int = 0) -> dict[str, Any]:
    return {
        "id": user.id,
        "email": user.email,
        "status": user.status,
        "is_superadmin": user.is_superadmin,
        "tier": user.tier,
        "created_at": user.created_at,
        "last_sign_in_at": user.last_sign_in_at,
        "has_keys": user.x25519_public is not None,
        "key_generation": user.key_generation,
        "keys_updated_at": user.keys_updated_at,
        "passkey_count": passkeys,
        "project_count": projects,
        "may_create_projects": user.may_create_projects,
        "project_limit": user.project_limit,
        "projects_created": created,
        "second_step": user.second_step_at is not None,
        "second_step_unproven": None if user.second_step_proven else user.second_step_at,
        "second_step_due": user.second_step_due if user.second_step_at is None else None,
        "profile": profile_of(user),
        "terms_version": user.terms_version,
        "terms_accepted_at": user.terms_accepted_at,
    }


@router.get("")
async def list_users(
    _: Superadmin,
    db: Session,
    email: Annotated[
        str | None,
        Query(
            max_length=254,
            description="Only accounts whose email, given name or family name contains this text "
            "(the console's one search field).",
        ),
    ] = None,
    status: Annotated[UserStatus | None, Query(description="Only accounts in this status.")] = None,
    tier: Annotated[AccountTier | None, Query(description="Only accounts of this tier.")] = None,
    after: Annotated[uuid.UUID | None, Query(description="Return accounts after this ID.")] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> list[AdminUser]:
    """Accounts by ID, optionally searched by email or name (case-insensitive substring)."""
    query = select(*_columns()).order_by(User.id).limit(limit)
    if email:
        text = email.strip().lower()
        query = query.where(
            or_(
                User.email.contains(text, autoescape=True),
                func.lower(User.given_name).contains(text, autoescape=True),
                func.lower(User.family_name).contains(text, autoescape=True),
            )
        )
    if status is not None:
        query = query.where(User.status == status)
    if tier is not None:
        query = query.where(User.tier == tier)
    if after is not None:
        query = query.where(User.id > after)
    return [AdminUser(**_user_out(*row)) for row in await db.execute(query)]


async def _detail(db: AsyncSession, user_id: uuid.UUID) -> AdminUserDetail:
    row = (await db.execute(select(*_columns()).where(User.id == user_id))).one_or_none()
    if row is None:
        raise ProblemError(404, "not-found", "No such user.")
    user, passkey_count, project_count, created = row
    memberships = await db.execute(
        select(Membership, Project)
        .join(Project, Project.id == Membership.project_id)
        .where(Membership.user_id == user_id, Membership.state != MembershipState.REMOVED)
        .order_by(Project.slug)
    )
    passkeys = await db.scalars(
        select(Passkey).where(Passkey.user_id == user_id).order_by(Passkey.created_at)
    )
    sessions = await db.scalars(
        select(SessionRow)
        .where(SessionRow.user_id == user_id)
        .order_by(SessionRow.created_at.desc(), SessionRow.id.desc())
        .limit(MAX_SESSIONS)
    )
    acceptances = await db.scalars(
        select(TermsAcceptance)
        .where(TermsAcceptance.user_id == user_id)
        .order_by(TermsAcceptance.accepted_at.desc())
    )
    now = datetime.now(UTC)
    return AdminUserDetail(
        **_user_out(user, passkey_count, project_count, created),
        terms_acceptances=[
            AdminTermsAcceptance(version=a.version, accepted_at=a.accepted_at) for a in acceptances
        ],
        memberships=[
            AdminMembership(
                project_id=project.id,
                slug=project.slug,
                title=project.title,
                project_status=project.status,
                open=project.open,
                role=membership.role,
                state=membership.state,
            )
            for membership, project in memberships
        ],
        passkeys=[
            AdminPasskey(
                id=p.id,
                name=p.name,
                prf=p.prf,
                backed_up=p.backed_up,
                created_at=p.created_at,
                last_used_at=p.last_used_at,
            )
            for p in passkeys
        ],
        sessions=[
            AdminSession(
                id=s.id,
                method=s.method,
                user_agent=s.user_agent,
                ip_prefix=s.ip_prefix,
                created_at=s.created_at,
                last_seen_at=s.last_seen_at,
                expires_at=s.expires_at,
                revoked_at=s.revoked_at,
                active=s.revoked_at is None and s.expires_at > now,
            )
            for s in sessions
        ],
    )


@router.get("/{user_id}")
async def get_user(user_id: uuid.UUID, _: Superadmin, db: Session) -> AdminUserDetail:
    """An account with its memberships, passkeys and sign-in history."""
    return await _detail(db, user_id)


async def _locked(db: AsyncSession, user_id: uuid.UUID) -> User:
    user = await db.scalar(select(User).where(User.id == user_id).with_for_update())
    if user is None:
        raise ProblemError(404, "not-found", "No such user.")
    return user


class UserStatusChange(ApiModel):
    status: Literal["active", "suspended"]
    """`suspended` refuses the account everywhere and ends its sessions; `active` reinstates
    it (the person signs in again)."""


@router.post("/{user_id}/status")
async def change_user_status(
    user_id: uuid.UUID, body: UserStatusChange, auth: Superadmin, db: Session
) -> AdminUserDetail:
    """Suspend or reinstate an account. Setting the current status changes nothing."""
    to = UserStatus(body.status)
    if user_id == auth.user.id:
        raise ProblemError(409, "own-account", "Superadmins cannot change their own status.")
    user = await _locked(db, user_id)
    if user.status is not to:
        user.status = to
        if to is UserStatus.SUSPENDED:
            await revoke_user_sessions(db, user.id, by_operator=True)
        await audit.append(
            db,
            audit.AuditAction.USER_SUSPEND
            if to is UserStatus.SUSPENDED
            else audit.AuditAction.USER_REINSTATE,
            actor_id=auth.user.id,
            object_id=user.id,
            instance=True,
        )
        await db.commit()
    return await _detail(db, user_id)


async def _confirmed(
    db: AsyncSession, settings: Settings, user: User, body: SuperadminChange | SecondStepReset
) -> None:
    """The caller's step-up before an act an unattended session must not do: their passkey, or a
    code from their authenticator app (a recovery code is for getting in, not for this)."""
    given = StepUp(assertion=body.assertion, code=body.code)
    await step_up(db, settings, user, given, recovery=False)


class SuperadminChange(ApiModel):
    superadmin: bool
    """`true` makes the account a superadmin; `false` stops it being one."""
    confirm_email: str | None = None
    """Granting: the account's email, typed by the superadmin (422 `email-mismatch`)."""
    assertion: PasskeyAssertion | None = None
    """Granting: a fresh assertion by the caller's own passkey, over a challenge from
    `POST /v1/me/passkeys/confirm/options` (403 `confirmation-required` without this or `code`)."""
    code: Code | None = None
    """Granting: instead, a code from the caller's authenticator app."""


@router.post("/{user_id}/superadmin")
async def change_superadmin(
    user_id: uuid.UUID,
    body: SuperadminChange,
    auth: Superadmin,
    db: Session,
    settings: AppSettings,
) -> AdminUserDetail:
    """Make an account a superadmin, or stop it being one. Never the caller's own account (the
    installation keeps at least one superadmin) and never a demo account. Setting the current
    role changes nothing. Granting the role needs the account's email typed and a fresh
    confirmation by the caller, a passkey or an authenticator code (a step-up: an unattended
    session cannot mint an operator)."""
    if user_id == auth.user.id:
        raise ProblemError(409, "own-account", "Superadmins cannot change their own role.")
    user = await _locked(db, user_id)
    if body.superadmin and user.tier is AccountTier.DEMO:
        raise ProblemError(409, "demo-account", "A demo account cannot be a superadmin.")
    if body.superadmin and user.status is not UserStatus.ACTIVE:
        raise ProblemError(409, "suspended", "Reinstate the account first.")
    if body.superadmin and not user.is_superadmin:
        typed = (body.confirm_email or "").strip().casefold()
        if typed != user.email.casefold():
            raise ProblemError(422, "email-mismatch", "Type the account's email to confirm.")
        await _confirmed(db, settings, auth.user, body)
        user = await _locked(db, user_id)  # the confirmation committed: lock the row again
    if user.is_superadmin is not body.superadmin:
        user.is_superadmin = body.superadmin
        await audit.append(
            db,
            audit.AuditAction.USER_SUPERADMIN_GRANT
            if body.superadmin
            else audit.AuditAction.USER_SUPERADMIN_REVOKE,
            actor_id=auth.user.id,
            object_id=user.id,
            instance=True,
        )
        if body.superadmin:
            await alerts.alert(db, "superadmin", user.id, auth.user.id)
        await db.commit()
    return await _detail(db, user_id)


class ProjectCreationChange(ApiModel):
    allowed: bool
    """`true` lets the account create its own projects; `false` stops it (the projects it
    created stay)."""
    limit: Annotated[int, Field(ge=1, le=1000)] | None = None
    """How many projects it may have created on its own; unchanged when absent."""


@router.post("/{user_id}/project-creation")
async def change_project_creation(
    user_id: uuid.UUID, body: ProjectCreationChange, auth: Superadmin, db: Session
) -> AdminUserDetail:
    """Let an account create its own projects up to a limit, change that limit, or stop it.
    Never a demo account (409 `demo-account`) and never a superadmin (409 `superadmin-account`:
    superadmins create projects without a limit). Setting the current values changes nothing;
    each change is audited in the instance chain."""
    user = await _locked(db, user_id)
    if user.tier is AccountTier.DEMO:
        raise ProblemError(409, "demo-account", "A demo account cannot create projects.")
    if user.is_superadmin:
        raise ProblemError(
            409, "superadmin-account", "Superadmins create projects without a limit."
        )
    changed = False
    granting = body.allowed and not user.may_create_projects
    if body.limit is not None and body.limit != user.project_limit:
        note = f"{user.project_limit} -> {body.limit}"
        user.project_limit = body.limit
        # A grant's own event names the limit it grants.
        if not granting:
            await audit.append(
                db,
                audit.AuditAction.USER_PROJECT_LIMIT,
                actor_id=auth.user.id,
                object_id=user.id,
                instance=True,
                note=note,
            )
        changed = True
    if body.allowed is not user.may_create_projects:
        user.may_create_projects = body.allowed
        await audit.append(
            db,
            audit.AuditAction.USER_PROJECTS_GRANT
            if body.allowed
            else audit.AuditAction.USER_PROJECTS_REVOKE,
            actor_id=auth.user.id,
            object_id=user.id,
            instance=True,
            note=f"limit {user.project_limit}" if body.allowed else None,
        )
        changed = True
    if changed:
        await db.commit()
    return await _detail(db, user_id)


def _not_own(auth_user_id: uuid.UUID, user_id: uuid.UUID) -> None:
    if user_id == auth_user_id:
        raise ProblemError(
            409, "own-account", "Use your own Security and Passkeys pages for your account."
        )


@router.post("/{user_id}/sessions/revoke")
async def revoke_user_sign_ins(
    user_id: uuid.UUID, auth: Superadmin, db: Session
) -> AdminUserDetail:
    """End every session of the account without suspending it (a lost or shared device): the
    person signs in again, with a passkey or an email code. Audited in the instance chain."""
    _not_own(auth.user.id, user_id)
    user = await _locked(db, user_id)
    await revoke_user_sessions(db, user.id, by_operator=True)
    await audit.append(
        db,
        audit.AuditAction.USER_SESSIONS_REVOKE,
        actor_id=auth.user.id,
        object_id=user.id,
        instance=True,
    )
    await db.commit()
    return await _detail(db, user_id)


async def remove_passkeys(
    db: AsyncSession, user: User, actor_id: uuid.UUID | None, passkey_id: uuid.UUID | None = None
) -> int:
    """Delete the account's passkeys (only ``passkey_id`` when given) and end the sessions each
    opened, auditing each removal in the instance chain. Returns how many were removed.

    Key-bundle slots stay: a slot is the client's to change (a signed change, specs/ygg1
    §11.5), and without the passkey nobody can sign in to fetch it."""
    query = select(Passkey).where(Passkey.user_id == user.id).order_by(Passkey.id)
    if passkey_id is not None:
        query = query.where(Passkey.id == passkey_id)
    removed = list(await db.scalars(query))
    if removed:
        names = names_of(removed)
        await second_step_notices.notify(db, user, "passkey-removed", names=names)
    for found in removed:
        await revoke_passkey_sessions(db, user.id, found.id, by_operator=True)
        await db.execute(delete(Passkey).where(Passkey.id == found.id))
        await audit.append(
            db,
            audit.AuditAction.USER_PASSKEY_REMOVE,
            actor_id=actor_id,
            object_id=user.id,
            instance=True,
        )
    left = await db.scalar(select(Passkey.id).where(Passkey.user_id == user.id).limit(1))
    if removed and left is None and user.second_step_at is not None and user.totp_secret is None:
        # Their second sign-in step was these passkeys. Taking it away needs the superadmin's own
        # step-up, which this act does not ask; a command on the server is one.
        if actor_id is not None:
            raise ProblemError(
                409,
                "last-second-step",
                "Their passkeys are their second sign-in step: reset that first.",
            )
        await second_step.reset(db, user, actor_id=None)
    return len(removed)


@router.delete("/{user_id}/passkeys/{passkey_id}")
async def remove_user_passkey(
    user_id: uuid.UUID, passkey_id: uuid.UUID, auth: Superadmin, db: Session
) -> AdminUserDetail:
    """Remove one of the account's passkeys (a lost device) and end the sessions it opened. The
    account stays active; its other passkeys and email codes still sign it in."""
    _not_own(auth.user.id, user_id)
    user = await _locked(db, user_id)
    if not await remove_passkeys(db, user, auth.user.id, passkey_id):
        raise ProblemError(404, "not-found", "No such passkey.")
    await db.commit()
    return await _detail(db, user_id)


class IdentityReset(ApiModel):
    remove_passkeys: bool = False
    """Also remove every passkey of the account (a lost device would otherwise still sign
    in). The person then signs in with an email code and registers a new passkey."""


@router.post("/{user_id}/reset-identity")
async def reset_user_identity(
    user_id: uuid.UUID, auth: Superadmin, db: Session, body: IdentityReset | None = None
) -> AdminUserDetail:
    """Clear the account's identity keys after verifying the person out of band.

    Their active memberships become `awaiting_key`: in a server-encrypted project until they sign
    in and set up a new identity, in an end-to-end encrypted one until one of its admins
    re-shares the key to it. Every session of the account ends; their passkeys still sign
    them in unless `removePasskeys` removes them too.
    """
    user = await _locked(db, user_id)
    await reset_identity(db, user, actor_id=auth.user.id)
    if body is not None and body.remove_passkeys:
        await remove_passkeys(db, user, auth.user.id)
    await db.commit()
    return await _detail(db, user_id)


class SecondStepReset(ApiModel):
    assertion: PasskeyAssertion | None = None
    """A fresh assertion by the caller's own passkey, over a challenge from
    `POST /v1/me/passkeys/confirm/options` (403 `confirmation-required` without this or `code`)."""
    code: Code | None = None
    """Instead, a code from the caller's authenticator app."""


@router.post("/{user_id}/second-step/reset")
async def reset_user_second_step(
    user_id: uuid.UUID,
    body: SecondStepReset,
    auth: Superadmin,
    db: Session,
    settings: AppSettings,
) -> AdminUserDetail:
    """Take a person's second sign-in step away, once the superadmin made sure of them: they lost
    their authenticator app, passkeys and recovery codes. They then sign in with an emailed code,
    and an admin sets it up again before anything else. Needs the caller's own step-up; audited and
    emailed to the person. Never the caller's own (409 `own-account`): that is `ygg-admin
    reset-second-step` on the server."""
    if user_id == auth.user.id:
        raise ProblemError(
            409, "own-account", "Change your own under Account, or reset it from the server."
        )
    await _locked(db, user_id)
    await _confirmed(db, settings, auth.user, body)
    await second_step.reset(db, await _locked(db, user_id), actor_id=auth.user.id)
    await db.commit()
    return await _detail(db, user_id)


class SecondStepConfirmation(SecondStepReset):
    since: datetime
    """Their `secondStepUnproven` as the Console showed it: one turned on after the superadmin made
    sure of the person is not confirmed by the same press (409 `second-step-changed`)."""


@router.post("/{user_id}/second-step/confirm")
async def confirm_user_second_step(
    user_id: uuid.UUID,
    body: SecondStepConfirmation,
    auth: Superadmin,
    db: Session,
    settings: AppSettings,
) -> AdminUserDetail:
    """Say that a person's second sign-in step, turned on with nothing but their mailbox behind it,
    is theirs, once the superadmin made sure of them (409 `nothing-to-confirm` for a proven one or
    none). Needs the caller's own step-up; audited and emailed to the person. Never the caller's
    own (409 `own-account`): they open their keys, or another superadmin or `ygg-admin
    confirm-second-step` does it."""
    if user_id == auth.user.id:
        raise ProblemError(409, "own-account", "Another superadmin has to confirm yours.")
    await _confirmed(db, settings, auth.user, body)
    user = await _locked(db, user_id)
    if user.second_step_at is not None and not user.second_step_proven:
        if user.second_step_at != body.since:
            raise ProblemError(
                409, "second-step-changed", "They set it up again meanwhile: make sure it was them."
            )
        await second_step.vouch_for(db, user, actor_id=auth.user.id)
    else:
        raise ProblemError(409, "nothing-to-confirm", "This person does not wait for that.")
    await db.commit()
    return await _detail(db, user_id)


@router.delete("/{user_id}", status_code=204)
async def delete_user(user_id: uuid.UUID, auth: Superadmin, db: Session) -> None:
    """Delete an account that was never used (an invitation sent to a wrong address): it never
    signed in, never had identity keys, is not a superadmin and is in no project but through
    revoked invitations, which are deleted with it. Refused otherwise: 409 `own-account`,
    `superadmin`, `account-used` (suspend it instead), `account-member` (a project admin revokes
    the invitation first) or `account-referenced`. Audit events keep its ID."""
    if user_id == auth.user.id:
        raise ProblemError(409, "own-account", "Superadmins cannot delete their own account.")
    user = await _locked(db, user_id)
    if user.is_superadmin:
        raise ProblemError(409, "superadmin", "Stop the account being a superadmin first.")
    if (
        user.last_sign_in_at is not None
        or user.key_generation > 0
        or user.x25519_public is not None
    ):
        raise ProblemError(
            409,
            "account-used",
            "The account has signed in or set up keys: suspend it instead.",
        )
    member = await db.scalar(
        select(func.count())
        .select_from(Membership)
        .where(Membership.user_id == user.id, Membership.state != MembershipState.REMOVED)
    )
    if member:
        raise ProblemError(
            409,
            "account-member",
            "The account is a member of a project or invited to one: a project admin revokes "
            "the invitation first.",
        )
    try:
        async with db.begin_nested():
            await db.execute(delete(Membership).where(Membership.user_id == user.id))
            await db.execute(delete(User).where(User.id == user.id))
    except IntegrityError as exc:
        raise ProblemError(
            409, "account-referenced", "Other records still refer to the account."
        ) from exc
    await audit.append(
        db, audit.AuditAction.USER_DELETE, actor_id=auth.user.id, object_id=user_id, instance=True
    )
    await db.commit()
