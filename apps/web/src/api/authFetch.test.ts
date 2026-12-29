import { beforeEach, expect, test, vi } from "vitest";
import { createAuthFetch, type SessionEnd } from "./authFetch.ts";

/** A FIFO mutex with the Web Locks call shape (jsdom has no `navigator.locks`). */
function fakeLocks(): LockManager {
  let tail: Promise<unknown> = Promise.resolve();
  const request = (_name: string, callback: () => Promise<unknown>) => {
    const run = tail.then(callback);
    tail = run.catch(() => undefined);
    return run;
  };
  return { request } as unknown as LockManager;
}

interface Server {
  fetch: typeof fetch;
  calls: string[];
  /** Access tokens the server accepts; a refresh issues the next one. */
  state: { token: number; refreshOk: boolean | "error" | "operator" | "passkey" };
}

/** A fake API: requests carry the current access token implicitly, like a cookie jar. */
function fakeServer(): Server {
  const state = { token: 0, refreshOk: true as Server["state"]["refreshOk"] };
  let issued = 0;
  const calls: string[] = [];
  const server = async (input: RequestInfo | URL) => {
    const request = input as Request;
    const path = new URL(request.url).pathname;
    calls.push(`${request.method} ${path}`);
    // The token is checked on arrival; the answer comes a little later.
    const authorized = state.token > 0;
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (path === "/v1/auth/refresh") {
      if (state.refreshOk === "error") return new Response(null, { status: 503 });
      if (state.refreshOk === "operator" || state.refreshOk === "passkey") {
        const why = state.refreshOk === "operator" ? "by-operator" : "passkey";
        const type = `urn:ygg:problem:session-ended-${why}`;
        return Response.json({ type, status: 401 }, { status: 401 });
      }
      if (!state.refreshOk) return new Response(null, { status: 401 });
      issued += 1;
      state.token = issued;
      return new Response(null, { status: 204 });
    }
    const body = request.method === "POST" ? await request.text() : "";
    return authorized ? Response.json({ path, body }) : new Response(null, { status: 401 });
  };
  return { fetch: server as typeof fetch, calls, state };
}

let server: Server;
let ended: ReturnType<typeof vi.fn<(why: SessionEnd) => void>>;
let call: (path: string, init?: RequestInit) => Promise<Response>;

beforeEach(() => {
  localStorage.clear();
  server = fakeServer();
  ended = vi.fn<(why: SessionEnd) => void>();
  const authFetch = createAuthFetch({
    fetch: server.fetch,
    locks: fakeLocks(),
    onSessionEnded: ended,
  });
  call = (path, init) => authFetch(new Request(`http://localhost${path}`, init));
});

test("concurrent 401s share one refresh, then each request is retried once", async () => {
  const responses = await Promise.all([
    call("/v1/me"),
    call("/v1/me/sessions"),
    call("/v1/me/locale", { method: "POST", body: "payload" }),
  ]);

  expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
  expect(server.calls.filter((c) => c === "POST /v1/auth/refresh")).toHaveLength(1);
  expect(server.calls.filter((c) => c.endsWith("/v1/me"))).toHaveLength(2);
  // The retried POST still carries its body.
  expect(await responses[2]?.json()).toEqual({ path: "/v1/me/locale", body: "payload" });
  expect(ended).not.toHaveBeenCalled();
});

test("a refresh by another tab is reused instead of refreshing again", async () => {
  const pending = call("/v1/me");
  // Another tab refreshes while this request is in flight.
  localStorage.setItem("ygg.session.generation", "1");
  server.state.token = 99;

  // The request still gets its 401, but retries without refreshing: the generation moved.
  const response = await pending;
  expect(response.status).toBe(200);
  expect(server.calls).toEqual(["GET /v1/me", "GET /v1/me"]);
});

test("the retry happens once: a second 401 is returned as is", async () => {
  const authFetch = createAuthFetch({
    fetch: (async (input: RequestInfo | URL) => {
      const path = new URL((input as Request).url).pathname;
      server.calls.push(path);
      return new Response(null, { status: path === "/v1/auth/refresh" ? 204 : 401 });
    }) as typeof fetch,
    locks: fakeLocks(),
    onSessionEnded: ended,
  });

  const response = await authFetch(new Request("http://localhost/v1/me"));
  expect(response.status).toBe(401);
  expect(server.calls).toEqual(["/v1/me", "/v1/auth/refresh", "/v1/me"]);
  expect(ended).not.toHaveBeenCalled();
});

test("a refused refresh ends the session and returns the 401", async () => {
  server.state.refreshOk = false;

  const responses = await Promise.all([call("/v1/me"), call("/v1/me/sessions")]);

  expect(responses.map((r) => r.status)).toEqual([401, 401]);
  expect(ended).toHaveBeenCalledWith("ended");
  expect(server.calls.filter((c) => !c.includes("refresh"))).toHaveLength(2);
});

test.each(["operator", "passkey"] as const)(
  "a session ended for good says why: %s",
  async (why) => {
    server.state.refreshOk = why;

    const response = await call("/v1/me");

    expect(response.status).toBe(401);
    expect(ended).toHaveBeenCalledWith(why);
  },
);

test("a transient refresh failure keeps the session", async () => {
  server.state.refreshOk = "error";

  const response = await call("/v1/me");

  expect(response.status).toBe(401);
  expect(ended).not.toHaveBeenCalled();
});

test("auth ceremonies are never refreshed around", async () => {
  const response = await call("/v1/auth/otp/verify", { method: "POST", body: "{}" });

  expect(response.status).toBe(401);
  expect(server.calls).toEqual(["POST /v1/auth/otp/verify"]);
});

test("a request the second step comes before goes again once the person passed it", async () => {
  let passed = false;
  const bodies: string[] = [];
  const guarded = (async (input: RequestInfo | URL) => {
    const request = input as Request;
    bodies.push(await request.text());
    return passed
      ? Response.json({ done: true })
      : Response.json({ type: "urn:ygg:problem:second-step-required" }, { status: 403 });
  }) as typeof fetch;
  const onSecondStep = vi.fn(async () => {
    passed = true;
    return true;
  });
  const options = { fetch: guarded, locks: fakeLocks(), storage: localStorage };
  const asking = createAuthFetch({ ...options, onSessionEnded: ended, onSecondStep });
  const change = () =>
    new Request("https://ygg.example.org/v1/projects", { method: "POST", body: "{}" });
  expect((await asking(change())).status).toBe(200);
  expect(bodies).toEqual(["{}", "{}"]);
  expect(onSecondStep).toHaveBeenCalledOnce();

  // Declined: the server's refusal, with its body still to read.
  passed = false;
  const declined = createAuthFetch({
    ...options,
    onSessionEnded: ended,
    onSecondStep: async () => false,
  });
  const refused = await declined(change());
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ type: "urn:ygg:problem:second-step-required" });
});
