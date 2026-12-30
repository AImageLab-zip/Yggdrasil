"""The privacy notice and the terms of use (ygg_api.legal_texts): the API and the landing site's
build judge them by one rule, and public sign-up waits for them."""

import json
from pathlib import Path
from typing import Any

import httpx2
import pytest
from conftest import ClientFactory, SignIn
from fastapi import FastAPI
from test_settings import REQUIRED

from ygg_api import legal_texts
from ygg_api.auth.sessions import get_app_settings
from ygg_api.settings import Settings

TABLE: dict[str, Any] = json.loads(
    (Path(__file__).parents[2] / "landing/src/legal/cases.json").read_text()
)
COMPLETE: dict[str, str] = TABLE["complete"]


def read(monkeypatch: pytest.MonkeyPatch, env: dict[str, str]) -> Settings:
    for name in {*COMPLETE, *(name for case in TABLE["cases"] for name in case["set"])}:
        monkeypatch.setenv(name, env.get(name, ""))
    return Settings(_env_file=None, **REQUIRED)


def test_every_detail_is_needed(monkeypatch: pytest.MonkeyPatch) -> None:
    assert legal_texts.missing(read(monkeypatch, COMPLETE)) == []
    for name in COMPLETE:
        env = {key: value for key, value in COMPLETE.items() if key != name}
        assert legal_texts.missing(read(monkeypatch, env)) == [name]


@pytest.mark.parametrize("case", TABLE["cases"], ids=lambda case: case["name"])
def test_the_rule(monkeypatch: pytest.MonkeyPatch, case: dict[str, Any]) -> None:
    env = {key: value for key, value in COMPLETE.items() if key not in case["unset"]}
    settings = read(monkeypatch, {**env, **case["set"]})
    assert legal_texts.missing(settings) == case["missing"]
    opened = settings.model_copy(update={"public_sign_up": True})
    assert legal_texts.sign_up_open(opened) is (case["missing"] == [])
    assert not legal_texts.sign_up_open(settings)


async def test_sign_up_waits_for_the_notice(
    app: FastAPI,
    settings: Settings,
    make_client: ClientFactory,
    superadmin: httpx2.AsyncClient,
    sign_in: SignIn,
) -> None:
    """Closed in the API as in the app, the superadmin told why, and existing accounts as before."""
    details = {name.removeprefix("YGG_").lower(): value for name, value in COMPLETE.items()}

    async def state(**changes: Any) -> tuple[bool, int, dict[str, Any]]:
        changed = settings.model_copy(update={"public_sign_up": True, **details, **changes})
        app.dependency_overrides[get_app_settings] = lambda: changed
        try:
            async with make_client() as http:
                shown = (await http.get("/v1/instance")).json()["publicSignUp"]
                challenge = (await http.get("/v1/auth/sign-up/challenge")).status_code
            health = (await superadmin.get("/v1/admin/health")).json()["legalTexts"]
            if not shown:
                http, _ = await sign_in()
                assert (await http.get("/v1/me")).status_code == 200
        finally:
            app.dependency_overrides.pop(get_app_settings)
        return shown, challenge, health

    assert await state() == (True, 200, {"missing": [], "signUpHeld": False})
    assert await state(privacy_dpo=None) == (
        False,
        404,
        {"missing": ["YGG_PRIVACY_DPO"], "signUpHeld": True},
    )
    assert await state(privacy_eu=False) == (
        False,
        404,
        {"missing": ["YGG_PRIVACY_URL"], "signUpHeld": True},
    )
