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


def _code(path: Path) -> str:
    """A module's text without the output models' fields that say what the kind is."""
    text = path.read_text()
    for shown in ("open=project.open,", "encryption=project.encryption,"):
        text = text.replace(shown, "")
    return text


def _users(pattern: str) -> set[str]:
    """Modules whose code matches ``pattern``."""
    return {
        str(path.relative_to(SOURCE))
        for path in SOURCE.rglob("*.py")
        if "migrations" not in path.parts and re.search(pattern, _code(path))
    }


def test_only_the_policy_asks_which_kind_a_project_is() -> None:
    assert _users(r"\bstate\.(escrow|escrow_signer|server_is_admin)\b") <= READS_LOG
    # Not the audit actions of those names, nor what sets the columns.
    assert _users(r"(?<!\")\bproject\.open\b(?! = )") <= READS_COLUMN
    assert _users(r"(?<!\")\bproject\.encryption\b(?! = )") <= {"projects/policy.py"}
    assert _users(r"\bProject\.open\b") <= QUERIES_COLUMN
