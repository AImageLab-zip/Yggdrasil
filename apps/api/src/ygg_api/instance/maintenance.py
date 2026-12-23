"""Maintenance windows: announced downtime for a deploy (architecture §42).

The continuous-deployment workflow schedules a window when `main` changes (`ygg-admin
maintenance schedule`, 30 minutes ahead by default), the web app shows every user a banner from
`GET /v1/instance/maintenance`, a superadmin may start it now, move it or cancel it from the
console, and the deploy script marks it begun and finished (`ygg-admin maintenance begin|finish`).

States: `scheduled` → `in-progress` (begin); `scheduled` or `in-progress` → `done` or `failed`
(finish; failing a scheduled one covers a rehearsal that failed before going live); `scheduled`
→ `cancelled`; `in-progress`, or `scheduled` once its start has passed, → `done` (a superadmin's
"End now"); `scheduled` → `missed` when no deploy began it by its expected end plus
`MISSED_GRACE` (the periodic `instance.expire_maintenance`, also before scheduling; the public
status already ignores such a window); a deploy that begins a `missed` window late still may,
while no other window is open.

At most one window is open (scheduled or in progress): scheduling another is
refused (409 `maintenance-open`) unless the command line replaces the open one, which it may
only while that one is still scheduled. Only a scheduled window moves; a start in the past
becomes now ("start now"), except on the console's `POST`, which refuses it (422
`start-in-past`): a typo in a form must not open a window for everyone at once.

The rules live here once: the console's routes and the command line both call these functions,
which never commit. The reason is for operators (the commit a deploy updates to): users see the
time, the expected duration and the operator's public note.
"""

import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Response
from pydantic import AwareDatetime, Field, StringConstraints
from sqlalchemy import ColumnElement, and_, func, literal, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import __version__, audit, jobs
from ygg_api.auth.models import User
from ygg_api.auth.sessions import CurrentAuth, Superadmin
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.instance.models import MaintenanceState, MaintenanceWindow
from ygg_api.schema import ApiModel

M = MaintenanceState
OPEN = frozenset({M.SCHEDULED, M.IN_PROGRESS})
"""States of the open window, of which there is at most one."""
MAX_DURATION_MINUTES = 240
DEFAULT_LEAD_MINUTES = 30
"""How far ahead the command line schedules a window by default."""
DEFAULT_DURATION_MINUTES = 10
MAX_REASON = 500
MAX_NOTE = 280
MISSED_GRACE = timedelta(minutes=30)
"""How long after its expected end a scheduled window that no deploy began becomes `missed`."""
LISTED = 20
"""Windows the console lists, newest first."""

Duration = Annotated[int, Field(ge=1, le=MAX_DURATION_MINUTES)]
Reason = Annotated[str, StringConstraints(strip_whitespace=True, max_length=MAX_REASON)]
Note = Annotated[str, StringConstraints(strip_whitespace=True, max_length=MAX_NOTE)]
PAST_GRACE = timedelta(minutes=1)
"""How far in the past the console's start may be (the browser's clock against the server's)."""


# --- Rules ------------------------------------------------------------------------------------


def _now() -> datetime:
    return datetime.now(UTC)


def _not_before_now(moment: datetime) -> datetime:
    if moment.tzinfo is None:
        raise ProblemError(422, "invalid-time", "A start time needs a time zone offset.")
    return max(moment, _now())


def _check_duration(minutes: int) -> int:
    if not 1 <= minutes <= MAX_DURATION_MINUTES:
        raise ProblemError(
            422,
            "invalid-duration",
            f"A maintenance window lasts 1 to {MAX_DURATION_MINUTES} minutes.",
        )
    return minutes


def _check_note(note: str) -> str:
    note = " ".join(note.split())
    if len(note) > MAX_NOTE:
        raise ProblemError(422, "invalid-note", f"A note has at most {MAX_NOTE} characters.")
    return note


def _check_reason(reason: str) -> str:
    reason = reason.strip()
    if len(reason) > MAX_REASON:
        raise ProblemError(422, "invalid-reason", f"A reason has at most {MAX_REASON} characters.")
    return reason


def _overdue() -> ColumnElement[bool]:
    """A scheduled window past its expected end plus the grace: missed."""
    ends = MaintenanceWindow.starts_at + func.make_interval(
        0, 0, 0, 0, 0, MaintenanceWindow.duration_minutes
    )
    return and_(
        MaintenanceWindow.state == M.SCHEDULED,
        ends + literal(MISSED_GRACE) < func.now(),
    )


async def expire_missed(db: AsyncSession) -> int:
    """Mark scheduled windows that no deploy began by their expected end (plus the grace)
    `missed`, audited without an actor. Returns how many."""
    missed = list(
        await db.scalars(
            update(MaintenanceWindow)
            .where(_overdue())
            .values(state=M.MISSED, ended_at=func.now())
            .returning(MaintenanceWindow.id)
        )
    )
    for window_id in missed:
        await audit.append(
            db,
            audit.AuditAction.MAINTENANCE_MISSED,
            actor_id=None,
            object_id=window_id,
            instance=True,
        )
    return len(missed)


async def open_window(db: AsyncSession) -> MaintenanceWindow | None:
    """The scheduled or in-progress window, if any (never one already overdue: missed)."""
    found: MaintenanceWindow | None = await db.scalar(
        select(MaintenanceWindow)
        .where(MaintenanceWindow.state.in_(OPEN), ~_overdue())
        .order_by(MaintenanceWindow.id.desc())
        .limit(1)
    )
    return found


async def _locked(db: AsyncSession, window_id: uuid.UUID) -> MaintenanceWindow:
    window = await db.scalar(
        select(MaintenanceWindow).where(MaintenanceWindow.id == window_id).with_for_update()
    )
    if window is None:
        raise ProblemError(404, "not-found", "No such maintenance window.")
    return window


def _refuse(window: MaintenanceWindow, verb: str) -> ProblemError:
    return ProblemError(
        409, "status-transition", f"A {window.state.value} maintenance window cannot be {verb}."
    )


async def get(db: AsyncSession, window_id: uuid.UUID) -> MaintenanceWindow:
    window = await db.get(MaintenanceWindow, window_id)
    if window is None:
        raise ProblemError(404, "not-found", "No such maintenance window.")
    return window


async def schedule(
    db: AsyncSession,
    *,
    starts_at: datetime,
    duration_minutes: int,
    reason: str = "",
    note: str = "",
    actor_id: uuid.UUID | None,
    replace: bool = False,
) -> MaintenanceWindow:
    """Schedule a window (a start in the past starts now). With ``replace`` (the command line
    only), an open window that is still scheduled is cancelled first; one in progress never is.
    """
    # Serializes schedulers, so two cannot both find no open window and add one each.
    await db.execute(text("SELECT pg_advisory_xact_lock(hashtextextended('ygg.maintenance', 0))"))
    await expire_missed(db)
    current = await open_window(db)
    if current is not None:
        if not replace or current.state is not M.SCHEDULED:
            raise ProblemError(
                409,
                "maintenance-open",
                f"Maintenance window {current.id} is {current.state.value}; reschedule or "
                "cancel it first.",
            )
        await cancel(db, current.id, actor_id=actor_id)
    window = MaintenanceWindow(
        id=uuid.uuid7(),
        starts_at=_not_before_now(starts_at),
        duration_minutes=_check_duration(duration_minutes),
        state=M.SCHEDULED,
        reason=_check_reason(reason),
        note=_check_note(note),
        created_by=actor_id,
    )
    db.add(window)
    await db.flush()
    await audit.append(
        db,
        audit.AuditAction.MAINTENANCE_SCHEDULED,
        actor_id=actor_id,
        object_id=window.id,
        instance=True,
    )
    return window


async def reschedule(
    db: AsyncSession,
    window_id: uuid.UUID,
    *,
    starts_at: datetime | None = None,
    duration_minutes: int | None = None,
    note: str | None = None,
    actor_id: uuid.UUID | None,
) -> MaintenanceWindow:
    """Move a scheduled window, change its duration or its public note; a start in the past
    starts it now."""
    window = await _locked(db, window_id)
    if window.state is not M.SCHEDULED:
        raise _refuse(window, "rescheduled")
    if starts_at is not None:
        window.starts_at = _not_before_now(starts_at)
    if duration_minutes is not None:
        window.duration_minutes = _check_duration(duration_minutes)
    if note is not None:
        window.note = _check_note(note)
    await audit.append(
        db,
        audit.AuditAction.MAINTENANCE_RESCHEDULED,
        actor_id=actor_id,
        object_id=window.id,
        instance=True,
    )
    await db.flush()
    return window


async def cancel(
    db: AsyncSession, window_id: uuid.UUID, *, actor_id: uuid.UUID | None
) -> MaintenanceWindow:
    """Cancel a scheduled window."""
    window = await _locked(db, window_id)
    if window.state is not M.SCHEDULED:
        raise _refuse(window, "cancelled")
    window.state = M.CANCELLED
    window.ended_at = _now()
    await audit.append(
        db,
        audit.AuditAction.MAINTENANCE_CANCELLED,
        actor_id=actor_id,
        object_id=window.id,
        instance=True,
    )
    await db.flush()
    return window


async def end(
    db: AsyncSession, window_id: uuid.UUID, *, actor_id: uuid.UUID | None
) -> MaintenanceWindow:
    """End now: a window in progress, or a scheduled one whose start has passed (opened by hand
    for work that is done), becomes `done`."""
    window = await _locked(db, window_id)
    started = window.state is M.IN_PROGRESS or (
        window.state is M.SCHEDULED and window.starts_at <= _now()
    )
    if not started:
        raise _refuse(window, "ended")
    window.state = M.DONE
    window.ended_at = _now()
    await audit.append(
        db,
        audit.AuditAction.MAINTENANCE_ENDED,
        actor_id=actor_id,
        object_id=window.id,
        instance=True,
    )
    await db.flush()
    return window


async def begin(db: AsyncSession, window_id: uuid.UUID) -> MaintenanceWindow:
    """Mark a scheduled window in progress (the deploy took the instance down). Not audited:
    the deploy script, not a person, reports it, and the window's row keeps the time. A deploy
    that runs late may begin a `missed` window while no other window is open."""
    window = await _locked(db, window_id)
    if window.state is M.MISSED:
        other = await open_window(db)
        if other is not None:
            raise _refuse(window, "begun")
    elif window.state is not M.SCHEDULED:
        raise _refuse(window, "begun")
    window.state = M.IN_PROGRESS
    window.began_at = _now()
    await db.flush()
    return window


async def finish(
    db: AsyncSession, window_id: uuid.UUID, *, failed: bool = False
) -> MaintenanceWindow:
    """End an open window, done or failed (as `begin`, not audited)."""
    window = await _locked(db, window_id)
    if window.state not in OPEN:
        raise _refuse(window, "finished")
    window.state = M.FAILED if failed else M.DONE
    window.ended_at = _now()
    await db.flush()
    return window


# --- Bodies -----------------------------------------------------------------------------------


class MaintenanceRecord(ApiModel):
    """A maintenance window as operators see it (the command line prints this)."""

    id: uuid.UUID
    starts_at: datetime
    duration_minutes: int
    state: MaintenanceState
    reason: str
    """For operators only; never shown to users."""
    note: str
    """Shown to users in the banner; empty for none."""
    began_at: datetime | None
    ended_at: datetime | None

    @classmethod
    def of(cls, window: MaintenanceWindow) -> MaintenanceRecord:
        return cls(
            id=window.id,
            starts_at=window.starts_at,
            duration_minutes=window.duration_minutes,
            state=window.state,
            reason=window.reason,
            note=window.note,
            began_at=window.began_at,
            ended_at=window.ended_at,
        )


class AdminMaintenanceWindow(MaintenanceRecord):
    created_at: datetime
    created_by: uuid.UUID | None
    """The superadmin who scheduled it; null when the command line (a deploy) did."""
    created_by_email: str | None


class MaintenanceWindows(ApiModel):
    open: AdminMaintenanceWindow | None
    """The scheduled or in-progress window, if any."""
    windows: list[AdminMaintenanceWindow]
    """The latest windows, newest first."""


class MaintenanceNotice(ApiModel):
    """The open window, as every user sees it."""

    id: uuid.UUID
    starts_at: datetime
    duration_minutes: int
    """The expected length, an estimate."""
    state: Literal["scheduled", "in-progress"]
    note: str
    """The operator's public note; empty for none."""


class MaintenanceStatus(ApiModel):
    window: MaintenanceNotice | None
    """The scheduled or in-progress maintenance window, if any."""
    version: str
    """The API's version: a web app loaded under another version offers to reload."""


class ScheduleMaintenance(ApiModel):
    starts_at: AwareDatetime
    """Not in the past (a minute of clock skew is allowed): Start now begins a window at once."""
    duration_minutes: Duration
    reason: Reason = ""
    """For operators (what the maintenance is for); never shown to users."""
    note: Note = ""
    """Shown to users in the banner."""


class RescheduleMaintenance(ApiModel):
    """Members present are changed."""

    starts_at: AwareDatetime | None = None
    """A time in the past starts the window now."""
    duration_minutes: Duration | None = None
    note: Note | None = None
    """The public note; an empty string removes it."""


class MaintenanceDismissal(ApiModel):
    window_id: uuid.UUID
    """The window whose banner the account dismisses."""


# --- Routes -----------------------------------------------------------------------------------

public_router = APIRouter(prefix="/instance", tags=["requests"])
router = APIRouter(prefix="/admin/maintenance", tags=["admin"])


@public_router.get("/maintenance")
async def maintenance_status(db: Session) -> MaintenanceStatus:
    """The scheduled or in-progress maintenance window, and the API's version (no sign-in).

    The web app polls it to show a banner before and during maintenance, and to offer a reload
    once the version changes."""
    window = await open_window(db)
    notice = (
        MaintenanceNotice(
            id=window.id,
            starts_at=window.starts_at,
            duration_minutes=window.duration_minutes,
            state="in-progress" if window.state is M.IN_PROGRESS else "scheduled",
            note=window.note,
        )
        if window is not None
        else None
    )
    return MaintenanceStatus(window=notice, version=__version__)


async def _admin_window(db: AsyncSession, window_id: uuid.UUID) -> AdminMaintenanceWindow:
    rows = await _admin_windows(db, MaintenanceWindow.id == window_id)
    return rows[0]


async def _admin_windows(
    db: AsyncSession, *where: ColumnElement[bool], limit: int | None = None
) -> list[AdminMaintenanceWindow]:
    query = (
        select(MaintenanceWindow, User.email)
        .outerjoin(User, User.id == MaintenanceWindow.created_by)
        .where(*where)
        .order_by(MaintenanceWindow.id.desc())
        .limit(limit)
    )
    return [
        AdminMaintenanceWindow(
            **MaintenanceRecord.of(window).model_dump(),
            created_at=window.created_at,
            created_by=window.created_by,
            created_by_email=email,
        )
        for window, email in await db.execute(query)
    ]


@router.get("")
async def list_maintenance(auth: Superadmin, db: Session) -> MaintenanceWindows:
    """The open maintenance window and the latest ones, with their reasons."""
    del auth
    current = await _admin_windows(db, MaintenanceWindow.state.in_(OPEN), limit=1)
    return MaintenanceWindows(
        open=current[0] if current else None,
        windows=await _admin_windows(db, limit=LISTED),
    )


@router.post("", status_code=201)
async def schedule_maintenance(
    body: ScheduleMaintenance, auth: Superadmin, db: Session
) -> AdminMaintenanceWindow:
    """Schedule a maintenance window; refused (409 `maintenance-open`) while one is open.
    Audited `maintenance.scheduled`. A start in the past is refused (422 `start-in-past`): the
    console starts a window at once only through Start now; past-means-now stays the command
    line's and `PATCH`'s (architecture §42)."""
    if body.starts_at < _now() - PAST_GRACE:
        raise ProblemError(
            422, "start-in-past", "The start is in the past; use Start now to begin at once."
        )
    window = await schedule(
        db,
        starts_at=body.starts_at,
        duration_minutes=body.duration_minutes,
        reason=body.reason,
        note=body.note,
        actor_id=auth.user.id,
    )
    await db.commit()
    return await _admin_window(db, window.id)


@router.patch("/{window_id}")
async def reschedule_maintenance(
    window_id: uuid.UUID, body: RescheduleMaintenance, auth: Superadmin, db: Session
) -> AdminMaintenanceWindow:
    """Move a scheduled window or change its duration; a start in the past starts it now.
    Audited `maintenance.rescheduled`."""
    await reschedule(
        db,
        window_id,
        starts_at=body.starts_at,
        duration_minutes=body.duration_minutes,
        note=body.note,
        actor_id=auth.user.id,
    )
    await db.commit()
    return await _admin_window(db, window_id)


@router.post("/{window_id}/cancel")
async def cancel_maintenance(
    window_id: uuid.UUID, auth: Superadmin, db: Session
) -> AdminMaintenanceWindow:
    """Cancel a scheduled window. Audited `maintenance.cancelled`."""
    await cancel(db, window_id, actor_id=auth.user.id)
    await db.commit()
    return await _admin_window(db, window_id)


@router.post("/{window_id}/end")
async def end_maintenance(
    window_id: uuid.UUID, auth: Superadmin, db: Session
) -> AdminMaintenanceWindow:
    """End now: a window in progress, or a scheduled one whose start has passed, is done (409
    `status-transition` otherwise). Audited `maintenance.end`."""
    await end(db, window_id, actor_id=auth.user.id)
    await db.commit()
    return await _admin_window(db, window_id)


me_router = APIRouter(prefix="/me", tags=["me"])


@me_router.put("/maintenance-dismissal", status_code=204, response_class=Response)
async def dismiss_maintenance(
    body: MaintenanceDismissal, auth: CurrentAuth, db: Session
) -> Response:
    """The account dismissed the banner of a maintenance window: it stays hidden on every device
    until shortly before the start (the web app's rule). An account setting: not audited."""
    await db.execute(
        update(User).where(User.id == auth.user.id).values(maintenance_dismissed=body.window_id)
    )
    await db.commit()
    return Response(status_code=204)


EXPIRE_TASK = "instance.expire_maintenance"
logger = logging.getLogger(__name__)


@jobs.app.periodic(cron="*/5 * * * *")
@jobs.app.task(name=EXPIRE_TASK, **jobs.alone(EXPIRE_TASK))
async def expire_maintenance(timestamp: int) -> int:
    """Every five minutes: scheduled windows no deploy began become `missed` (`expire_missed`)."""
    del timestamp
    async with jobs.session() as db:
        await db.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended('ygg.maintenance', 0))")
        )
        missed = await expire_missed(db)
        await db.commit()
    if missed:
        logger.info("Maintenance windows missed", extra={"windows": missed})
    return missed
