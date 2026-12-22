"""Feedback: changes users suggest and problems they report, and the superadmins' inbox.

Any signed-in account sends a problem, an idea or a question from the app's Feedback entry (the
side rail's foot, and the Workspace's More menu; ``POST /v1/feedback``, a few a day per
account), and for a problem, optionally, what it expected instead. The app attaches where it
was sent from, visibly: the page's route pattern (never a concrete path, whose IDs name
patients or items, nor a query string), the app's version, locale, browser and viewport, the
project on a project page; the server adds the sender's name and email as the account has them
then, so the inbox still says who sent it once the account is gone. Older feedback may also
carry the page's path (without its query string) and title.

Superadmins read it in the console (``/v1/admin/feedback``), close or reopen it and keep the
GitHub issue they opened from it. The server holds no GitHub token: the console opens a
prefilled "new issue" page and the superadmin pastes the issue's address back.

Feedback is plaintext by design (spec §4): the dialog says not to include patient data.
"""

import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Query
from pydantic import Field, StringConstraints
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth import ratelimit
from ygg_api.auth.models import User
from ygg_api.auth.sessions import AppSettings, CurrentAuth, Superadmin
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.instance import alerts
from ygg_api.instance.models import Feedback, FeedbackKind, FeedbackStatus
from ygg_api.projects.authz import visitor_access
from ygg_api.projects.models import Membership, MembershipState, Project
from ygg_api.schema import ApiModel

router = APIRouter(prefix="/feedback", tags=["feedback"])
admin_router = APIRouter(prefix="/admin/feedback", tags=["admin"])

FEEDBACK_PER_DAY = 20
"""Feedback one account may send per UTC day; the next answers 429."""
DAY = 86_400

Short = Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
IssueUrl = Annotated[
    str, StringConstraints(strip_whitespace=True, max_length=500, pattern=r"^(https://\S+)?$")
]


def without_query(path: str) -> str:
    """A path without its query string or fragment: search text never reaches the inbox."""
    return path.split("?", 1)[0].split("#", 1)[0]


class Viewport(ApiModel):
    width: Annotated[int, Field(ge=0, le=100_000)]
    height: Annotated[int, Field(ge=0, le=100_000)]


class FeedbackProject(ApiModel):
    """The project of the page it was sent from."""

    slug: Short
    title: Short


class FeedbackSender(ApiModel):
    """The sender as their account was when they sent it (filled by the server)."""

    name: Short
    email: Short


class FeedbackContext(ApiModel):
    """Where the feedback was sent from, as the app attached it."""

    route: Short = ""
    """The route pattern, for example `/projects/$projectId/data`."""
    path: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)] = ""
    """The page's path (older apps sent it; the app now sends the route only, since a path's
    IDs name patients or items); the server drops any query string or fragment."""
    title: Short = ""
    """The page's title (older apps only)."""
    version: Short = ""
    commit: Short = ""
    locale: Short = ""
    browser: Short = ""
    """The browser's user agent."""
    viewport: Viewport | None = None
    project: FeedbackProject | None = None
    """On a project's pages: its slug and title. The server keeps it only for a project the
    sender belongs to or visits, with the project's own title."""
    user: FeedbackSender | None = None
    """Set by the server; whatever the app sends here is replaced."""


Expected = Annotated[str, StringConstraints(strip_whitespace=True, max_length=2000)]


class FeedbackIn(ApiModel):
    """An idea, a problem or a question. Not encrypted: never include patient data."""

    kind: FeedbackKind
    text: Text
    expected: Expected | None = None
    """For a problem: what the sender expected instead (optional; dropped for other kinds)."""
    context: FeedbackContext = Field(default_factory=FeedbackContext)


class FeedbackReceipt(ApiModel):
    id: uuid.UUID
    created_at: datetime


async def _sender_project(
    db: AsyncSession, user: User, named: FeedbackProject | None
) -> FeedbackProject | None:
    """The project the app named, by its slug, with the server's title; None unless the sender
    is a member of it (or visits it, a demo project), so the inbox never shows a project the
    sender was told nothing about (audit SEC2-13)."""
    if named is None:
        return None
    project = await db.scalar(select(Project).where(Project.slug == named.slug))
    if project is None:
        return None
    membership = await db.scalar(
        select(Membership.state).where(
            Membership.project_id == project.id, Membership.user_id == user.id
        )
    )
    belongs = membership is not None and membership is not MembershipState.REMOVED
    if not belongs and await visitor_access(db, user, project.id) is None:
        return None
    return FeedbackProject(slug=project.slug, title=project.title)


@router.post("", status_code=201)
async def submit_feedback(
    body: FeedbackIn, auth: CurrentAuth, db: Session, settings: AppSettings
) -> FeedbackReceipt:
    """Send an idea, a problem or a question to the instance's superadmins."""
    await ratelimit.hit(
        db, settings, "feedback", str(auth.user.id), FEEDBACK_PER_DAY, window_seconds=DAY
    )
    user = auth.user
    name = " ".join(part for part in (user.given_name, user.family_name) if part)
    context = body.context.model_copy(
        update={
            "path": without_query(body.context.path),
            "user": FeedbackSender(name=name, email=user.email),
            "project": await _sender_project(db, user, body.context.project),
        }
    )
    row = Feedback(
        id=uuid.uuid7(),
        user_id=user.id,
        kind=body.kind,
        text=body.text,
        expected=(body.expected or None) if body.kind == FeedbackKind.PROBLEM else None,
        context=context.model_dump(mode="json", by_alias=True, exclude_none=True),
    )
    db.add(row)
    await db.flush()
    await alerts.alert(db, "feedback", row.id)
    await db.commit()
    await db.refresh(row)
    return FeedbackReceipt(id=row.id, created_at=row.created_at)


# --- Inbox ------------------------------------------------------------------------------------


class FeedbackOut(ApiModel):
    id: uuid.UUID
    user_id: uuid.UUID | None
    """The sender's account; null once it is deleted."""
    kind: FeedbackKind
    text: str
    expected: str | None
    """For a problem: what the sender expected instead."""
    context: FeedbackContext
    status: FeedbackStatus
    github_issue_url: str | None
    created_at: datetime
    updated_at: datetime

    @classmethod
    def of(cls, row: Feedback) -> FeedbackOut:
        data: dict[str, Any] = {
            "id": row.id,
            "user_id": row.user_id,
            "kind": row.kind,
            "text": row.text,
            "expected": row.expected,
            "context": FeedbackContext.model_validate(row.context),
            "status": row.status,
            "github_issue_url": row.github_issue_url,
            "created_at": row.created_at,
            "updated_at": row.updated_at,
        }
        return cls.model_validate(data)


class FeedbackPage(ApiModel):
    """One page of the inbox, newest first."""

    items: list[FeedbackOut]
    total: int
    """Feedback matching the filter, on every page."""
    open: int
    """Open feedback, whatever the filter (the console's badge)."""


@admin_router.get("")
async def list_feedback(
    _: Superadmin,
    db: Session,
    status: Annotated[FeedbackStatus | None, Query(description="Only feedback in this status.")] = (
        None
    ),
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> FeedbackPage:
    """Feedback, newest first."""
    query = select(Feedback)
    counted = select(func.count()).select_from(Feedback)
    if status is not None:
        query = query.where(Feedback.status == status)
        counted = counted.where(Feedback.status == status)
    rows = await db.scalars(query.order_by(Feedback.id.desc()).offset(offset).limit(limit))
    total = await db.scalar(counted) or 0
    still_open = (
        await db.scalar(
            select(func.count()).select_from(Feedback).where(Feedback.status == FeedbackStatus.OPEN)
        )
        or 0
    )
    return FeedbackPage(items=[FeedbackOut.of(row) for row in rows], total=total, open=still_open)


class FeedbackUpdate(ApiModel):
    """Fields to change; absent ones stay."""

    status: FeedbackStatus | None = None
    github_issue_url: IssueUrl | None = None
    """The GitHub issue opened from it; an empty string clears it."""


async def _get(db: AsyncSession, feedback_id: uuid.UUID) -> Feedback:
    row = await db.scalar(select(Feedback).where(Feedback.id == feedback_id).with_for_update())
    if row is None:
        raise ProblemError(404, "not-found", "No such feedback.")
    return row


@admin_router.patch("/{feedback_id}")
async def update_feedback(
    feedback_id: uuid.UUID, body: FeedbackUpdate, auth: Superadmin, db: Session
) -> FeedbackOut:
    """Close or reopen feedback, or keep the GitHub issue opened from it. A close or a reopen
    is recorded in the instance chain."""
    row = await _get(db, feedback_id)
    if body.status is not None and body.status != row.status:
        row.status = body.status
        action = (
            audit.AuditAction.FEEDBACK_CLOSE
            if body.status != FeedbackStatus.OPEN
            else audit.AuditAction.FEEDBACK_REOPEN
        )
        await audit.append(db, action, actor_id=auth.user.id, object_id=row.id, instance=True)
    if "github_issue_url" in body.model_fields_set:
        row.github_issue_url = body.github_issue_url or None
    await db.commit()
    await db.refresh(row)
    return FeedbackOut.of(row)
