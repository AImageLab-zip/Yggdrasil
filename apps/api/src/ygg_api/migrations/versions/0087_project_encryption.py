"""A project's encryption, chosen when it is created

Owner decision of 23 December 2026: a superadmin chooses who holds a new project's key, and its
admins no longer do. A project with a key keeps what its log says (`open`). One not set up yet
becomes server-encrypted, which its admin's app then sets up by itself; `ygg-admin set-encryption`
makes it end-to-end encrypted instead, before that.

Revision ID: 0087
Revises: 0086
Create Date: 2026-12-23 15:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0087"
down_revision: str | None = "0086"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "projects",
        sa.Column(
            "encryption",
            sa.Enum("server", "e2e", name="encryption", native_enum=False),
            server_default="server",
            nullable=False,
        ),
    )
    op.execute("UPDATE projects SET encryption = 'e2e' WHERE epoch > 0 AND NOT open")
    # Every way to create a project says which: no default to forget it by.
    op.alter_column("projects", "encryption", server_default=None)
    op.create_check_constraint(
        op.f("ck_projects_encryption"), "projects", "encryption IN ('server', 'e2e')"
    )
    op.create_check_constraint(
        op.f("ck_projects_open_is_server_encrypted"),
        "projects",
        "epoch = 0 OR open = (encryption = 'server')",
    )


def downgrade() -> None:
    op.drop_constraint(op.f("ck_projects_open_is_server_encrypted"), "projects", type_="check")
    op.drop_constraint(op.f("ck_projects_encryption"), "projects", type_="check")
    op.drop_column("projects", "encryption")
