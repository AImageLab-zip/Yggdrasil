"""Demo sign-up on one page, consent to emails about updates, visits to demo projects

`users.updates_consented_at` and `updates_withdrawn_at`: the consent to emails about updates, off
for every account there is. `project_visits`: that a demo account opened a demo project, first and
last time; `instance_settings` keeps since when they are recorded. `update_emails`: what superadmins
wrote to the people who asked.

A demo account no longer says what kind of affiliation it has. The release before takes a profile
without one as missing, and asks for all of it again.

Revision ID: 0096
Revises: 0095
Create Date: 2026-12-29 16:00:00.000000
"""

import json
from collections.abc import Sequence
from datetime import UTC, datetime

import sqlalchemy as sa
from alembic import op

revision: str = "0096"
down_revision: str | None = "0095"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    for column in ("updates_consented_at", "updates_withdrawn_at"):
        op.add_column("users", sa.Column(column, sa.DateTime(timezone=True), nullable=True))
    op.create_table(
        "project_visits",
        sa.Column("project_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column(
            "first_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "last_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["projects.id"],
            name=op.f("fk_project_visits_project_id_projects"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_project_visits_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("project_id", "user_id", name=op.f("pk_project_visits")),
    )
    op.create_index(op.f("ix_project_visits_user_id"), "project_visits", ["user_id"])
    since = json.dumps({"since": datetime.now(UTC).isoformat()})
    op.execute(
        sa.text(
            "INSERT INTO instance_settings (name, value) "
            "VALUES ('demo-visits', CAST(:since AS jsonb))"
        ).bindparams(since=since)
    )
    op.create_table(
        "update_emails",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("digest", sa.LargeBinary(), nullable=False),
        sa.Column("subject", sa.String(length=200), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("subject_it", sa.String(length=200), nullable=True),
        sa.Column("text_it", sa.Text(), nullable=True),
        sa.Column("tested_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("sent_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("sent_by", sa.Uuid(), nullable=True),
        sa.Column("recipients", sa.Integer(), nullable=True),
        sa.Column("delivered", sa.Integer(), server_default="0", nullable=False),
        sa.ForeignKeyConstraint(
            ["sent_by"],
            ["users.id"],
            name=op.f("fk_update_emails_sent_by_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_update_emails")),
        sa.UniqueConstraint("digest", name=op.f("uq_update_emails_digest")),
    )


def downgrade() -> None:
    op.drop_table("update_emails")
    op.execute("DELETE FROM instance_settings WHERE name = 'demo-visits'")
    op.drop_table("project_visits")
    for column in ("updates_withdrawn_at", "updates_consented_at"):
        op.drop_column("users", column)
