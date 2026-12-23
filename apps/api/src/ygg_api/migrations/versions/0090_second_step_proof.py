"""What tells an admin's own second sign-in step from one somebody made with their mailbox

`passkeys.session_id`: the session that registered the passkey, so that turning the second step on
keeps it without asking for it again. `memberships.admin_confirmed_at`: when another admin of the
project said that this one, whose second step nothing but the mailbox stands behind, is who they say
(`auth.assurance`).

Revision ID: 0090
Revises: 0089
Create Date: 2026-12-23 22:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0090"
down_revision: str | None = "0089"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("passkeys", sa.Column("session_id", sa.Uuid()))
    op.add_column("memberships", sa.Column("admin_confirmed_at", sa.DateTime(timezone=True)))


def downgrade() -> None:
    op.drop_column("memberships", "admin_confirmed_at")
    op.drop_column("passkeys", "session_id")
