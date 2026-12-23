"""The job worker holds the key of open projects, and starts nothing on older data

Production's job worker was never given ``YGG_OPEN_PROJECTS_KEY``, so the server's automatic jobs
in open projects never started. `projects.automatic_since` keeps the release that gives it the key
from starting everything uploaded until then: for existing projects it is the moment this
migration runs, for later ones their creation, and the server starts automatic jobs only on data
that arrived since (`processors.autorun`). Members run a processor on older data themselves.

`job_worker`: which escrow key the job worker holds, as it says when it starts.

Revision ID: 0084
Revises: 0083
Create Date: 2026-12-23 12:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0084"
down_revision: str | None = "0083"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "projects",
        sa.Column(
            "automatic_since",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
    )
    op.create_table(
        "job_worker",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("escrow_public", sa.LargeBinary(), nullable=True),
        sa.Column(
            "started_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint("id = 1", name=op.f("ck_job_worker_one_row")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_job_worker")),
    )


def downgrade() -> None:
    op.drop_table("job_worker")
    op.drop_column("projects", "automatic_since")
