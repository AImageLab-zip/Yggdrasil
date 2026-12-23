"""One place decides what differs between a server-encrypted and an end-to-end encrypted project."""

import re
from pathlib import Path

import ygg_api

SOURCE = Path(ygg_api.__file__).parent

READS_LOG = {
    # Decides.
    "projects/policy.py",
    # The server's keys, and what it signs with them: replay refuses both in the other kind.
    "projects/escrow.py",
    "projects/server.py",
    "projects/encryption.py",
    # Signs a queued job again as the server, whose key the log must name.
    "processors/api.py",
    # Serve or open the escrow of a project that has one.
    "projects/demo.py",
    "processors/autorun.py",
}
READS_COLUMN = {"projects/policy.py", "projects/encryption.py"}
QUERIES_COLUMN = {
    # Lists of projects that are open, or are not.
    "projects/authz.py",
    "projects/routes.py",
    "projects/server.py",
    "processors/autorun.py",
    "auth/notices.py",
    "exports/instance.py",
    "instance/project_keys.py",
}


def _users(pattern: str) -> set[str]:
    """Modules whose code matches ``pattern``, but for output models that say what the kind is."""
    return {
        str(path.relative_to(SOURCE))
        for path in SOURCE.rglob("*.py")
        if "migrations" not in path.parts
        and re.search(pattern, path.read_text().replace("open=project.open,", ""))
    }


def test_only_the_policy_asks_which_kind_a_project_is() -> None:
    assert _users(r"\bstate\.(escrow|escrow_signer|server_is_admin)\b") <= READS_LOG
    # Not the audit action of that name.
    assert _users(r"(?<!\")\bproject\.open\b") <= READS_COLUMN
    assert _users(r"\bProject\.open\b") <= QUERIES_COLUMN
