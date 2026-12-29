"""Signing in with either code

`sessions.emailed`: whether an emailed code opened the session (true for every one so far), or a
code from the account's authenticator app alone. Such a session cannot start over or change the
second step.

The release before takes every session of an account whose second step is on as one that passed it.
The downgrade ends those that did not, and those the app alone opened.

Revision ID: 0095
Revises: 0094
Create Date: 2026-12-29 10:30:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0095"
down_revision: str | None = "0094"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "sessions", sa.Column("emailed", sa.Boolean(), server_default=sa.true(), nullable=False)
    )


def downgrade() -> None:
    ended = (
        "SELECT s.id FROM sessions s JOIN users u ON u.id = s.user_id "
        "WHERE NOT s.emailed OR (u.second_step_at IS NOT NULL AND s.second_step_at IS NULL)"
    )
    op.execute(f"DELETE FROM access_tokens WHERE session_id IN ({ended})")  # noqa: S608
    op.execute(
        f"UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL AND id IN ({ended})"  # noqa: S608
    )
    op.drop_column("sessions", "emailed")
