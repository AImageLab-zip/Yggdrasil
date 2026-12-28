"""What differs between the two kinds of project, in one place (spec §8).

A project is **server-encrypted** (`open`: this server holds its key) or **end-to-end encrypted**
(only its members' devices do). Code that would do one thing for one kind and another for the
other asks here, and reads neither the column nor the log's `escrow` record itself
(``tests/test_policy.py``), so that a feature cannot follow one kind's rules by halves.

What touches keys or the log asks ``policy_of`` with the **replayed log**: the column cannot give
an end-to-end encrypted project the other kind's treatment. ``is_open`` and ``require_server_held``
read the column, which mirrors the log, for lists, texts and what a project may publish.
"""

import uuid
from typing import ClassVar

from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api.auth.models import User
from ygg_api.errors import ProblemError
from ygg_api.projects import escrow, server
from ygg_api.projects.authz import Role
from ygg_api.projects.models import Encryption, Project
from ygg_api.settings import Settings
from yggdrasil_processor.crypto import LogState


def needs_confirmation(state: LogState, user: User) -> bool:
    """Whether the new keys of ``user``, a member who started over (or whom an operator reset),
    wait for a person in a project whose log the server is an admin of: a superadmin's press in the
    Console (``server.confirm``), or another admin's app. Only an admin's do, and only when nothing
    but the mailbox stands behind them (``users.keys_vouched``): an email code is then all it took
    to start over, so without this whoever took an admin's mailbox would be an admin of the project
    at once. An admin whose second sign-in step was on, and was passed by the session that started
    over, is let back in at once (``assurance.vouches``). So are annotators and viewers, and
    everyone at their first invitation, whatever the role."""
    member = state.members.get(str(user.id))
    return (
        state.server_is_admin()
        and member is not None
        and member.role == Role.ADMIN
        and user.x25519_public is not None
        and (member.x25519, member.ed25519) != (user.x25519_public, user.ed25519_public)
        and not user.keys_vouched
    )


class MemberHeld:
    """An end-to-end encrypted project: only its members' devices hold the key, so everything
    that gives someone the key, or binds new keys to them, waits for an admin's app."""

    active_admins: ClassVar[int] = 2
    """Admins who must hold the current epoch's key before the project accepts data: two, so the
    key survives one of them losing access."""
    removal_rotates: ClassVar[bool] = True
    """Whether a member's removal must come with the next epoch, so that they hold no current
    key."""
    admission_needs_wrap: ClassVar[bool] = True
    """Whether an admin's admission must carry the project key wrapped to the member."""

    def outlives_admins(self, state: LogState) -> bool:
        """Whether the project still has an admin who can let people in once every person who is
        one has lost their keys."""
        return False

    async def admit_waiting(
        self,
        db: AsyncSession,
        settings: Settings,
        project: Project,
        state: LogState,
        user_id: uuid.UUID,
    ) -> None:
        """Let in ``user_id``, who waits with keys, if the server may."""

    async def issue_wrap(
        self, db: AsyncSession, settings: Settings, project: Project, state: LogState, user: User
    ) -> bool:
        """Wrap the current key to a member the log binds, if the server holds it."""
        return False

    async def share_with_processors(
        self, db: AsyncSession, settings: Settings, project: Project, state: LogState
    ) -> None:
        """Give the key to the full-access processors that lack it, if the server holds it."""

    async def confirm(
        self, db: AsyncSession, settings: Settings, project: Project, state: LogState, user: User
    ) -> None:
        """Let back in an admin who started over, for a superadmin who knows it was them
        (``needs_confirmation``)."""
        raise ProblemError(
            409,
            "project-not-open",
            "Only its own admins let people back in to an end-to-end encrypted project.",
        )

    async def appoint(
        self,
        db: AsyncSession,
        settings: Settings,
        project: Project,
        state: LogState | None,
        user: User,
    ) -> bool:
        """Make ``user`` an admin for a superadmin; whether they could open the project already."""
        raise ProblemError(
            409,
            "project-not-open",
            "Only its own admins choose the admins of an end-to-end encrypted project.",
        )


class ServerHeld(MemberHeld):
    """A server-encrypted project: the server holds the key, so nobody waits for a person, but for
    an admin who started over (``needs_confirmation``)."""

    active_admins = 0  # The server keeps the key: the project is active as soon as it has one.
    removal_rotates = False
    admission_needs_wrap = False

    def outlives_admins(self, state: LogState) -> bool:
        return state.server_is_admin()

    async def admit_waiting(
        self,
        db: AsyncSession,
        settings: Settings,
        project: Project,
        state: LogState,
        user_id: uuid.UUID,
    ) -> None:
        await server.admit_waiting(db, settings, project, state, user_id)

    async def issue_wrap(
        self, db: AsyncSession, settings: Settings, project: Project, state: LogState, user: User
    ) -> bool:
        return await escrow.issue_wrap(db, settings, project, state, user)

    async def share_with_processors(
        self, db: AsyncSession, settings: Settings, project: Project, state: LogState
    ) -> None:
        await server.share_with_processors(db, settings, project, state)

    async def confirm(
        self, db: AsyncSession, settings: Settings, project: Project, state: LogState, user: User
    ) -> None:
        if not needs_confirmation(state, user):
            raise ProblemError(409, "nothing-to-confirm", "This person does not wait for that.")
        await server.admit_waiting(db, settings, project, state, user.id, confirmed=True)

    async def appoint(
        self,
        db: AsyncSession,
        settings: Settings,
        project: Project,
        state: LogState | None,
        user: User,
    ) -> bool:
        assert state is not None  # noqa: S101 (`policy_of` gives these rules to a log only)
        _, active = await server.appoint(db, settings, project, state, user)
        return active


_MEMBER_HELD = MemberHeld()
_SERVER_HELD = ServerHeld()


def policy_of(state: LogState | None) -> MemberHeld:
    """The rules of the project whose log this is: `ServerHeld` only when it has the `escrow`
    record."""
    return _MEMBER_HELD if state is None or state.escrow is None else _SERVER_HELD


def declares_loss(project: Project) -> bool:
    """Whether an app from before 28 December 2026 has its admins declare that the data is lost if
    they all lose access (the deprecated `POST …/declarations`)."""
    return project.encryption is Encryption.E2E


def check_choice(project: Project, state: LogState) -> None:
    """The log a project is keyed on must be of the kind chosen when it was created (409
    `encryption-mismatch`): an app from before that choice still offered its own."""
    if (state.escrow is not None) != (project.encryption is Encryption.SERVER):
        raise ProblemError(
            409,
            "encryption-mismatch",
            f"This project was created as {project.encryption.value}: reload the page and "
            "continue its setup.",
        )


def is_open(project: Project) -> bool:
    """Whether the project is server-encrypted, as its column mirrors the log: for what is shown."""
    return project.open


def require_server_held(project: Project, detail: str) -> None:
    """409 `project-not-open` for an end-to-end encrypted project."""
    if not is_open(project):
        raise ProblemError(409, "project-not-open", detail)
