/**
 * Passkey ceremonies that unlock keys. WebAuthn runs on the page, so a PRF output exists here
 * once: it goes straight to the crypto worker (its buffer transferred, so the page keeps no
 * copy) and is removed from anything sent to the server.
 */
import {
  base64URLStringToBuffer,
  type PublicKeyCredentialCreationOptionsJSON,
  startRegistration,
} from "@simplewebauthn/browser";
import type { QueryClient } from "@tanstack/react-query";
import { PRF_INPUT } from "@yggdrasil/crypto";
import { transfer } from "@yggdrasil/plugin-api/rpc";
import { api, type Schemas, unwrap } from "../api/client.ts";
import { keysProof, keysQuery, keyWorker, latestBundle, saveBundle } from "./keys.ts";

/** The PRF evaluation every unlocking ceremony asks for. */
export const prfExtension = { prf: { eval: { first: PRF_INPUT } } };

interface PrfResults {
  prf?: { enabled?: boolean; results?: { first?: BufferSource } };
}

/**
 * Splits a ceremony's client extension results into what may go to the server (`prf.enabled`
 * only) and the PRF output, if the authenticator gave one.
 */
export function takePrfOutput<T extends object>(
  results: T,
): { results: T; output: Uint8Array<ArrayBuffer> | undefined } {
  const { prf, ...rest } = results as T & PrfResults;
  const first = prf?.results?.first;
  const output =
    first === undefined
      ? undefined
      : first instanceof ArrayBuffer
        ? new Uint8Array(first)
        : new Uint8Array(first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength));
  const safe = prf?.enabled === undefined ? rest : { ...rest, prf: { enabled: prf.enabled } };
  return { results: safe as T, output };
}

/**
 * Whether this browser can make a passkey that opens data: WebAuthn, and PRF unless the browser
 * says it lacks it (`getClientCapabilities`, where the browser has it).
 */
export async function canMakePasskeys(): Promise<boolean> {
  if (typeof PublicKeyCredential !== "function") return false;
  const ask = (
    PublicKeyCredential as unknown as {
      getClientCapabilities?: () => Promise<Record<string, boolean | undefined>>;
    }
  ).getClientCapabilities;
  if (!ask) return true;
  try {
    return (await ask.call(PublicKeyCredential))["extension:prf"] !== false;
  } catch {
    return true;
  }
}

/** Zeroes a PRF output the page still holds (one handed over is detached already). */
export function wipe(output: Uint8Array | undefined): void {
  if (output && output.byteLength > 0) output.fill(0);
}

/** Moves a PRF output into the worker; `output` is detached afterwards. */
export async function handOverPrfOutput(
  credentialId: Uint8Array,
  output: Uint8Array<ArrayBuffer>,
): Promise<void> {
  await keyWorker().stashPasskeyOutput(credentialId, transfer(output, [output.buffer]));
}

/**
 * A local ceremony (no server round trip) with one of `credentialIds`, or any passkey of this
 * site when empty, that hands the PRF output to the worker. False when the passkey gave none.
 */
export async function evaluatePasskey(credentialIds: readonly Uint8Array[]): Promise<boolean> {
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: credentialIds.map((id) => ({ type: "public-key", id: id.slice() })),
      userVerification: "required",
      extensions: prfExtension,
    },
  })) as PublicKeyCredential | null;
  if (!credential) return false;
  const { output } = takePrfOutput(credential.getClientExtensionResults());
  if (!output) return false;
  await handOverPrfOutput(new Uint8Array(credential.rawId), output);
  return true;
}

export type PasskeyCredential = Schemas["PasskeyCredential"];

/**
 * Registers a new passkey for this account. With `unlock`, its PRF output goes to the worker:
 * from `create()` when the authenticator evaluates PRF there, else from a following `get()`.
 * `proof` (`keysProof`): the server asks for it while a passkey removed from the account still opens
 * its keys, since the authenticator replaces that one (409 `unlock-first`).
 */
export async function registerPasskey(
  name: string,
  { unlock = false, proof = null }: { unlock?: boolean; proof?: string | null } = {},
): Promise<{ passkey: PasskeyCredential; canUnlock: boolean }> {
  const { challengeId, options } = unwrap(
    await api.POST("/v1/me/passkeys/options", { body: { keysProof: proof } }),
  );
  const optionsJSON = options as unknown as PublicKeyCredentialCreationOptionsJSON;
  const credential = await startRegistration({
    optionsJSON: {
      ...optionsJSON,
      extensions: { ...optionsJSON.extensions, ...(unlock ? prfExtension : { prf: {} }) },
    },
  });
  const { results, output } = takePrfOutput(credential.clientExtensionResults);
  try {
    const passkey = unwrap(
      await api.POST("/v1/me/passkeys", {
        body: {
          challengeId,
          credential: { ...credential, clientExtensionResults: results },
          name: name.trim() || null,
        },
      }),
    );
    if (!unlock || !passkey.prf) return { passkey, canUnlock: false };
    const credentialId = new Uint8Array(base64URLStringToBuffer(credential.rawId));
    if (output) {
      await handOverPrfOutput(credentialId, output);
      return { passkey, canUnlock: true };
    }
    return { passkey, canUnlock: await evaluatePasskey([credentialId]) };
  } finally {
    wipe(output);
  }
}

/**
 * What adding a passkey did: `unlocks` (it signs in and has a key slot), `no-prf` (it signs in;
 * the authenticator gave no PRF, so it cannot unlock keys), `locked` (it signs in; the keys were
 * locked, so no slot was added) or `sign-in` (no keys set up yet: key setup can use it later).
 */
export type PasskeyAdded = "unlocks" | "no-prf" | "locked" | "sign-in";

/**
 * Registers a passkey for `userId` and, when this tab holds the account's unlocked keys, adds
 * its `passkey-prf` key slot from the same ceremony (Security → "Add a passkey" and the Passkeys
 * page both come here, so a registered passkey never looks like it unlocks keys when it does not).
 */
export async function addPasskey(
  queryClient: QueryClient,
  userId: string,
  name = "",
): Promise<{ passkey: PasskeyCredential; added: PasskeyAdded }> {
  const status = await keyWorker().status();
  // A superadmin's passkey-less session may not read the keys: it adds a sign-in passkey only.
  const bundle = await queryClient
    .fetchQuery({ ...keysQuery(userId), staleTime: 0 })
    .catch(() => null);
  const unlock = status.unlocked && status.userId === userId && bundle !== null;
  const { passkey, canUnlock } = await registerPasskey(name, {
    unlock,
    proof: unlock ? await keysProof(queryClient, userId) : null,
  });
  if (!passkey.prf) return { passkey, added: "no-prf" };
  if (!bundle) return { passkey, added: "sign-in" };
  if (!unlock) return { passkey, added: "locked" };
  if (!canUnlock) return { passkey, added: "no-prf" };
  const latest = await latestBundle(queryClient, userId);
  await saveBundle(queryClient, latest, await keyWorker().addPasskey(latest));
  return { passkey, added: "unlocks" };
}

/**
 * Gives a passkey registered without a key slot (while the keys were locked, or before passkeys held key slots)
 * its `passkey-prf` slot: a local ceremony with that credential hands its PRF output
 * to the worker, which adds the slot as a bundle update the identity signs. Needs this tab's
 * unlocked keys. False when the authenticator gave no PRF output.
 */
export async function addPasskeySlot(
  queryClient: QueryClient,
  userId: string,
  credentialId: Uint8Array,
): Promise<boolean> {
  if (!(await evaluatePasskey([credentialId]))) return false;
  const latest = await latestBundle(queryClient, userId);
  await saveBundle(queryClient, latest, await keyWorker().addPasskey(latest));
  return true;
}
