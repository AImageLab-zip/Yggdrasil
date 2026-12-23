"""What the superadmins were last told about the database's disk

`job_worker.disk_warned`: the share of free space, in percent, below which they last got an
email (`instance.disk`), so that each warning is sent once until the disk recovers.

Revision ID: 0088
Revises: 0087
Create Date: 2026-12-23 18:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0088"
down_revision: str | None = "0087"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("job_worker", sa.Column("disk_warned", sa.SmallInteger(), nullable=True))


def downgrade() -> None:
    op.drop_column("job_worker", "disk_warned")
