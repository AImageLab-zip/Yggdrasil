import { describe, expect, it } from "vitest";
import {
  addressProblem,
  baseUrlOf,
  DEFAULT_LIMITS,
  type KeyState,
  keptKey,
  keyBody,
  type LlmValues,
  llmAddress,
  PRESET_URLS,
} from "./installation.ts";

describe("installation settings", () => {
  it("locks a preset's address and takes the typed one for custom", () => {
    expect(baseUrlOf("openrouter", "http://ignored")).toBe(PRESET_URLS.openrouter);
    expect(baseUrlOf("custom", " http://ollama:11434/v1/ ")).toBe("http://ollama:11434/v1");
    expect(baseUrlOf("custom", "  ")).toBeNull();
    expect(baseUrlOf(null, "http://x")).toBeNull();
  });

  it("refuses addresses the server refuses", () => {
    expect(addressProblem("https://api.example.org/v1")).toBeNull();
    expect(addressProblem("http://127.0.0.1:8000/v1")).toBeNull();
    expect(addressProblem("ftp://files.example.org")).toBe("scheme");
    expect(addressProblem("not a url")).toBe("scheme");
    expect(addressProblem("https://user:secret@api.example.org/v1")).toBe("credentials");
    expect(addressProblem("https://api.example.org/v1?key=1")).toBe("query");
    expect(addressProblem("https://api.example.org/v1#x")).toBe("query");
  });

  it("sends a key only when one is typed", () => {
    expect(keyBody({ mode: "keep" })).toEqual({ removeApiKey: false });
    expect(keyBody({ mode: "remove" })).toEqual({ removeApiKey: true });
    expect(keyBody({ mode: "replace", value: " sk-123 " })).toEqual({
      apiKey: "sk-123",
      removeApiKey: false,
    });
    // Replacing with nothing leaves no key.
    expect(keyBody({ mode: "replace", value: "" })).toEqual({ removeApiKey: true });
  });
});

describe("the key that stays when none is typed", () => {
  const limits = DEFAULT_LIMITS;
  const values = (
    provider: LlmValues["provider"],
    baseUrl: string | null,
    apiKey: Partial<KeyState> = {},
  ): LlmValues => ({
    provider,
    baseUrl,
    model: "m",
    limits,
    apiKey: { set: true, last4: "wxyz", unreadable: false, fromEnvironment: false, ...apiKey },
  });
  const environment = values("anthropic", PRESET_URLS.anthropic, { fromEnvironment: true });

  it("keeps the environment's key for its address, and no key for another", () => {
    const setting = { value: environment, environment };
    expect(keptKey(setting, PRESET_URLS.anthropic)).toBe(environment.apiKey);
    expect(keptKey(setting, PRESET_URLS.openai)).toBeNull();
    expect(keptKey(setting, null)).toBeNull();
  });

  it("prefers the key set here, and finds the environment's after another provider or Off", () => {
    const here = values("anthropic", PRESET_URLS.anthropic, { last4: "abcd" });
    expect(keptKey({ value: here, environment }, PRESET_URLS.anthropic)?.last4).toBe("abcd");
    const elsewhere = values("custom", "http://ollama:11434/v1");
    const off = values(null, null, { set: false, last4: null });
    for (const value of [elsewhere, off])
      expect(keptKey({ value, environment }, PRESET_URLS.anthropic)).toBe(environment.apiKey);
  });

  it("leaves a preset at the gateway the environment names", () => {
    const gateway = values("anthropic", "https://gateway.example", { fromEnvironment: true });
    const setting = { value: gateway, environment: gateway };
    expect(llmAddress(setting, "anthropic", "")).toBe("https://gateway.example");
    expect(llmAddress(setting, "openai", "")).toBe(PRESET_URLS.openai);
    expect(llmAddress(setting, "custom", "http://x/v1/")).toBe("http://x/v1");
    expect(llmAddress(setting, null, "")).toBeNull();
  });
});
