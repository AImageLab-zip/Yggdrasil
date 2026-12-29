import { afterEach, expect, it, vi } from "vitest";
import { type Schemas, Session, unwrap } from "../src/api.ts";
import { checkSecondStep, passSecondStep, signIn } from "../src/keys.ts";
import type { Output } from "../src/output.ts";

const EMAILED = "12345678";
const APP = "123456";

/**
 * A server whose account has the second step on. `closed`: strangers used the app's wrong codes up.
 * What only an admin may do needs the step passed in the session.
 */
function fakeServer({ closed = false } = {}) {
  const seen: { path: string; agent: string | null; cookie: string | null; body: unknown }[] = [];
  let passed = false;
  const problem = (status: number, slug: string) =>
    new Response(JSON.stringify({ type: `urn:ygg:problem:${slug}`, title: "x" }), { status });
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    const text = await request.text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    seen.push({
      path,
      agent: request.headers.get("user-agent"),
      cookie: request.headers.get("cookie"),
      body,
    });
    const headers = new Headers({ "content-type": "application/json" });
    headers.append("set-cookie", "__Host-ygg_refresh=r1; Path=/");
    headers.append("set-cookie", "__Host-ygg_browser=b1; Path=/");
    const user = { id: "u1", email: "a@example.org" };
    switch (path) {
      case "/v1/auth/otp":
        return new Response(null, { status: 202 });
      case "/v1/auth/otp/verify":
        if (body.code !== EMAILED) return problem(400, "otp-invalid");
        return new Response(JSON.stringify({ purpose: "sign-in", user }), { headers });
      case "/v1/auth/authenticator":
        if (closed) return problem(429, "authenticator-closed");
        if (body.code !== APP) return problem(400, "second-step-invalid");
        passed = true;
        return new Response(JSON.stringify(user), { headers });
      case "/v1/me/second-step/confirm":
        if (body.code !== APP) return problem(400, "second-step-invalid");
        passed = true;
        return new Response(null, { status: 204 });
      default:
        return passed ? Response.json([]) : problem(403, "second-step-required");
    }
  });
  return seen;
}

/** Types `answers`, one a question; the input then ends. */
function typist(...answers: string[]) {
  const asked: string[] = [];
  const said: string[] = [];
  const output = {
    info: (text: string) => said.push(text),
    prompt: async (question: string) => {
      asked.push(question);
      const answer = answers.shift();
      if (answer === undefined) throw new Error("no more input");
      return answer;
    },
  } as unknown as Output;
  return { asked, said, output };
}

afterEach(() => vi.unstubAllGlobals());

it("signs in with the app's code, again after a wrong one, and keeps what names this machine", async () => {
  const seen = fakeServer();
  const kept: [string, string][] = [];
  const session: Session = new Session("https://ygg.example.org", "", (token) => {
    kept.push([token, session.browser]);
  });
  const { asked, output } = typist("12", "000000", " 123 456 ");
  expect((await signIn(session, "a@example.org", output)).id).toBe("u1");
  expect(asked).toHaveLength(3);
  expect(seen.map(({ path }) => path)).toEqual([
    "/v1/auth/authenticator",
    "/v1/auth/authenticator",
  ]);
  expect(seen.at(-1)?.body).toEqual({ email: "a@example.org", code: APP, remember: true });
  expect(seen[0]?.agent).toMatch(/^ygg\/\d/);
  expect(kept).toEqual([["r1", "b1"]]);
  // Signing in here again says which machine this is.
  const again = new Session("https://ygg.example.org", "", undefined, "b1");
  await signIn(again, "a@example.org", typist(APP).output);
  expect(seen.at(-1)?.cookie).toBe("__Host-ygg_browser=b1");
});

it("sends an emailed code on Enter, and when the app's codes are used up", async () => {
  const seen = fakeServer();
  const session = new Session("https://ygg.example.org");
  await signIn(session, "a@example.org", typist("", "1", EMAILED).output);
  expect(seen.map(({ path }) => path)).toEqual([
    "/v1/auth/otp",
    "/v1/auth/otp/verify",
    "/v1/auth/otp/verify",
  ]);

  fakeServer({ closed: true });
  const { said, output } = typist(APP, EMAILED);
  await signIn(new Session("https://ygg.example.org"), "a@example.org", output);
  expect(said.join("\n")).toMatch(/Too many wrong codes[\s\S]*code was sent/);
});

it("signed in by email, asks for the app's code once before an admin's act", async () => {
  const seen = fakeServer();
  const session = new Session("https://ygg.example.org");
  await signIn(session, "a@example.org", typist("", EMAILED).output);
  const { asked, output } = typist("000000", APP);
  session.onSecondStep = () => passSecondStep(session, output);
  const users = () => session.api.GET("/v1/admin/users");
  const answers = await Promise.all([users(), users()]);
  expect(answers.map(unwrap)).toEqual([[], []]);
  expect(asked).toHaveLength(2);
  unwrap(await users());
  expect(seen.filter(({ path }) => path === "/v1/me/second-step/confirm")).toHaveLength(2);
});

it("does not wait for a code where nobody types: the act is refused", async () => {
  fakeServer();
  const session = new Session("https://ygg.example.org");
  const { said, output } = typist();
  session.onSecondStep = () => passSecondStep(session, output);
  const refused = await session.api.GET("/v1/admin/users");
  expect(refused.response.status).toBe(403);
  expect(said.at(-1)).toMatch(/`ygg login`/);
});

it("tells an admin without a second step where to set it up, and stops once they have to", () => {
  const session = new Session("https://ygg.example.org");
  const me = (step: Partial<NonNullable<Schemas["Me"]["secondStep"]>>) =>
    ({
      secondStep: {
        on: false,
        due: null,
        required: false,
        passed: false,
        emailed: true,
        replacesPasskey: false,
        ...step,
      },
    }) as Schemas["Me"];
  const said: string[] = [];
  const output = { info: (text: string) => said.push(text) } as unknown as Output;

  checkSecondStep(session, me({}), output);
  checkSecondStep(session, me({ on: true }), output);
  expect(said).toEqual([]);
  const due = "2027-01-22T10:00:00Z";
  checkSecondStep(session, me({ due }), output);
  expect(said).toHaveLength(1);
  expect(said[0]).toMatch(/^From 22 January 2027 .* https:\/\/ygg\.example\.org .*browser/);
  expect(() => checkSecondStep(session, me({ due, required: true }))).toThrow(
    /authenticator app.*not set up.*https:\/\/ygg\.example\.org .*browser/,
  );
});
