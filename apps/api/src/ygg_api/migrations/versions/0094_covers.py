"""Covers: boxes over parts of pictures, and checked pictures

`covers` and `cover_revisions` (boxes, sealed), `picture_checks` (who checked a picture, when),
`projects.anonymize` and `check_first` (both off), and what a release says of them
(`exports.looked_through`, `covers`, `pictures`, `pictures_checked`). Existing projects, their
box tasks and their releases are left as they are.

The downgrade refuses, with nothing changed, while there is a box a person drew: the release before
would export the pictures without covering them, and say nothing.

Revision ID: 0094
Revises: 0093
Create Date: 2026-12-28 22:00:00.000000
"""

from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0094"
down_revision: str | None = "0093"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

INPUT_KINDS = "'patient', 'study', 'series', 'asset', 'annotation', 'annotation-log'"
OUTPUT_KINDS = "'asset', 'annotation', 'series'"


def _timestamp(name: str) -> sa.Column[datetime]:
    return sa.Column(
        name, sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False
    )


def _replace_check(table: str, name: str, condition: str) -> None:
    op.drop_constraint(op.f(f"ck_{table}_{name}"), table, type_="check")
    op.create_check_constraint(op.f(f"ck_{table}_{name}"), table, condition)


def upgrade() -> None:
    for name in ("anonymize", "check_first"):
        op.add_column(
            "projects", sa.Column(name, sa.Boolean(), server_default=sa.false(), nullable=False)
        )
    op.create_check_constraint(
        op.f("ck_projects_check_first"), "projects", "anonymize OR NOT check_first"
    )
    op.create_table(
        "covers",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("project_id", sa.Uuid(), nullable=False),
        sa.Column("site_id", sa.Uuid(), nullable=False),
        sa.Column("series_id", sa.Uuid(), nullable=False),
        sa.Column("target_kind", sa.String(length=10), nullable=False),
        sa.Column("target_id", sa.Uuid(), nullable=False),
        sa.Column("author_user_id", sa.Uuid(), nullable=True),
        sa.Column("author_processor", sa.String(length=64), nullable=True),
        sa.Column("run", sa.LargeBinary(), server_default=sa.text("''::bytea"), nullable=False),
        sa.Column("status", sa.String(length=9), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        _timestamp("created_at"),
        _timestamp("updated_at"),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "status IN ('submitted', 'proposal', 'accepted', 'rejected')",
            name=op.f("ck_covers_status"),
        ),
        sa.CheckConstraint(
            "target_kind IN ('series', 'asset')", name=op.f("ck_covers_target_kind")
        ),
        sa.CheckConstraint(
            "(author_user_id IS NULL) <> (author_processor IS NULL)",
            name=op.f("ck_covers_one_author"),
        ),
        sa.CheckConstraint(
            "(author_user_id IS NOT NULL) = (status = 'submitted')", name=op.f("ck_covers_state")
        ),
        sa.CheckConstraint("revision >= 1", name=op.f("ck_covers_revision")),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["projects.id"],
            name=op.f("fk_covers_project_id_projects"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["project_id", "site_id", "series_id"],
            ["series.project_id", "series.site_id", "series.id"],
            name="fk_covers_series",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["author_user_id"], ["users.id"], name=op.f("fk_covers_author_user_id_users")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_covers")),
    )
    op.create_index(
        "ix_covers_series_id",
        "covers",
        ["series_id"],
        postgresql_where=sa.text("deleted_at IS NULL"),
    )
    op.create_index("ix_covers_project_id_id", "covers", ["project_id", "id"])
    op.create_table(
        "cover_revisions",
        sa.Column("cover_id", sa.Uuid(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("method", sa.String(length=14), nullable=False),
        sa.Column("processor_version", sa.String(length=64), nullable=True),
        sa.Column("job_id", sa.Uuid(), nullable=True),
        sa.Column("parameters_hash", sa.LargeBinary(), nullable=True),
        sa.Column("derived_from", postgresql.ARRAY(sa.Uuid()), nullable=False),
        sa.Column("payload", sa.LargeBinary(), nullable=False),
        sa.Column("epoch", sa.Integer(), nullable=False),
        sa.Column("key_mode", sa.String(length=7), nullable=False),
        sa.Column("sealed_key", sa.LargeBinary(), nullable=True),
        sa.Column("signature", sa.LargeBinary(), nullable=True),
        sa.Column("statement_hash", sa.LargeBinary(), nullable=True),
        sa.Column("signed_by", sa.Uuid(), nullable=True),
        sa.Column("member_signature", sa.LargeBinary(), nullable=True),
        _timestamp("created_at"),
        sa.CheckConstraint(
            "method IN ('manual', 'semi-automatic', 'automatic')",
            name=op.f("ck_cover_revisions_method"),
        ),
        sa.CheckConstraint(
            "key_mode IN ('derived', 'sealed')", name=op.f("ck_cover_revisions_key_mode")
        ),
        sa.CheckConstraint(
            "(key_mode = 'sealed') = (sealed_key IS NOT NULL)",
            name=op.f("ck_cover_revisions_sealed_key"),
        ),
        sa.CheckConstraint(
            "(key_mode = 'derived') = (signed_by IS NOT NULL AND member_signature IS NOT NULL)",
            name=op.f("ck_cover_revisions_signed_by_member"),
        ),
        sa.CheckConstraint("revision >= 1", name=op.f("ck_cover_revisions_revision")),
        sa.ForeignKeyConstraint(
            ["cover_id"],
            ["covers.id"],
            name=op.f("fk_cover_revisions_cover_id_covers"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["signed_by"], ["users.id"], name=op.f("fk_cover_revisions_signed_by_users")
        ),
        sa.PrimaryKeyConstraint("cover_id", "revision", name=op.f("pk_cover_revisions")),
    )
    op.create_table(
        "picture_checks",
        sa.Column("series_id", sa.Uuid(), nullable=False),
        sa.Column("project_id", sa.Uuid(), nullable=False),
        sa.Column("checked_by", sa.Uuid(), nullable=False),
        _timestamp("checked_at"),
        sa.ForeignKeyConstraint(
            ["series_id"],
            ["series.id"],
            name=op.f("fk_picture_checks_series_id_series"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["projects.id"],
            name=op.f("fk_picture_checks_project_id_projects"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["checked_by"], ["users.id"], name=op.f("fk_picture_checks_checked_by_users")
        ),
        sa.PrimaryKeyConstraint("series_id", name=op.f("pk_picture_checks")),
    )
    op.create_index(op.f("ix_picture_checks_project_id"), "picture_checks", ["project_id"])

    op.add_column(
        "exports",
        sa.Column("looked_through", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.add_column("exports", sa.Column("covers", sa.String(length=5), nullable=True))
    op.add_column("exports", sa.Column("pictures", sa.Integer(), nullable=True))
    op.add_column("exports", sa.Column("pictures_checked", sa.Integer(), nullable=True))
    op.create_check_constraint(op.f("ck_exports_covers"), "exports", "covers IN ('apply', 'leave')")
    op.create_check_constraint(
        op.f("ck_exports_covers_left"), "exports", "covers <> 'leave' OR purpose = 'internal'"
    )
    _replace_check("export_inputs", "kind", f"kind IN ({INPUT_KINDS}, 'cover')")
    _replace_check(
        "export_inputs", "revision", "(kind IN ('annotation', 'cover')) = (revision IS NOT NULL)"
    )
    _replace_check("job_outputs", "kind", f"kind IN ({OUTPUT_KINDS}, 'cover')")


def check_covers(connection: sa.Connection) -> None:
    """Refuses while a person's box covers a part of a picture."""
    projects = connection.scalars(
        sa.text(
            "SELECT DISTINCT project_id FROM covers "
            "WHERE status = 'submitted' AND deleted_at IS NULL"
        )
    ).all()
    if projects:
        raise RuntimeError(
            "These projects have covered parts of pictures, which the release before exports "
            "uncovered: " + ", ".join(sorted(map(str, projects))) + ". Nothing changed. Remove "
            "the boxes, or keep this release."
        )


def downgrade() -> None:
    check_covers(op.get_bind())
    op.execute("DELETE FROM job_outputs WHERE kind = 'cover'")
    op.execute("DELETE FROM export_inputs WHERE kind = 'cover'")
    _replace_check("job_outputs", "kind", f"kind IN ({OUTPUT_KINDS})")
    _replace_check("export_inputs", "revision", "(kind = 'annotation') = (revision IS NOT NULL)")
    _replace_check("export_inputs", "kind", f"kind IN ({INPUT_KINDS})")
    op.drop_constraint(op.f("ck_exports_covers_left"), "exports", type_="check")
    op.drop_constraint(op.f("ck_exports_covers"), "exports", type_="check")
    for name in ("pictures_checked", "pictures", "covers", "looked_through"):
        op.drop_column("exports", name)
    op.drop_table("picture_checks")
    op.drop_table("cover_revisions")
    op.drop_table("covers")
    op.drop_constraint(op.f("ck_projects_check_first"), "projects", type_="check")
    op.drop_column("projects", "check_first")
    op.drop_column("projects", "anonymize")
