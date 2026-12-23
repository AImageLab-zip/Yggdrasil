"""The installation's dictation processor, in place of an external speech-to-text endpoint

Owner decision of 23 December 2026: dictation goes through processors, so the console's Settings
page names a catalog entry (`instance_settings` row `dictation`) and the external endpoint, which
nothing used, goes, its stored row and sealed API key included (not restored by a downgrade).

`processor_catalog.last_seen_at`: when the processor holding an entry's keys last asked for its
registrations, so the console says whether it runs before any project uses it.

Revision ID: 0085
Revises: 0084
Create Date: 2026-12-23 12:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0085"
down_revision: str | None = "0084"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute("DELETE FROM instance_settings WHERE name = 'speech-to-text'")
    op.add_column(
        "processor_catalog", sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True)
    )


def downgrade() -> None:
    op.drop_column("processor_catalog", "last_seen_at")
    op.execute("DELETE FROM instance_settings WHERE name = 'dictation'")
