import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { IntlProvider } from "react-intl";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import { AutoAdmit } from "./AutoAdmit.tsx";
import { invite, type Member, NO_FLAGS, refreshMembers } from "./members.ts";

const server = vi.hoisted(() => ({
  waiting: [] as { userId: string; keys: { fingerprint: string } }[],
  permissions: ["members.manage"],
  asked: 0,
  admitted: [] as string[],
  confirm: new Set<string>(),
  offline: false,
  /** What the server says of the project, and what the log this browser verified says. */
  project: { open: false, serverAdmin: false },
  log: { alert: null, open: false, serverIsAdmin: false },
  converted: 0,
}));

vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  const ok = (data: unknown) => ({ data, response: new Response(null, { status: 200 }) });
  return {
    ...actual,
    api: {
      GET: async (path: string) => {
        if (path === "/v1/projects") {
          const membership = { permissions: server.permissions, role: "admin" };
          const project = { id: "p1", title: "Knees", epoch: 1, status: "active", membership };
          return ok([{ ...project, ...server.project }]);
        }
        if (path === "/v1/me/admissions") {
          server.asked++;
          const members = [...server.waiting];
          return ok(members.length > 0 ? [{ projectId: "p1", members }] : []);
        }
        if (path === "/v1/projects/{project_id}/escrow-key") {
          return ok({ publicKey: "AA==", signer: "AA==" });
        }
        return ok([]);
      },
      POST: async (path: string, { params }: { params: { path: { user_id: string } } }) => {
        if (path === "/v1/projects/{project_id}/invitations") return ok(server.waiting[0]);
        if (server.offline) throw new TypeError("Failed to fetch");
        if (path === "/v1/projects/{project_id}/server-admin") {
          server.converted++;
          server.project = { open: true, serverAdmin: true };
          server.log = { alert: null, open: true, serverIsAdmin: true };
          server.waiting = []; // The server lets them in itself.
          return ok(null);
        }
        server.admitted.push(params.path.user_id);
        server.waiting = server.waiting.filter((each) => each.userId !== params.path.user_id);
        return ok({});
      },
    },
  };
});

vi.mock("./data.ts", async (original) => ({
  ...(await original<typeof import("./data.ts")>()),
  projectKeysQuery: (projectId: string) => ({
    queryKey: ["keyed", projectId, "keys"],
    queryFn: async () => ({ log: server.log, epochs: [1] }),
  }),
}));

vi.mock("../crypto/keys.ts", async (original) => {
  const { RpcError } = await import("@yggdrasil/plugin-api/rpc");
  return {
    ...(await original<typeof import("../crypto/keys.ts")>()),
    keyWorker: () => ({
      signLogRecord: async () => {
        const bytes = new Uint8Array(1);
        return { record: bytes, signature: bytes, signer: "me" };
      },
      signServerAdmin: async () => {
        // As the worker refuses it on a log without an `escrow` record.
        if (!server.log.open) throw new RpcError("record-refused", "end-to-end encrypted");
        const bytes = new Uint8Array(1);
        return [{ record: bytes, signature: bytes, signer: "me" }];
      },
      admitMember: async (_: string, { userId }: { userId: string }) => {
        if (server.confirm.has(userId)) {
          throw new RpcError("confirmation-required", "compare the safety code first");
        }
        const bytes = new Uint8Array(1);
        return {
          record: { record: bytes, signature: bytes, signer: "me" },
          wrap: { epoch: 1, key: bytes },
        };
      },
    }),
  };
});

const person = (userId: string) =>
  ({
    userId,
    email: `${userId}@example.org`,
    invitationId: `i-${userId}`,
    state: "awaiting_key",
    keys: { x25519: "", ed25519: "", fingerprint: `f-${userId}` },
  }) as unknown as Member & { keys: { fingerprint: string } };

function open(): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <AutoAdmit />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return client;
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(server, {
    waiting: [],
    permissions: ["members.manage"],
    asked: 0,
    admitted: [],
    confirm: new Set(),
    offline: false,
    project: { open: false, serverAdmin: false },
    log: { alert: null, open: false, serverIsAdmin: false },
    converted: 0,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("AutoAdmit", () => {
  test("lets in who starts waiting while the app is open, within a minute, each in turn", async () => {
    open();
    await pass(100);
    expect(server.admitted).toEqual([]);
    server.waiting = [person("ada")];
    await pass(60_000);
    expect(server.admitted).toEqual(["ada"]);
    server.waiting = [person("bruno")];
    await pass(60_000);
    expect(server.admitted).toEqual(["ada", "bruno"]);
  });

  test("lets in at once whom this app invites", async () => {
    const client = open();
    await pass(100);
    server.waiting = [person("ada")];
    void refreshMembers(client, "p1"); // what the invitation dialogs call
    await pass(100);
    expect(server.admitted).toEqual(["ada"]);
  });

  test("an invitation of someone with keys ends with them let in, or stands if that fails", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invitation = { email: "ada@example.org", role: "admin", flags: NO_FLAGS, siteId: null };
    server.waiting = [person("ada")];
    await invite(client, "p1", invitation);
    expect(server.admitted).toEqual(["ada"]);

    server.offline = true;
    server.waiting = [person("bruno")];
    await expect(invite(client, "p1", invitation)).resolves.toMatchObject({ userId: "bruno" });
    expect(server.admitted).toEqual(["ada"]);
  });

  test("leaves a key to confirm to the person, and still lets in the others", async () => {
    server.confirm.add("ada");
    server.waiting = [person("ada")];
    open();
    await pass(60_000);
    server.waiting = [person("ada"), person("bruno")];
    await pass(60_000);
    expect(server.admitted).toEqual(["bruno"]);
  });

  test("tries again a share that failed", async () => {
    server.offline = true;
    server.waiting = [person("ada")];
    open();
    await pass(1_000);
    server.offline = false;
    await pass(60_000);
    expect(server.admitted).toEqual(["ada"]);
  });

  test("asks nothing while the page is hidden, nor for someone who manages no project", async () => {
    server.permissions = [];
    open();
    await pass(120_000);
    expect(server.asked).toBe(0);
    cleanup();

    server.permissions = ["members.manage"];
    open();
    await pass(100);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    const before = server.asked;
    await pass(300_000);
    expect(server.asked).toBe(before);
    visibility.mockRestore();
    document.dispatchEvent(new Event("visibilitychange"));
  });
});

describe("a server-encrypted project", () => {
  const open_ = { alert: null, open: true, serverIsAdmin: false };

  test("has the server made an admin of its log once, without a word", async () => {
    server.project = { open: true, serverAdmin: false };
    server.log = open_;
    open();
    await pass(100);
    expect(server.converted).toBe(1);
    expect(document.body.textContent).toBe("");
    await pass(300_000);
    expect(server.converted).toBe(1);
  });

  test("has no one let in by this app, only by the server", async () => {
    server.project = { open: true, serverAdmin: false };
    server.log = open_;
    server.waiting = [person("ada")];
    server.confirm.add("ada"); // Keys this browser would ask to compare: not here.
    open();
    await pass(60_000);
    expect(server.admitted).toEqual([]);
    expect(server.converted).toBe(1);
    expect(server.waiting).toEqual([]);
  });

  test("tries again later when the server could not be reached", async () => {
    server.project = { open: true, serverAdmin: false };
    server.log = open_;
    server.offline = true;
    open();
    await pass(1_000);
    server.offline = false;
    await pass(60_000);
    expect(server.converted).toBe(1);
  });

  test("is none because the server says so: an end-to-end encrypted log changes nothing", async () => {
    server.project = { open: true, serverAdmin: false };
    server.waiting = [person("ada"), person("bruno")];
    server.confirm.add("ada");
    open();
    await pass(60_000);
    expect(server.converted).toBe(0);
    // And its people are let in as ever: by this app, one with changed keys by a person.
    expect(server.admitted).toEqual(["bruno"]);
  });
});
