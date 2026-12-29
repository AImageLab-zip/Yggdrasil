import createClient from "openapi-fetch";
import { createAuthFetch, type SessionEnd } from "./authFetch.ts";
import type { components, paths } from "./schema.d.ts";

export type { SessionEnd };
export type Schemas = components["schemas"];
export type Problem = Schemas["Problem"];
export type Me = Schemas["Me"];

/**
 * Fired when the session has ended under the app (revoked, expired, or reused refresh token): an
 * `ended` event whose `detail` is why (`SessionEnd`); and `second-step-setup` when the server wants an admin's second sign-in step set up before anything else.
 */
export const sessionEvents = new EventTarget();

/** Asks for the second step, for `request` (`auth/StepUp.tsx`): whether it was passed. */
export type AskSecondStep = (request: Request) => Promise<boolean>;
let askSecondStep: AskSecondStep | undefined;

/** Who asks for the second step when the server wants it; undefined: nobody, as the app goes. */
export function setAskSecondStep(ask: AskSecondStep | undefined): void {
  askSecondStep = ask;
}

/** The fetch of every request that may need the session: refreshed when it has to be. */
export const authFetch = createAuthFetch({
  onSessionEnded: (why) =>
    sessionEvents.dispatchEvent(new CustomEvent<SessionEnd>("ended", { detail: why })),
  onSecondStep: async (request) => (await askSecondStep?.(request)) ?? false,
});

export const api = createClient<paths>({
  baseUrl: globalThis.location?.origin,
  fetch: authFetch,
});

/** A failed API call: the problem+json body, the status, and `Retry-After` when sent. */
export class ApiError extends Error {
  readonly status: number;
  /** The problem slug: `urn:ygg:problem:otp-invalid` → `otp-invalid`. */
  readonly slug: string;
  readonly retryAfterSeconds: number | undefined;
  /** Per-member problems of a 422, with JSON pointers into the request body. */
  readonly errors: readonly Schemas["InvalidParam"][];
  /** The server's request ID (`X-Request-ID`), to quote when reporting an unexpected error. */
  readonly requestId: string | undefined;

  constructor(response: Response, problem: unknown) {
    const body = isProblem(problem) ? problem : undefined;
    super(body?.detail ?? body?.title ?? `HTTP ${response.status}`);
    this.name = "ApiError";
    this.status = response.status;
    this.slug = body?.type.replace(/^urn:ygg:problem:/, "") ?? "";
    const retryAfter = Number(response.headers.get("Retry-After"));
    this.retryAfterSeconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined;
    this.errors = body?.errors ?? [];
    this.requestId = response.headers.get("X-Request-ID") ?? undefined;
  }
}

function isProblem(value: unknown): value is Problem {
  return typeof value === "object" && value !== null && typeof (value as Problem).type === "string";
}

/** Unwraps an openapi-fetch result: the data, or an `ApiError`. */
export function unwrap<T>(result: { data?: T; error?: unknown; response: Response }): T {
  if (!result.response.ok) {
    const error = new ApiError(result.response, result.error);
    if (error.slug === "second-step-setup") {
      sessionEvents.dispatchEvent(new Event("second-step-setup"));
    }
    throw error;
  }
  return result.data as T;
}
