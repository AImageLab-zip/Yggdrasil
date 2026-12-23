import {
  base64URLStringToBuffer,
  type PublicKeyCredentialRequestOptionsJSON,
  startAuthentication,
} from "@simplewebauthn/browser";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { api, type Me, unwrap } from "../api/client.ts";
import { forgetSharedBrowser, lockKeys } from "../crypto/keys.ts";
import { handOverPrfOutput, prfExtension, takePrfOutput, wipe } from "../crypto/passkeys.ts";
import { clearGuideStates } from "../guides/store.ts";

/**
 * Whether this browser last had a session (`in`) or none (`out`), so a signed-out page does not
 * probe `/v1/me` and log a 401 each time (audit CON-32). Unknown (a first visit) probes once. The
 * hint follows the `me` query (`followSessionHint`), whatever signed in or out; it is not a
 * credential, only a reason to ask the server.
 */
export const SESSION_HINT = "ygg.session";

function readHint(): string | null {
  try {
    return localStorage.getItem(SESSION_HINT);
  } catch {
    return null;
  }
}

function writeHint(value: "in" | "out"): void {
  try {
    localStorage.setItem(SESSION_HINT, value);
  } catch {
    // Storage blocked: every page probes, as before.
  }
}

/** Keeps the session hint in step with the `me` query; returns the unsubscribe. */
export function followSessionHint(queryClient: QueryClient): () => void {
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.query.queryKey[0] !== "me") return;
    if (event.query.queryKey.length !== 1) return;
    const data = event.query.state.data as Me | null | undefined;
    if (data === undefined) return;
    writeHint(data ? "in" : "out");
  });
}

/** The signed-in account, or null when there is no session. */
export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async (): Promise<Me | null> => {
    // Signed out last time here: no session cookie to send, nothing to ask.
    if (readHint() === "out") return null;
    const result = await api.GET("/v1/me");
    if (result.response.status === 401) return null;
    return unwrap(result);
  },
  staleTime: Number.POSITIVE_INFINITY,
});

export const sessionsQuery = queryOptions({
  queryKey: ["me", "sessions"],
  queryFn: async () => unwrap(await api.GET("/v1/me/sessions")),
});

export const passkeysQuery = queryOptions({
  queryKey: ["me", "passkeys"],
  queryFn: async () => unwrap(await api.GET("/v1/me/passkeys")),
});

export interface SignedIn {
  me: Me;
  /**
   * Whether to remember this browser's way into the data: as the person said, or true for a passkey
   * this computer itself holds. Undefined for one on a phone or a security key: the page asks.
   */
  remember: boolean | undefined;
}

/**
 * Runs the WebAuthn ceremony with any passkey of this site and opens a session. The same
 * ceremony evaluates PRF, so a passkey slot can unlock the keys without a second prompt.
 */
export async function signInWithPasskey(): Promise<SignedIn> {
  const { challengeId, options } = unwrap(await api.POST("/v1/auth/passkey/options"));
  const optionsJSON = options as unknown as PublicKeyCredentialRequestOptionsJSON;
  const credential = await startAuthentication({
    optionsJSON: { ...optionsJSON, extensions: { ...optionsJSON.extensions, ...prfExtension } },
  });
  // The PRF output unlocks keys; it never goes to the server.
  const { results, output } = takePrfOutput(credential.clientExtensionResults);
  try {
    const me = unwrap(
      await api.POST("/v1/auth/passkey/verify", {
        body: { challengeId, credential: { ...credential, clientExtensionResults: results } },
      }),
    );
    if (output) {
      await handOverPrfOutput(new Uint8Array(base64URLStringToBuffer(credential.rawId)), output);
    }
    return {
      me,
      remember: credential.authenticatorAttachment === "platform" ? true : undefined,
    };
  } finally {
    wipe(output);
  }
}

/**
 * Signs out: on a shared computer this browser is forgotten first (when another way in remains),
 * then the keys lock everywhere and the session ends.
 */
export async function signOut(queryClient: QueryClient): Promise<void> {
  try {
    const me = queryClient.getQueryData<Me | null>(meQuery.queryKey);
    if (me) await forgetSharedBrowser(queryClient, me.id).catch(() => "nothing");
    await lockKeys(queryClient, "sign-out");
    await api.POST("/v1/auth/logout");
  } finally {
    clearGuideStates();
    queryClient.clear();
    queryClient.setQueryData(meQuery.queryKey, null);
  }
}

/** Set when the session ended under a signed-in page; the sign-in page says so once. */
let endedNotice: { keptWork: boolean; byOperator: boolean } | undefined;

/** The session ended (revoked elsewhere, expired): `keptWork` when drafts went to the device. */
export function noteSessionEnded(keptWork: boolean, byOperator = false): void {
  endedNotice = { keptWork, byOperator };
}

/** What the sign-in page tells about an ended session, and forgets it. */
export function takeSessionEnded(): { keptWork: boolean; byOperator: boolean } | undefined {
  const notice = endedNotice;
  endedNotice = undefined;
  return notice;
}
