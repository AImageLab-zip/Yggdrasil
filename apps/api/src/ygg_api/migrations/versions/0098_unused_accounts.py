"""Unused accounts: last use, warning and deletion

`users.last_seen_at`: when a session of the account was last opened or refreshed, filled from the
sessions and activity hours still kept. `users.deletion_warned_at`: when the person of an unused
account was emailed that it will be deleted; `users.deletion_warning_refused_at`: when the mail
server last refused that email. `users.deleted_at`: when an account that records still name was
deleted; its row stays, emptied and suspended, so the release before refuses it as well.

Revision ID: 0098
Revises: 0097
Create Date: 2026-12-30 12:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0098"
down_revision: str | None = "0097"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

COLUMNS = ("last_seen_at", "deletion_warned_at", "deletion_warning_refused_at", "deleted_at")


def upgrade() -> None:
    for name in COLUMNS:
        op.add_column("users", sa.Column(name, sa.DateTime(timezone=True), nullable=True))
    op.execute(
        "UPDATE users SET last_seen_at = seen.at FROM ("
        "SELECT user_id, max(at) AS at FROM ("
        "SELECT user_id, last_seen_at AS at FROM sessions "
        "UNION ALL SELECT user_id, hour FROM activity_hours) used GROUP BY user_id"
        ") seen WHERE seen.user_id = users.id"
    )


def downgrade() -> None:
    for name in reversed(COLUMNS):
        op.drop_column("users", name)
