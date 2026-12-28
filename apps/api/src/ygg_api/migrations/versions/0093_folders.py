"""Folders of patients, and the end of the automatic split

`folders` (a sealed name and a place), `folder_readers` (the names on a folder) and
`patients.folder_id`. `item_assignments` and `task_splits` go: folders divide the work now. The
upgrade refuses, with nothing changed, while either holds a row.

Revision ID: 0093
Revises: 0092
Create Date: 2026-12-28 12:00:00.000000
"""

from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op

revision: str = "0093"
down_revision: str | None = "0092"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def check_splits(connection: sa.Connection) -> None:
    """Refuses while a project's items are split among its annotators."""
    projects = connection.scalars(
        sa.text("SELECT project_id FROM item_assignments UNION SELECT project_id FROM task_splits")
    ).all()
    if projects:
        raise RuntimeError(
            "These projects have tasks that split their items among the annotators, which this "
            "release removes: " + ", ".join(sorted(map(str, projects))) + ". Nothing changed. "
            "Publish their manifests without `split`, delete their rows of item_assignments and "
            "task_splits, then upgrade and divide the patients into folders."
        )


def _timestamp(name: str) -> sa.Column[datetime]:
    return sa.Column(
        name, sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False
    )


def upgrade() -> None:
    check_splits(op.get_bind())
    op.drop_table("item_assignments")
    op.drop_table("task_splits")
    op.create_table(
        "folders",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("project_id", sa.Uuid(), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("enc_meta", sa.LargeBinary(), nullable=False),
        sa.Column("epoch", sa.Integer(), nullable=False),
        sa.Column("key_mode", sa.String(length=7), nullable=False),
        sa.Column("sealed_key", sa.LargeBinary(), nullable=True),
        sa.Column("meta_revision", sa.BigInteger(), server_default="0", nullable=False),
        _timestamp("created_at"),
        _timestamp("updated_at"),
        sa.CheckConstraint("key_mode IN ('derived', 'sealed')", name=op.f("ck_folders_key_mode")),
        sa.CheckConstraint(
            "(key_mode = 'sealed') = (sealed_key IS NOT NULL)", name=op.f("ck_folders_sealed_key")
        ),
        sa.CheckConstraint(
            "meta_revision BETWEEN 0 AND 4294967295", name=op.f("ck_folders_meta_revision")
        ),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["projects.id"],
            name=op.f("fk_folders_project_id_projects"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_folders")),
        sa.UniqueConstraint("project_id", "id", name=op.f("uq_folders_project_id")),
    )
    op.create_table(
        "folder_readers",
        sa.Column("folder_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        _timestamp("created_at"),
        sa.ForeignKeyConstraint(
            ["folder_id"],
            ["folders.id"],
            name=op.f("fk_folder_readers_folder_id_folders"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_folder_readers_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("folder_id", "user_id", name=op.f("pk_folder_readers")),
    )
    op.create_index(op.f("ix_folder_readers_user_id"), "folder_readers", ["user_id"])
    op.add_column("patients", sa.Column("folder_id", sa.Uuid(), nullable=True))
    op.create_index(op.f("ix_patients_folder_id"), "patients", ["folder_id"])
    op.create_foreign_key(
        "fk_patients_folder",
        "patients",
        "folders",
        ["project_id", "folder_id"],
        ["project_id", "id"],
    )


def downgrade() -> None:
    op.drop_constraint("fk_patients_folder", "patients", type_="foreignkey")
    op.drop_index(op.f("ix_patients_folder_id"), table_name="patients")
    op.drop_column("patients", "folder_id")
    op.drop_table("folder_readers")
    op.drop_table("folders")
    op.create_table(
        "task_splits",
        sa.Column("project_id", sa.Uuid(), nullable=False),
        sa.Column("task_id", sa.String(length=64), nullable=False),
        sa.Column("design", sa.String(length=64), nullable=False),
        sa.Column("fingerprint", sa.String(length=64), nullable=False),
        _timestamp("updated_at"),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["projects.id"],
            name=op.f("fk_task_splits_project_id_projects"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("project_id", "task_id", name=op.f("pk_task_splits")),
    )
    op.create_table(
        "item_assignments",
        sa.Column("project_id", sa.Uuid(), nullable=False),
        sa.Column("task_id", sa.String(length=64), nullable=False),
        sa.Column("target_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("stage", sa.String(length=16), server_default="reader", nullable=False),
        _timestamp("created_at"),
        sa.CheckConstraint(
            "stage IN ('reader', 'corrector')", name=op.f("ck_item_assignments_stage")
        ),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["projects.id"],
            name=op.f("fk_item_assignments_project_id_projects"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_item_assignments_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint(
            "project_id", "task_id", "target_id", "user_id", name=op.f("pk_item_assignments")
        ),
    )
