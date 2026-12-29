"""The account's profile and its acceptance of the research-use terms (spec §4, §9).

Every account gives a given name, a family name, an affiliation type and an institution, and
accepts the current version of the research-use terms, before the web app lets it in. A demo account
gives them on the sign-up page (``POST /v1/me/sign-up``), without the type, which it says only once
it is invited to a project (``users.asks_affiliation``). Both are
plaintext account data (spec §4): the operator needs to know who uses a research platform, and
the record of which terms each person accepted, and when, is kept for every version
(``terms_acceptances``). The account row keeps the latest acceptance, which `Me` reports.

A new version of the terms (`TERMS_VERSION`, with the text the web app shows) asks every account
to accept again at its next visit; a superadmin announces it beforehand with the terms notice
(``instance.legal``). The server does not refuse other routes to an account that has not
accepted: the web app's guard asks first, and the record says what was accepted.
"""

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter
from pydantic import Field
from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth import assurance
from ygg_api.auth.models import TermsAcceptance, User
from ygg_api.auth.sessions import AppSettings, CurrentAuth
from ygg_api.auth.updates import consent
from ygg_api.auth.users import (
    TERMS_VERSION,
    AccountProfile,
    Institution,
    Me,
    Name,
    asks_affiliation,
    profile_of,
    project_creation,
)
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.schema import ApiModel

router = APIRouter(prefix="/me", tags=["me"])


class TermsAccept(ApiModel):
    version: Annotated[str, Field(min_length=1, max_length=32)]
    """The version of the terms the person read: it must be the one in force."""


class TermsState(ApiModel):
    version: str
    accepted_at: datetime


@router.put("/profile")
async def set_profile(body: AccountProfile, auth: CurrentAuth, db: Session) -> AccountProfile:
    """Give or change the account's profile (an account setting: not audited). Refused (422
    `affiliation-required`) without the kind of affiliation, but for a demo account in no project
    (``users.asks_affiliation``)."""
    if body.affiliation is None and await asks_affiliation(db, auth.user):
        raise ProblemError(422, "affiliation-required", "Say what kind of affiliation you have.")
    await db.execute(
        update(User)
        .where(User.id == auth.user.id)
        .values(
            given_name=body.given_name,
            family_name=body.family_name,
            affiliation=body.affiliation,
            institution=body.institution,
        )
    )
    await db.commit()
    return body


async def _accept(db: AsyncSession, user_id: uuid.UUID) -> TermsAcceptance:
    """Record that the account accepts the terms in force; accepting again keeps the first time.
    The caller commits."""
    await db.execute(
        insert(TermsAcceptance)
        .values(user_id=user_id, version=TERMS_VERSION, accepted_at=datetime.now(UTC))
        .on_conflict_do_nothing(index_elements=[TermsAcceptance.user_id, TermsAcceptance.version])
    )
    accepted = await db.get_one(TermsAcceptance, (user_id, TERMS_VERSION))
    await db.execute(
        update(User)
        .where(User.id == user_id)
        .values(terms_version=TERMS_VERSION, terms_accepted_at=accepted.accepted_at)
    )
    return accepted


def _in_force(version: str) -> None:
    if version != TERMS_VERSION:
        raise ProblemError(
            409, "terms-outdated", "These are not the terms in force: reload to read them."
        )


@router.post("/terms")
async def accept_terms(body: TermsAccept, auth: CurrentAuth, db: Session) -> TermsState:
    """Accept the research-use terms in force. Refused (409 `terms-outdated`) for any other
    version: the page showed older terms and must load the new ones. Accepting again keeps the
    first acceptance's time."""
    _in_force(body.version)
    accepted = await _accept(db, auth.user.id)
    await db.commit()
    return TermsState(version=TERMS_VERSION, accepted_at=accepted.accepted_at)


class SignUpForm(ApiModel):
    """What the sign-up page asked before the emailed code (spec §9)."""

    given_name: Name
    family_name: Name
    institution: Institution
    terms_version: Annotated[str, Field(min_length=1, max_length=32)]
    """The version of the terms the person read and accepted: it must be the one in force."""
    updates: bool = False
    """They asked to be emailed about updates."""


@router.post("/sign-up")
async def finish_sign_up(
    body: SignUpForm, auth: CurrentAuth, db: Session, settings: AppSettings
) -> Me:
    """What the sign-up page asked, sent once the emailed code opened the session. It fills in what
    the account does not have and changes nothing else: an account that existed keeps its own
    profile, and leaving the box about updates unticked withdraws no consent."""
    _in_force(body.terms_version)
    user = await db.scalar(
        select(User)
        .where(User.id == auth.user.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if user is None:  # pragma: no cover - the session refers to it
        raise ProblemError(404, "not-found", "No such account.")
    if profile_of(user) is None:
        user.given_name = body.given_name
        user.family_name = body.family_name
        user.institution = body.institution
    if body.updates:
        consent(user, wanted=True)
    await db.flush()
    await _accept(db, user.id)
    await db.commit()
    await db.refresh(user)
    return Me.of(
        user,
        session_id=auth.session.id,
        session_started=auth.session.created_at,
        creation=await project_creation(db, user),
        second_step=await assurance.settle(db, settings, user, auth.session),
        asks_affiliation=await asks_affiliation(db, user),
    )
