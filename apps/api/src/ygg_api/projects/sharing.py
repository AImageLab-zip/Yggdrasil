"""The statement asked when a project's data leaves its members (spec §7; owner decision, 24
December 2026).

A project may hold personal data: its members agreed to keep it private. Whoever shares it with
others states first that they checked it: creating a release (`exports.routes`), and showing
images or annotations to a demo project's visitors (`projects.demo`, `annotations.routes`). The
app shows the text of `TEXTS`; the request carries its version, which the audit event's note
keeps with who stated it and when, and a release keeps too. A release for the project's own work
(`ExportPurpose.INTERNAL`) is not shared: it states nothing, and is marked as not checked. A
changed text is a new version: add it, keep the old ones, which say what was stated then.
"""

from typing import Annotated, Literal

from pydantic import Field

from ygg_api.errors import InvalidParam, ProblemError

VERSION = 1
"""The version of the texts the app shows now."""

TEXTS: dict[int, dict[Literal["release", "visitors"], dict[str, str]]] = {
    1: {
        "release": {
            "en": "I have checked the data in this release: no names, dates, labels or faces that "
            "identify a person, in images, reports or files.",
            "it": "Ho controllato i dati di questo rilascio: nessun nome, data, etichetta o volto "
            "che identifichi una persona, in immagini, referti o file.",
        },
        "visitors": {
            "en": "I have checked what visitors will see: no names, dates, labels or faces that "
            "identify a person, in images, reports or files.",
            "it": "Ho controllato ciò che vedranno i visitatori: nessun nome, data, etichetta o "
            "volto che identifichi una persona, in immagini, referti o file.",
        },
    }
}
"""Every version's exact texts, by what is shared and language (the web app's catalogs hold the
same: `tests/test_data_check.py`)."""

DataCheck = Annotated[int | None, Field(ge=1)]
"""The version of the statement the person ticked."""


def require_check(version: int | None) -> int:
    """The version stated, or 422 `data-check-required` without a statement this server knows."""
    if version not in TEXTS:
        detail = (
            "State that you checked the data for anything that identifies a person before you "
            "share it. If the page does not ask, reload it."
        )
        raise ProblemError(
            422,
            "data-check-required",
            detail,
            errors=[InvalidParam(pointer="/body/dataCheck", detail=detail, code="missing")],
        )
    return version


def check_note(version: int | None) -> str | None:
    """The audit note of a statement; None when nothing was stated."""
    return None if version is None else f"data-check {version}"
