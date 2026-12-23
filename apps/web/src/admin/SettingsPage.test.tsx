import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import { DEFAULT_LIMITS, type LlmSetting, type LlmValues, PRESET_URLS } from "./installation.ts";

const sent: { method: string; path: string; body: unknown }[] = [];
const served: { llm: LlmSetting | null } = { llm: null };

vi.mock("../guides/GuideContext.tsx", () => ({ usePageGuide: () => undefined }));
vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  const response = new Response(null);
  const record = (method: string) => async (path: string, init: { body: unknown }) => {
    sent.push({ method, path, body: init.body });
    const data = path.endsWith("/test") ? { ok: true, checks: [] } : served.llm;
    return { data, response };
  };
  const none = {
    source: "default",
    value: { baseUrl: null, model: null, apiKey: { set: false } },
    environment: null,
    changed: null,
    undoable: false,
  };
  return {
    ...actual,
    api: {
      GET: async () => ({ data: { llm: served.llm, speechToText: none }, response }),
      PUT: record("PUT"),
      POST: record("POST"),
    },
  };
});

afterEach(() => {
  cleanup();
  sent.length = 0;
});

const ENVIRONMENT: LlmValues = {
  provider: "anthropic",
  baseUrl: PRESET_URLS.anthropic,
  model: "claude-sonnet-5-5",
  apiKey: { set: true, last4: "wxyz", unreadable: false, fromEnvironment: true },
  limits: DEFAULT_LIMITS,
};

async function open(llm: LlmSetting) {
  served.llm = llm;
  const { AdminSettingsPage } = await import("./SettingsPage.tsx");
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages}>
        <AdminSettingsPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
  const model = await screen.findByRole("textbox", { name: /Model/ });
  return { user: userEvent.setup(), model };
}

describe("the assistant's settings", () => {
  const fromEnvironment: LlmSetting = {
    source: "environment",
    value: ENVIRONMENT,
    environment: ENVIRONMENT,
    changed: null,
    undoable: false,
  };
  const setHere: LlmSetting = {
    ...fromEnvironment,
    source: "set-here",
    value: { ...ENVIRONMENT, apiKey: { ...ENVIRONMENT.apiKey, fromEnvironment: false } },
    environment: null,
    changed: { by: null, at: "2026-12-23T10:00:00Z" },
  };

  it.each([
    ["the environment's key", fromEnvironment, /From the server's environment, ends in ••••wxyz/],
    ["a key set here", setHere, /Set, ends in ••••wxyz/],
  ])(
    "changes the model alone, keeping %s",
    async (_, setting, keyLine) => {
      const { user, model } = await open(setting);
      expect(screen.getByText(keyLine)).toBeTruthy();
      expect(screen.queryByLabelText(/API key/)).toBeNull();
      await user.clear(model);
      await user.type(model, "claude-opus-5-5");
      await user.click(screen.getByRole("button", { name: "Test connection" }));
      await waitFor(() => expect(sent).toHaveLength(1));
      await user.type(model, "{Enter}");
      await waitFor(() => expect(sent).toHaveLength(2));
      const body = {
        provider: "anthropic",
        baseUrl: PRESET_URLS.anthropic,
        model: "claude-opus-5-5",
        removeApiKey: false,
        limits: DEFAULT_LIMITS,
      };
      expect(sent).toEqual([
        { method: "POST", path: "/v1/admin/settings/llm/test", body },
        { method: "PUT", path: "/v1/admin/settings/llm", body },
      ]);
    },
    30_000,
  );

  it("asks for a key when the address changes, and has the first one back with its address", async () => {
    const { user } = await open(fromEnvironment);
    await user.click(screen.getByRole("radio", { name: "OpenAI" }));
    await user.type(screen.getByRole("textbox", { name: /Model/ }), "gpt-5");
    expect(screen.getByLabelText(/API key/)).toBeTruthy();
    const [apply] = screen.getAllByRole("button", { name: "Apply" });
    if (apply) await user.click(apply);
    expect(screen.getByText("This provider needs an API key.")).toBeTruthy();
    expect(sent).toEqual([]);
    await user.click(screen.getByRole("radio", { name: "Anthropic" }));
    expect(screen.queryByLabelText(/API key/)).toBeNull();
    expect((screen.getByRole("textbox", { name: /Model/ }) as HTMLInputElement).value).toBe(
      "claude-sonnet-5-5",
    );
  }, 30_000);
});
