/**
 * The installation settings a superadmin sets in the console (`/v1/admin/settings`): the LLM
 * endpoint, applied as a whole, where it comes from (default, environment, set here) and its
 * connection test; and the dictation processor, an entry of the catalog. Keys are write-only: the server
 * answers whether one is set and its last four characters, never the key.
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { api, type Schemas, unwrap } from "../api/client.ts";

export type InstallationSettings = Schemas["InstallationSettings"];
export type LlmSetting = Schemas["LlmSetting"];
export type DictationSetting = Schemas["DictationSetting"];
export type DictationProcessor = Schemas["DictationProcessor"];
export type LlmValues = Schemas["LlmValues"];
export type LlmLimits = Schemas["LlmLimits"];
export type LlmApply = Schemas["LlmApply"];
export type ConnectionTest = Schemas["ConnectionTest"];
export type KeyState = Schemas["KeyState"];
export type LlmPreset = NonNullable<LlmApply["provider"]>;
export type SettingSource = LlmSetting["source"];

/** The presets, in the order the page offers them. */
export const PRESETS: readonly LlmPreset[] = [
  "anthropic",
  "openai",
  "openrouter",
  "mistral",
  "custom",
];

/** Each preset's base URL, locked on the page (the server checks the same). */
export const PRESET_URLS: Readonly<Record<Exclude<LlmPreset, "custom">, string>> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  mistral: "https://api.mistral.ai/v1",
};

export const DEFAULT_LIMITS: LlmLimits = {
  maxTokens: 16000,
  tokenLimitField: "max_tokens",
  timeoutSeconds: 180,
  turnsPerDay: 200,
  maxTurns: 16,
};

export const installationQuery = queryOptions({
  queryKey: ["admin", "installation"],
  queryFn: async () => unwrap(await api.GET("/v1/admin/settings")),
});

/** What the key field does on Apply: keep the key that applies, replace it, or remove it. */
export type KeyChange = { mode: "keep" } | { mode: "replace"; value: string } | { mode: "remove" };

/** The key part of an Apply or a test body. */
export function keyBody(change: KeyChange): { apiKey?: string; removeApiKey: boolean } {
  if (change.mode === "replace") {
    const value = change.value.trim();
    return value ? { apiKey: value, removeApiKey: false } : { removeApiKey: true };
  }
  return { removeApiKey: change.mode === "remove" };
}

/** The address a preset locks, or the one typed for `custom`. */
export function baseUrlOf(provider: LlmPreset | null, typed: string): string | null {
  if (provider === null) return null;
  if (provider === "custom") return typed.trim().replace(/\/+$/, "") || null;
  return PRESET_URLS[provider];
}

/** The two readings a setting gives of an endpoint: what applies now, and the environment's. */
type Endpoints = Pick<LlmSetting, "value" | "environment">;

/**
 * The address the assistant's form stands for: as `baseUrlOf`, but a preset the environment sends
 * through a gateway keeps that address (only the environment can name one).
 */
export function llmAddress(
  setting: Endpoints,
  provider: LlmPreset | null,
  typed: string,
): string | null {
  if (provider !== null && provider !== "custom") {
    for (const known of [setting.value, setting.environment]) {
      if (known?.provider === provider && known.baseUrl) return known.baseUrl;
    }
  }
  return baseUrlOf(provider, typed);
}

/**
 * The key that stays with `address` when none is typed (the server decides the same): the one
 * that applies now, else the environment's for its own address. Null: that address has none, and
 * a key never moves to another one.
 */
export function keptKey(setting: Endpoints, address: string | null): KeyState | null {
  if (address === null) return null;
  for (const known of [setting.value, setting.environment]) {
    if (known?.provider && known.baseUrl === address) return known.apiKey;
  }
  return null;
}

/** Why an address is refused, before the server is asked: http or https, no credentials. */
export function addressProblem(url: string): "scheme" | "credentials" | "query" | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "scheme";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "scheme";
  if (parsed.username || parsed.password) return "credentials";
  if (parsed.search || parsed.hash || /[?#]/.test(url)) return "query";
  return null;
}

async function refresh(queryClient: QueryClient): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: ["admin", "installation"] });
  // The assistant's own query (`GET /v1/llm`) follows the endpoint that applies now.
  await queryClient.invalidateQueries({ queryKey: ["llm"] });
}

export async function applyLlm(queryClient: QueryClient, body: LlmApply): Promise<LlmSetting> {
  const setting = unwrap(await api.PUT("/v1/admin/settings/llm", { body }));
  await refresh(queryClient);
  return setting;
}

/** Chooses the installation's dictation processor (a catalog entry's ID), or none. */
export async function applyDictation(
  queryClient: QueryClient,
  entry: string | null,
): Promise<DictationSetting> {
  const setting = unwrap(await api.PUT("/v1/admin/settings/dictation", { body: { entry } }));
  await refreshDictation(queryClient);
  return setting;
}

/** The setting, and the catalog that marks its entry for the projects. */
async function refreshDictation(queryClient: QueryClient): Promise<void> {
  await refresh(queryClient);
  await queryClient.invalidateQueries({ queryKey: ["processor-catalog"] });
}

/** Back to the environment's LLM settings (or the defaults: off). */
export async function resetLlm(queryClient: QueryClient): Promise<void> {
  unwrap(await api.DELETE("/v1/admin/settings/llm"));
  await refresh(queryClient);
}

export async function undoSetting(
  queryClient: QueryClient,
  group: "llm" | "dictation",
): Promise<void> {
  if (group === "llm") {
    unwrap(await api.POST("/v1/admin/settings/llm/undo"));
    await refresh(queryClient);
  } else {
    unwrap(await api.POST("/v1/admin/settings/dictation/undo"));
    await refreshDictation(queryClient);
  }
}

export async function testLlm(body: LlmApply): Promise<ConnectionTest> {
  return unwrap(await api.POST("/v1/admin/settings/llm/test", { body }));
}
