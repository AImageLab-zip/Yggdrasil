"""Accounts that create their own projects, and a project's brief

Owner decision of 19 December 2026: people outside only request a project, but a superadmin may
give an account the right to create its own (`users.may_create_projects`), up to a limit
(`users.project_limit`, 3 unless changed; superadmins have none). A demo account never holds it.
`projects.self_created` marks the projects that count against that limit.

`projects.brief`: plaintext history of what was asked for (a request's own project fields,
copied at approval), which the project's admins read to start the setup.

Revision ID: 0083
Revises: 0082
Create Date: 2026-12-19 22:30:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0083"
down_revision: str | None = "0082"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "users",
        sa.Column("may_create_projects", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.add_column(
        "users", sa.Column("project_limit", sa.Integer(), server_default="3", nullable=False)
    )
    op.create_check_constraint(op.f("ck_users_project_limit"), "users", "project_limit >= 0")
    op.create_check_constraint(
        op.f("ck_users_demo_creates_none"),
        "users",
        "NOT (may_create_projects AND tier = 'demo')",
    )
    op.add_column(
        "projects",
        sa.Column("self_created", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.add_column("projects", sa.Column("brief", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("projects", "brief")
    op.drop_column("projects", "self_created")
    op.drop_constraint(op.f("ck_users_demo_creates_none"), "users", type_="check")
    op.drop_constraint(op.f("ck_users_project_limit"), "users", type_="check")
    op.drop_column("users", "project_limit")
    op.drop_column("users", "may_create_projects")
