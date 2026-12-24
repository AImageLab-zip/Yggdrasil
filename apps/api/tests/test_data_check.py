"""The statement asked when data leaves a project's members (`projects.sharing`)."""

import json
from pathlib import Path

import pytest

from ygg_api.projects.sharing import TEXTS, VERSION

CATALOGS = Path(__file__).parents[2] / "web/src/i18n"


@pytest.mark.parametrize("shared", ["release", "visitors"])
@pytest.mark.parametrize("locale", ["en", "it"])
def test_the_app_shows_the_text_of_the_version_it_sends(shared: str, locale: str) -> None:
    """A changed text is a new version, or the audit log would name a text nobody read."""
    shown = json.loads((CATALOGS / f"{locale}.json").read_text())[f"dataCheck.{shared}"]
    assert shown == TEXTS[VERSION][shared][locale]  # type: ignore[index]
    sent = (CATALOGS.parent / "projects/dataCheck.tsx").read_text()
    assert f"DATA_CHECK = {VERSION};" in sent
