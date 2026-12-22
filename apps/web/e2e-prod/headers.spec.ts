/**
 * The production stack's HTTP surface (deploy/caddy): security headers on every host, the CSP
 * the app runs under, Subresource Integrity on the build, caching, what is and is not proxied,
 * and HTTPS only.
 */
import { createHash } from "node:crypto";
import { type APIResponse, expect, test } from "@playwright/test";
import { createUser, readOtp, uniqueEmail } from "../e2e/helpers.ts";
import { smoke } from "./stack.ts";

/** The CSP of a response as directive name → sources. */
function csp(response: APIResponse): Map<string, string[]> {
  const header = response.headers()["content-security-policy"];
  expect(header, `CSP of ${response.url()}`).toBeTruthy();
  return new Map(
    (header ?? "")
      .split(";")
      .map((part) => part.trim().split(/\s+/))
      .filter(([name]) => name)
      .map(([name = "", ...sources]) => [name, sources]),
  );
}

function expectSecurityHeaders(response: APIResponse): void {
  const headers = response.headers();
  const hsts = /max-age=(\d+)/.exec(headers["strict-transport-security"] ?? "");
  expect(Number(hsts?.[1]), `HSTS of ${response.url()}`).toBeGreaterThanOrEqual(31_536_000);
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers.server, "the Server header is removed").toBeUndefined();
  expect(headers.via, "the Via header is removed").toBeUndefined();
}

function expectPageHeaders(response: APIResponse): void {
  expectSecurityHeaders(response);
  const headers = response.headers();
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["cross-origin-opener-policy"]).toBe("same-origin");
  expect(headers["permissions-policy"]).toContain("camera=()");
  // Dictation: the app's own pages only.
  expect(headers["permissions-policy"]).toContain("microphone=(self)");
  const policy = csp(response);
  expect(policy.get("frame-ancestors")).toEqual(["'none'"]);
  expect(policy.get("default-src")).toEqual(["'none'"]);
  expect(policy.get("object-src") ?? policy.get("default-src")).toEqual(["'none'"]);
  for (const sources of policy.values()) {
    expect(sources).not.toContain("'unsafe-eval'");
    expect(sources).not.toContain("*");
    expect(sources).not.toContain("blob:");
  }
}

test("the app's page: CSP, security headers, no caching", async ({ request }) => {
  const response = await request.get("/projects");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("text/html");
  expectPageHeaders(response);
  expect(response.headers()["cache-control"]).toBe("no-cache");

  const policy = csp(response);
  const scripts = policy.get("script-src") ?? [];
  expect(scripts).toContain("'self'");
  expect(scripts).toContain("'wasm-unsafe-eval'");
  expect(scripts).not.toContain("'unsafe-inline'");
  // Only the import map is inline, allowed by its hash.
  expect(scripts.filter((s) => s.startsWith("'sha256-"))).toHaveLength(1);
  expect(policy.get("connect-src")).toEqual(["'self'", smoke.s3Url]);
  expect(policy.get("worker-src")).toEqual(["'self'"]);
  expect(policy.get("base-uri")).toEqual(["'none'"]);
});

test("every script and stylesheet of the build carries a matching integrity hash", async ({
  request,
}) => {
  const html = await (await request.get("/")).text();
  const map = /<script type="importmap">([^<]*)<\/script>/.exec(html)?.[1];
  expect(map, "the import map").toBeTruthy();
  const integrity = (JSON.parse(map ?? "{}") as { integrity: Record<string, string> }).integrity;
  expect(Object.keys(integrity).length).toBeGreaterThan(10);

  // The inline import map is exactly what the CSP allows.
  const policy = csp(await request.get("/"));
  const hash = `'sha256-${createHash("sha256")
    .update(map ?? "")
    .digest("base64")}'`;
  expect(policy.get("script-src")).toContain(hash);

  // The icons are fetched by the browser, not run, and an icon link takes no integrity.
  const tags = [...html.matchAll(/<(?:script|link)\b[^>]*(?:src|href)="(\/[^"]+)"[^>]*>/g)].filter(
    ([tag]) => !/rel="(?:apple-touch-)?icon"/.test(tag),
  );
  expect(tags.length).toBeGreaterThan(2);
  const sri = (bytes: Buffer) => `sha384-${createHash("sha384").update(bytes).digest("base64")}`;
  for (const [tag, path = ""] of tags) {
    const declared = /integrity="([^"]+)"/.exec(tag)?.[1];
    expect(declared, `integrity of ${path}`).toBeTruthy();
    expect(sri(await (await request.get(path)).body()), path).toBe(declared);
  }
  // Every chunk the import map names is served with exactly that content.
  for (const [path, declared] of Object.entries(integrity)) {
    expect(sri(await (await request.get(path)).body()), path).toBe(declared);
  }
});

test("hashed assets are cached for good; a missing one is a 404, not the app", async ({
  request,
}) => {
  const html = await (await request.get("/")).text();
  const entry = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1] ?? "";
  const asset = await request.get(entry);
  expect(asset.status()).toBe(200);
  expect(asset.headers()["content-type"]).toContain("javascript");
  expect(asset.headers()["cache-control"]).toBe("public, max-age=31536000, immutable");
  // Module workers take their CSP from their own response.
  expect(csp(asset).get("script-src")).toContain("'wasm-unsafe-eval'");

  const missing = await request.get("/assets/missing-0000.js");
  expect(missing.status()).toBe(404);
  // Caddy's own error answers carry the same headers and are never cached for good.
  expectSecurityHeaders(missing);
  expect(missing.headers()["cache-control"]).toBe("no-store");
});

test("the API answers under /v1 only; its docs and metrics are not exposed", async ({
  request,
}) => {
  const health = await request.get("/v1/health");
  expect(health.status()).toBe(200);
  expect(await health.json()).toEqual({ status: "ok", version: smoke.version });
  expectSecurityHeaders(health);

  const ready = await request.get("/v1/health/ready");
  expect(await ready.json()).toEqual({ status: "ok", database: "ok", storage: "ok" });

  // These paths are the app's routes, never the API's.
  for (const path of ["/metrics", "/docs", "/openapi.json"]) {
    const response = await request.get(path);
    expect(response.headers()["content-type"], path).toContain("text/html");
    expect(await response.text(), path).toContain('<div id="root">');
  }

  // Unsafe methods need the app's Origin.
  const foreign = await request.post("/v1/auth/otp", {
    headers: { origin: "https://evil.example.org" },
    data: { email: "nobody@example.org", purpose: "sign-in" },
  });
  expect(foreign.status()).toBe(403);
});

test("export links go to the API, not the app", async ({ request }) => {
  // An unknown token: the API's problem, not the single-page app's page.
  const token = `ygx_${"A".repeat(43)}`;
  for (const path of [`/x/${token}`, `/x/${token}/2`]) {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status(), path).toBe(404);
    expect(response.headers()["content-type"], path).toContain("application/problem+json");
    expect((await response.json()).type, path).toBe("urn:ygg:problem:not-found");
    expectSecurityHeaders(response);
  }
});

test("a client cannot pick the address the API records", async ({ request }) => {
  // Caddy replaces any X-Forwarded-For it receives; the API trusts the one Caddy sets.
  const email = createUser(uniqueEmail("xff"));
  const forged = { origin: smoke.appUrl, "x-forwarded-for": "203.0.113.9" };
  const asked = new Date(Date.now() - 1000);
  const otp = await request.post("/v1/auth/otp", {
    headers: forged,
    data: { email, purpose: "sign-in" },
  });
  expect(otp.status()).toBe(202);
  const verified = await request.post("/v1/auth/otp/verify", {
    headers: forged,
    data: { email, purpose: "sign-in", code: await readOtp(email, asked) },
  });
  expect(verified.status()).toBe(200);
  const sessions = (await (await request.get("/v1/me/sessions")).json()) as {
    ipPrefix: string | null;
  }[];
  expect(sessions).toHaveLength(1);
  expect(sessions[0]?.ipPrefix).toBeTruthy();
  expect(sessions[0]?.ipPrefix).not.toBe("203.0.113.0/24");
});

test("security.txt is served on the app host too", async ({ request }) => {
  const response = await request.get("/.well-known/security.txt");
  expect(response.status()).toBe(200);
  expect(await response.text()).toMatch(/^Contact: /m);
});

test("plain HTTP redirects to HTTPS", async ({ request }) => {
  const response = await request.get(`${smoke.httpUrl}/projects`, { maxRedirects: 0 });
  expect([301, 302, 308]).toContain(response.status());
  expect(response.headers().location).toMatch(/^https:\/\/app\.ygg\.localhost/);
});

test("the S3 host: storage behind HTTPS, CORS for the app's origin only", async ({ request }) => {
  const appOrigin = new URL(smoke.appUrl).origin;
  const object = `${smoke.s3Url}/ygg/p/00000000-0000-0000-0000-000000000000/a/x`;
  const preflight = await request.fetch(object, {
    method: "OPTIONS",
    headers: {
      origin: appOrigin,
      "access-control-request-method": "PUT",
      "access-control-request-headers": "content-type",
    },
  });
  expect(preflight.status()).toBe(200);
  expect(preflight.headers()["access-control-allow-origin"]).toBe(appOrigin);
  expectSecurityHeaders(preflight);

  const foreign = await request.fetch(object, {
    method: "OPTIONS",
    headers: { origin: "https://evil.example.org", "access-control-request-method": "PUT" },
  });
  // Refused: a failed preflight stops the browser (Garage marks its errors readable by any
  // origin, so the header alone says nothing; RustFS sends none).
  expect(foreign.status()).toBe(403);

  // Without a signature, nothing.
  const anonymous = await request.get(object);
  expect(anonymous.status()).toBe(403);

  // Storage's own health and admin paths, which name its version, stay unreachable.
  for (const path of ["/minio/health/live", "/health", "/rustfs/admin/v3/info"]) {
    const meta = await request.get(`${smoke.s3Url}${path}`);
    expect(meta.status(), path).toBe(404);
    expectSecurityHeaders(meta);
  }
});

test("the landing site: its own host, CSP with hashed inline scripts", async ({ request }) => {
  const response = await request.get(`${smoke.siteUrl}/`);
  expect(response.status()).toBe(200);
  expectPageHeaders(response);
  const scripts = csp(response).get("script-src") ?? [];
  expect(scripts).not.toContain("'unsafe-inline'");
  // "Request a project" opens this instance's form.
  expect(await response.text()).toContain(`${smoke.appUrl}/request`);

  const docs = await request.get(`${smoke.siteUrl}/docs/install/`);
  expect(docs.status()).toBe(200);
  const missing = await request.get(`${smoke.siteUrl}/no-such-page/`);
  expect(missing.status()).toBe(404);
  expect(await missing.text()).toContain("<html");
  expectSecurityHeaders(missing);
});
