"""Passkeys end: people sign in with an emailed code, admins with their authenticator app's too

Owner decision of 24 December 2026. The passkeys go, their tables stay for now: the release before
still uses them while an upgrade runs. A later migration drops them (`auth.models.Passkey`).

- **Keys only a passkey opens.** Whoever is in a project, has a passkey among the ways to open
  their keys and no data password could be left without their keys, so this refuses, before it
  changes anything, while there is anybody like that. Then a passkey's slot goes wherever another
  one opens the same keys: a way in that no longer works must not count as one. An account in no
  project whose only slots are passkeys' keeps them; it starts over, and loses nothing by it.
- **Second steps without an authenticator app** go off, with their recovery codes, as when an
  operator resets them. An admin's time is over at once, not in 30 days: they had it on. The check
  constraint keeps the release before from turning one on with a passkey meanwhile, which would
  leave its owner no code to give.
- **Sessions a passkey opened** end. They stay listed as such for as long as any ended session does,
  which is how the sign-in and set-up pages know whom to tell.

Revision ID: 0091
Revises: 0090
Create Date: 2026-12-24 12:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0091"
down_revision: str | None = "0090"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def refuse_lost_keys(connection: sa.Connection) -> None:
    """Stop the upgrade while somebody could lose their keys to it."""
    found = connection.scalars(
        sa.text(
            "SELECT DISTINCT k.user_id FROM key_slots k WHERE k.kind = 'passkey-prf' "
            "AND NOT EXISTS (SELECT 1 FROM key_slots p WHERE p.user_id = k.user_id "
            "AND p.kind = 'password') AND EXISTS (SELECT 1 FROM memberships m "
            "WHERE m.user_id = k.user_id AND m.state = 'active') ORDER BY k.user_id"
        )
    )
    accounts = [str(user_id) for user_id in found]
    if accounts:
        raise RuntimeError(
            f"Not upgraded, and nothing changed: {len(accounts)} account(s) open their data with a "
            "passkey and have no data password, so without passkeys they could lose access to it. "
            "Ask each of them to sign in to the version that runs now and set a data password, "
            "which it asks for; or, for somebody who is gone, run `ygg-admin reset-identity "
            "<email>`. Then upgrade again. The accounts, as in the Console's address "
            f"/admin/users/<id>: {', '.join(accounts)}"
        )


def upgrade() -> None:
    # First, and whole: the constraint below needs it anyway, and a request that read `users` and
    # then asks for a row changed here would otherwise make a deadlock with it.
    op.execute("LOCK TABLE users IN ACCESS EXCLUSIVE MODE")
    refuse_lost_keys(op.get_bind())
    # The time tells a page that read the keys before to read them again.
    op.execute(
        "WITH gone AS (DELETE FROM key_slots k WHERE k.kind = 'passkey-prf' AND EXISTS "
        "(SELECT 1 FROM key_slots o WHERE o.user_id = k.user_id AND o.kind <> 'passkey-prf') "
        "RETURNING k.user_id) "
        "UPDATE users SET keys_updated_at = now() WHERE id IN (SELECT user_id FROM gone)"
    )

    # The admins among them turn it on again before anything else; nobody asks the others.
    op.execute(
        "WITH off AS (UPDATE users SET second_step_at = NULL, second_step_due = CASE "
        "WHEN is_superadmin OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id "
        "AND m.role = 'admin' AND m.state <> 'removed') THEN now() END "
        "WHERE second_step_at IS NOT NULL AND totp_secret IS NULL RETURNING id), "
        "codes AS (DELETE FROM recovery_codes WHERE user_id IN (SELECT id FROM off)) "
        "DELETE FROM second_step_challenges WHERE user_id IN (SELECT id FROM off)"
    )
    op.create_check_constraint(
        op.f("ck_users_second_step_has_app"),
        "users",
        "second_step_at IS NULL OR totp_secret IS NOT NULL",
    )

    op.execute(
        "DELETE FROM access_tokens WHERE session_id IN "
        "(SELECT id FROM sessions WHERE method = 'passkey')"
    )
    op.execute(
        "UPDATE sessions SET revoked_at = now() WHERE method = 'passkey' AND revoked_at IS NULL"
    )
    op.execute("DELETE FROM passkeys")
    op.execute("DELETE FROM webauthn_challenges")


def downgrade() -> None:
    # What went stays gone: people sign in with an emailed code, as they do now.
    op.drop_constraint(op.f("ck_users_second_step_has_app"), "users", type_="check")
