/**
 * The fetch every API call goes through. On a 401 it refreshes the session once, shared by all
 * concurrent requests and all tabs, then retries the request once.
 *
 * Single flight: refreshes run under one Web Lock, and a counter in localStorage records each
 * successful refresh. A request whose counter value changed while it was in flight (another
 * request or tab refreshed meanwhile) just retries, so the refresh token rotates once per expiry.
 *
 * On a 403 `second-step-required` it asks the person for their authenticator app's code
 * (`auth/StepUp.tsx`), whatever page they are on, and sends the request again once they gave it.
 */

const LOCK_NAME = "ygg-session-refresh";
const GENERATION_KEY = "ygg.session.generation";

/**
 * Why a session is gone: an operator ended it, a passkey had opened it (they no longer sign in),
 * or anything else (it expired, another device signed it out).
 */
export type SessionEnd = "operator" | "passkey" | "ended";

export interface AuthFetchOptions {
  fetch?: typeof fetch;
  locks?: LockManager;
  storage?: Storage;
  /** The session is gone (the refresh was refused); the app returns to sign-in, which says why. */
  onSessionEnded: (why: SessionEnd) => void;
  /**
   * The server wants the second step in this session first: true once it was passed. False leaves
   * the refusal to whoever asked; closing the dialog may throw instead (`StepUpCancelled`).
   */
  onSecondStep?: (request: Request) => Promise<boolean>;
}

export function createAuthFetch({
  fetch: baseFetch = globalThis.fetch.bind(globalThis),
  locks = navigator.locks,
  storage = localStorage,
  onSessionEnded,
  onSecondStep = async () => false,
}: AuthFetchOptions): (request: Request) => Promise<Response> {
  const generation = () => readGeneration(storage);

  /** True when the session is usable again, why it ended when it has. */
  async function refresh(seen: number, url: string): Promise<true | SessionEnd | undefined> {
    return locks.request(LOCK_NAME, async () => {
      if (generation() !== seen) return true;
      const response = await baseFetch(
        new Request(new URL("/v1/auth/refresh", url), { method: "POST", credentials: "include" }),
      );
      if (response.ok) {
        storage.setItem(GENERATION_KEY, String(seen + 1));
        return true;
      }
      // 401 means the refresh token is missing, expired, revoked or reused. Anything else
      // (a 5xx, a 429) is transient: keep the session and let the caller see the 401.
      if (response.status !== 401) return undefined;
      return ENDED[(await problemType(response)) ?? ""] ?? "ended";
    });
  }

  async function refreshed(request: Request): Promise<Response> {
    const seen = generation();
    const retry = request.clone();
    const response = await baseFetch(request);
    if (response.status !== 401) return response;

    const usable = await refresh(seen, request.url);
    if (usable === true) return baseFetch(retry);
    if (usable !== undefined) onSessionEnded(usable);
    return response;
  }

  return async (request) => {
    if (isAuthCeremony(request.url)) return baseFetch(request);
    const again = request.clone();
    const response = await refreshed(request);
    if (response.status !== 403) return response;
    if ((await problemType(response.clone())) !== "urn:ygg:problem:second-step-required") {
      return response;
    }
    return (await onSecondStep(again)) ? refreshed(again) : response;
  };
}

const ENDED: Readonly<Record<string, SessionEnd>> = {
  "urn:ygg:problem:session-ended-by-operator": "operator",
  "urn:ygg:problem:session-ended-passkey": "passkey",
};

async function problemType(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    const type = typeof body === "object" && body !== null ? Reflect.get(body, "type") : undefined;
    return typeof type === "string" ? type : undefined;
  } catch {
    return undefined;
  }
}

function readGeneration(storage: Storage): number {
  return Number(storage.getItem(GENERATION_KEY) ?? 0) || 0;
}

/** Sign-in, refresh and sign-out answer 401 for their own reasons; never refresh around them. */
function isAuthCeremony(url: string): boolean {
  return new URL(url).pathname.startsWith("/v1/auth/");
}
