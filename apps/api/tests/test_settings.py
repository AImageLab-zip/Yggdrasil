"""Settings checks that keep a deployment's layout safe."""

from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from ygg_api.settings import Settings

REQUIRED: dict[str, Any] = {
    "s3_access_key_id": "GK0000",
    "s3_secret_access_key": "secret",
    "auth_pepper": "p" * 32,
}


def settings(s3: str, *apps: str) -> Settings:
    return Settings(s3_public_endpoint_url=s3, web_origins=list(apps), **REQUIRED)


@pytest.mark.parametrize(
    ("s3", "app"),
    [
        ("https://s3.ygg.example.org", "https://ygg.example.org"),
        ("https://ygg.example.org:9000", "https://ygg.example.org"),
        ("https://S3.YGG.Example.org.", "https://ygg.example.org"),
        ("https://a.b.ygg.example.org/bucket", "https://Ygg.Example.Org"),
        ("http://localhost:3900", "http://localhost:5173"),
    ],
)
def test_an_s3_host_under_the_app_host_is_refused(s3: str, app: str) -> None:
    with pytest.raises(ValidationError, match="must not be the app's host"):
        settings(s3, app)
    # Every origin of the app counts, not only the first.
    with pytest.raises(ValidationError, match="must not be the app's host"):
        settings(s3, "https://other.example.com", app)


@pytest.mark.parametrize(
    ("s3", "app"),
    [
        ("https://ygg-data.example.net", "https://ygg.example.org"),
        ("https://s3.example.org", "https://ygg.example.org"),
        ("https://notygg.example.org", "https://ygg.example.org"),
        ("http://127.0.0.1:3900", "http://localhost:5173"),
    ],
)
def test_an_s3_host_outside_the_app_host_passes(s3: str, app: str) -> None:
    assert settings(s3, app).presign_endpoint_url == s3


def test_the_settings_of_passkeys_are_ignored(monkeypatch: pytest.MonkeyPatch) -> None:
    """A `.env` written before 24 December 2026 still sets them."""
    monkeypatch.setenv("YGG_WEBAUTHN_RP_ID", "example.org")
    monkeypatch.setenv("YGG_WEBAUTHN_RP_NAME", "Ygg")
    assert settings("https://s3.example.org", "https://ygg.example.org").app_host == (
        "ygg.example.org"
    )


def test_the_internal_endpoint_counts_when_no_public_one_is_set() -> None:
    with pytest.raises(ValidationError, match="must not be the app's host"):
        Settings(
            s3_endpoint_url="https://s3.ygg.example.org",
            s3_public_endpoint_url=None,
            web_origins=["https://ygg.example.org"],
            **REQUIRED,
        )


# --- Secrets from files (review finding L17) ----------------------------------------


def secret_file(tmp_path: Path, name: str, text: str) -> str:
    path = tmp_path / name
    path.write_text(text, encoding="utf-8")
    return str(path)


def test_secrets_are_read_from_the_files_their_file_variables_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    files = {
        "auth_pepper": "f" * 40 + "\n",
        "s3_secret_access_key": "s3-secret-from-a-file",
        "database_password": "pa ss/w@rd:%\n",
        "smtp_password": "smtp-secret\r\n",
        "metrics_token": "m" * 32,
        "garage_admin_token": "garage-token\n",
    }
    for name, text in files.items():
        monkeypatch.delenv(f"YGG_{name.upper()}", raising=False)
        monkeypatch.setenv(f"YGG_{name.upper()}_FILE", secret_file(tmp_path, name, text))
    monkeypatch.setenv("YGG_GARAGE_ADMIN_URL", "unix:/run/garage/admin.sock")
    monkeypatch.setenv("YGG_DATABASE_URL", "postgresql://ygg@postgres:5432/ygg")

    loaded = Settings(s3_access_key_id="GK0000")

    assert loaded.auth_pepper.get_secret_value() == "f" * 40
    assert loaded.s3_secret_access_key.get_secret_value() == "s3-secret-from-a-file"
    assert loaded.smtp_password is not None
    assert loaded.smtp_password.get_secret_value() == "smtp-secret"
    assert loaded.metrics_token is not None
    assert loaded.metrics_token.get_secret_value() == "m" * 32
    assert loaded.garage_admin_token is not None
    assert loaded.garage_admin_token.get_secret_value() == "garage-token"
    # The password joins the URL libpq gets, escaped; the URL setting itself carries none.
    assert loaded.database_url == "postgresql://ygg@postgres:5432/ygg"
    assert loaded.database_dsn == "postgresql://ygg:pa%20ss%2Fw%40rd%3A%25@postgres:5432/ygg"


def test_an_empty_secret_file_counts_as_unset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("YGG_SMTP_PASSWORD", raising=False)
    monkeypatch.setenv("YGG_SMTP_PASSWORD_FILE", secret_file(tmp_path, "smtp", ""))
    assert Settings(**REQUIRED).smtp_password is None


def test_a_secret_set_twice_or_unreadable_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("YGG_AUTH_PEPPER", "e" * 32)
    monkeypatch.setenv("YGG_AUTH_PEPPER_FILE", secret_file(tmp_path, "pepper", "f" * 32))
    with pytest.raises(ValueError, match="YGG_AUTH_PEPPER or YGG_AUTH_PEPPER_FILE, not both"):
        Settings(**{key: value for key, value in REQUIRED.items() if key != "auth_pepper"})
    monkeypatch.delenv("YGG_AUTH_PEPPER")
    monkeypatch.setenv("YGG_AUTH_PEPPER_FILE", str(tmp_path / "missing"))
    with pytest.raises(ValueError, match="YGG_AUTH_PEPPER_FILE: cannot read"):
        Settings(**{key: value for key, value in REQUIRED.items() if key != "auth_pepper"})


def test_the_database_password_needs_a_url_without_one() -> None:
    assert Settings(**REQUIRED).database_dsn == Settings(**REQUIRED).database_url
    password: dict[str, Any] = {"database_password": "x", **REQUIRED}
    with pytest.raises(ValidationError, match="already carries a password"):
        Settings(database_url="postgresql://ygg:ygg@127.0.0.1/ygg", **password)
    with pytest.raises(ValidationError, match="as a URI with a user"):
        Settings(database_url="host=db user=ygg", **password)


def test_a_garage_admin_url_needs_its_token() -> None:
    with pytest.raises(ValidationError, match="YGG_GARAGE_ADMIN_URL needs"):
        Settings(garage_admin_url="unix:/run/garage/admin.sock", **REQUIRED)


# --- Retention defaults -------------------------------------------------------------

RETENTION = ("YGG_TOMBSTONE_RETENTION_DAYS", "YGG_PROJECT_REQUEST_RETENTION_DAYS")


def test_retention_defaults_to_90_and_365_days(monkeypatch: pytest.MonkeyPatch) -> None:
    for variable in RETENTION:
        monkeypatch.delenv(variable, raising=False)
    loaded = Settings(_env_file=None, **REQUIRED)
    assert loaded.tombstone_retention_days == 90
    assert loaded.project_request_retention_days == 365


@pytest.mark.parametrize("value", ["", " ", "0"])
def test_an_empty_or_zero_retention_keeps_everything(
    value: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    for variable in RETENTION:
        monkeypatch.setenv(variable, value)
    loaded = Settings(_env_file=None, **REQUIRED)
    assert loaded.tombstone_retention_days is None
    assert loaded.project_request_retention_days is None


def test_retention_periods_from_the_environment_and_env_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".env").write_text(
        "YGG_TOMBSTONE_RETENTION_DAYS=\nYGG_PROJECT_REQUEST_RETENTION_DAYS=30\n", encoding="utf-8"
    )
    for variable in RETENTION:
        monkeypatch.delenv(variable, raising=False)
    loaded = Settings(**REQUIRED)
    assert loaded.tombstone_retention_days is None  # empty in .env: kept for good
    assert loaded.project_request_retention_days == 30
    # The environment wins over the file, both ways.
    monkeypatch.setenv("YGG_TOMBSTONE_RETENTION_DAYS", "14")
    monkeypatch.setenv("YGG_PROJECT_REQUEST_RETENTION_DAYS", "")
    loaded = Settings(**REQUIRED)
    assert loaded.tombstone_retention_days == 14
    assert loaded.project_request_retention_days is None


def test_a_one_day_tombstone_retention_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("YGG_TOMBSTONE_RETENTION_DAYS", "1")
    with pytest.raises(ValidationError, match="0 \\(keep\\) or at least 2"):
        Settings(_env_file=None, **REQUIRED)


def test_a_removed_setting_left_in_the_environment_or_env_file_is_ignored(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The external speech-to-text endpoint's variables, gone since 23 December 2026: an `.env`
    that still names them (one of them incomplete, one a file that is gone) starts as before."""
    monkeypatch.setenv("YGG_STT_BASE_URL", "http://whisper:8000/v1")
    monkeypatch.setenv("YGG_STT_API_KEY_FILE", str(tmp_path / "missing"))
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".env").write_text(
        "YGG_STT_BASE_URL=not a url\nYGG_STT_MODEL=\nYGG_LOG_LEVEL=DEBUG\n", encoding="utf-8"
    )
    assert Settings(**REQUIRED).log_level == "DEBUG"
