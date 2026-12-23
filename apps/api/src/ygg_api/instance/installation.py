"""Installation settings a superadmin sets in the console (owner, 2026-12-19; architecture §40).

A self-hosted installation should not need a long `.env`: a superadmin sets it up from the
console's Settings page. Each group of settings (`llm`, `dictation`) is one row of
`instance_settings`, applied as a whole so that an endpoint and its key always change together.

**The LLM endpoint** takes precedence over the environment. The environment and its secret files
stay the bootstrap and the fallback: a group not set here takes the environment's values, or the
defaults, so an installation configured by `.env` alone behaves as before. Each group reports
where its values come from (`default`, `environment` or `set-here`, with who and when), can be
reset to the environment (`DELETE`), and its last change undone once (`…/undo`).

**API keys** entered here are sealed with AES-256-GCM under a key derived from the server's
`YGG_AUTH_PEPPER`, which every installation already has: `HMAC-SHA256(pepper,
"instance-setting-secret")`, the associated data naming the group (`ygg-instance-setting\\0llm`),
so a sealed key cannot be moved to another group. They are never returned (only whether one is
set and its last four characters), never logged, and never written to the audit chain. Changing
the pepper makes them unreadable: the page then says so and asks for the key again. Changing the
model or the limits never asks for the key, wherever it came from; a kept key follows its
endpoint only while the base URL stays the same (otherwise the console could send it to a new
address). A key kept from the environment stays there: the row only says so (`"key":
"environment"`), so the key is never copied into the database, a key rotated in the environment
applies here too, and it is used only while the environment names the row's own address.

**Test connection** makes one minimal call with the settings being edited, superadmins only and
rate-limited; nothing of it is stored. For the LLM, a tiny prompt that must come back with one
tool call, since every purpose relies on tool use.

**The dictation processor** (owner, 2026-12-23, replacing an external speech-to-text endpoint that
nothing used) is one entry of the processor catalog that transcribes and that this installation
runs. Choosing it gives it nothing: the catalog marks the entry (`GET /v1/processor-catalog`,
`dictation`), and the browser of a project's admin adds it to that project, signed as any
processor is. An entry withdrawn or deleted since stays named here, and is offered to nobody.

Every change is written to the instance audit chain: who, which group, what (provider, model,
whether the key was replaced or removed), never a secret.
"""

import base64
import hmac
import os
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Annotated, Any, Literal, NamedTuple

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import APIRouter, Depends
from pydantic import Field, SecretStr, StringConstraints
from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ygg_api import audit
from ygg_api.auth import ratelimit
from ygg_api.auth.models import User
from ygg_api.auth.sessions import AppSettings, Auth, Superadmin
from ygg_api.db import Session
from ygg_api.errors import ProblemError
from ygg_api.instance.models import DICTATION, InstanceSetting
from ygg_api.llm import providers
from ygg_api.llm.providers import ProviderFailure, Tool
from ygg_api.llm.turns import ConversationMessage, TextBlock, ToolUseBlock
from ygg_api.processors.catalog import transcribes
from ygg_api.processors.models import CatalogEntry, Processor, ProcessorStatus
from ygg_api.schema import ApiModel
from ygg_api.settings import Settings

router = APIRouter(prefix="/admin/settings", tags=["admin"])

LLM = "llm"

ENVIRONMENT_KEY = "environment"
"""A row's `key`: the environment's key, used from there and never copied into the row."""

LlmPreset = Literal["anthropic", "openai", "openrouter", "mistral", "custom"]
PRESET_URLS: dict[str, str] = {
    "anthropic": providers.ANTHROPIC_BASE_URL,
    "openai": providers.OPENAI_BASE_URL,
    "openrouter": "https://openrouter.ai/api/v1",
    "mistral": "https://api.mistral.ai/v1",
}
"""Each preset's base URL, locked in the console. Every preset but Anthropic speaks the
OpenAI-compatible chat completions API (the `openai` adapter); so does `custom`."""

Source = Literal["default", "environment", "set-here"]

TESTS_PER_HOUR = 30
"""Connection tests one superadmin may run per hour."""
TEST_TIMEOUT_SECONDS = 60
TEST_MAX_TOKENS = 1000
"""The smallest answer length the settings allow: enough for one tool call, even for a model
that reasons first."""

BaseUrl = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, max_length=500, pattern=r"^https?://[^\s/?#@]+(/[^\s?#]*)?$"
    ),
]
"""http or https, no credentials (`user@`), no query or fragment."""
ModelId = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=200, pattern=r"^[^\x00-\x1f\x7f]+$"
    ),
]
ApiKey = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=500, pattern=r"^[!-~]+$"),
]
"""Printable ASCII without spaces, as every provider's keys are."""


# --- Sealing ----------------------------------------------------------------------------------


def _sealing_key(settings: Settings) -> bytes:
    return hmac.digest(
        settings.auth_pepper.get_secret_value().encode(), b"instance-setting-secret", "sha256"
    )


def _aad(name: str) -> bytes:
    return f"ygg-instance-setting\0{name}".encode()


def seal(settings: Settings, name: str, secret: str) -> bytes:
    nonce = os.urandom(12)
    return nonce + AESGCM(_sealing_key(settings)).encrypt(nonce, secret.encode(), _aad(name))


def unseal(settings: Settings, name: str, sealed: bytes) -> str | None:
    """The secret, or None when it cannot be opened (the pepper changed since)."""
    try:
        return AESGCM(_sealing_key(settings)).decrypt(sealed[:12], sealed[12:], _aad(name)).decode()
    except InvalidTag, ValueError:
        return None


# --- What the console reads -------------------------------------------------------------------


class KeyState(ApiModel):
    """An API key, never returned: whether one is set, and its last four characters."""

    set: bool
    last4: str | None = None
    unreadable: bool = False
    """Stored, but it cannot be opened: the server's pepper changed. Enter the key again."""
    from_environment: bool = False
    """The key is the environment's. With `set` false: the settings made here rely on it, but the
    environment no longer has a key for this address. Enter one."""


class LlmLimits(ApiModel):
    max_tokens: Annotated[int, Field(ge=1000, le=128000)] = 16000
    """Longest answer the model may write per turn."""
    token_limit_field: Literal["max_tokens", "max_completion_tokens"] = "max_tokens"  # noqa: S105
    """For OpenAI-compatible endpoints: the request field carrying `maxTokens`."""
    timeout_seconds: Annotated[int, Field(ge=10, le=900)] = 180
    turns_per_day: Annotated[int, Field(ge=1, le=100_000)] = 200
    """Model calls one account may make per UTC day."""
    max_turns: Annotated[int, Field(ge=2, le=64)] = 16
    """Turns one conversation may take."""


class LlmValues(ApiModel):
    provider: LlmPreset | None
    """Null: the assistant is off."""
    base_url: str | None
    model: str | None
    api_key: KeyState
    limits: LlmLimits


class SetBy(ApiModel):
    id: uuid.UUID | None
    """Null once the account is deleted."""
    name: str


class SettingChanged(ApiModel):
    """Who set the group here, and when."""

    by: SetBy | None
    at: datetime


class LlmSetting(ApiModel):
    source: Source
    value: LlmValues
    """What applies now."""
    environment: LlmValues | None
    """What the environment provides (null: nothing, the defaults apply when not set here)."""
    changed: SettingChanged | None
    """Set when `source` is `set-here`."""
    undoable: bool
    """The last change can be undone (`POST …/undo`)."""


class DictationProcessor(ApiModel):
    """A catalog entry that transcribes, as the installation's dictation processor or one that
    could be."""

    entry: uuid.UUID
    name: str
    version: str
    state: Literal["offered", "not-run-here", "withdrawn"]
    """`offered`: projects can add it. `not-run-here`: the entry names no public keys, so an
    admin's browser cannot register it. `withdrawn`: no longer in the catalog (or deleted from
    it); projects that added it keep it."""
    projects: int
    """Projects with an active registration of it."""
    last_seen_at: datetime | None
    """When it last reached the server, for the catalog or for any project; null: never."""


class DictationSetting(ApiModel):
    processor: DictationProcessor | None
    """Null: none chosen."""
    choices: list[DictationProcessor]
    """The entries offered to every project that transcribe, by name; those `not-run-here`
    cannot be chosen."""
    changed: SettingChanged | None
    undoable: bool


class InstallationSettings(ApiModel):
    llm: LlmSetting
    dictation: DictationSetting


# --- What the console sends -------------------------------------------------------------------


class LlmApply(ApiModel):
    """The LLM endpoint, applied as a whole. `apiKey` replaces the key; absent, the key that
    applies now (set here or the environment's) is kept while the base URL stays the same."""

    provider: LlmPreset | None
    """Null turns the assistant off."""
    base_url: BaseUrl | None = None
    """Required for `custom`; otherwise a preset's own URL (or nothing), or the one that preset
    already has in the environment (a gateway)."""
    model: ModelId | None = None
    api_key: ApiKey | None = None
    remove_api_key: bool = False
    limits: LlmLimits = Field(default_factory=LlmLimits)


class DictationApply(ApiModel):
    entry: uuid.UUID | None
    """The catalog entry; null for none."""


# --- Resolution -------------------------------------------------------------------------------


def preset_of(provider: str | None, base_url: str | None) -> LlmPreset | None:
    """The console's preset for the environment's adapter and base URL (the environment names
    only the adapter): `anthropic` is always the Anthropic preset (its base URL may be a
    gateway); an OpenAI-compatible URL that is a preset's own is that preset, any other
    `custom`."""
    if provider is None:
        return None
    if provider == "anthropic":
        return "anthropic"
    url = (base_url or providers.OPENAI_BASE_URL).rstrip("/")
    for preset, preset_url in PRESET_URLS.items():
        if preset != "anthropic" and url == preset_url:
            return preset  # type: ignore[return-value]
    return "custom"


def adapter_of(preset: str) -> Literal["anthropic", "openai"]:
    return "anthropic" if preset == "anthropic" else "openai"


def _key_state(
    key: SecretStr | None, unreadable: bool = False, from_environment: bool = False
) -> KeyState:
    if unreadable:
        return KeyState(set=True, unreadable=True)
    if key is None:
        return KeyState(set=False, from_environment=from_environment)
    secret = key.get_secret_value()
    return KeyState(
        set=True,
        last4=secret[-4:] if len(secret) >= 8 else None,
        from_environment=from_environment,
    )


def _env_limits(settings: Settings) -> LlmLimits:
    return LlmLimits(
        max_tokens=settings.llm_max_tokens,
        token_limit_field=settings.llm_token_limit_field,
        timeout_seconds=settings.llm_timeout_seconds,
        turns_per_day=settings.llm_turns_per_day,
        max_turns=settings.llm_max_turns,
    )


@dataclass(frozen=True)
class Llm:
    """The LLM group as it applies, its key included (never leaves the server)."""

    source: Source
    preset: LlmPreset | None
    base_url: str | None
    model: str | None
    key: SecretStr | None
    key_unreadable: bool
    limits: LlmLimits
    key_from_environment: bool = False
    """The key is the environment's, or was meant to be (then `key` is None)."""
    adapter: Literal["anthropic", "openai"] | None = None
    """The adapter: the environment's own (`YGG_LLM_PROVIDER`), else the preset's."""

    def values(self) -> LlmValues:
        return LlmValues(
            provider=self.preset,
            base_url=self.base_url,
            model=self.model,
            api_key=_key_state(self.key, self.key_unreadable, self.key_from_environment),
            limits=self.limits,
        )

    def apply_to(self, settings: Settings) -> Settings:
        """`settings` with this group's values: what the provider layer reads."""
        return settings.model_copy(
            update={
                "llm_provider": (self.adapter or adapter_of(self.preset)) if self.preset else None,
                "llm_base_url": self.base_url,
                "llm_model": self.model,
                "llm_api_key": self.key,
                "llm_max_tokens": self.limits.max_tokens,
                "llm_token_limit_field": self.limits.token_limit_field,
                "llm_timeout_seconds": self.limits.timeout_seconds,
                "llm_turns_per_day": self.limits.turns_per_day,
                "llm_max_turns": self.limits.max_turns,
            }
        )


def env_llm(settings: Settings) -> Llm:
    preset = preset_of(settings.llm_provider, settings.llm_base_url)
    base_url = None
    if preset is not None:
        base_url = providers.base_url(settings)
    return Llm(
        source="environment" if preset is not None else "default",
        preset=preset,
        base_url=base_url,
        model=settings.llm_model if preset is not None else None,
        key=settings.llm_api_key if preset is not None else None,
        key_unreadable=False,
        limits=_env_limits(settings),
        key_from_environment=preset is not None and settings.llm_api_key is not None,
        adapter=settings.llm_provider,
    )


def _opened(settings: Settings, name: str, sealed: bytes | None) -> tuple[SecretStr | None, bool]:
    if sealed is None:
        return None, False
    secret = unseal(settings, name, sealed)
    return (SecretStr(secret), False) if secret is not None else (None, True)


def _llm_of_row(settings: Settings, row: InstanceSetting) -> Llm:
    value = row.value or {}
    key, unreadable = _opened(settings, LLM, row.secret)
    from_environment = value.get("key") == ENVIRONMENT_KEY
    if from_environment:
        # Read where it is, and only for the address the environment has it for.
        env = env_llm(settings)
        key = env.key if env.base_url == value.get("baseUrl") else None
    return Llm(
        source="set-here",
        preset=value.get("provider"),
        base_url=value.get("baseUrl"),
        model=value.get("model"),
        key=key,
        key_unreadable=unreadable,
        limits=LlmLimits.model_validate(value.get("limits") or {}),
        key_from_environment=from_environment,
    )


async def _row(db: AsyncSession, name: str, *, lock: bool = False) -> InstanceSetting | None:
    query = select(InstanceSetting).where(InstanceSetting.name == name)
    return await db.scalar(query.with_for_update() if lock else query)


async def current_llm(db: AsyncSession, settings: Settings) -> Llm:
    row = await _row(db, LLM)
    if row is None or row.value is None:
        return env_llm(settings)
    return _llm_of_row(settings, row)


async def _effective_llm_settings(db: Session, settings: AppSettings) -> Settings:
    return (await current_llm(db, settings)).apply_to(settings)


EffectiveLlm = Annotated[Settings, Depends(_effective_llm_settings)]
"""The settings with the LLM group as it applies now (the console's, else the environment's):
read per request, so a change applies at once."""


# --- Reading ----------------------------------------------------------------------------------


async def _changed(db: AsyncSession, row: InstanceSetting | None) -> SettingChanged | None:
    if row is None or row.value is None:
        return None
    by = None
    if row.updated_by is not None:
        user = await db.get(User, row.updated_by)
        if user is not None:
            name = " ".join(p for p in (user.given_name, user.family_name) if p) or user.email
            by = SetBy(id=user.id, name=name)
    return SettingChanged(by=by, at=row.updated_at)


async def llm_setting(db: AsyncSession, settings: Settings) -> LlmSetting:
    row = await _row(db, LLM)
    env = env_llm(settings)
    current = env if row is None or row.value is None else _llm_of_row(settings, row)
    return LlmSetting(
        source=current.source,
        value=current.values(),
        environment=env.values() if env.source == "environment" else None,
        changed=await _changed(db, row),
        undoable=row is not None and row.previous is not None,
    )


def _named(descriptor: dict[str, Any], key: str) -> str:
    return str(descriptor.get(key) or "")


async def _dictation_processor(db: AsyncSession, row: CatalogEntry) -> DictationProcessor:
    projects, seen = await _use(db, row.descriptor_sha256)
    stamps = [at for at in (seen, row.last_seen_at) if at is not None]
    state: Literal["offered", "not-run-here", "withdrawn"] = "offered"
    if row.withdrawn_at is not None:
        state = "withdrawn"
    elif row.ed25519_public is None:
        state = "not-run-here"
    return DictationProcessor(
        entry=row.id,
        name=_named(row.descriptor, "name"),
        version=_named(row.descriptor, "version"),
        state=state,
        projects=projects,
        last_seen_at=max(stamps, default=None),
    )


async def _use(db: AsyncSession, sha256: bytes) -> tuple[int, datetime | None]:
    """How many projects have an active registration of this descriptor file, and when one of
    them last reached the server."""
    found = (
        await db.execute(
            select(
                func.count(func.distinct(Processor.project_id)), func.max(Processor.last_seen_at)
            ).where(
                Processor.descriptor_sha256 == sha256, Processor.status == ProcessorStatus.ACTIVE
            )
        )
    ).one()
    return found[0], found[1]


async def dictation_setting(db: AsyncSession) -> DictationSetting:
    setting = await _row(db, DICTATION)
    offered = await db.scalars(
        select(CatalogEntry).where(
            CatalogEntry.withdrawn_at.is_(None), CatalogEntry.project_id.is_(None)
        )
    )
    choices = [await _dictation_processor(db, r) for r in offered if transcribes(r.descriptor)]
    chosen = setting.value if setting is not None else None
    processor = None
    if chosen is not None:
        entry = await db.get(CatalogEntry, uuid.UUID(chosen["entry"]))
        if entry is not None:
            processor = await _dictation_processor(db, entry)
        else:
            # Deleted from the catalog for good: what the setting kept still names it.
            projects, seen = await _use(db, bytes.fromhex(chosen["sha256"]))
            processor = DictationProcessor(
                entry=uuid.UUID(chosen["entry"]),
                name=chosen["name"],
                version=chosen["version"],
                state="withdrawn",
                projects=projects,
                last_seen_at=seen,
            )
    return DictationSetting(
        processor=processor,
        choices=sorted(choices, key=lambda c: (c.name.casefold(), c.version)),
        changed=await _changed(db, setting),
        undoable=setting is not None and setting.previous is not None,
    )


@router.get("")
async def get_installation_settings(
    _: Superadmin, db: Session, settings: AppSettings
) -> InstallationSettings:
    """The installation settings a superadmin may change here, where each comes from, and
    never a key (only whether one is set and its last four characters)."""
    return InstallationSettings(
        llm=await llm_setting(db, settings), dictation=await dictation_setting(db)
    )


# --- Changing ---------------------------------------------------------------------------------


async def _locked_row(db: AsyncSession, name: str) -> InstanceSetting:
    await db.execute(insert(InstanceSetting).values(name=name).on_conflict_do_nothing())
    row = await _row(db, name, lock=True)
    if row is None:  # inserted just above, in this transaction
        raise RuntimeError(f"instance setting {name} vanished")
    return row


def _snapshot(row: InstanceSetting) -> dict[str, Any]:
    return {
        "value": row.value,
        "secret": base64.b64encode(row.secret).decode() if row.secret is not None else None,
        "updatedBy": str(row.updated_by) if row.updated_by else None,
    }


def _store(
    row: InstanceSetting,
    value: dict[str, Any] | None,
    secret: bytes | None,
    actor: uuid.UUID,
    *,
    undoable: bool,
) -> None:
    row.previous = _snapshot(row) if undoable else None
    row.value = value
    row.secret = secret
    row.updated_by = actor
    row.updated_at = datetime.now(UTC)


class _KeptKey(NamedTuple):
    secret: bytes | None
    """The sealed key, for one set here."""
    from_environment: bool = False


def _applies_to(current: Llm, env: Llm, base_url: str) -> Llm | None:
    """The settings whose key goes to `base_url` already: what applies now, else the
    environment's (its endpoint chosen again after another, or after Off)."""
    if current.preset is not None and current.base_url == base_url:
        return current
    if env.preset is not None and env.base_url == base_url:
        return env
    return None


def _kept_llm_key(row: InstanceSetting, base_url: str, settings: Settings) -> _KeptKey:
    """The key kept for `base_url` when the change names none: refused for another address, where
    the console would send it somewhere new."""
    env = env_llm(settings)
    current = env if row.value is None else _llm_of_row(settings, row)
    source = _applies_to(current, env, base_url)
    if source is None:
        if current.key is None and not current.key_unreadable:
            return _KeptKey(None)
        raise ProblemError(
            422, "api-key-needed", "The address changed: enter the API key again, or remove it."
        )
    if source.key_from_environment:
        if source.key is None:
            raise ProblemError(
                422,
                "api-key-needed",
                "The environment no longer has an API key for this address: enter it.",
            )
        return _KeptKey(None, from_environment=True)
    if source.key_unreadable:
        raise ProblemError(422, "api-key-needed", "The stored API key cannot be read: enter it.")
    return _KeptKey(row.secret if source.key is not None else None)


def _llm_url(body: LlmApply, settings: Settings, current: Llm) -> str | None:
    if body.provider is None:
        return None
    if body.provider == "custom":
        if body.base_url is None:
            raise ProblemError(422, "base-url-needed", "A custom endpoint needs its base URL.")
        return body.base_url.rstrip("/")
    preset_url = PRESET_URLS[body.provider]
    if body.base_url is not None and (url := body.base_url.rstrip("/")) != preset_url:
        # A preset's gateway comes from the environment only; what applies may keep it.
        for known in (current, env_llm(settings)):
            if known.preset == body.provider and known.base_url == url:
                return url
        raise ProblemError(422, "preset-url", f"The {body.provider} preset uses {preset_url}.")
    return preset_url


def _key_change(
    body: LlmApply, before: bytes | None, after: bytes | None, from_environment: bool
) -> str:
    """What happened to the key, for the audit note: never the key itself."""
    if body.api_key is not None:
        return "key replaced"
    if from_environment:
        return "the environment's key"
    if body.remove_api_key and before is not None:
        return "key removed"
    return "key kept" if after is not None else "no key"


def _purges_key(body: LlmApply, before: bytes | None) -> bool:
    """A change that replaced or removed a key keeps no copy of the old one (no Undo)."""
    return body.api_key is not None or (body.remove_api_key and before is not None)


async def _audit(db: AsyncSession, auth: Auth, action: str, note: str) -> None:
    await audit.append(db, action, actor_id=auth.user.id, instance=True, note=note[:500])


@router.put("/llm")
async def apply_llm_setting(
    body: LlmApply, auth: Superadmin, db: Session, settings: AppSettings
) -> LlmSetting:
    """Set the LLM endpoint here, in place of the environment's; it applies at once. Presets
    lock the base URL; `custom` names any OpenAI-compatible endpoint. A preset needs an API
    key. Without `apiKey`, the key that applies now is kept, wherever it came from (the
    environment's stays there), but only for its own address."""
    base_url = _llm_url(body, settings, await current_llm(db, settings))
    if body.provider is not None and body.model is None:
        raise ProblemError(422, "model-needed", "Name the model.")
    row = await _locked_row(db, LLM)
    kept = _KeptKey(None)
    if base_url is None:
        secret = None
    elif body.api_key is not None:
        secret = seal(settings, LLM, body.api_key)
    elif body.remove_api_key:
        secret = None
    else:
        kept = _kept_llm_key(row, base_url, settings)
        secret = kept.secret
    if body.provider not in (None, "custom") and secret is None and not kept.from_environment:
        raise ProblemError(422, "api-key-needed", "This provider needs an API key.")
    value = {
        "provider": body.provider,
        "baseUrl": base_url,
        "model": body.model if body.provider else None,
        "limits": body.limits.model_dump(mode="json", by_alias=True),
    }
    if kept.from_environment:
        value["key"] = ENVIRONMENT_KEY
    before = row.secret if row.value is not None else None
    _store(row, value, secret, auth.user.id, undoable=not _purges_key(body, before))
    summary = (
        f"llm: {body.provider} · {body.model} · "
        f"{_key_change(body, before, secret, kept.from_environment)}"
        if body.provider
        else "llm: off"
    )
    await _audit(db, auth, audit.AuditAction.SETTING_APPLY, summary)
    await db.commit()
    return await llm_setting(db, settings)


@router.put("/dictation")
async def apply_dictation_setting(
    body: DictationApply, auth: Superadmin, db: Session
) -> DictationSetting:
    """Choose the installation's dictation processor: a catalog entry offered to every project
    that transcribes and that this installation runs (422 `not-a-dictation-processor`), or none.
    No project changes: each one's admin adds it, signed in their browser."""
    value = None
    note = "dictation: none"
    if body.entry is not None:
        entry = await db.get(CatalogEntry, body.entry)
        if (
            entry is None
            or entry.withdrawn_at is not None
            or entry.project_id is not None
            or entry.ed25519_public is None
            or not transcribes(entry.descriptor)
        ):
            raise ProblemError(
                422,
                "not-a-dictation-processor",
                "Choose a processor of the catalog that transcribes, is offered to every project "
                "and has its public keys.",
            )
        name, version = _named(entry.descriptor, "name"), _named(entry.descriptor, "version")
        value = {
            "entry": str(entry.id),
            "name": name,
            "version": version,
            "sha256": entry.descriptor_sha256.hex(),
        }
        note = f"dictation: {name} {version}"
    _store(await _locked_row(db, DICTATION), value, None, auth.user.id, undoable=True)
    await _audit(db, auth, audit.AuditAction.SETTING_APPLY, note)
    await db.commit()
    return await dictation_setting(db)


async def _reset(db: AsyncSession, auth: Auth, name: str) -> None:
    row = await _locked_row(db, name)
    if row.value is None:
        return
    _store(row, None, None, auth.user.id, undoable=True)
    await _audit(db, auth, audit.AuditAction.SETTING_RESET, f"{name}: the environment's")
    await db.commit()


@router.delete("/llm")
async def reset_llm_setting(auth: Superadmin, db: Session, settings: AppSettings) -> LlmSetting:
    """Use the environment's LLM settings again (or the defaults: off)."""
    await _reset(db, auth, LLM)
    return await llm_setting(db, settings)


async def _undo(db: AsyncSession, auth: Auth, name: str) -> None:
    row = await _locked_row(db, name)
    previous = row.previous
    if previous is None:
        raise ProblemError(409, "nothing-to-undo", "The last change cannot be undone.")
    secret = previous.get("secret")
    row.value = previous.get("value")
    row.secret = base64.b64decode(secret) if secret else None
    row.previous = None
    row.updated_by = auth.user.id
    row.updated_at = datetime.now(UTC)
    await _audit(db, auth, audit.AuditAction.SETTING_UNDO, f"{name}: last change undone")
    await db.commit()


@router.post("/llm/undo")
async def undo_llm_setting(auth: Superadmin, db: Session, settings: AppSettings) -> LlmSetting:
    """Undo the last change of the LLM settings (not one that replaced or removed the key)."""
    await _undo(db, auth, LLM)
    return await llm_setting(db, settings)


@router.post("/dictation/undo")
async def undo_dictation_setting(auth: Superadmin, db: Session) -> DictationSetting:
    """Undo the last change of the dictation processor."""
    await _undo(db, auth, DICTATION)
    return await dictation_setting(db)


# --- Testing ----------------------------------------------------------------------------------

CheckStep = Literal["reached", "signed-in", "model-found", "tool-calling"]
TestProblem = Literal[
    "no-key",
    "unreachable",
    "timeout",
    "unauthorized",
    "model-missing",
    "refused",
    "busy",
    "no-tool-call",
    "failed",
]


class ConnectionCheck(ApiModel):
    step: CheckStep
    ok: bool | None
    """Null: not checked, since an earlier step failed."""


class ConnectionTest(ApiModel):
    """One minimal call with the settings being edited; nothing of it is stored."""

    ok: bool
    checks: list[ConnectionCheck]
    problem: TestProblem | None = None
    """The first failing step's cause, in plain categories the console explains."""
    status: int | None = None
    """The endpoint's HTTP status, when it answered with an error."""
    latency_ms: int | None = None


def _result(
    steps: list[CheckStep],
    passed: int,
    problem: TestProblem | None,
    *,
    status: int | None = None,
    latency: float | None = None,
) -> ConnectionTest:
    """`passed` steps succeeded; the next failed when there is a problem, the rest unchecked."""
    checks = []
    for index, step in enumerate(steps):
        ok: bool | None
        if index < passed:
            ok = True
        elif index == passed and problem is not None:
            ok = False
        else:
            ok = None
        checks.append(ConnectionCheck(step=step, ok=ok))
    return ConnectionTest(
        ok=problem is None and passed == len(steps),
        checks=checks,
        problem=problem,
        status=status,
        latency_ms=round(latency * 1000) if latency is not None else None,
    )


async def _count_test(db: AsyncSession, settings: Settings, auth: Auth) -> None:
    """Counts the test and ends the transaction: none is held during the call."""
    await ratelimit.hit(
        db, settings, "settings-test", str(auth.user.id), TESTS_PER_HOUR, window_seconds=3600
    )
    await db.commit()


READY = Tool(
    name="report_ready",
    description="Report that the connection works.",
    input_schema={
        "type": "object",
        "properties": {"ready": {"type": "boolean"}},
        "required": ["ready"],
    },
)
TEST_SYSTEM = "You check a connection. Always answer by calling report_ready once."
TEST_PROMPT = "Call report_ready with ready set to true. Do not write anything else."

LLM_STEPS: list[CheckStep] = ["reached", "signed-in", "model-found", "tool-calling"]


def _failure(error: ProviderFailure, latency: float) -> ConnectionTest:
    status = error.upstream
    if error.kind == "timeout":
        return _result(LLM_STEPS, 0, "timeout", latency=latency)
    if error.kind == "unreachable":
        return _result(LLM_STEPS, 0, "unreachable", latency=latency)
    if status in (401, 403) or (error.kind == "misconfigured" and status is None):
        return _result(LLM_STEPS, 1, "unauthorized", status=status, latency=latency)
    if status == 404:
        return _result(LLM_STEPS, 2, "model-missing", status=status, latency=latency)
    if error.kind == "busy":
        return _result(LLM_STEPS, 2, "busy", status=status, latency=latency)
    if status in (400, 422):
        return _result(LLM_STEPS, 2, "refused", status=status, latency=latency)
    return _result(LLM_STEPS, 2 if status else 1, "failed", status=status, latency=latency)


@router.post("/llm/test")
async def test_llm_setting(
    body: LlmApply, auth: Superadmin, db: Session, settings: AppSettings
) -> ConnectionTest:
    """Call the endpoint being edited once, with a tiny prompt that must come back with one
    tool call. Uses the key typed, or the one Apply would keep for the same address. Neither
    the prompt nor the answer is stored. A few per hour."""
    if body.provider is None:
        raise ProblemError(422, "assistant-off", "Choose a provider to test.")
    current = await current_llm(db, settings)
    base_url = _llm_url(body, settings, current) or ""
    if body.model is None:
        raise ProblemError(422, "model-needed", "Name the model.")
    await _count_test(db, settings, auth)
    if body.api_key is not None:
        key: SecretStr | None = SecretStr(body.api_key)
    elif body.remove_api_key:
        key = None
    else:
        applies = _applies_to(current, env_llm(settings), base_url)
        key = applies.key if applies is not None else None
    if key is None and body.provider != "custom":
        return _result(LLM_STEPS, 1, "no-key")
    probe = Llm(
        source="set-here",
        preset=body.provider,
        base_url=base_url,
        model=body.model,
        key=key,
        key_unreadable=False,
        limits=body.limits.model_copy(
            update={
                "max_tokens": TEST_MAX_TOKENS,
                "timeout_seconds": min(body.limits.timeout_seconds, TEST_TIMEOUT_SECONDS),
            }
        ),
    ).apply_to(settings)
    message = ConversationMessage(role="user", content=[TextBlock(type="text", text=TEST_PROMPT)])
    started = time.monotonic()
    try:
        turn = await providers.complete(probe, TEST_SYSTEM, [READY], [message], retries=0)
    except ProviderFailure as error:
        return _failure(error, time.monotonic() - started)
    latency = time.monotonic() - started
    called = any(
        isinstance(block, ToolUseBlock) and block.name == READY.name for block in turn.content
    )
    if not called:
        return _result(LLM_STEPS, 3, "no-tool-call", latency=latency)
    return _result(LLM_STEPS, 4, None, latency=latency)
