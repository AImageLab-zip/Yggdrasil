"""The second sign-in step, known browsers, and what stands behind an account's keys

Owner decision of 23 December 2026: admins sign in with a second step (a passkey, or an
authenticator app), required 30 days after this upgrade or after someone becomes an admin,
whichever is later. Everyone who is an admin now gets the 30 days from here; later ones start at
their first sign-in or refresh as one (`auth.assurance`). `known_browsers` says which browsers an
account knows, so that it is emailed about a new one: the browsers signed in now become known at
their next refresh.

Revision ID: 0089
Revises: 0088
Create Date: 2026-12-23 16:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0089"
down_revision: str | None = "0088"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TIME = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.add_column(
        "users",
        sa.Column("keys_vouched", sa.Boolean(), server_default=sa.true(), nullable=False),
    )
    # An admin who started over and still waits for a person goes on waiting (`projects.policy`).
    op.execute(
        "UPDATE users SET keys_vouched = false WHERE key_generation > 1 AND EXISTS "
        "(SELECT 1 FROM memberships m WHERE m.user_id = users.id AND m.state = 'awaiting_key')"
    )
    op.add_column("users", sa.Column("second_step_at", TIME))
    op.add_column("users", sa.Column("second_step_due", TIME))
    op.add_column(
        "users",
        sa.Column("second_step_proven", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.add_column("users", sa.Column("totp_secret", sa.LargeBinary()))
    op.add_column("users", sa.Column("totp_counter", sa.BigInteger()))
    op.execute(
        "UPDATE users SET second_step_due = now() + interval '30 days' "
        "WHERE is_superadmin OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id "
        "AND m.role = 'admin' AND m.state <> 'removed')"
    )

    op.create_table(
        "recovery_codes",
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("code_hash", sa.LargeBinary(), nullable=False),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_recovery_codes_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("user_id", "code_hash", name=op.f("pk_recovery_codes")),
    )
    op.create_table(
        "second_step_challenges",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("token_hash", sa.LargeBinary(), nullable=False),
        sa.Column("remember", sa.Boolean(), nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("expires_at", TIME, nullable=False),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_second_step_challenges_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_second_step_challenges")),
        sa.UniqueConstraint("token_hash", name=op.f("uq_second_step_challenges_token_hash")),
    )
    op.create_index(
        op.f("ix_second_step_challenges_user_id"), "second_step_challenges", ["user_id"]
    )
    op.create_table(
        "known_browsers",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("token_hash", sa.LargeBinary(), nullable=False),
        sa.Column("created_at", TIME, server_default=sa.func.now(), nullable=False),
        sa.Column("last_seen_at", TIME, nullable=False),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_known_browsers_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_known_browsers")),
        sa.UniqueConstraint("user_id", "token_hash", name=op.f("uq_known_browsers_user_id")),
    )

    op.add_column(
        "sessions",
        sa.Column("remembered", sa.Boolean(), server_default=sa.true(), nullable=False),
    )
    op.add_column("sessions", sa.Column("browser_id", sa.Uuid()))
    op.create_foreign_key(
        op.f("fk_sessions_browser_id_known_browsers"),
        "sessions",
        "known_browsers",
        ["browser_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.add_column("sessions", sa.Column("second_step_at", TIME))
    # A passkey is both steps: the sessions one opened passed the second.
    op.execute("UPDATE sessions SET second_step_at = created_at WHERE method = 'passkey'")


def downgrade() -> None:
    op.drop_column("sessions", "second_step_at")
    op.drop_constraint(
        op.f("fk_sessions_browser_id_known_browsers"), "sessions", type_="foreignkey"
    )
    op.drop_column("sessions", "browser_id")
    op.drop_column("sessions", "remembered")
    op.drop_table("known_browsers")
    op.drop_table("second_step_challenges")
    op.drop_table("recovery_codes")
    for column in (
        "totp_counter",
        "totp_secret",
        "second_step_proven",
        "second_step_due",
        "second_step_at",
        "keys_vouched",
    ):
        op.drop_column("users", column)
