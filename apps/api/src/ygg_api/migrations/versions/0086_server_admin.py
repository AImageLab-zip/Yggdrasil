"""The server as an admin of a server-encrypted project's log (specs/ygg1 1.16)

Owner decision of 23 December 2026: in a server-encrypted (open) project the server signs as an
admin what a member would otherwise wait for. `signed_log.signer_id` is empty for every record it
signs, no longer only for an `escrow-admission`; `projects.server_admin_at` says since when.

Revision ID: 0086
Revises: 0085
Create Date: 2026-12-23 12:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0086"
down_revision: str | None = "0085"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.drop_constraint(op.f("ck_signed_log_signer_unless_server"), "signed_log", type_="check")
    op.create_check_constraint(
        op.f("ck_signed_log_signer_unless_server"),
        "signed_log",
        "type <> 'escrow-admission' OR signer_id IS NULL",
    )
    op.add_column("projects", sa.Column("server_admin_at", sa.DateTime(timezone=True)))
    op.create_check_constraint(
        op.f("ck_projects_server_admin_only_open"), "projects", "server_admin_at IS NULL OR open"
    )


def downgrade() -> None:
    # Fails while a log holds a record the server signed as an admin: that log cannot lose it.
    op.drop_constraint(op.f("ck_projects_server_admin_only_open"), "projects", type_="check")
    op.drop_column("projects", "server_admin_at")
    op.drop_constraint(op.f("ck_signed_log_signer_unless_server"), "signed_log", type_="check")
    op.create_check_constraint(
        op.f("ck_signed_log_signer_unless_server"),
        "signed_log",
        "(signer_id IS NULL) = (type = 'escrow-admission')",
    )
