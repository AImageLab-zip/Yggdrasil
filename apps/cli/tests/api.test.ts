import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, Session, serverOrigin, unwrap, VERSION, versionOf } from "../src/api.ts";

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly origin: string | null;
  readonly cookie: string | null;
}

/** A fake API: `/v1/me` wants a live access token; `/v1/auth/refresh` rotates the tokens. */
function fakeServer({ refreshes = true } = {}) {
  const seen: Seen[] = [];
  let access = "";
  let refresh = "r1";
  const problem = (status: number, slug: string) =>
    new Response(JSON.stringify({ type: `urn:ygg:problem:${slug}`, title: slug }), {
      status,
      headers: { "content-type": "application/problem+json" },
    });
  vi.stubGlobal("fetch", async (request: Request) => {
    const cookie = request.headers.get("cookie");
    seen.push({
      url: new URL(request.url).pathname,
      method: request.method,
      origin: request.headers.get("origin"),
      cookie,
    });
    const path = new URL(request.url).pathname;
    if (path === "/v1/auth/refresh") {
      if (!refreshes || !cookie?.includes(`__Host-ygg_refresh=${refresh}`)) {
        return problem(401, "unauthenticated");
      }
      access = "a2";
      refresh = "r2";
      const headers = new Headers();
      headers.append("set-cookie", `__Host-ygg_access=${access}; Path=/; Secure; HttpOnly`);
      headers.append("set-cookie", `__Host-ygg_refresh=${refresh}; Path=/; Secure; HttpOnly`);
      return new Response(null, { status: 204, headers });
    }
    if (path === "/v1/me") {
      if (!access || !cookie?.includes(`__Host-ygg_access=${access}`)) {
        return problem(401, "unauthenticated");
      }
      return Response.json({ id: "u1", email: "a@example.org" });
    }
    return problem(404, "not-found");
  });
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Session", () => {
  it("refreshes an expired access token once, keeps the rotated refresh token and retries", async () => {
    const seen = fakeServer();
    const kept: string[] = [];
    const session = new Session("https://ygg.example.org", "r1", (token) => {
      kept.push(token);
    });
    const me = unwrap(await session.api.GET("/v1/me"));
    expect(me.email).toBe("a@example.org");
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET /v1/me",
      "POST /v1/auth/refresh",
      "GET /v1/me",
    ]);
    expect(seen.every((s) => s.origin === "https://ygg.example.org")).toBe(true);
    expect(seen[2]?.cookie).toBe("__Host-ygg_access=a2; __Host-ygg_refresh=r2");
    expect(kept).toEqual(["r2"]);
  });

  it("gives up with the API's problem when the session has ended", async () => {
    fakeServer({ refreshes: false });
    const session = new Session("https://ygg.example.org", "r1");
    const result = await session.api.GET("/v1/me");
    expect(result.response.status).toBe(401);
    expect(() => unwrap(result)).toThrow(ApiError);
    try {
      unwrap(result);
    } catch (error) {
      expect((error as ApiError).slug).toBe("unauthenticated");
    }
  });
});

describe("serverOrigin", () => {
  it("takes a bare host as HTTPS and keeps only the origin", () => {
    expect(serverOrigin("ygg.example.org")).toBe("https://ygg.example.org");
    expect(serverOrigin("http://localhost:5173/projects")).toBe("http://localhost:5173");
    expect(() => serverOrigin("ftp://ygg.example.org")).toThrow();
  });
});

describe("the version", () => {
  it("names the commit a binary was built from, and is the release alone from source", () => {
    expect(versionOf("4.0.0", "1a2b3c4d")).toBe("4.0.0+1a2b3c4d");
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
