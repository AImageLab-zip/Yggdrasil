"""Runtime configuration.

Every setting is read from the environment with the ``YGG_`` prefix (``YGG_DATABASE_URL``), or
from a ``.env`` file in the working directory. Defaults target the development services in
``deploy/compose.dev.yml``; the S3 credentials have no default and come from the environment,
or from ``deploy/dev.env`` when the API runs from a repository checkout. An empty variable counts
as unset, so the production compose file can pass optional settings through as they are.

Secrets may come from files instead (review finding L17): ``YGG_AUTH_PEPPER_FILE`` names
a file holding ``YGG_AUTH_PEPPER``, and so on for every setting in ``SECRET_FILE_SETTINGS``.
The production compose file mounts them as Compose secrets, so no secret is in a container's
environment, where ``docker inspect`` shows it.
"""

import os
import re
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal, Self
from urllib.parse import quote, urlsplit, urlunsplit

from dotenv import dotenv_values
from pydantic import Field, SecretStr, ValidationInfo, field_validator, model_validator
from pydantic.fields import FieldInfo
from pydantic_settings import (
    BaseSettings,
    PydanticBaseSettingsSource,
    SettingsConfigDict,
)

# Later files win. A missing file is skipped, so outside a checkout only the environment and
# `.env` apply.
_ENV_FILES = ("deploy/dev.env", ".env")

# Settings that may be read from the file `YGG_<NAME>_FILE` names.
SECRET_FILE_SETTINGS = (
    "database_password",
    "s3_secret_access_key",
    "auth_pepper",
    "smtp_password",
    "metrics_token",
    "garage_admin_token",
    "export_worker_token",
    "open_projects_key",
    "llm_api_key",
)


class _SecretFiles(PydanticBaseSettingsSource):
    """``YGG_<NAME>_FILE``: the setting's value is the content of that file (one trailing line
    break removed). An empty file counts as unset, as an empty variable does."""

    def get_field_value(self, field: FieldInfo, field_name: str) -> tuple[Any, str, bool]:
        return None, field_name, False  # unused: __call__ reads every file itself

    def __call__(self) -> dict[str, Any]:
        values: dict[str, Any] = {}
        for name in SECRET_FILE_SETTINGS:
            variable = f"YGG_{name.upper()}"
            path = os.environ.get(f"{variable}_FILE")
            if not path:
                continue
            if os.environ.get(variable):
                raise ValueError(f"Set {variable} or {variable}_FILE, not both.")
            try:
                value = Path(path).read_text(encoding="utf-8")
            except OSError as exc:
                raise ValueError(f"{variable}_FILE: cannot read {path}: {exc.strerror}") from exc
            value = value.removesuffix("\n").removesuffix("\r")
            if value:
                values[name] = value
        return values


# Retention periods: unset takes the default, but an empty value means "keep for good",
# unlike every other setting, where an empty variable counts as unset.
RETENTION_SETTINGS = (
    "tombstone_retention_days",
    "project_request_retention_days",
    "demo_account_retention_days",
    "account_retention_days",
    "backup_retention_days",
)
DEMO_ACCOUNT_RETENTION_MIN = 30
"""The shortest period idle demo accounts may be kept, when their deletion is on."""
ACCOUNT_WARNING_DAYS = 30
"""How long before its deletion the person of an unused account is emailed (``unused_accounts``)."""
ACCOUNT_RETENTION_MIN = 90
"""The shortest period unused accounts may be kept: well above the warning."""


class _RetentionOff(PydanticBaseSettingsSource):
    """``YGG_TOMBSTONE_RETENTION_DAYS=`` (set, empty) turns that retention off (``0``).

    The environment wins over the ``.env`` files, as for the other sources; a non-empty value
    is left to them."""

    def __init__(self, settings_cls: type[BaseSettings], env_files: Any) -> None:
        super().__init__(settings_cls)
        if env_files is None:
            env_files = ()
        elif isinstance(env_files, (str, os.PathLike)):
            env_files = (env_files,)
        self._env_files: tuple[str | os.PathLike[str], ...] = tuple(env_files)

    def get_field_value(self, field: FieldInfo, field_name: str) -> tuple[Any, str, bool]:
        return None, field_name, False  # unused: __call__ resolves every setting itself

    def __call__(self) -> dict[str, Any]:
        environment: dict[str, str | None] = {
            key.upper(): value for key, value in os.environ.items()
        }
        files: list[dict[str, str | None]] = [
            {key.upper(): value for key, value in dotenv_values(path).items()}
            for path in reversed(self._env_files)
            if Path(path).is_file()
        ]
        values: dict[str, Any] = {}
        for name in RETENTION_SETTINGS:
            variable = f"YGG_{name.upper()}"
            raw: str | None = None
            for source in (environment, *files):
                if variable in source:
                    raw = source[variable] or ""
                    break
            if raw is not None and not raw.strip():
                values[name] = 0
        return values


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="YGG_",
        env_file=_ENV_FILES,
        env_ignore_empty=True,
        extra="ignore",
        frozen=True,
    )

    # --- Database -------------------------------------------------------------------------
    database_url: str = Field(
        "postgresql://ygg:ygg@127.0.0.1:5432/ygg",
        description="libpq connection URI of the PostgreSQL database.",
    )
    database_password: SecretStr | None = Field(
        None,
        description="Password of the database user, when database_url carries none "
        "(YGG_DATABASE_PASSWORD_FILE in production; libpq's PGPASSWORD works too).",
    )
    database_pool_min_size: int = Field(1, ge=0, description="Connections kept open.")
    database_pool_max_size: int = Field(10, ge=1, description="Upper bound on connections.")
    database_disk_path: Path | None = Field(
        None,
        description="A directory on the disk that holds the database, whose free space the "
        "console, the metrics and the superadmins' warnings report (`compose.yml` mounts the "
        "database's volume there, read-only). Unset: unknown.",
    )
    worker_alive_file: Path | None = Field(
        None,
        description="A file the job worker touches while the database has its heartbeats, for "
        "its container's health check (`ygg-admin check-worker`).",
    )

    # --- Object storage (any S3 API) ------------------------------------------------------
    s3_endpoint_url: str = Field(
        "http://127.0.0.1:3900",
        description="S3 endpoint the API itself uses (HEAD, DELETE, ListParts, bucket config).",
    )
    s3_public_endpoint_url: str | None = Field(
        None,
        description="S3 endpoint browsers reach; presigned URLs point here. "
        "Defaults to s3_endpoint_url.",
    )
    s3_region: str = Field("us-east-1", description="Region used for request signing.")
    s3_bucket: str = Field(
        "ygg-dev",
        description="Bucket holding all encrypted objects (`p/`) and, under the prefix "
        "`exports/`, export archives, the one plaintext exception (architecture §18), which "
        "backups and replication must exclude.",
    )
    s3_access_key_id: str = Field(description="S3 access key ID.")
    s3_secret_access_key: SecretStr = Field(description="S3 secret access key.")
    garage_admin_url: str | None = Field(
        None,
        description="Garage's admin API (`unix:/run/garage/admin.sock` or `http://host:3903`). "
        "Set, `ygg-admin storage-bootstrap` creates the bucket and imports the S3 key there "
        "before configuring the bucket (the production stack's single Garage node, with "
        "deploy/compose.garage.yml).",
    )
    garage_admin_token: SecretStr | None = Field(
        None, description="Bearer token of Garage's admin API (with garage_admin_url)."
    )
    s3_presign_expiry_seconds: int = Field(
        900, ge=1, le=604800, description="Lifetime of presigned upload URLs."
    )
    download_url_ttl_seconds: int = Field(
        300, ge=1, le=604800, description="Lifetime of presigned asset download URLs."
    )
    upload_multipart_threshold_bytes: int = Field(
        64 * 2**20,
        ge=1,
        description="Assets of at least this many bytes upload in parts (64 MiB by default); "
        "smaller ones with one PUT.",
    )
    upload_part_size_bytes: int = Field(
        16 * 2**20,
        ge=5 * 2**20,
        le=5 * 2**30,
        description="Size of every multipart part but the last (16 MiB by default; S3 allows "
        "5 MiB to 5 GiB). With S3's 10,000 parts it also caps the size of one asset.",
    )
    pending_asset_ttl_seconds: int = Field(
        86400,
        ge=120,
        description="Seconds after its last upload URLs were issued that a pending asset counts "
        "as abandoned: the purge sweep deletes it, its object and the quota it held (one day by "
        "default; it must exceed the lifetime of upload URLs by a minute).",
    )

    # --- Retention ------------------------------------------------------------------------
    # Tombstones and requests: defaults by the owner's decision; idle demo accounts: kept unless
    # set. `0`, or the variable set to an empty value (`_RetentionOff`), keeps everything for
    # good: both read as None.
    tombstone_retention_days: int | None = Field(
        90,
        ge=0,
        description="Days deleted patients, studies, series, assets and annotations are kept "
        "as tombstones (encrypted metadata included) before their rows are deleted for good "
        "(90 by default; at least 2). Clients that last synced longer ago list everything "
        "again (410 `sync-expired`). 0 or an empty value: tombstones are kept for good.",
    )
    project_request_retention_days: int | None = Field(
        365,
        ge=0,
        description="Days approved and declined project requests (the requester's name, "
        "institution and email) are kept after the decision (365 by default). 0 or an empty "
        "value: kept for good.",
    )
    demo_account_retention_days: int | None = Field(
        None,
        ge=0,
        description="Days a demo account (one that signed up on its own) is kept after its last "
        "sign-in or session, when it is a member of no project (an invitation counts), has no "
        "join request waiting and is not suspended; then the daily sweep deletes it, audited "
        "(`user.purge`). Standard accounts are never deleted. Unset, 0 or an empty value (the "
        "default): demo accounts are kept for good. At least 30 when set.",
    )
    account_retention_days: int | None = Field(
        None,
        ge=0,
        description="Days an account of any tier is kept after its last sign-in or use when it "
        "is in no project but demo ones and has no invitation waiting; its person is emailed 30 "
        "days before, and no account goes without that email. Never a superadmin's or a "
        "suspended one. Unset, 0 or an empty value (the default): kept for good. At least 90 "
        "when set. Nobody is emailed and nothing is deleted before "
        "YGG_ACCOUNT_RETENTION_APPLY is on too: until then the daily sweep only counts them, "
        "and `ygg-admin unused-accounts` lists them. YGG_DEMO_ACCOUNT_RETENTION_DAYS, if set, "
        "still applies to demo accounts by itself.",
    )
    account_retention_apply: bool = Field(
        False,
        description="Email and delete unused accounts (YGG_ACCOUNT_RETENTION_DAYS). Off by "
        "default: they are only listed.",
    )
    backup_retention_days: int | None = Field(
        None,
        ge=0,
        description="Days `ygg-admin backup --prune` keeps the past in its directory: the dumps "
        "it replaces, and the files of objects deleted since. Unset, 0 or an empty value (the "
        "default): only the last state is kept, for a tool that keeps past versions of the "
        "directory itself.",
    )

    # --- Processors -----------------------------------------------------------------------
    processor_lease_seconds: int = Field(
        120,
        ge=4,
        le=3600,
        description="How long a job's lease lasts without a heartbeat; processors are asked to "
        "send one every quarter of it.",
    )
    session_idle_seconds: int = Field(
        300,
        ge=5,
        le=86_400,
        description="How long an interactive session stays open without a message from "
        "its member; a queued session whose member has been away that long is cancelled.",
    )
    processor_download_url_ttl_seconds: int = Field(
        3600,
        ge=60,
        le=604800,
        description="Lifetime of the presigned GET URLs a lease lists; the contract has no way "
        "to renew them, so they outlast a typical job.",
    )

    # --- Exports (architecture §18) -------------------------------------------------------
    export_max_active: int = Field(
        2,
        ge=1,
        description="Unfinished (queued or leased) exports a project may have at once; "
        "starting another answers `too-many-exports`.",
    )
    export_draft_ttl_hours: int = Field(
        24,
        ge=1,
        description="Hours an export draft may wait to be started before it is deleted.",
    )
    export_build_timeout_hours: int = Field(
        72,
        ge=1,
        le=24 * 30,
        description="Hours a started export may take to become ready; the export sweep fails it "
        "after that. Multipart uploads under `exports/` older than this are aborted.",
    )
    export_download_url_ttl_seconds: int = Field(
        300,
        ge=60,
        le=3600,
        description="Lifetime of the presigned GET a link redirects to (5 minutes by default, "
        "an hour at most), never past the export's expiry; every request through the link signs "
        "a fresh one. A download keeps going once started; a URL already issued outlives the "
        "link's revocation and skips its code for this long (review finding R1-L12).",
    )
    export_part_max_bytes: int = Field(
        50 * 2**30,
        ge=64 * 2**20,
        le=5 * 2**40,
        description="Bytes of input an export worker packs into one archive part before it "
        "starts the next (50 GiB); each part is a complete zip. Sent with every lease.",
    )
    export_part_max_entries: int = Field(
        100_000,
        ge=16,
        le=10_000_000,
        description="Zip entries an export worker writes into one archive part before it starts "
        "the next; bounds the central directory the worker holds in memory. Sent with every lease.",
    )
    export_link_misses_per_minute: int = Field(
        9,
        ge=1,
        description="Requests for unknown link tokens, or with a wrong code for a protected link, "
        "one client may make per minute, and wrong codes one protected link takes per minute; the "
        "next answers 429.",
    )
    export_worker_token: SecretStr | None = Field(
        None,
        min_length=32,
        description="The hosting server's export worker's token: with it the bundled "
        "worker announces its keys and acts for the registrations that name them. Unset, no "
        "bundled worker can announce itself; projects use institution-run workers only.",
    )

    open_projects_key: SecretStr | None = Field(
        None,
        description="The server's X25519 escrow private key (64 hex digits) for open projects, "
        "which are not end-to-end encrypted (spec §8): their admins wrap every epoch key to its "
        "public key, and the API wraps the project key to members from it. Unset, no project can "
        "be made open. Never change it once a project is open: that project's key could no "
        "longer be handed out by the server.",
    )

    # --- HTTP -----------------------------------------------------------------------------
    web_origins: list[str] = Field(
        ["http://localhost:5173"],
        description="Origins the web app is served from. The bucket CORS rules allow them.",
    )
    max_request_bytes: int = Field(
        16 * 2**20,
        ge=2**20,
        description="Largest request body the API reads (16 MiB by default); larger ones get "
        "413. Bulk bytes go to object storage through presigned URLs, never through the API.",
    )
    api_cors_origins: list[str] = Field(
        [],
        description="Cross-origin callers the API answers with CORS headers. Development "
        "only: the web app reaches the API on its own origin (the Vite proxy in development).",
    )

    # --- Authentication -------------------------------------------------------------------
    auth_pepper: SecretStr = Field(
        description="Server secret (at least 32 characters) keying the OTP code hashes and the "
        "encryption of codes waiting in the email queue and of authenticator apps' secrets. "
        "Changing it invalidates pending codes, and every authenticator app: their owners then "
        "sign in with a recovery code.",
        min_length=32,
    )
    otp_ttl_seconds: int = Field(600, ge=60, description="Lifetime of an email code.")
    otp_max_attempts: int = Field(
        5, ge=1, description="Wrong guesses that burn an email code (each live code counts them)."
    )
    otp_failures_per_day: int = Field(
        10,
        ge=1,
        description="Failed code checks one address may have per UTC day, across all its codes, "
        "before each further failure delays the next check (1 minute, doubling up to "
        "otp_failure_max_delay_seconds).",
    )
    otp_failure_max_delay_seconds: int = Field(
        3600,
        ge=60,
        description="Longest delay a failed code check past the daily budget imposes.",
    )
    rate_limit_window_seconds: int = Field(
        3600, ge=1, description="Fixed window over which the rate limits below are counted."
    )
    otp_requests_per_email: int = Field(
        5,
        ge=1,
        description="Email codes one address may request per window from one client network "
        "(an IPv4 address or an IPv6 /64).",
    )
    otp_requests_per_email_total: int = Field(
        20,
        ge=1,
        description="Email codes one address may request per window from all networks together.",
    )
    auth_requests_per_ip: int = Field(
        30,
        ge=1,
        description="Unauthenticated sign-in requests (codes requested, codes "
        "checked) one client may make per window, counted per kind. A client is its IPv4 "
        "address or its IPv6 /64.",
    )
    site_url: str | None = Field(
        None,
        pattern=r"^https?://[^/?#]+(/[^?#]*)?$",
        description="The landing site and docs (the same YGG_SITE_URL compose gives Caddy). Set, "
        "the web app links its terms of use (`/terms/`) and privacy notice (`/privacy/`) from "
        "the footer, sign-in and the request form; unset, it shows neither link.",
    )
    terms_url: str | None = Field(
        None,
        pattern=r"^https://[^/?#]+(/[^?#]*)?$",
        description="The terms of use, where the institution publishes its own: links "
        "there instead of `/terms/` on `YGG_SITE_URL`. Set for an installation whose legal "
        "texts live elsewhere than the landing site.",
    )
    privacy_url: str | None = Field(
        None,
        pattern=r"^https://[^/?#]+(/[^?#]*)?$",
        description="The privacy notice, where the institution publishes its own: links "
        "there instead of `/privacy/` on `YGG_SITE_URL`, for example the notice its data "
        "protection officer maintains with the institution's other notices.",
    )
    institution_name: str | None = Field(
        None,
        min_length=1,
        max_length=200,
        pattern=r"^[^\x00-\x1f\x7f]+$",
        description="The institution that runs this installation for its own projects (spec "
        '§16), for example "AImageLab, University of Modena and Reggio Emilia". The web app '
        "shows it in the header, on sign-in, in the About box and on the processor catalog's "
        'badges ("Offered by …"), and emails name it; unset, the installation names no '
        "institution.",
    )
    operator_email: str | None = Field(
        None,
        max_length=254,
        pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$",
        description="Where people write to the operator of this installation (the landing "
        "site's terms name the same address). The web app names it wherever it says to ask the "
        "operator (a lost phone, the only admin who lost their keys, a full project); unset, "
        "it names no address.",
    )
    # The operator's details in the bundled legal texts, which the landing site's build prints. The
    # API only asks whether they are set (`legal_texts`).
    operator: str | None = Field(
        None, description="The institution that runs this installation, as the legal texts name it."
    )
    operator_address: str | None = Field(None, description="Its postal address.")
    operator_courts: str | None = Field(
        None, description="The courts with jurisdiction over the terms of use."
    )
    privacy_eu: bool | None = Field(
        None,
        description="Whether the operator is in the European Union. Yes: the bundled privacy "
        "notice, a template under the GDPR, is published once every YGG_PRIVACY_* detail is set. "
        "No: it never is, and YGG_PRIVACY_URL names the operator's own notice. Unset counts as "
        "yes. While a legal text is missing, public sign-up stays closed and the console says "
        "what to set.",
    )
    privacy_dpo: str | None = Field(None, description="The data protection officer's contact.")
    privacy_basis_research: str | None = Field(None, description="Legal basis: project data.")
    privacy_basis_accounts: str | None = Field(None, description="Legal basis: accounts.")
    privacy_basis_requests: str | None = Field(None, description="Legal basis: project requests.")
    privacy_basis_security: str | None = Field(None, description="Legal basis: security.")
    privacy_account_retention: str | None = Field(
        None,
        description="What happens to an account no project uses. Not needed, nor used, while the "
        "server deletes them itself (YGG_ACCOUNT_RETENTION_DAYS and YGG_ACCOUNT_RETENTION_APPLY).",
    )
    privacy_log_retention: str | None = Field(None, description="How long logs are kept.")
    privacy_backup_retention: str | None = Field(
        None,
        description="How long backups are kept: at least YGG_BACKUP_RETENTION_DAYS, which states "
        "it when this is unset.",
    )
    privacy_hosting: str | None = Field(None, description="Where the service runs.")
    privacy_email_provider: str | None = Field(None, description="Who sends its email.")
    default_locale: Literal["en", "it"] = Field(
        "en",
        description="The language of emails to people who have not chosen one in the app and "
        "whose request named none: `en` or `it`.",
    )
    project_requests: bool = Field(
        True,
        description="Whether the public project request form is open. Turn it off on "
        "installations that take no requests: superadmins then create projects themselves.",
    )
    project_requests_reply_to: str | None = Field(
        None,
        min_length=3,
        max_length=320,
        pattern=r"^[^\x00-\x1f\x7f]+$",
        description="The mailbox that reads requesters' answers: the Reply-To of the emails a "
        "superadmin sends to ask a requester for details (an operators' address, for example "
        '"Yggdrasil projects <projects@ygg.example.org>"). Unset, the console cannot ask for '
        "details, since the sender (YGG_SMTP_FROM) usually takes no replies.",
    )
    project_requests_per_ip: int = Field(
        10,
        ge=1,
        description="Project requests one client (IPv4 address or IPv6 /64) may submit per window.",
    )
    project_requests_per_email: int = Field(
        3, ge=1, description="Project requests one verified address may submit per window."
    )
    public_sign_up: bool = Field(
        False,
        description="Whether anyone may create a demo account on their own (spec §9): an email "
        "code, a proof of work the browser solves, then the profile and research-use terms. Off "
        'by default; the landing page shows "Try the demo" only when its build sets the same '
        "variable.",
    )
    sign_up_per_ip: int = Field(
        3,
        ge=1,
        description="Demo accounts one client (IPv4 address or IPv6 /64) may create per UTC day.",
    )
    sign_up_per_day: int = Field(
        100,
        ge=1,
        description="Demo accounts the whole instance may create per UTC day; past it, sign-up "
        "answers 429 until the next day.",
    )
    demo_downloads_per_day: int = Field(
        20_000,
        ge=1,
        description="Images (asset download URLs) a demo account may fetch per UTC day from the "
        "demo projects it visits without being a member; past it, 429 until the next day.",
    )
    invitations_per_project_per_day: int = Field(
        200,
        ge=1,
        description="Invitations (each one an email) a project may send per UTC day; past it, "
        "429 until the next day. Raise it for a large onboarding.",
    )
    invitations_per_admin_per_day: int = Field(
        100,
        ge=1,
        description="Invitations one admin may send per UTC day, across their projects.",
    )
    sign_up_proof_difficulty: int = Field(
        100_000,
        ge=1,
        le=100_000_000,
        description="The proof of work's search space before a sign-up code is sent: the "
        "browser tries on average half this many SHA-256 hashes (about a second at 100000).",
    )
    access_token_ttl_seconds: int = Field(600, ge=30, description="Lifetime of an access token.")
    session_idle_ttl_seconds: int = Field(
        1209600,
        ge=600,
        description="A session not refreshed for this long ends (14 days by default).",
    )
    session_max_ttl_seconds: int = Field(
        2592000,
        ge=600,
        description="A session ends this long after it was opened, however often it is "
        "refreshed (30 days by default); then its device signs in again. Refreshes never push "
        "a session's end past it (an absolute timeout besides the idle one, ASVS 3.3).",
    )
    session_forgotten_ttl_seconds: int = Field(
        43200,
        ge=600,
        description='A session opened without "Remember this browser" ends this long after it was '
        "opened (12 hours by default), if the browser is not closed before.",
    )
    second_step_grace_days: int = Field(
        30,
        ge=0,
        description="Days an admin has to turn on the second sign-in step, counted from the first "
        "time they use Yggdrasil as one (the upgrade that introduced it gave everyone who was one "
        "30 days).",
    )
    refresh_grace_seconds: int = Field(
        30,
        ge=0,
        description="How long a just-rotated refresh token still works, for concurrent "
        "refreshes. Presenting it later revokes the session.",
    )

    # --- Email (SMTP) ---------------------------------------------------------------------
    smtp_host: str = Field("127.0.0.1", description="SMTP server.")
    smtp_port: int = Field(1025, ge=1, le=65535, description="SMTP port.")
    smtp_security: Literal["none", "starttls", "tls"] = Field(
        "none", description="Transport security: plain (development only), STARTTLS or TLS."
    )
    smtp_username: str | None = Field(None, description="SMTP user, if the server needs one.")
    smtp_password: SecretStr | None = Field(None, description="SMTP password.")
    smtp_from: str = Field(
        "Yggdrasil <no-reply@localhost>", description="From header of outgoing email."
    )

    # --- Monitoring -----------------------------------------------------------------------
    metrics_token: SecretStr | None = Field(
        None,
        min_length=32,
        description="Bearer token Prometheus sends to scrape /metrics. Unset, /metrics answers "
        "404; serve it only on an internal network either way.",
    )

    # --- LLM assistant ----------------------------------------------------------------------
    llm_provider: Literal["anthropic", "openai"] | None = Field(
        None,
        description='The language model behind the setup wizard\'s "Describe your project" '
        "(architecture §40): `anthropic` (the Messages API) or `openai` (any OpenAI-compatible "
        "chat completions API: OpenAI, Azure OpenAI's v1 endpoint, OpenRouter, DeepSeek, "
        "Mistral, Ollama, vLLM). Unset, the assistant is off and no text leaves the "
        "installation. Set, what project admins type there, and their setup draft, go to that "
        "provider; never patient data. A superadmin may set the endpoint in the console instead "
        "(Settings, `instance.installation`), which takes precedence over these settings.",
    )
    llm_base_url: str | None = Field(
        None,
        pattern=r"^https?://[^\s/?#@]+(/[^\s?#]*)?$",
        description="The provider's API base URL: for `anthropic` the host "
        "(https://api.anthropic.com by default), for `openai` the base the chat completions "
        "path follows (https://api.openai.com/v1 by default; http://ollama:11434/v1 for a "
        "local Ollama).",
    )
    llm_model: str | None = Field(
        None,
        min_length=1,
        max_length=200,
        description="The model the provider runs (for example claude-opus-5-5); required with "
        "YGG_LLM_PROVIDER.",
    )
    llm_api_key: SecretStr | None = Field(
        None,
        description="The provider's API key (YGG_LLM_API_KEY_FILE in production). Required for "
        "`anthropic`; optional for `openai`, where a local server may need none.",
    )
    llm_max_tokens: int = Field(
        16000, ge=1000, le=128000, description="Longest answer the model may write per turn."
    )
    llm_token_limit_field: Literal["max_tokens", "max_completion_tokens"] = Field(
        "max_tokens",
        description="For `openai`: the request field that carries YGG_LLM_MAX_TOKENS. "
        "`max_completion_tokens` for OpenAI's and Azure's reasoning models, which refuse "
        "`max_tokens`.",
    )
    llm_timeout_seconds: int = Field(
        180, ge=10, le=900, description="How long one turn may take before it fails."
    )
    llm_turns_per_day: int = Field(
        200,
        ge=1,
        description="Turns (model calls) one account may make a UTC day; the next answers 429.",
    )
    llm_max_turns: int = Field(
        16,
        ge=2,
        le=64,
        description="Turns one conversation may take (each tool round is one); the next is "
        "refused.",
    )

    # --- Logging --------------------------------------------------------------------------
    otel_endpoint: str | None = Field(
        None,
        pattern=r"^https?://[^\s/?#@]+(/[^\s?#]*)?$",
        description="Base URL of an OpenTelemetry collector's OTLP/HTTP receiver "
        "(http://otel-collector:4318). Set, the API and the job worker export traces and "
        "metrics to it; unset, they export nothing. Spans and metrics carry route "
        "templates, operation IDs, task names, status codes, error classes and durations, "
        "never paths, queries, bodies, arguments or messages.",
    )
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = Field(
        "INFO", description="Minimum level of the JSON logs written to stderr."
    )

    @classmethod
    def settings_customise_sources(
        cls,
        settings_cls: type[BaseSettings],
        init_settings: PydanticBaseSettingsSource,
        env_settings: PydanticBaseSettingsSource,
        dotenv_settings: PydanticBaseSettingsSource,
        file_secret_settings: PydanticBaseSettingsSource,
    ) -> tuple[PydanticBaseSettingsSource, ...]:
        # Files rank with the environment, above the .env files of a checkout.
        return (
            init_settings,
            _RetentionOff(settings_cls, getattr(dotenv_settings, "env_file", _ENV_FILES)),
            env_settings,
            _SecretFiles(settings_cls),
            dotenv_settings,
            file_secret_settings,
        )

    @property
    def presign_endpoint_url(self) -> str:
        return self.s3_public_endpoint_url or self.s3_endpoint_url

    @property
    def database_dsn(self) -> str:
        """``database_url`` with ``database_password`` in it, when that is set."""
        if self.database_password is None:
            return self.database_url
        parts = urlsplit(self.database_url)
        user = parts.netloc.rpartition("@")[0]
        host = parts.netloc.rpartition("@")[2]
        secret = quote(self.database_password.get_secret_value(), safe="")
        return urlunsplit(parts._replace(netloc=f"{user}:{secret}@{host}"))

    @field_validator(*RETENTION_SETTINGS, mode="after")
    @classmethod
    def _zero_keeps_everything(cls, value: int | None, info: ValidationInfo) -> int | None:
        if value == 0:
            return None
        if value is not None and info.field_name == "tombstone_retention_days" and value < 2:
            # The sync horizon is one day inside the period.
            raise ValueError("YGG_TOMBSTONE_RETENTION_DAYS must be 0 (keep) or at least 2.")
        if (
            value is not None
            and info.field_name == "demo_account_retention_days"
            and value < DEMO_ACCOUNT_RETENTION_MIN
        ):
            raise ValueError(
                "YGG_DEMO_ACCOUNT_RETENTION_DAYS must be 0 (keep) or at least "
                f"{DEMO_ACCOUNT_RETENTION_MIN}."
            )
        if (
            value is not None
            and info.field_name == "account_retention_days"
            and value < ACCOUNT_RETENTION_MIN
        ):
            raise ValueError(
                f"YGG_ACCOUNT_RETENTION_DAYS must be 0 (keep) or at least {ACCOUNT_RETENTION_MIN}."
            )
        return value

    @field_validator("open_projects_key", mode="after")
    @classmethod
    def _escrow_key(cls, value: SecretStr | None) -> SecretStr | None:
        if value is not None and re.fullmatch(r"[0-9a-f]{64}", value.get_secret_value()) is None:
            raise ValueError("YGG_OPEN_PROJECTS_KEY must be 64 lowercase hex digits (32 bytes).")
        return value

    @field_validator("operator_email", mode="before")
    @classmethod
    def _operator_email(cls, value: object) -> object:
        """Surrounding blanks dropped; a blank address is no address."""
        if isinstance(value, str):
            return value.strip() or None
        return value

    @field_validator("institution_name", mode="before")
    @classmethod
    def _institution_name(cls, value: object) -> object:
        """Surrounding blanks dropped; a blank name is no name."""
        if isinstance(value, str):
            value = " ".join(value.split())
            return value or None
        return value

    @model_validator(mode="after")
    def _one_database_password(self) -> Self:
        if self.database_password is not None:
            parts = urlsplit(self.database_url)
            if parts.scheme not in ("postgresql", "postgres") or "@" not in parts.netloc:
                raise ValueError(
                    "YGG_DATABASE_PASSWORD needs YGG_DATABASE_URL as a URI with a user "
                    "(postgresql://user@host/db)."
                )
            if ":" in parts.netloc.rpartition("@")[0]:
                raise ValueError("YGG_DATABASE_URL already carries a password; drop one of them.")
        return self

    @model_validator(mode="after")
    def _llm_complete(self) -> Self:
        if self.llm_provider is None:
            return self
        if self.llm_model is None:
            raise ValueError("YGG_LLM_PROVIDER needs YGG_LLM_MODEL.")
        if self.llm_provider == "anthropic" and self.llm_api_key is None:
            raise ValueError("YGG_LLM_PROVIDER=anthropic needs YGG_LLM_API_KEY (or its _FILE).")
        return self

    @model_validator(mode="after")
    def _garage_admin_with_token(self) -> Self:
        if self.garage_admin_url is not None and self.garage_admin_token is None:
            raise ValueError("YGG_GARAGE_ADMIN_URL needs YGG_GARAGE_ADMIN_TOKEN (or its _FILE).")
        return self

    @model_validator(mode="after")
    def _pending_assets_outlive_their_urls(self) -> Self:
        """An abandoned upload is swept only once every URL issued for it has expired."""
        if self.pending_asset_ttl_seconds < self.s3_presign_expiry_seconds + 60:
            raise ValueError(
                f"YGG_PENDING_ASSET_TTL_SECONDS ({self.pending_asset_ttl_seconds}) must exceed "
                f"YGG_S3_PRESIGN_EXPIRY_SECONDS ({self.s3_presign_expiry_seconds}) by at least "
                "60 seconds."
            )
        return self

    @model_validator(mode="after")
    def _storage_host_outside_the_app_host(self) -> Self:
        """Refuse an S3 host that is the web app's host or a name under it (H1).

        Browsers open presigned URLs on that host. If it were the app's, a page served from it (one
        stored-XSS bug in the storage stack) would act as the app; under it, it could set cookies
        for the app's domain.
        """
        host = _host(self.presign_endpoint_url)
        for app in map(_host, self.web_origins):
            if host == app or host.endswith(f".{app}"):
                raise ValueError(
                    f"The S3 host browsers reach ({host}) must not be the app's host ({app}) "
                    "or a subdomain of it: serve storage from a separate domain, e.g. "
                    "https://ygg-data.example.net for an app at ygg.example.org "
                    "(YGG_S3_PUBLIC_ENDPOINT_URL, or YGG_S3_URL in deploy/.env)."
                )
        return self

    @property
    def app_host(self) -> str:
        """The web app's host name."""
        return _host(self.web_origins[0])


def _host(url: str) -> str:
    return (urlsplit(url).hostname or "").rstrip(".")


@lru_cache
def get_settings() -> Settings:
    return Settings()
