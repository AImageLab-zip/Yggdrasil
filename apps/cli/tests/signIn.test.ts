import { afterEach, expect, it, vi } from "vitest";
import { Session } from "../src/api.ts";
import { signIn } from "../src/keys.ts";
import type { Output } from "../src/output.ts";

/** A server whose account has the second step on: the emailed code, then `right`. */
function fakeServer(right: string) {
  const seen: { path: string; agent: string | null; cookie: string | null; body: unknown }[] = [];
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
    if (path === "/v1/auth/otp") return new Response(null, { status: 202 });
    if (path === "/v1/auth/otp/verify") {
      return Response.json({
        purpose: "second-step",
        token: "t1",
        expiresAt: "2026-12-23T12:00:00Z",
        authenticator: true,
        passkey: false,
      });
    }
    if (body.code !== right) {
      return new Response(
        JSON.stringify({ type: "urn:ygg:problem:second-step-invalid", title: "x" }),
        { status: 400 },
      );
    }
    const headers = new Headers({ "content-type": "application/json" });
    headers.append("set-cookie", "__Host-ygg_refresh=r1; Path=/");
    headers.append("set-cookie", "__Host-ygg_browser=b1; Path=/");
    return new Response(JSON.stringify({ id: "u1", email: "a@example.org" }), { headers });
  });
  return seen;
}

afterEach(() => vi.unstubAllGlobals());

it("asks for the second step's code, again after a wrong one, and keeps what names this machine", async () => {
  const seen = fakeServer("123456");
  const kept: [string, string][] = [];
  const session: Session = new Session("https://ygg.example.org", "", (token) => {
    kept.push([token, session.browser]);
  });
  const answers = ["12345678", "000000", " 123456 "];
  const asked: string[] = [];
  const output = {
    info: () => {},
    prompt: async (question: string) => {
      asked.push(question);
      return answers.shift() ?? "";
    },
  } as unknown as Output;
  expect((await signIn(session, "a@example.org", output)).id).toBe("u1");
  expect(asked).toHaveLength(3);
  expect(asked[1]).toMatch(/authenticator app/);
  expect(seen[1]?.body).toMatchObject({ secondStep: true });
  expect(seen.at(-1)?.body).toEqual({ token: "t1", code: "123456" });
  expect(seen[0]?.agent).toMatch(/^ygg\/\d/);
  expect(kept).toEqual([["r1", "b1"]]);
  // Signing in here again says which machine this is.
  await signIn(new Session("https://ygg.example.org", "", undefined, "b1"), "a@example.org", {
    ...output,
    prompt: async () => "123456",
  } as unknown as Output);
  expect(seen.at(-1)?.cookie).toBe("__Host-ygg_browser=b1");
});
