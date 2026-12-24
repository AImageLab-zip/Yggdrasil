import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, test, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import type { Project } from "../projects/data.ts";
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

function show(project: Partial<Project>, declared: boolean) {
  const wizard = {
    project: { id: "p1", epoch: 0, membership: { permissions: [] }, ...project },
    declared,
  } as unknown as WizardState;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages}>
        <KeysStep wizard={wizard} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  Object.assign(server, { posted: [], keyed: [], refuse: false });
});

describe("the encryption step", () => {
  test("offers no choice and nothing to turn on, in either kind", async () => {
    for (const encryption of ["server", "e2e"] as const) {
      show({ encryption }, false);
      expect(screen.queryByRole("radio")).toBeNull();
      expect(screen.queryByRole("button", { name: /turn on/i })).toBeNull();
      cleanup();
    }
  });

  test("a server-encrypted project declares nothing", async () => {
    show({ encryption: "server", epoch: 1 }, true);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(document.body.textContent).not.toMatch(/recover the data|declar/i);
  });

  test("an end-to-end encrypted project declares that its data can be lost, and nothing else", async () => {
    show({ encryption: "e2e" }, false);
    const [box, ...others] = screen.getAllByRole("checkbox");
    expect(others).toEqual([]);
    if (box) await userEvent.click(box);
    await userEvent.click(screen.getByRole("button", { name: "Record the declaration" }));
    await waitFor(() => expect(server.posted).toHaveLength(1));
    expect(server.posted[0]?.body).toEqual({ unrecoverableData: true });
  });

  test("an end-to-end encrypted project's key is made by itself, after the declaration", async () => {
    show({ encryption: "e2e" }, false);
    expect(document.body.textContent).toMatch(/The operator cannot, and cannot recover them/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.keyed).toEqual([]);
    cleanup();
    show({ encryption: "e2e" }, true);
    await waitFor(() => expect(server.keyed).toEqual(["e2e"]));
  });

  test("says so when the history is not this browser's, and makes no key", async () => {
    server.refuse = true;
    show({ encryption: "e2e" }, true);
    expect((await screen.findByRole("alert")).textContent).toMatch(/not started by your browser/);
    expect(server.posted).toEqual([]);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
