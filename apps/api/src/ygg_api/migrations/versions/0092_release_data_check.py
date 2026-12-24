"""What a release is for, and the statement that its data identifies nobody

`exports.purpose`: `sharing` or `internal`. `exports.data_check`: the version of the statement made
on sharing one (`projects.sharing`). Both null for the exports
from before it was asked, and for those the release before still creates while an upgrade runs.

Revision ID: 0092
Revises: 0091
Create Date: 2026-12-24 18:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0092"
down_revision: str | None = "0091"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("exports", sa.Column("purpose", sa.String(length=8), nullable=True))
    op.add_column("exports", sa.Column("data_check", sa.SmallInteger(), nullable=True))
    op.create_check_constraint(
        op.f("ck_exports_purpose"), "exports", "purpose IN ('sharing', 'internal')"
    )


def downgrade() -> None:
    op.drop_constraint(op.f("ck_exports_purpose"), "exports", type_="check")
    op.drop_column("exports", "data_check")
    op.drop_column("exports", "purpose")
