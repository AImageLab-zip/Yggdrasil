import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, test, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import type { Project } from "../projects/data.ts";
import { KeyMaker } from "./KeyMaker.tsx";
import { KeysStep } from "./KeysStep.tsx";
import type { WizardState } from "./parts.tsx";

const server = vi.hoisted(() => ({
  posted: [] as { path: string; body: unknown }[],
  keyed: [] as string[],
  refuse: false,
}));

vi.mock("../api/client.ts", async (original) => {
  const ok = (data: unknown) => ({ data, response: new Response(null, { status: 200 }) });
  return {
    ...(await original<typeof import("../api/client.ts")>()),
    api: {
      GET: async (path: string) => ok(path === "/v1/me" ? { id: "me" } : []),
      POST: async (path: string, { body }: { body: unknown }) => {
        server.posted.push({ path, body });
        return ok(null);
      },
    },
  };
});

vi.mock("../projects/data.ts", async (original) => ({
  ...(await original<typeof import("../projects/data.ts")>()),
  projectKeysQuery: (id: string) => ({
    queryKey: ["keyed", id, "keys"],
    queryFn: async () => ({ log: { alert: null, epoch: 0, open: false }, epochs: [] }),
  }),
}));

vi.mock("../crypto/keys.ts", async (original) => {
  const { RpcError } = await import("@yggdrasil/plugin-api/rpc");
  return {
    ...(await original<typeof import("../crypto/keys.ts")>()),
    keyWorker: () => ({
      createFirstEpoch: async (_: string, kind: string) => {
        if (server.refuse) throw new RpcError("not-the-founder", "someone else started it");
        server.keyed.push(kind);
        const bytes = new Uint8Array(1);
        return {
          record: { record: bytes, signature: bytes, signer: "me" },
          wraps: [],
          escrow: null,
        };
      },
    }),
  };
});

function show(project: Partial<Project>) {
  const wizard = {
    project: { id: "p1", epoch: 0, status: "shell", membership: { permissions: [] }, ...project },
  } as unknown as WizardState;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages}>
        <KeyMaker project={wizard.project} />
        <KeysStep wizard={wizard} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  Object.assign(server, { posted: [], keyed: [], refuse: false });
});

const epochs = () => server.posted.filter(({ path }) => path.endsWith("/epochs"));

describe("a project's encryption in its setup", () => {
  test("asks nothing, in either kind", () => {
    for (const encryption of ["server", "e2e"] as const) {
      show({ encryption });
      for (const role of ["radio", "checkbox", "button"]) {
        expect(screen.queryByRole(role)).toBeNull();
      }
      expect(document.body.textContent).not.toMatch(/declar/i);
      cleanup();
    }
  });

  test("the key is made by itself as the setup opens, with nothing shown", async () => {
    show({ encryption: "e2e" });
    await waitFor(() => expect(epochs()).toHaveLength(1));
    expect(server.keyed).toEqual(["e2e"]);
    // The epoch alone: no declaration is sent.
    expect(server.posted).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  test("no key is made for a project that is past its start, or set aside", async () => {
    for (const status of ["active", "archived", "suspended"] as const) {
      show({ encryption: "e2e", status });
      await new Promise((resolve) => setTimeout(resolve, 20));
      cleanup();
    }
    expect(server.keyed).toEqual([]);
  });

  test("a failure says why, and Try again makes the key", async () => {
    server.refuse = true;
    show({ encryption: "e2e" });
    expect((await screen.findByRole("alert")).textContent).toMatch(/not started by your browser/);
    expect(server.posted).toEqual([]);
    server.refuse = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(epochs()).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});
