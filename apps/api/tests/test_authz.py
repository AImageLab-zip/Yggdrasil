"""Authorization: the permission matrix of spec §2, status gates, site scope and lifecycle."""

import itertools
import uuid
from pathlib import Path

import pytest
from conftest import NewProject, create_user
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ygg_api import audit
from ygg_api.auth.models import Session as SessionRow
from ygg_api.auth.models import User
from ygg_api.auth.sessions import Auth
from ygg_api.errors import ProblemError
from ygg_api.projects.authz import (
    DATA_WRITES,
    EXPORTS,
    READS,
    STATUS_ALLOWS,
    Flag,
    Permission,
    Role,
    permissions_of,
    require,
)
from ygg_api.projects.models import Membership, MembershipState, Project, ProjectStatus, Site
from ygg_api.projects.status import TRANSITIONS, set_status

P = Permission
SPEC = Path(__file__).resolve().parents[3] / "docs/spec/yggdrasil-4-platform-specification.md"

# Spec §2 rows → the permissions they define. The first row is instance administration.
ROW_PERMISSIONS: dict[str, tuple[Permission, ...]] = {
    "Approve project requests, create or archive projects": (),
    "See usage metadata (storage, counts, activity, members)": (P.USAGE_READ,),
    "Decrypt and view images and annotations": (P.DATA_READ,),
    "Edit the project manifest": (P.MANIFEST_EDIT,),
    "Invite, remove and change roles of members": (P.MEMBERS_MANAGE,),
    "Upload patient data": (P.DATA_UPLOAD,),
    "Create and edit annotations": (P.ANNOTATIONS_WRITE,),
    "Record a consensus of several readers": (P.ANNOTATIONS_CONSENSUS,),
    "Import a dataset's annotations (ground truth)": (P.ANNOTATIONS_IMPORT,),
    "Authorize processors and run jobs": (P.PROCESSORS_MANAGE, P.JOBS_RUN),
    "Export datasets": (P.DATA_EXPORT,),
    "Read the audit chain, and other readers' drafts and annotation sessions": (P.AUDIT_READ,),
}
# Cell text → (the flag it needs or None, the row permissions it grants: None for all).
CELLS: dict[str, tuple[Flag | None, frozenset[Permission] | None] | None] = {
    "Yes": (None, None),
    "Own project": (None, None),
    "No": None,
    "Per-member flag": (Flag.CAN_UPLOAD, None),
    "Run only, if allowed": (Flag.CAN_RUN_PROCESSORS, frozenset({P.JOBS_RUN})),
}
COLUMNS = {"Project admin": Role.ADMIN, "Annotator": Role.ANNOTATOR, "Viewer": Role.VIEWER}


def spec_table() -> dict[str, dict[str, str]]:
    """Spec §2's permission table: row label → column → cell."""
    lines = SPEC.read_text(encoding="utf-8").splitlines()
    start = lines.index(
        "| Permission | Superadmin | Project admin | Annotator | Viewer | Processor |"
    )
    header = [cell.strip() for cell in lines[start].strip("|").split("|")]
    rows: dict[str, dict[str, str]] = {}
    for line in itertools.takewhile(lambda x: x.startswith("|"), lines[start + 2 :]):
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        rows[cells[0]] = dict(zip(header[1:], cells[1:], strict=True))
    return rows


def expected(table: dict[str, dict[str, str]], column: str, flags: set[Flag]) -> set[Permission]:
    granted = {P.PROJECT_READ}  # Every member sees their project; §2 does not list it.
    for row, cells in table.items():
        cell = CELLS[cells[column]]
        if cell is None:
            continue
        flag, only = cell
        if flag is None or flag in flags:
            granted |= set(only if only is not None else ROW_PERMISSIONS[row])
    return granted


def test_spec_table_is_the_one_encoded_here() -> None:
    table = spec_table()
    assert set(table) == set(ROW_PERMISSIONS)
    for cells in table.values():
        for column in COLUMNS:
            assert cells[column] in CELLS, cells[column]
    # Only superadmins administer the instance; members never do.
    assert {table[next(iter(ROW_PERMISSIONS))][c] for c in COLUMNS} == {"No"}
    covered = {p for perms in ROW_PERMISSIONS.values() for p in perms}
    assert covered | {P.PROJECT_READ} == set(Permission)


@pytest.mark.parametrize("column", sorted(COLUMNS))
def test_permission_matrix_matches_spec(column: str) -> None:
    table = spec_table()
    for size in range(len(Flag) + 1):
        for flags in itertools.combinations(Flag, size):
            got = permissions_of(COLUMNS[column], set(flags))
            assert got == expected(table, column, set(flags)), (column, flags)


def test_unknown_roles_have_no_permissions() -> None:
    assert permissions_of("auditor", set(Flag)) == frozenset()


def test_status_gates() -> None:
    everything = frozenset(Permission)
    assert STATUS_ALLOWS[ProjectStatus.ACTIVE] == everything
    assert STATUS_ALLOWS[ProjectStatus.SUSPENDED] == frozenset()
    # Exports leave archived projects too, but never shell, keyed or suspended ones (§18).
    assert STATUS_ALLOWS[ProjectStatus.ARCHIVED] == READS | EXPORTS
    assert STATUS_ALLOWS[ProjectStatus.READ_ONLY] == everything - DATA_WRITES
    for status in (ProjectStatus.SHELL, ProjectStatus.KEYED):
        assert STATUS_ALLOWS[status] == everything - DATA_WRITES - EXPORTS, status
    assert {P.PROJECT_READ, P.DATA_READ} <= READS
    assert {P.DATA_EXPORT} == EXPORTS
    assert not READS & DATA_WRITES and not EXPORTS & (READS | DATA_WRITES)


# --- require() against the database -----------------------------------------------------------


async def add_member(
    sessionmaker: async_sessionmaker[AsyncSession],
    project_id: uuid.UUID,
    role: str,
    *,
    state: MembershipState = MembershipState.ACTIVE,
    site_id: uuid.UUID | None = None,
    **flags: bool,
) -> User:
    user = await create_user(sessionmaker, f"m-{uuid.uuid4().hex[:8]}@example.org")
    async with sessionmaker() as db:
        db.add(
            Membership(
                project_id=project_id,
                user_id=user.id,
                role=role,
                state=state,
                site_id=site_id,
                **flags,
            )
        )
        await db.commit()
    return user


async def check(
    sessionmaker: async_sessionmaker[AsyncSession],
    user: User,
    permission: Permission,
    project_id: uuid.UUID,
    site_id: uuid.UUID | None = None,
) -> str:
    """``ok`` or the problem slug ``require`` raises."""
    async with sessionmaker() as db:
        try:
            await require(db, Auth(user, SessionRow()), permission, project_id, site_id)
        except ProblemError as error:
            return error.slug
    return "ok"


async def set_status_directly(
    sessionmaker: async_sessionmaker[AsyncSession], project_id: uuid.UUID, status: ProjectStatus
) -> None:
    async with sessionmaker() as db:
        project = await db.get_one(Project, project_id)
        project.status = status
        project.resume_status = ProjectStatus.ACTIVE if status is ProjectStatus.SUSPENDED else None
        await db.commit()


async def test_require_combines_role_flags_and_status(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    setup = await new_project()
    pid = setup.id
    annotator = await add_member(sessionmaker, pid, "annotator", can_upload=True)
    viewer = await add_member(sessionmaker, pid, "viewer")
    async with sessionmaker() as db:
        admin = await db.get_one(User, setup.admin_id)

    # Shell: no data writes for anyone, admin writes for admins, no exports.
    assert await check(sessionmaker, annotator, P.DATA_UPLOAD, pid) == "project-status"
    assert await check(sessionmaker, admin, P.DATA_EXPORT, pid) == "project-status"
    assert await check(sessionmaker, annotator, P.MANIFEST_EDIT, pid) == "forbidden"
    await set_status_directly(sessionmaker, pid, ProjectStatus.ACTIVE)
    assert await check(sessionmaker, annotator, P.DATA_UPLOAD, pid) == "ok"
    assert await check(sessionmaker, annotator, P.ANNOTATIONS_CONSENSUS, pid) == "forbidden"
    # Exporting is for admins only (spec §2): no viewer flag grants it any more.
    assert await check(sessionmaker, viewer, P.DATA_EXPORT, pid) == "forbidden"
    assert await check(sessionmaker, admin, P.DATA_EXPORT, pid) == "ok"
    assert await check(sessionmaker, viewer, P.ANNOTATIONS_WRITE, pid) == "forbidden"

    await set_status_directly(sessionmaker, pid, ProjectStatus.READ_ONLY)
    assert await check(sessionmaker, annotator, P.ANNOTATIONS_WRITE, pid) == "project-status"
    assert await check(sessionmaker, annotator, P.DATA_READ, pid) == "ok"
    assert await check(sessionmaker, admin, P.MEMBERS_MANAGE, pid) == "ok"
    assert await check(sessionmaker, admin, P.DATA_EXPORT, pid) == "ok"

    await set_status_directly(sessionmaker, pid, ProjectStatus.ARCHIVED)
    assert await check(sessionmaker, admin, P.MEMBERS_MANAGE, pid) == "project-status"
    assert await check(sessionmaker, admin, P.DATA_EXPORT, pid) == "ok"
    assert await check(sessionmaker, viewer, P.DATA_EXPORT, pid) == "forbidden"

    await set_status_directly(sessionmaker, pid, ProjectStatus.SUSPENDED)
    for permission in Permission:
        assert await check(sessionmaker, admin, permission, pid) == "project-status"


async def test_require_refuses_non_members_and_inactive_members(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    setup = await new_project()
    superadmin = await create_user(sessionmaker, "root@example.org", is_superadmin=True)
    for permission in Permission:
        assert await check(sessionmaker, superadmin, permission, setup.id) == "not-found"
    for state in (MembershipState.INVITED, MembershipState.AWAITING_KEY, MembershipState.REMOVED):
        member = await add_member(sessionmaker, setup.id, "admin", state=state)
        assert await check(sessionmaker, member, P.PROJECT_READ, setup.id) == "not-found"
    member = await add_member(sessionmaker, setup.id, "viewer")
    assert await check(sessionmaker, member, P.PROJECT_READ, uuid.uuid7()) == "not-found"
    # A superadmin made a member by an admin is an ordinary member.
    async with sessionmaker() as db:
        db.add(
            Membership(
                project_id=setup.id,
                user_id=superadmin.id,
                role="viewer",
                state=MembershipState.ACTIVE,
            )
        )
        await db.commit()
    assert await check(sessionmaker, superadmin, P.DATA_READ, setup.id) == "ok"
    assert await check(sessionmaker, superadmin, P.MANIFEST_EDIT, setup.id) == "forbidden"


async def test_site_scope(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    setup = await new_project()
    async with sessionmaker() as db:
        here, there = Site(project_id=setup.id, name="A"), Site(project_id=setup.id, name="B")
        db.add_all([here, there])
        await db.commit()
    scoped = await add_member(sessionmaker, setup.id, "annotator", site_id=here.id)
    assert await check(sessionmaker, scoped, P.DATA_READ, setup.id, here.id) == "ok"
    assert await check(sessionmaker, scoped, P.DATA_READ, setup.id, there.id) == "site-scope"
    assert await check(sessionmaker, scoped, P.DATA_READ, setup.id) == "ok"
    admin = await add_member(sessionmaker, setup.id, "admin", site_id=here.id)
    assert await check(sessionmaker, admin, P.DATA_READ, setup.id, there.id) == "ok"

    # A scope must be a site of the same project.
    other = await new_project()
    with pytest.raises(Exception, match="fk_memberships_site"):
        await add_member(sessionmaker, other.id, "viewer", site_id=here.id)


# --- Lifecycle --------------------------------------------------------------------------------


async def test_state_transitions(
    new_project: NewProject, sessionmaker: async_sessionmaker[AsyncSession]
) -> None:
    setup = await new_project(site=False)
    S = ProjectStatus

    async def move(to: ProjectStatus, *, instance: bool = False) -> str:
        async with sessionmaker() as db:
            project = await db.get_one(Project, setup.id, with_for_update=True)
            try:
                await set_status(db, project, to, actor_id=setup.admin_id, instance=instance)
            except ProblemError as error:
                return error.slug
            await db.commit()
            return "ok"

    assert await move(S.ACTIVE) == "status-transition"  # Not before it is keyed.
    assert await move(S.KEYED) == "ok"
    assert await move(S.READ_ONLY) == "status-transition"
    assert await move(S.ACTIVE) == "ok"
    assert await move(S.READ_ONLY, instance=True) == "ok"
    assert await move(S.SUSPENDED, instance=True) == "ok"
    # Suspension resumes only to the status it interrupted.
    assert await move(S.ACTIVE) == "status-transition"
    assert await move(S.READ_ONLY, instance=True) == "ok"
    assert await move(S.ARCHIVED) == "ok"
    assert await move(S.ACTIVE) == "status-transition"
    assert await move(S.READ_ONLY) == "ok"
    async with sessionmaker() as db:
        project = await db.get_one(Project, setup.id)
        assert (project.status, project.resume_status) == (S.READ_ONLY, None)
        project_chain = await audit.list_chain(db, setup.id, 0, 100)
        instance_chain = await audit.list_chain(db, None, 0, 100)
    assert [e.action for e in project_chain][2:] == [
        "project.keyed",
        "project.active",
        "project.read-only",
        "project.suspended",
        "project.read-only",
        "project.archived",
        "project.read-only",
    ]
    assert [e.action for e in instance_chain] == [
        "project.create",
        "project.read-only",
        "project.suspended",
        "project.read-only",
    ]


def test_transition_table_shape() -> None:
    S = ProjectStatus
    assert set(TRANSITIONS) == set(S)
    for status, targets in TRANSITIONS.items():
        assert status not in targets
        if status is not S.SUSPENDED:
            assert S.SUSPENDED in targets
    # Only restoring an archive of a never-active project returns to shell or keyed (spec §13,
    # owner decisions of 21 Nov 2026: `restore_status`), and only keyed leads to active from
    # before activation.
    assert {s for s, targets in TRANSITIONS.items() if S.SHELL in targets} == {S.ARCHIVED}
    assert {s for s, targets in TRANSITIONS.items() if S.KEYED in targets} == {
        S.SHELL,
        S.ARCHIVED,
    }
    assert {s for s, targets in TRANSITIONS.items() if S.ACTIVE in targets} == {
        S.KEYED,
        S.READ_ONLY,
    }
