"""Installation settings in the console, and what a problem report expected

Owner decision of 19 December 2026: a superadmin sets the installation up from a settings page,
not from a long `.env`. `instance_settings` holds the groups set there (the LLM endpoint, the
speech-to-text endpoint), one row each, taking precedence over the environment; their API keys
are sealed by the server (`instance.installation`). An installation configured by its
environment alone has no row and behaves as before.

`feedback.expected`: a problem report's optional "what you expected" (owner, 19 Dec 2026).

Revision ID: 0082
Revises: 0081
Create Date: 2026-12-19 12:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0082"
down_revision: str | None = "0081"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "instance_settings",
        sa.Column("name", sa.String(length=64), nullable=False),
        sa.Column("value", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("secret", sa.LargeBinary(), nullable=True),
        sa.Column("previous", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("updated_by", sa.Uuid(), nullable=True),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["updated_by"],
            ["users.id"],
            name=op.f("fk_instance_settings_updated_by_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("name", name=op.f("pk_instance_settings")),
    )
    op.add_column("feedback", sa.Column("expected", sa.Text(), nullable=True))
    op.create_check_constraint(
        op.f("ck_feedback_expected_length"), "feedback", "char_length(expected) <= 2000"
    )


def downgrade() -> None:
    op.drop_constraint(op.f("ck_feedback_expected_length"), "feedback", type_="check")
    op.drop_column("feedback", "expected")
    op.drop_table("instance_settings")
