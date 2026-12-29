/**
 * The API as the command line reaches it: the web app's typed client (`schema.d.ts`) on the
 * server's origin, which it also sends as `Origin` (the API refuses unsafe methods without the
 * web app's), with the session's cookies kept in memory. An expired access token is refreshed once
 * with the refresh token, and the request is sent again. So is one that the account's second step
 * has to come before (403 `second-step-required`), once `onSecondStep` passed it.
 */
import createClient, { type Client } from "openapi-fetch";
import type { components, paths } from "../../web/src/api/schema.d.ts";

export type Schemas = components["schemas"];
export type Api = Client<paths>;

const ACCESS = "__Host-ygg_access";
const REFRESH = "__Host-ygg_refresh";
/** Says that the account knows this machine, so signing in on it again is no news to email. */
const BROWSER = "__Host-ygg_browser";

/** The commit a compiled binary was built from: `scripts/stamp.ts` writes it into the bundle. */
const COMMIT = "@commit@";

/** `release`, and the commit a binary was built from: two builds of one release differ. */
export function versionOf(release: string, commit: string): string {
  return commit.startsWith("@") ? release : `${release}+${commit}`;
}

/** The command line's version, the platform's, which its `User-Agent` carries. */
export const VERSION = versionOf("4.0.0", COMMIT);

/** Systems as people know them (the account's devices and emails name them). */
const SYSTEMS: Readonly<Record<string, string>> = {
  darwin: "Macintosh",
  linux: "Linux",
  win32: "Windows",
};

/** A failed API call: the problem+json body's slug and detail, and the status. */
export class ApiError extends Error {
  readonly status: number;
  /** `urn:ygg:problem:otp-invalid` → `otp-invalid`. */
  readonly slug: string;
  readonly retryAfterSeconds: number | undefined;
  readonly errors: readonly Schemas["InvalidParam"][];

  constructor(response: Response, problem: unknown) {
    const body = isProblem(problem) ? problem : undefined;
    super(body?.detail ?? body?.title ?? `HTTP ${response.status}`);
    this.name = "ApiError";
    this.status = response.status;
    this.slug = body?.type.replace(/^urn:ygg:problem:/, "") ?? "";
    const retryAfter = Number(response.headers.get("Retry-After"));
    this.retryAfterSeconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined;
    this.errors = body?.errors ?? [];
  }
}

function isProblem(value: unknown): value is Schemas["Problem"] {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Schemas["Problem"]).type === "string"
  );
}

/** Unwraps an openapi-fetch result: the data, or an `ApiError`. */
export function unwrap<T>(result: { data?: T; error?: unknown; response: Response }): T {
  if (!result.response.ok) throw new ApiError(result.response, result.error);
  return result.data as T;
}

/** A server's origin (`https://ygg.example.org`), from what the user typed. */
export function serverOrigin(server: string): string {
  const url = new URL(/^[a-z]+:\/\//i.test(server) ? server : `https://${server}`);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`not a web address: ${server}`);
  }
  return url.origin;
}

/**
 * A session on one server. `refreshToken` is the refresh cookie kept from an earlier run (the
 * credentials file); `onRefresh` hears each new one, which the server rotates on every refresh.
 */
export class Session {
  readonly api: Api;
  readonly origin: string;
  private access = "";
  private refreshToken: string;
  private refreshing: Promise<boolean> | undefined;
  /** Asks for the second step and passes it in this session: whether it did. */
  onSecondStep: (() => Promise<boolean>) | undefined;
  private passing: Promise<boolean> | undefined;

  constructor(
    origin: string,
    refreshToken = "",
    private readonly onRefresh: (token: string) => void | Promise<void> = () => {},
    /** This machine's value as the server gave it at an earlier sign-in; it may give a new one. */
    public browser = "",
  ) {
    this.origin = origin;
    this.refreshToken = refreshToken;
    this.api = createClient<paths>({ baseUrl: origin, fetch: (request) => this.fetch(request) });
  }

  /** Whether the session holds a refresh token (it may still have expired). */
  get hasSession(): boolean {
    return this.refreshToken !== "";
  }

  private async send(request: Request): Promise<Response> {
    const headers = new Headers(request.headers);
    headers.set("origin", this.origin);
    headers.set("user-agent", `ygg/${VERSION} (${SYSTEMS[process.platform] ?? process.platform})`);
    const cookies = [
      this.access && `${ACCESS}=${this.access}`,
      this.refreshToken && `${REFRESH}=${this.refreshToken}`,
      this.browser && `${BROWSER}=${this.browser}`,
    ].filter(Boolean);
    if (cookies.length > 0) headers.set("cookie", cookies.join("; "));
    const response = await fetch(new Request(request, { headers }));
    let rotated = false;
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";", 1)[0] ?? "";
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (name === ACCESS) this.access = value;
      if (name === BROWSER) this.browser = value;
      if (name === REFRESH && value !== this.refreshToken) {
        this.refreshToken = value;
        rotated = true;
      }
    }
    // Once every cookie is read: who keeps the token keeps `browser` with it.
    if (rotated) await this.onRefresh(this.refreshToken);
    return response;
  }

  private async fetch(request: Request): Promise<Response> {
    const again = request.clone();
    const response = await this.refreshed(request);
    if (response.status !== 403 || !this.onSecondStep) return response;
    const problem: unknown = await response
      .clone()
      .json()
      .catch(() => undefined);
    if (!isProblem(problem) || problem.type !== "urn:ygg:problem:second-step-required") {
      return response;
    }
    // Once for the requests that meet it together.
    this.passing ??= this.onSecondStep().finally(() => {
      this.passing = undefined;
    });
    return (await this.passing) ? this.refreshed(again) : response;
  }

  private async refreshed(request: Request): Promise<Response> {
    const again = request.clone();
    const response = await this.send(request);
    const path = new URL(request.url).pathname;
    if (response.status !== 401 || path.startsWith("/v1/auth/") || !this.refreshToken) {
      return response;
    }
    if (!(await this.refresh())) return response;
    return this.send(again);
  }

  /** Refreshes the access token, once for concurrent callers; false when the session ended. */
  refresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      try {
        const result = await this.send(
          new Request(`${this.origin}/v1/auth/refresh`, { method: "POST" }),
        );
        if (!result.ok) {
          this.access = "";
          return false;
        }
        return true;
      } finally {
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }
}
