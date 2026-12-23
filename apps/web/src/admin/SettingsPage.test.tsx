import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import {
  DEFAULT_LIMITS,
  type DictationProcessor,
  type DictationSetting,
  type LlmSetting,
  type LlmValues,
  PRESET_URLS,
} from "./installation.ts";

const sent: { method: string; path: string; body: unknown }[] = [];
const NO_DICTATION: DictationSetting = {
  processor: null,
  choices: [],
  changed: null,
  undoable: false,
};
const served: { llm: LlmSetting | null; dictation: DictationSetting } = {
  llm: null,
  dictation: NO_DICTATION,
};

vi.mock("../guides/GuideContext.tsx", () => ({ usePageGuide: () => undefined }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  const response = new Response(null);
  const record = (method: string) => async (path: string, init: { body: unknown }) => {
    sent.push({ method, path, body: init.body });
    const data = path.endsWith("/test")
      ? { ok: true, checks: [] }
      : path.includes("/dictation")
        ? served.dictation
        : served.llm;
    return { data, response };
  };
  return {
    ...actual,
    api: {
      GET: async () => ({ data: { llm: served.llm, dictation: served.dictation }, response }),
      PUT: record("PUT"),
      POST: record("POST"),
    },
  };
});

afterEach(() => {
  cleanup();
  sent.length = 0;
  served.dictation = NO_DICTATION;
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

const fromEnvironment: LlmSetting = {
  source: "environment",
  value: ENVIRONMENT,
  environment: ENVIRONMENT,
  changed: null,
  undoable: false,
};

describe("the assistant's settings", () => {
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
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.getByText("This provider needs an API key.")).toBeTruthy();
    expect(sent).toEqual([]);
    await user.click(screen.getByRole("radio", { name: "Anthropic" }));
    expect(screen.queryByLabelText(/API key/)).toBeNull();
    expect((screen.getByRole("textbox", { name: /Model/ }) as HTMLInputElement).value).toBe(
      "claude-sonnet-5-5",
    );
  }, 30_000);
});

describe("the dictation processor", () => {
  const cohere: DictationProcessor = {
    entry: "0192f0c4-0001-7a51-9b3e-5c2a1f0e0001",
    name: "Cohere Transcribe 2 dictation (live)",
    version: "1.0.0",
    state: "offered",
    projects: 3,
    lastSeenAt: new Date().toISOString(),
  };
  const setting = (processor: DictationProcessor | null, choices = [cohere]): DictationSetting => ({
    processor,
    choices,
    changed: processor && { by: null, at: "2026-12-23T10:00:00Z" },
    undoable: true,
  });

  it("is chosen from the catalog's transcribers, at once", async () => {
    served.dictation = setting(null);
    const { user } = await open(fromEnvironment);
    expect(screen.getByText("None chosen: new projects start without dictation.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Processor/ }));
    await user.click(screen.getByRole("option", { name: /Cohere Transcribe 2/ }));
    await waitFor(() =>
      expect(sent).toEqual([
        { method: "PUT", path: "/v1/admin/settings/dictation", body: { entry: cohere.entry } },
      ]),
    );
  }, 30_000);

  it("says whether it runs and in how many projects", async () => {
    served.dictation = setting(cohere);
    await open(fromEnvironment);
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.getByText("In 3 projects")).toBeTruthy();
    cleanup();
    served.dictation = setting({ ...cohere, lastSeenAt: null, projects: 0 });
    await open(fromEnvironment);
    expect(screen.getByText("Not running: it has never reached this server.")).toBeTruthy();
    expect(screen.getByText("No project has it yet")).toBeTruthy();
  }, 30_000);

  it("says when its catalog entry was withdrawn, and still lets another be chosen", async () => {
    served.dictation = setting({ ...cohere, state: "withdrawn" }, []);
    await open(fromEnvironment);
    expect(screen.getByText(/It was withdrawn from the catalog/)).toBeTruthy();
    expect(screen.getByText("Not offered")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Processor/ }).textContent).toContain("Cohere");
  }, 30_000);

  it("says what to do when the catalog has none", async () => {
    await open(fromEnvironment);
    expect(screen.getByText(/The catalog has no processor that transcribes/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Processor/ })).toBeNull();
  }, 30_000);
});
