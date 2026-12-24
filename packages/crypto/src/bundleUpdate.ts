import type { SlotKind } from "./bundle.ts";
import { ascii, concat, requireLength, sha256, u8, u16be } from "./bytes.ts";
import { authenticationFailed, invalidArgument } from "./errors.ts";
import { type IdentityPublicKeys, SIGNATURE_BYTES, sign, verifySignature } from "./identity.ts";
import { KEY_BYTES } from "./keys.ts";
import { uuidToBytes } from "./uuid.ts";

// Bundle updates (specs/ygg1 §11.5): the identity signs every change to its stored keys.

/** A slot as the server stores it: a `passkey-prf` slot (withdrawn) also has its credential ID. */
export interface StoredSlot {
  readonly kind: SlotKind;
  readonly id: string;
  readonly wrapped: Uint8Array;
  readonly credentialId?: Uint8Array | null;
}

/** An account's stored keys: its public identity, bundle and slots. */
export interface StoredKeys extends IdentityPublicKeys {
  readonly userId: string;
  /** The `key-bundle` small object. */
  readonly bundle: Uint8Array;
  readonly slots: readonly StoredSlot[];
}

const KEYS_LABEL = ascii("YGG1-KEYS");
const UPDATE_LABEL = ascii("YGG1-BUNDLE");
const VERSION = 1;
const MAX_SLOTS = 16;
const MAX_BUNDLE = 4096;
const MAX_WRAPPED = 1024;
const MAX_CREDENTIAL_ID = 1023;
const KINDS: readonly SlotKind[] = ["passkey-prf", "device", "password"];

function lengthBetween(bytes: unknown, min: number, max: number, what: string): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length < min || bytes.length > max) {
    throw invalidArgument(`${what} must be ${min} to ${max} bytes`);
  }
  return bytes;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

function encodeSlot(slot: StoredSlot, id: Uint8Array): Uint8Array {
  if (!KINDS.includes(slot.kind)) throw invalidArgument(`unknown slot kind ${slot.kind}`);
  const wrapped = lengthBetween(slot.wrapped, 1, MAX_WRAPPED, "wrapped");
  const credential = slot.credentialId ?? null;
  if ((slot.kind === "passkey-prf") !== (credential !== null)) {
    throw invalidArgument("a credential ID belongs to passkey slots, and only to them");
  }
  const credentialId =
    credential === null
      ? new Uint8Array()
      : lengthBetween(credential, 1, MAX_CREDENTIAL_ID, "credential ID");
  const kind = ascii(slot.kind);
  return concat(
    u8(kind.length),
    kind,
    id,
    u16be(wrapped.length),
    wrapped,
    u16be(credentialId.length),
    credentialId,
  );
}

/** The canonical encoding `keys(k)` of stored keys (§11.5); slots in slot ID order. */
export function encodeKeys(keys: StoredKeys): Uint8Array<ArrayBuffer> {
  requireLength(keys.x25519, KEY_BYTES, "X25519 public key");
  requireLength(keys.ed25519, KEY_BYTES, "Ed25519 public key");
  const bundle = lengthBetween(keys.bundle, 1, MAX_BUNDLE, "the bundle");
  const { slots } = keys;
  if (!Array.isArray(slots) || slots.length < 1 || slots.length > MAX_SLOTS) {
    throw invalidArgument(`a bundle has 1 to ${MAX_SLOTS} slots`);
  }
  const ordered = slots
    .map((slot) => ({ slot, id: uuidToBytes(slot.id) }))
    .sort((a, b) => compareBytes(a.id, b.id));
  for (let i = 1; i < ordered.length; i++) {
    const [a, b] = [ordered[i - 1], ordered[i]];
    if (a && b && compareBytes(a.id, b.id) === 0) throw invalidArgument("duplicate slot IDs");
  }
  return concat(
    KEYS_LABEL,
    u8(VERSION),
    uuidToBytes(keys.userId),
    keys.x25519,
    keys.ed25519,
    u16be(bundle.length),
    bundle,
    u8(ordered.length),
    ...ordered.map(({ slot, id }) => encodeSlot(slot, id)),
  );
}

/** `D(k)`: the SHA-256 of the canonical encoding of stored keys. */
export async function keysDigest(keys: StoredKeys): Promise<Uint8Array> {
  return sha256(encodeKeys(keys));
}

/** The signed message of an update from the keys with digest `previous` to `next`. */
export function bundleUpdateMessage(
  userId: string,
  previous: Uint8Array,
  next: Uint8Array,
): Uint8Array<ArrayBuffer> {
  requireLength(previous, 32, "previous digest");
  requireLength(next, 32, "next digest");
  return concat(UPDATE_LABEL, u8(VERSION), uuidToBytes(userId), previous, next);
}

/**
 * Signs the update from the stored keys `previous` to `next` with the stored identity's Ed25519
 * seed. Both must belong to `next.userId`.
 */
export async function signBundleUpdate(
  signingKey: Uint8Array,
  previous: StoredKeys,
  next: StoredKeys,
): Promise<Uint8Array> {
  if (previous.userId !== next.userId) throw invalidArgument("an update stays with one account");
  const message = bundleUpdateMessage(
    next.userId,
    await keysDigest(previous),
    await keysDigest(next),
  );
  return sign(signingKey, message);
}

/** Checks an update's signature under the stored Ed25519 key (`authentication-failed`). */
export async function verifyBundleUpdate(
  signerPublicKey: Uint8Array,
  previous: StoredKeys,
  next: StoredKeys,
  signature: Uint8Array,
): Promise<void> {
  if (previous.userId !== next.userId) throw invalidArgument("an update stays with one account");
  const message = bundleUpdateMessage(
    next.userId,
    await keysDigest(previous),
    await keysDigest(next),
  );
  if (
    signature.length !== SIGNATURE_BYTES ||
    !verifySignature(signerPublicKey, message, signature)
  ) {
    throw authenticationFailed("bad bundle update signature");
  }
}
