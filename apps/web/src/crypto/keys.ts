/**
 * The page's side of the crypto worker: one worker per tab, the key bundle from
 * `/v1/me/keys`, the worker's lock status as a query, and locking across tabs.
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { type Remote, RpcError, wrap } from "@yggdrasil/plugin-api/rpc";
import { browserName } from "../account/browser.ts";
import { ApiError, api, type Schemas, unwrap } from "../api/client.ts";
import { retryWithBackoff } from "./retry.ts";
import type { BundleSlot, KeyService, KeyStatus, StoredBundle } from "./service.ts";

export type { BundleSlot, KeyStatus, StoredBundle } from "./service.ts";

let worker: Remote<KeyService> | undefined;
/** The worker behind `worker`, and whether it ever answered (so loaded, and may hold keys). */
let thread: { readonly worker: Worker; answered: boolean } | undefined;

/** The crypto worker of this tab, started on first use. */
export function keyWorker(): Remote<KeyService> {
  if (!worker) {
    const started = new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
      name: "ygg-keys",
    });
    const current = { worker: started, answered: false };
    started.addEventListener("message", () => {
      current.answered = true;
    });
    // A module that never loaded (a flaky network, a dev server's ERR_NETWORK_CHANGED) leaves a
    // dead worker: drop it so the next call starts a new one. One that answered once stays,
    // since it may hold the keys.
    started.addEventListener("error", () => {
      if (!current.answered) dropDeadWorker(current.worker);
    });
    thread = current;
    worker = wrap<KeyService>(started);
  }
  return worker;
}

function dropDeadWorker(dead: Worker): void {
  if (thread?.worker !== dead || thread.answered) return;
  dead.terminate();
  thread = undefined;
  worker = undefined;
}

/**
 * How long a worker's first answer may take on the `attempt`-th start before it counts as never
 * loaded: a module import that fails does not always fire the worker's `error` event.
 */
const FIRST_ANSWER_MS = 4000;

/** The worker's status, failing as `worker-failed` when a worker that never answered stays silent. */
function firstStatus(attempt: number): Promise<KeyStatus> {
  const status = keyWorker().status();
  const current = thread;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (current && !current.answered) reject(new RpcError("worker-failed", "no answer"));
    }, FIRST_ANSWER_MS * attempt);
    status.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** A call that failed because the worker never loaded, worth starting it again. */
function workerNeverLoaded(error: unknown): boolean {
  return error instanceof RpcError && error.code === "worker-failed" && !thread?.answered;
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromApi(userId: string, keys: Schemas["StoredKeys"]): StoredBundle {
  return {
    userId,
    updatedAt: keys.updatedAt,
    x25519: fromBase64(keys.x25519),
    ed25519: fromBase64(keys.ed25519),
    sealed: fromBase64(keys.bundle),
    slots: keys.slots.map((slot) => ({
      kind: slot.kind,
      id: slot.id,
      wrapped: fromBase64(slot.wrapped),
      ...(slot.credentialId ? { credentialId: fromBase64(slot.credentialId) } : {}),
      ...(slot.label ? { label: slot.label } : {}),
    })),
  };
}

function toApi(
  bundle: StoredBundle,
  proof?: { previous: string | undefined; signature: Uint8Array },
): Schemas["KeysIn"] {
  return {
    previous: proof?.previous ?? null,
    signature: proof ? toBase64(proof.signature) : null,
    x25519: toBase64(bundle.x25519),
    ed25519: toBase64(bundle.ed25519),
    bundle: toBase64(bundle.sealed),
    slots: bundle.slots.map((slot) => ({
      kind: slot.kind,
      id: slot.id,
      wrapped: toBase64(slot.wrapped),
      credentialId: slot.credentialId ? toBase64(slot.credentialId) : null,
      label: slot.label ?? null,
    })),
  };
}

/** The account's key bundle, or null before first-time setup. */
export const keysQuery = (userId: string) =>
  queryOptions({
    queryKey: ["me", "keys", userId],
    queryFn: async (): Promise<StoredBundle | null> => {
      try {
        return fromApi(userId, unwrap(await api.GET("/v1/me/keys")));
      } catch (error) {
        if (error instanceof ApiError && error.slug === "keys-not-set") return null;
        throw error;
      }
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

/**
 * The worker's lock status: the first call that starts it, so a worker whose module failed to
 * load is started again a few times, with backoff, before the gate offers "Try again".
 */
export const keyStatusQuery = queryOptions({
  queryKey: ["keys", "status"],
  queryFn: (): Promise<KeyStatus> =>
    retryWithBackoff(firstStatus, {
      retryable: workerNeverLoaded,
      onRetry: () => {
        if (thread) dropDeadWorker(thread.worker);
      },
    }),
  staleTime: Number.POSITIVE_INFINITY,
});

/**
 * Stores a new bundle or slot set (`PUT /v1/me/keys`) and caches it. `previous` is the stored
 * bundle the change was made from (`latestBundle`), null for the first one: the worker signs the
 * change from it (specs/ygg1 §11.5), and the server refuses it (`keys-changed`) when the stored
 * keys changed since, so two tabs changing slots at once cannot drop each other's change.
 */
export async function saveBundle(
  queryClient: QueryClient,
  previous: StoredBundle | null,
  unlabelled: StoredBundle,
): Promise<void> {
  const next = await labelThisDevice(unlabelled);
  const proof = previous
    ? {
        previous: previous.updatedAt,
        signature: await keyWorker().signBundleChange(previous, next),
      }
    : undefined;
  const stored = unwrap(await api.PUT("/v1/me/keys", { body: toApi(next, proof) }));
  queryClient.setQueryData(keysQuery(next.userId).queryKey, fromApi(next.userId, stored));
  relinkThisBrowser(queryClient, next.userId);
}

/** After this browser's device slot changed: tell the server again which one it holds. */
export function relinkThisBrowser(queryClient: QueryClient, userId: string): void {
  void queryClient.invalidateQueries({ queryKey: ["me", "browser-link", userId] });
}

/** This browser's name and system ("Chrome · Linux"), the label of the device slots it makes. */
export function thisBrowserLabel(): string | undefined {
  const { browser, system } = browserName(navigator.userAgent);
  const label = [browser, system].filter(Boolean).join(" · ");
  return label || undefined;
}

/** `bundle` with this browser's device slot labelled, when it has one without a label. */
async function labelThisDevice(bundle: StoredBundle): Promise<StoredBundle> {
  const label = thisBrowserLabel();
  if (!label || !bundle.slots.some((slot) => slot.kind === "device" && !slot.label)) return bundle;
  const own = await keyWorker().deviceSlot(bundle.userId);
  if (!own) return bundle;
  return {
    ...bundle,
    slots: bundle.slots.map((slot) => (slot.id === own && !slot.label ? { ...slot, label } : slot)),
  };
}

/**
 * Replaces the stored identity with `next`, a new one (`POST /v1/me/keys/start-over`), for a
 * person who lost every way to unlock `previous`, and caches it.
 */
export async function saveStartOver(
  queryClient: QueryClient,
  previous: StoredBundle,
  next: StoredBundle,
): Promise<void> {
  const {
    previous: _previous,
    signature: _signature,
    ...keys
  } = toApi(await labelThisDevice(next));
  const body = { ...keys, previous: previous.updatedAt ?? "" };
  const stored = unwrap(await api.POST("/v1/me/keys/start-over", { body }));
  queryClient.setQueryData(keysQuery(next.userId).queryKey, fromApi(next.userId, stored));
  relinkThisBrowser(queryClient, next.userId);
}

/** The latest bundle from the server, for slot changes. */
export async function latestBundle(
  queryClient: QueryClient,
  userId: string,
): Promise<StoredBundle> {
  const bundle = await queryClient.fetchQuery({ ...keysQuery(userId), staleTime: 0 });
  if (!bundle) throw new Error("this account has no key bundle");
  return bundle;
}

/** Asks the browser not to evict IndexedDB (and so the device key) under storage pressure. */
export async function persistStorage(): Promise<void> {
  await navigator.storage?.persist?.().catch(() => false);
}

/**
 * Tells the server which of the account's device slots this browser holds (none: null), so
 * "Your devices" lists the browser once and its Remove can both sign it out and forget its key.
 * A slot the server no longer has (removed elsewhere) is not linked. Returns the slot's ID.
 */
export async function linkThisBrowser(userId: string): Promise<string | null> {
  const slotId = (await keyWorker().deviceSlot(userId)) ?? null;
  const { error } = await api.PUT("/v1/me/sessions/current/device-slot", { body: { slotId } });
  if (error && slotId) {
    await api.PUT("/v1/me/sessions/current/device-slot", { body: { slotId: null } });
    return null;
  }
  return slotId;
}

/** `linkThisBrowser` once per sign-in of this page (and again after a slot change). */
export const browserLinkQuery = (userId: string) =>
  queryOptions({
    queryKey: ["me", "browser-link", userId],
    queryFn: () => linkThisBrowser(userId),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });

/** Remembers this browser: a device key for it in the account's bundle, both stored. */
export async function trustThisDevice(queryClient: QueryClient, userId: string): Promise<void> {
  const worker = keyWorker();
  const latest = await latestBundle(queryClient, userId);
  const next = await worker.trustDevice(latest);
  try {
    await saveBundle(queryClient, latest, next);
  } catch (error) {
    await worker.forgetDevice(userId);
    throw error;
  }
  // Asked for in so many words: not a shared computer after all.
  setSharedBrowser(userId, false);
  await persistStorage();
}

/** The minimum length of a data password: long beats clever (NIST SP 800-63B). */
export const PASSWORD_MIN_LENGTH = 12;

/** Whether `bundle` opens with a data password (specs/ygg1 §11.3). */
export function hasPassword(bundle: StoredBundle): boolean {
  return bundle.slots.some((slot) => slot.kind === "password");
}

/** Sets or changes the data password of the unlocked keys, as a signed bundle change. */
export async function setDataPassword(
  queryClient: QueryClient,
  userId: string,
  password: string,
): Promise<void> {
  const latest = await latestBundle(queryClient, userId);
  await saveBundle(queryClient, latest, await keyWorker().setPassword(latest, password));
}

/**
 * The identity's signature of its stored keys, unchanged, when this tab holds them: it shows the
 * server that more than the mailbox is behind the request, so that a second step turned on then can
 * vouch for the account later (`auth/secondStep.ts`), or a removed passkey be added again. Null
 * while the keys are locked or not set up.
 */
export async function keysProof(queryClient: QueryClient, userId: string): Promise<string | null> {
  const status = queryClient.getQueryData(keyStatusQuery.queryKey);
  if (!status?.unlocked || status.userId !== userId) return null;
  try {
    const bundle = await queryClient.fetchQuery({ ...keysQuery(userId), staleTime: 0 });
    return bundle ? toBase64(await keyWorker().signBundleChange(bundle, bundle)) : null;
  } catch {
    // The request goes on without it, and does less, or says what it needs.
    return null;
  }
}

/** Where the "shared computer" choice of an account is kept for this browser. */
const sharedKey = (userId: string) => `ygg-shared:${userId}`;

/**
 * Whether the person said this is a shared computer: this browser is then not remembered once
 * they sign out (`forgetSharedBrowser`), and is not offered to be remembered after a passkey.
 */
export function isSharedBrowser(userId: string): boolean {
  try {
    return localStorage.getItem(sharedKey(userId)) === "1";
  } catch {
    return false;
  }
}

export function setSharedBrowser(userId: string, shared: boolean): void {
  try {
    if (shared) localStorage.setItem(sharedKey(userId), "1");
    else localStorage.removeItem(sharedKey(userId));
  } catch {
    // Storage refused: the browser is remembered, as by default.
  }
}

/**
 * On a shared computer, at sign-out: removes this browser's way in from the bundle and deletes
 * its device key, while the keys are still unlocked. Only when another way in remains
 * (`"only-way"` otherwise: forgetting it would lose the account's data, so it stays).
 */
export async function forgetSharedBrowser(
  queryClient: QueryClient,
  userId: string,
): Promise<"forgotten" | "only-way" | "nothing"> {
  if (!isSharedBrowser(userId)) return "nothing";
  const status = queryClient.getQueryData<KeyStatus>(keyStatusQuery.queryKey);
  if (!status?.unlocked || status.userId !== userId) return "nothing";
  const own = await keyWorker().deviceSlot(userId);
  if (!own) return "nothing";
  const latest = await latestBundle(queryClient, userId);
  if (!latest.slots.some((slot) => slot.id !== own)) return "only-way";
  if (latest.slots.some((slot) => slot.id === own)) {
    await saveBundle(
      queryClient,
      latest,
      withoutSlots(latest, (slot) => slot.id === own),
    );
  }
  await keyWorker().forgetDevice(userId);
  relinkThisBrowser(queryClient, userId);
  return "forgotten";
}

/**
 * Prefix of the queries whose data came out of the worker's project keys (verified logs,
 * decrypted texts). Locking drops them, so nothing decrypted outlives the keys.
 */
export const KEYED = ["keyed"] as const;

export function setKeyStatus(queryClient: QueryClient, status: KeyStatus): void {
  // Unlocked by the person (or by a device key while no manual lock stands): the lock is over.
  if (status.unlocked) rememberLock(false);
  queryClient.setQueryData(keyStatusQuery.queryKey, status);
}

export type LockReason = "manual" | "sign-out";

let autoUnlock = true;

/** Where a manual lock is remembered for this browser, so a reload or a new tab stays locked. */
const LOCKED = "ygg-locked";

function rememberLock(locked: boolean): void {
  try {
    if (locked) localStorage.setItem(LOCKED, "1");
    else localStorage.removeItem(LOCKED);
  } catch {
    // Storage refused: the lock lasts until the page reloads, as before.
  }
}

function lockRemembered(): boolean {
  try {
    return localStorage.getItem(LOCKED) === "1";
  } catch {
    return false;
  }
}

/**
 * Whether the unlock screen may use this browser's device key without asking. A manual lock
 * turns it off, in every tab and across reloads, until the person unlocks again; signing out
 * ends it too. Otherwise the device key would undo the lock at once.
 */
export function mayAutoUnlock(): boolean {
  return autoUnlock && !lockRemembered();
}

const channel =
  typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel("ygg-keys");

const lockListeners = new Set<(reason: LockReason) => void>();
const beforeLockListeners = new Set<(reason: LockReason) => Promise<unknown>>();

/** How long a lock waits for `beforeLock` work (drafts kept on the device) before it locks anyway. */
export const BEFORE_LOCK_MS = 5000;

/**
 * Runs `listener` before this tab locks, while the worker still holds the keys, and waits for
 * it (at most `BEFORE_LOCK_MS` for all of them): annotation work goes to its encrypted device
 * drafts there, since nothing can be sealed after the lock. Every path waits for it: Lock,
 * sign-out, an ended session and a lock broadcast by another tab. Returns the unsubscribe
 * function.
 */
export function beforeLock(listener: (reason: LockReason) => Promise<unknown>): () => void {
  beforeLockListeners.add(listener);
  return () => beforeLockListeners.delete(listener);
}

/** Whether work held in page memory waits for a lock (it then reaches its device draft). */
export function keepsWorkBeforeLock(): boolean {
  return beforeLockListeners.size > 0;
}

/**
 * Runs `listener` whenever this tab locks, for plaintext kept outside TanStack Query (the asset
 * loaders' caches, a running upload). Returns the unsubscribe function.
 */
export function onLock(listener: (reason: LockReason) => void): () => void {
  lockListeners.add(listener);
  return () => lockListeners.delete(listener);
}

/** Locks in progress, one after the other (an ended session can report itself many times). */
let locking: Promise<void> = Promise.resolve();

function lockHere(queryClient: QueryClient, reason: LockReason): Promise<void> {
  locking = locking.catch(() => {}).then(() => lockNow(queryClient, reason));
  return locking;
}

async function lockNow(queryClient: QueryClient, reason: LockReason): Promise<void> {
  if (reason === "manual") {
    autoUnlock = false;
    rememberLock(true);
  } else {
    rememberLock(false);
  }
  // Work kept on the device first, while the keys can still seal it; a listener that fails or
  // takes too long does not keep the keys unlocked.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...beforeLockListeners].map(async (listener) => listener(reason))),
    new Promise((resolve) => {
      timer = setTimeout(resolve, BEFORE_LOCK_MS);
    }),
  ]);
  clearTimeout(timer);
  // Then what works with the keys (a running upload stops) and plaintext kept outside TanStack
  // Query, then the keys themselves.
  for (const listener of lockListeners) listener(reason);
  // A worker that was never started holds nothing.
  if (worker) await worker.lock();
  queryClient.removeQueries({ queryKey: KEYED });
  // Mutations keep their variables and results, which may be secrets (review finding L9).
  queryClient.getMutationCache().clear();
  setKeyStatus(queryClient, { unlocked: false });
}

/** Wipes the keys from this tab's worker and from every other tab of the app. */
export async function lockKeys(queryClient: QueryClient, reason: LockReason): Promise<void> {
  channel?.postMessage(reason);
  await lockHere(queryClient, reason);
}

/** Locks this tab when another tab locks or signs out. Returns the unsubscribe function. */
export function followLocks(queryClient: QueryClient): () => void {
  const onMessage = (event: MessageEvent) => {
    if (event.data === "manual" || event.data === "sign-out") {
      void lockHere(queryClient, event.data);
    }
  };
  channel?.addEventListener("message", onMessage);
  return () => channel?.removeEventListener("message", onMessage);
}

/** `bundle` without the slots `drop` matches; the last slot cannot go. */
export function withoutSlots(
  bundle: StoredBundle,
  drop: (slot: BundleSlot) => boolean,
): StoredBundle {
  const slots = bundle.slots.filter((slot) => !drop(slot));
  if (slots.length === 0) throw new Error("the last way to unlock cannot be removed");
  return { ...bundle, slots };
}

/** When a slot was added: slot IDs are UUIDv7, whose first 48 bits are Unix milliseconds. */
export function slotCreatedAt(slot: BundleSlot): Date {
  return new Date(Number.parseInt(slot.id.replaceAll("-", "").slice(0, 12), 16));
}

/** Lowercase hex SHA-256 of `x25519 ‖ ed25519`, as `/v1/users/{id}/public-keys` reports it. */
export async function fingerprint(x25519: Uint8Array, ed25519: Uint8Array): Promise<string> {
  const joined = new Uint8Array([...x25519, ...ed25519]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", joined));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
