"""Who each email about updates went to

`update_email_recipients`: the accounts an email about updates was for, so that a text can go to
other people later and to nobody twice; deleted with the account. `update_emails` has a row for each
sending now: its digest, which allowed one per text, goes, and a text need not be tested first.

`users.updates_withdrawn_at` stays as it is: it tells who stopped the emails from who never asked
for them, for everybody who withdrew since 0096 added it, and is now also set alone. Emails sent
before this have no recipients, as nobody recorded them.

Revision ID: 0097
Revises: 0096
Create Date: 2026-12-29 20:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0097"
down_revision: str | None = "0096"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "update_email_recipients",
        sa.Column("email_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("sent_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(
            ["email_id"],
            ["update_emails.id"],
            name=op.f("fk_update_email_recipients_email_id_update_emails"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_update_email_recipients_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("email_id", "user_id", name=op.f("pk_update_email_recipients")),
    )
    op.create_index(
        op.f("ix_update_email_recipients_user_id"), "update_email_recipients", ["user_id"]
    )
    op.drop_column("update_emails", "digest")
    op.alter_column("update_emails", "tested_at", nullable=True)


def downgrade() -> None:
    op.execute("UPDATE update_emails SET tested_at = sent_at WHERE tested_at IS NULL")
    op.alter_column("update_emails", "tested_at", nullable=False)
    # Not of the text, which may be there twice: the release before only needs them unique, and
    # refuses a text that was sent by the text itself.
    op.add_column("update_emails", sa.Column("digest", sa.LargeBinary(), nullable=True))
    op.execute("UPDATE update_emails SET digest = sha256(convert_to(id::text, 'UTF8'))")
    op.alter_column("update_emails", "digest", nullable=False)
    op.create_unique_constraint(op.f("uq_update_emails_digest"), "update_emails", ["digest"])
    op.drop_table("update_email_recipients")
