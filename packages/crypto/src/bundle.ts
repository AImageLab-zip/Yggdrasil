import { argon2idAsync } from "@noble/hashes/argon2.js";
import { ascii, concat, hkdf, requireLength, u8 } from "./bytes.ts";
import {
  checkDeviceKey,
  DEVICE_SEAL_OVERHEAD,
  openUnderDeviceKey,
  sealUnderDeviceKey,
} from "./device.ts";
import { authenticationFailed, invalidArgument, malformed } from "./errors.ts";
import {
  type Identity,
  type IdentityPublicKeys,
  identityFromSecret,
  identitySecret,
  publicKeysOf,
  samePublicKeys,
} from "./identity.ts";
import { KEY_BYTES } from "./keys.ts";
import {
  openSmallObject,
  SMALL_NONCE_BYTES,
  SMALL_OVERHEAD,
  sealSmallObjectWithNonce,
} from "./small.ts";
import { lib } from "./sodium.ts";
import { uuidToBytes, uuidv7 } from "./uuid.ts";

// Key bundles and their unlock slots (specs/ygg1 §11).

/** `passkey-prf` slots were withdrawn in 1.17: stored ones stay signed, nothing opens them. */
export type SlotKind = "passkey-prf" | "device" | "password";

/** What unlocks a slot. */
export type SlotSecret =
  | {
      readonly kind: "device";
      /** A non-extractable AES-GCM-256 key; creating and storing it is the caller's job. */
      readonly key: CryptoKey;
    }
  | ({ readonly kind: "password" } & StretchedPassword);

/** A password run through Argon2id (`stretchPassword`), with the salt it was stretched with. */
export interface StretchedPassword {
  /** The 32-byte Argon2id output. */
  readonly stretched: Uint8Array;
  /** The 16 random bytes a password slot keeps in the clear (§11.3). */
  readonly salt: Uint8Array;
}

export interface KeySlot {
  readonly kind: SlotKind;
  readonly id: string;
  readonly wrapped: Uint8Array;
}

export interface KeyBundle {
  readonly userId: string;
  readonly publicKeys: IdentityPublicKeys;
  /** The identity secret as a `key-bundle` small object under the bundle key. */
  readonly sealed: Uint8Array;
  readonly slots: readonly KeySlot[];
}

export interface UnlockedBundle {
  readonly identity: Identity;
  /** Needed to add slots; keep it with the identity. */
  readonly bundleKey: Uint8Array;
}

/** Argon2id costs of a password slot, version 1 (§11.3): 64 MiB, 3 passes, one lane. */
export const PASSWORD_ARGON2 = { m: 65536, t: 3, p: 1 } as const;
export const PASSWORD_SALT_BYTES = 16;
const PASSWORD_SLOT_VERSION = 1;
/** Bytes of a password slot's `wrapped`: version, salt and the sealed bundle key. */
export const PASSWORD_SLOT_BYTES = 1 + PASSWORD_SALT_BYTES + SMALL_OVERHEAD + KEY_BYTES;

/**
 * Runs a password through Argon2id (§11.3): Unicode NFKC, UTF-8, the costs of `PASSWORD_ARGON2`.
 * A new slot draws a random salt; unlocking reuses the slot's (`passwordSalt`). Slow on purpose.
 */
export async function stretchPassword(
  password: string,
  salt: Uint8Array = lib().randombytes_buf(PASSWORD_SALT_BYTES),
): Promise<StretchedPassword> {
  if (typeof password !== "string" || password.length === 0) {
    throw invalidArgument("a password is a non-empty string");
  }
  requireLength(salt, PASSWORD_SALT_BYTES, "password salt");
  const bytes = ascii(password.normalize("NFKC"));
  try {
    const stretched = await argon2idAsync(bytes, salt, { ...PASSWORD_ARGON2, dkLen: KEY_BYTES });
    return { stretched, salt: salt.slice() };
  } finally {
    bytes.fill(0);
  }
}

/** The salt a password slot was made with, to stretch the password that opens it. */
export function passwordSalt(slot: KeySlot): Uint8Array {
  if (slot.kind !== "password") throw invalidArgument(`slot ${slot.id} is a ${slot.kind} slot`);
  checkPasswordSlot(slot.wrapped);
  return slot.wrapped.slice(1, 1 + PASSWORD_SALT_BYTES);
}

function checkPasswordSlot(wrapped: Uint8Array): void {
  if (wrapped.length !== PASSWORD_SLOT_BYTES || wrapped[0] !== PASSWORD_SLOT_VERSION) {
    throw malformed("bad password slot");
  }
}

/** Slot key of a password slot (§11.3). */
export function slotKey(secret: StretchedPassword, slotId: string): Promise<Uint8Array> {
  requireLength(secret.stretched, KEY_BYTES, "stretched password");
  requireLength(secret.salt, PASSWORD_SALT_BYTES, "password salt");
  const info = concat(ascii("YGG1 key-slot password"), uuidToBytes(slotId));
  return hkdf(secret.stretched, secret.salt, info);
}

function slotContext(kind: SlotKind, slotId: string) {
  return { type: `key-slot-${kind}`, objectId: slotId };
}

/**
 * Wraps the bundle key in a slot. `nonce` (24 bytes, or the 12-byte IV of a device slot) is for
 * test vectors only.
 */
export async function wrapSlot(
  bundleKey: Uint8Array,
  slotId: string,
  secret: SlotSecret,
  nonce?: Uint8Array,
): Promise<KeySlot> {
  requireLength(bundleKey, KEY_BYTES, "bundle key");
  const context = slotContext(secret.kind, slotId);
  if (secret.kind === "device") {
    const wrapped = await sealUnderDeviceKey(secret.key, bundleKey, context, nonce);
    return { kind: "device", id: slotId, wrapped };
  }
  const key = await slotKey(secret, slotId);
  const sealed = sealSmallObjectWithNonce(
    key,
    bundleKey,
    context,
    nonce ?? lib().randombytes_buf(SMALL_NONCE_BYTES),
  );
  const wrapped = concat(u8(PASSWORD_SLOT_VERSION), secret.salt, sealed);
  return { kind: "password", id: slotId, wrapped };
}

async function openSlot(slot: KeySlot, secret: SlotSecret): Promise<Uint8Array> {
  if (slot.kind !== secret.kind) throw invalidArgument(`slot ${slot.id} is a ${slot.kind} slot`);
  const context = slotContext(slot.kind, slot.id);
  let bundleKey: Uint8Array;
  if (secret.kind === "device") {
    checkDeviceKey(secret.key);
    if (slot.wrapped.length !== DEVICE_SEAL_OVERHEAD + KEY_BYTES)
      throw malformed("bad device slot");
    bundleKey = await openUnderDeviceKey(secret.key, slot.wrapped, context);
  } else {
    checkPasswordSlot(slot.wrapped);
    const salt = slot.wrapped.subarray(1, 1 + PASSWORD_SALT_BYTES);
    if (!salt.every((byte, i) => byte === secret.salt[i])) {
      throw invalidArgument(`the password was stretched with another salt than slot ${slot.id}'s`);
    }
    const sealed = slot.wrapped.subarray(1 + PASSWORD_SALT_BYTES);
    bundleKey = openSmallObject(await slotKey(secret, slot.id), sealed, context);
  }
  if (bundleKey.length !== KEY_BYTES) throw malformed("a slot holds a 32-byte bundle key");
  return bundleKey;
}

/** Seals an identity under a bundle key. `nonce` is for test vectors only. */
export function sealBundle(
  bundleKey: Uint8Array,
  identity: Identity,
  userId: string,
  nonce: Uint8Array = lib().randombytes_buf(SMALL_NONCE_BYTES),
): Uint8Array {
  return sealSmallObjectWithNonce(
    bundleKey,
    identitySecret(identity),
    { type: "key-bundle", objectId: userId },
    nonce,
  );
}

/** A key bundle for `identity`, unlocked by one slot per secret (at least one). */
export async function createKeyBundle(
  identity: Identity,
  userId: string,
  secrets: readonly SlotSecret[],
): Promise<{ bundle: KeyBundle; bundleKey: Uint8Array }> {
  if (secrets.length === 0) throw invalidArgument("a key bundle needs at least one slot");
  const bundleKey = lib().randombytes_buf(KEY_BYTES);
  const sealed = sealBundle(bundleKey, identity, userId);
  const slots: KeySlot[] = [];
  for (const secret of secrets) slots.push(await addSlot(bundleKey, secret));
  return { bundle: { userId, publicKeys: publicKeysOf(identity), sealed, slots }, bundleKey };
}

/** A new slot for an unlocked bundle; append it to the bundle's slots. */
export function addSlot(bundleKey: Uint8Array, secret: SlotSecret): Promise<KeySlot> {
  return wrapSlot(bundleKey, uuidv7(), secret);
}

/** The bundle without slot `slotId`. The last slot cannot be removed. */
export function removeSlot(bundle: KeyBundle, slotId: string): KeyBundle {
  const slots = bundle.slots.filter((slot) => slot.id !== slotId);
  if (slots.length === bundle.slots.length) throw invalidArgument(`no slot ${slotId}`);
  if (slots.length === 0) throw invalidArgument("the last slot cannot be removed");
  return { ...bundle, slots };
}

/** Opens a bundle through slot `slotId`. */
export async function unlockBundle(
  bundle: KeyBundle,
  slotId: string,
  secret: SlotSecret,
): Promise<UnlockedBundle> {
  const slot = bundle.slots.find((s) => s.id === slotId);
  if (!slot) throw invalidArgument(`no slot ${slotId}`);
  return openBundle(bundle, await openSlot(slot, secret));
}

/**
 * Opens a bundle with its bundle key itself, as a device approved by another one receives it
 * (§11.6), and checks that it holds the published identity.
 */
export function openBundle(bundle: KeyBundle, bundleKey: Uint8Array): UnlockedBundle {
  requireLength(bundleKey, KEY_BYTES, "bundle key");
  const plaintext = openSmallObject(bundleKey, bundle.sealed, {
    type: "key-bundle",
    objectId: bundle.userId,
  });
  const identity = identityFromSecret(plaintext);
  if (!samePublicKeys(publicKeysOf(identity), bundle.publicKeys)) {
    throw authenticationFailed("the bundle does not hold the published identity");
  }
  return { identity, bundleKey };
}
