/**
 * Signing in and unlocking the identity keys (`docs/architecture.md` §4.9). The command line is a
 * device of the account like a browser: it signs in with an email code, and unlocks the identity
 * with its own device key. It gets that key once: with the data password (specs/ygg1 §11.3), or,
 * for keys without one, by device approval from a trusted device (specs/ygg1 §11.6): this machine
 * commits to an ephemeral key, the trusted device's Security page
 * sends its nonce, both show the same 6-digit code, and the trusted device seals the bundle key to
 * the ephemeral key. This machine then adds a device slot for a key of its own, a bundle change
 * its identity signs (§11.5). The server sees public values and ciphertext only.
 */
import {
  addSlot,
  approvalCode,
  approvalCommitment,
  type Identity,
  type KeyBundle,
  openApproval,
  openBundle,
  passwordSalt,
  publicKeyOf,
  type StoredKeys,
  signBundleUpdate,
  stretchPassword,
  unlockBundle,
  uuidv7,
  Ygg1Error,
} from "@yggdrasil/crypto";
import { ApiError, type Schemas, type Session, unwrap } from "./api.ts";
import { fromBase64, toBase64 } from "./bytes.ts";
import type { Account } from "./config.ts";
import type { Output } from "./output.ts";

/** Polling interval of a device approval, as the web app's. */
const APPROVAL_POLL_MS = 1500;

export class KeysError extends Error {
  constructor(
    readonly code:
      | "no-keys"
      | "no-device"
      | "wrong-password"
      | "second-step-setup"
      | "approval-ended"
      | "approval-timeout",
    message: string,
  ) {
    super(message);
    this.name = "KeysError";
  }
}

/** Asks for an email code, and the account's second step if it has one, and signs in with them. */
export async function signIn(
  session: Session,
  email: string,
  output: Output,
): Promise<Schemas["Me"]> {
  const asked = await session.api.POST("/v1/auth/otp", { body: { email, purpose: "sign-in" } });
  if (!asked.response.ok) throw new ApiError(asked.response, asked.error);
  output.info(`A sign-in code was sent to ${email}.`);
  for (;;) {
    const code = (await output.prompt("Code from the email: ")).replace(/\s+/g, "");
    try {
      const verified = unwrap(
        await session.api.POST("/v1/auth/otp/verify", {
          body: { email, purpose: "sign-in", code, secondStep: true },
        }),
      );
      if (verified.purpose === "second-step")
        return await passSecondStep(session, verified, output);
      if (verified.purpose !== "sign-in") throw new Error("unexpected verification purpose");
      return verified.user;
    } catch (error) {
      if (error instanceof ApiError && error.slug === "otp-invalid") {
        output.info("That code is wrong or expired. Try again.");
        continue;
      }
      throw error;
    }
  }
}

/**
 * The second sign-in step of an admin's account: a code from the authenticator app, or a recovery
 * code.
 */
async function passSecondStep(
  session: Session,
  needed: Schemas["SecondStepResult"],
  output: Output,
): Promise<Schemas["Me"]> {
  for (;;) {
    const code = (
      await output.prompt("Code from your authenticator app (or a recovery code): ")
    ).trim();
    if (!code) continue;
    try {
      return unwrap(
        await session.api.POST("/v1/auth/second-step", { body: { token: needed.token, code } }),
      );
    } catch (error) {
      if (error instanceof ApiError && error.slug === "second-step-invalid") {
        output.info("That code is wrong or was already used. Try again.");
        continue;
      }
      throw error;
    }
  }
}

/**
 * An admin turns their second sign-in step on in a browser: once they have to, nothing here works
 * before (403 `second-step-setup`), so this stops and says where. Until then, with an `output`, it
 * says by when.
 */
export function checkSecondStep(session: Session, me: Schemas["Me"], output?: Output): void {
  const step = me.secondStep;
  if (!step || step.on || !step.due) return;
  const where = `sign in at ${session.origin} in a browser and follow the page (you need an authenticator app)`;
  if (step.required) {
    throw new KeysError(
      "second-step-setup",
      `Admins sign in with a second step, and yours is not set up. To set it up, ${where}. ` +
        "Then run this command again.",
    );
  }
  const due = new Date(step.due).toLocaleDateString("en-GB", { dateStyle: "long" });
  output?.info(`From ${due} admins sign in with a second step. To set it up, ${where}.`);
}

/** The account's stored keys, or a `no-keys` error before the identity is set up. */
export async function storedKeys(session: Session): Promise<Schemas["StoredKeys"]> {
  try {
    return unwrap(await session.api.GET("/v1/me/keys"));
  } catch (error) {
    if (error instanceof ApiError && error.slug === "keys-not-set") {
      throw new KeysError(
        "no-keys",
        "This account is not set up yet: sign in to the web app once, then try again.",
      );
    }
    throw error;
  }
}

function keyBundle(userId: string, stored: Schemas["StoredKeys"]): KeyBundle {
  return {
    userId,
    publicKeys: { x25519: fromBase64(stored.x25519), ed25519: fromBase64(stored.ed25519) },
    sealed: fromBase64(stored.bundle),
    slots: stored.slots.map((slot) => ({
      kind: slot.kind,
      id: slot.id,
      wrapped: fromBase64(slot.wrapped),
    })),
  };
}

function encodeKeys(userId: string, stored: Schemas["StoredKeys"]): StoredKeys {
  return {
    userId,
    x25519: fromBase64(stored.x25519),
    ed25519: fromBase64(stored.ed25519),
    bundle: fromBase64(stored.bundle),
    slots: stored.slots.map((slot) => ({
      kind: slot.kind,
      id: slot.id,
      wrapped: fromBase64(slot.wrapped),
      credentialId: slot.credentialId ? fromBase64(slot.credentialId) : null,
    })),
  };
}

/** A device key from its raw bytes, as a browser holds it: AES-GCM-256, non-extractable. */
export function importDeviceKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw.slice(), "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Unlocks the identity with this machine's device key; `no-device` when the bundle lost its slot. */
export async function unlockWithDevice(session: Session, account: Account): Promise<Identity> {
  const stored = await storedKeys(session);
  const bundle = keyBundle(account.userId, stored);
  if (!bundle.slots.some((slot) => slot.kind === "device" && slot.id === account.deviceSlot)) {
    throw new KeysError(
      "no-device",
      "This machine is no longer one of your devices: run `ygg login` to approve it again.",
    );
  }
  const key = await importDeviceKey(fromBase64(account.deviceKey));
  const { identity } = await unlockBundle(bundle, account.deviceSlot, { kind: "device", key });
  return identity;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Tries of the data password before `ygg login` gives up. */
const PASSWORD_TRIES = 3;

/**
 * Opens the keys with the data password (specs/ygg1 §11.3), then adds a device slot for a new key
 * of this machine, as `approveThisDevice` does. Undefined when the keys have no password.
 */
export async function unlockWithPassword(
  session: Session,
  userId: string,
  output: Output,
  keep: (approved: Omit<Approved, "identity">) => Promise<void>,
  { replaces }: { replaces?: string } = {},
): Promise<Approved | undefined> {
  const bundle = keyBundle(userId, await storedKeys(session));
  const slot = bundle.slots.find((s) => s.kind === "password");
  if (!slot) return undefined;
  const salt = passwordSalt(slot);
  for (let attempt = 1; ; attempt++) {
    const typed = await (output.secret ?? output.prompt).call(output, "Data password: ");
    if (!typed) continue;
    const secret = await stretchPassword(typed, salt);
    try {
      const { bundleKey } = await unlockBundle(bundle, slot.id, { kind: "password", ...secret });
      return await addDeviceSlot(session, userId, bundleKey, keep, replaces);
    } catch (error) {
      if (!(error instanceof Ygg1Error && error.code === "authentication-failed")) throw error;
      if (attempt === PASSWORD_TRIES) {
        throw new KeysError("wrong-password", "Wrong password. Run `ygg login` to try again.");
      }
      output.info("Wrong password. Try again.");
    } finally {
      secret.stretched.fill(0);
    }
  }
}

/** What device approval leaves on this machine: the new slot and its key's raw bytes. */
export interface Approved {
  readonly identity: Identity;
  readonly deviceSlot: string;
  readonly deviceKey: Uint8Array;
}

/**
 * Has a trusted device of the account approve this machine (specs/ygg1 §11.6), then adds a device
 * slot for a new key of its own. `keep` stores the key before the bundle that lists it is sent,
 * so the key is never lost; `replaces` is this machine's earlier slot, which the change drops.
 */
export async function approveThisDevice(
  session: Session,
  userId: string,
  output: Output,
  keep: (approved: Omit<Approved, "identity">) => Promise<void>,
  { replaces, timeoutMs = 10 * 60_000 }: { replaces?: string; timeoutMs?: number } = {},
): Promise<Approved> {
  const requestId = uuidv7();
  const privateKey = crypto.getRandomValues(new Uint8Array(32));
  const publicKey = publicKeyOf(privateKey);
  const commitment = await approvalCommitment(userId, requestId, publicKey);
  const request = unwrap(
    await session.api.POST("/v1/me/device-approvals", {
      body: { id: requestId, commitment: toBase64(commitment) },
    }),
  );
  const params = { params: { path: { approval_id: requestId } } };
  const code = `${request.code.slice(0, 4)}-${request.code.slice(4)}`;
  output.info(
    [
      "Approve this machine from a browser where you are already signed in.",
      `On that device, open ${session.origin}/security?approve=${request.code}`,
      `or open Security and type the code ${code}.`,
    ].join("\n"),
  );
  let finished = false;
  try {
    const deadline = Date.now() + timeoutMs;
    let nonce: Uint8Array | undefined;
    for (;;) {
      if (Date.now() > deadline) {
        throw new KeysError("approval-timeout", "The approval request expired.");
      }
      let current: Schemas["DeviceApproval"];
      try {
        current = unwrap(await session.api.GET("/v1/me/device-approvals/{approval_id}", params));
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          throw new KeysError("approval-ended", "The approval request expired or was cancelled.");
        }
        throw error;
      }
      // The key is revealed only once the trusted device's nonce is in, and the nonce is final.
      if (current.nonce && !nonce) {
        nonce = fromBase64(current.nonce);
        const verification = await approvalCode(userId, requestId, publicKey, nonce);
        if (!current.publicKey) {
          unwrap(
            await session.api.POST("/v1/me/device-approvals/{approval_id}/reveal", {
              ...params,
              body: { publicKey: toBase64(publicKey) },
            }),
          );
        }
        output.info(
          `Check that the other device shows ${verification}, and confirm there only if it does.`,
        );
      }
      if (current.wrapped && nonce) {
        const bundleKey = await openApproval(privateKey, fromBase64(current.wrapped), requestId);
        const approved = await addDeviceSlot(session, userId, bundleKey, keep, replaces);
        finished = true;
        return approved;
      }
      await sleep(APPROVAL_POLL_MS);
    }
  } finally {
    privateKey.fill(0);
    // A finished request is deleted too; one left behind would only expire.
    await session.api
      .DELETE("/v1/me/device-approvals/{approval_id}", params)
      .catch(() => undefined);
    if (!finished) output.debug?.("approval request cancelled");
  }
}

/** Adds a device slot for a new key to the stored bundle, as a change the identity signs. */
async function addDeviceSlot(
  session: Session,
  userId: string,
  bundleKey: Uint8Array,
  keep: (approved: Omit<Approved, "identity">) => Promise<void>,
  replaces: string | undefined,
): Promise<Approved> {
  const stored = await storedKeys(session);
  const { identity } = openBundle(keyBundle(userId, stored), bundleKey);
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const slot = await addSlot(bundleKey, { kind: "device", key: await importDeviceKey(raw) });
  bundleKey.fill(0);
  await keep({ deviceSlot: slot.id, deviceKey: raw });
  const next: Schemas["StoredKeys"] = {
    ...stored,
    slots: [
      ...stored.slots.filter((s) => s.id !== replaces),
      { kind: "device", id: slot.id, wrapped: toBase64(slot.wrapped) },
    ],
  };
  const signature = await signBundleUpdate(
    identity.ed25519.privateKey,
    encodeKeys(userId, stored),
    encodeKeys(userId, next),
  );
  unwrap(
    await session.api.PUT("/v1/me/keys", {
      body: {
        previous: stored.updatedAt,
        signature: toBase64(signature),
        x25519: next.x25519,
        ed25519: next.ed25519,
        bundle: next.bundle,
        slots: next.slots.map((s) => ({
          kind: s.kind,
          id: s.id,
          wrapped: s.wrapped,
          credentialId: s.credentialId ?? null,
        })),
      },
    }),
  );
  return { identity, deviceSlot: slot.id, deviceKey: raw };
}
