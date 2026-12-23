import { hkdfSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { fromHex, toHex } from "../scripts/vector-util.ts";
import {
  PASSWORD_SALT_BYTES,
  passwordSalt,
  sealBundle,
  slotKey,
  stretchPassword,
  wrapSlot,
} from "../src/bundle.ts";
import { sealChainEntry } from "../src/epoch.ts";
import { identityFromSecret } from "../src/identity.ts";
import {
  addSlot,
  adminSet,
  approvalCode,
  approvalCommitment,
  bundleUpdateMessage,
  checkApprovalCommitment,
  createKeyBundle,
  createProjectEpoch,
  decodeRecord,
  deriveObjectKey,
  draftStoreKey,
  type EpochWrap,
  encodeKeys,
  encodeRecord,
  epochSecret,
  generateIdentity,
  type KeyBundle,
  keysDigest,
  type LogRecord,
  openApproval,
  openBundle,
  openEpochChain,
  projectSafetyCode,
  publicKeyOf,
  ready,
  recordHash,
  removeSlot,
  replayLog,
  rotateEpoch,
  type SignedRecordBytes,
  type SlotSecret,
  type StoredKeys,
  safetyCode,
  sealApproval,
  serverIsAdmin,
  signBundleUpdate,
  signRecord,
  trustStoreKey,
  unlockBundle,
  uuidv7,
  verifyBundleUpdate,
  verifyEpochRecord,
  verifyRecord,
  wrapEpochKeyFor,
  Ygg1Error,
} from "../src/index.ts";
import { type JobStatement, verifyJobStatement } from "../src/statement.ts";

// The key-management vectors of specs/ygg1 §16 and unit tests of the public API.

function load<T>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`../../../specs/ygg1/vectors/${name}`, import.meta.url), "utf8"),
  ) as T;
}

async function errorCode(run: () => unknown): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Ygg1Error) return error.code;
    throw error;
  }
  return "no error";
}

const importDeviceKey = (raw: Uint8Array, extractable = false) =>
  crypto.subtle.importKey("raw", raw.slice(), "AES-GCM", extractable, ["encrypt", "decrypt"]);

beforeAll(ready);

interface Hex2 {
  x25519: string;
  ed25519: string;
}
const keys = (h: Hex2) => ({ x25519: fromHex(h.x25519), ed25519: fromHex(h.ed25519) });

describe("key bundle vectors", () => {
  const v = load<{
    userId: string;
    identitySecret: string;
    publicKeys: Hex2;
    bundleKey: string;
    bundleNonce: string;
    bundle: string;
    slots: Record<string, string>[];
    negative: Record<string, string | Hex2>[];
  }>("keys-bundles.json");
  const slotOf = (kind: string) => v.slots.find((s) => s.kind === kind) as Record<string, string>;
  // A negative vector overrides the bundle fields, or the ID or bytes of the slot it unlocks.
  const bundle = (o: Record<string, string | Hex2> = {}): KeyBundle => ({
    userId: (o.userId as string) ?? v.userId,
    publicKeys: keys((o.publicKeys as Hex2) ?? v.publicKeys),
    sealed: fromHex((o.bundle as string) ?? v.bundle),
    slots: v.slots.map((s) => {
      const target = s.kind === o.slot;
      return {
        kind: s.kind as SlotSecret["kind"],
        id: (target && (o.slotId as string)) || (s.id as string),
        wrapped: fromHex((target && (o.wrapped as string)) || (s.wrapped as string)),
      };
    }),
  });
  async function secretFor(
    kind: string,
    o: Record<string, string | Hex2> = {},
  ): Promise<SlotSecret> {
    const s = slotOf(kind);
    if (kind === "passkey-prf") {
      return {
        kind,
        prfOutput: fromHex((o.prfOutput as string) ?? (s.prfOutput as string)),
        credentialId: fromHex((o.credentialId as string) ?? (s.credentialId as string)),
      };
    }
    if (kind === "password") {
      const password = (o.password as string) ?? (s.password as string);
      return { kind, ...(await stretchPassword(password, fromHex(s.salt as string))) };
    }
    return {
      kind: "device",
      key: await importDeviceKey(fromHex((o.deviceKey as string) ?? (s.deviceKey as string))),
    };
  }

  test("the bundle re-seals to the same bytes", () => {
    const identity = identityFromSecret(fromHex(v.identitySecret));
    expect(toHex(publicKeyOf(identity.x25519.privateKey))).toBe(v.publicKeys.x25519);
    expect(toHex(identity.ed25519.publicKey)).toBe(v.publicKeys.ed25519);
    const sealed = sealBundle(fromHex(v.bundleKey), identity, v.userId, fromHex(v.bundleNonce));
    expect(toHex(sealed)).toBe(v.bundle);
  });

  test.each(v.slots)("$kind slot re-wraps to the same bytes and unlocks", async (s) => {
    const secret = await secretFor(s.kind as string);
    if (secret.kind === "password") expect(toHex(secret.stretched)).toBe(s.stretched);
    if (secret.kind !== "device")
      expect(toHex(await slotKey(secret, s.id as string))).toBe(s.slotKey);
    const nonce = fromHex((s.nonce ?? s.iv) as string);
    const slot = await wrapSlot(fromHex(v.bundleKey), s.id as string, secret, nonce);
    expect(toHex(slot.wrapped)).toBe(s.wrapped);
    const { identity, bundleKey } = await unlockBundle(bundle(), s.id as string, secret);
    expect(toHex(bundleKey)).toBe(v.bundleKey);
    expect(toHex(identity.x25519.publicKey)).toBe(v.publicKeys.x25519);
  });

  test.each(v.negative)("$name", async (n) => {
    const kind = n.slot as string;
    const slotId = (n.slotId as string) ?? (slotOf(kind).id as string);
    const secret = await secretFor(kind, n);
    expect(await errorCode(() => unlockBundle(bundle(n), slotId, secret))).toBe(n.error);
  });
});

describe("key bundle API", () => {
  test("create, unlock through every kind, add and remove slots", async () => {
    const identity = generateIdentity();
    const userId = uuidv7();
    const device: SlotSecret = {
      kind: "device",
      key: await importDeviceKey(crypto.getRandomValues(new Uint8Array(32))),
    };
    const prf: SlotSecret = {
      kind: "passkey-prf",
      prfOutput: crypto.getRandomValues(new Uint8Array(32)),
      credentialId: Uint8Array.of(1, 2, 3),
    };
    const { bundle, bundleKey } = await createKeyBundle(identity, userId, [device]);
    expect(bundle.slots.map((s) => s.kind)).toEqual(["device"]);
    const [deviceSlot] = bundle.slots as [KeyBundle["slots"][0]];

    const unlocked = await unlockBundle(bundle, deviceSlot.id, device);
    expect(unlocked.identity).toEqual(identity);
    expect(unlocked.bundleKey).toEqual(bundleKey);

    const withPrf = { ...bundle, slots: [...bundle.slots, await addSlot(unlocked.bundleKey, prf)] };
    const prfSlot = withPrf.slots[1] as KeyBundle["slots"][0];
    expect((await unlockBundle(withPrf, prfSlot.id, prf)).identity).toEqual(identity);
    expect((await openBundle(withPrf, bundleKey)).identity).toEqual(identity);

    const onlyPrf = removeSlot(withPrf, deviceSlot.id);
    expect(await errorCode(() => unlockBundle(onlyPrf, deviceSlot.id, device))).toBe(
      "invalid-argument",
    );
    expect(onlyPrf.slots).toEqual([prfSlot]);
    expect(await errorCode(() => removeSlot(onlyPrf, prfSlot.id))).toBe("invalid-argument");
  });

  test("a password slot: unlock with the slot's salt, change the password, keep the identity", async () => {
    const identity = generateIdentity();
    const userId = uuidv7();
    const first: SlotSecret = { kind: "password", ...(await stretchPassword("first password")) };
    expect(first.salt).toHaveLength(PASSWORD_SALT_BYTES);
    const { bundle } = await createKeyBundle(identity, userId, [first]);
    const [slot] = bundle.slots as [KeyBundle["slots"][0]];
    expect(slot.kind).toBe("password");

    // A new device reads the salt from the slot and stretches what the person types.
    const typed = await stretchPassword("first password", passwordSalt(slot));
    const unlocked = await unlockBundle(bundle, slot.id, { kind: "password", ...typed });
    expect(unlocked.identity).toEqual(identity);
    const wrong = await stretchPassword("first passw0rd", passwordSalt(slot));
    expect(
      await errorCode(() => unlockBundle(bundle, slot.id, { kind: "password", ...wrong })),
    ).toBe("authentication-failed");
    // A secret stretched with another salt is a caller's mistake, not a wrong password.
    const otherSalt = await stretchPassword("first password");
    expect(
      await errorCode(() => unlockBundle(bundle, slot.id, { kind: "password", ...otherSalt })),
    ).toBe("invalid-argument");

    // Changing the password re-wraps the same bundle key: nothing else changes.
    const second: SlotSecret = { kind: "password", ...(await stretchPassword("second password")) };
    const added = await addSlot(unlocked.bundleKey, second);
    const changed = removeSlot({ ...bundle, slots: [...bundle.slots, added] }, slot.id);
    expect(changed.sealed).toEqual(bundle.sealed);
    const again = await stretchPassword("second password", passwordSalt(added));
    expect(
      (await unlockBundle(changed, added.id, { kind: "password", ...again })).identity,
    ).toEqual(identity);

    expect(await errorCode(() => stretchPassword(""))).toBe("invalid-argument");
    expect(await errorCode(() => stretchPassword("x", new Uint8Array(8)))).toBe("invalid-argument");
    expect(
      await errorCode(() => passwordSalt({ ...slot, wrapped: slot.wrapped.subarray(1) })),
    ).toBe("malformed");
  }, 30_000); // Argon2id is slow on purpose.

  test("argument errors", async () => {
    const identity = generateIdentity();
    const device: SlotSecret = { kind: "device", key: await importDeviceKey(new Uint8Array(32)) };
    const { bundle } = await createKeyBundle(identity, uuidv7(), [device]);
    const only = bundle.slots[0]?.id as string;
    expect(await errorCode(() => createKeyBundle(identity, uuidv7(), []))).toBe("invalid-argument");
    expect(await errorCode(() => removeSlot(bundle, only))).toBe("invalid-argument");
    expect(await errorCode(() => removeSlot(bundle, uuidv7()))).toBe("invalid-argument");
    expect(await errorCode(() => unlockBundle(bundle, uuidv7(), device))).toBe("invalid-argument");
    expect(await errorCode(() => openBundle(bundle, new Uint8Array(16)))).toBe("invalid-argument");
    const wrongKind: SlotSecret = {
      kind: "passkey-prf",
      prfOutput: new Uint8Array(32),
      credentialId: Uint8Array.of(1),
    };
    expect(await errorCode(() => unlockBundle(bundle, only, wrongKind))).toBe("invalid-argument");
    const extractable = await importDeviceKey(new Uint8Array(32), true);
    expect(
      await errorCode(() =>
        createKeyBundle(identity, uuidv7(), [{ kind: "device", key: extractable }]),
      ),
    ).toBe("invalid-argument");
    const shortPrf: SlotSecret = {
      kind: "passkey-prf",
      prfOutput: new Uint8Array(16),
      credentialId: Uint8Array.of(1),
    };
    expect(await errorCode(() => createKeyBundle(identity, uuidv7(), [shortPrf]))).toBe(
      "invalid-argument",
    );
    const noCredential: SlotSecret = {
      kind: "passkey-prf",
      prfOutput: new Uint8Array(32),
      credentialId: new Uint8Array(),
    };
    expect(await errorCode(() => createKeyBundle(identity, uuidv7(), [noCredential]))).toBe(
      "invalid-argument",
    );
  });
});

describe("device approval vectors", () => {
  const v = load<{
    userId: string;
    requestId: string;
    bundleKey: string;
    privateKey: string;
    publicKey: string;
    commitment: string;
    nonce: string;
    code: string;
    ephemeralIkm: string;
    sealed: string;
    codes: Record<string, string>[];
    negative: Record<string, string>[];
  }>("keys-device-approval.json");

  test("commitment, code and sealed key reproduce", async () => {
    const publicKey = fromHex(v.publicKey);
    expect(toHex(publicKeyOf(fromHex(v.privateKey)))).toBe(v.publicKey);
    expect(toHex(await approvalCommitment(v.userId, v.requestId, publicKey))).toBe(v.commitment);
    await checkApprovalCommitment(v.userId, v.requestId, publicKey, fromHex(v.commitment));
    expect(await approvalCode(v.userId, v.requestId, publicKey, fromHex(v.nonce))).toBe(v.code);
    const sealed = await sealApproval(
      publicKey,
      fromHex(v.bundleKey),
      v.requestId,
      fromHex(v.ephemeralIkm),
    );
    expect(toHex(sealed)).toBe(v.sealed);
    expect(toHex(await openApproval(fromHex(v.privateKey), sealed, v.requestId))).toBe(v.bundleKey);
  });

  test.each(v.codes)("code with $name", async (c) => {
    const publicKey = fromHex(c.publicKey ?? v.publicKey);
    const code = await approvalCode(v.userId, v.requestId, publicKey, fromHex(c.nonce ?? v.nonce));
    expect(code).toBe(c.code);
    expect(code).not.toBe(v.code);
  });

  test("another key fails the commitment", async () => {
    const other = fromHex(v.codes[0]?.publicKey ?? "");
    expect(
      await errorCode(() =>
        checkApprovalCommitment(v.userId, v.requestId, other, fromHex(v.commitment)),
      ),
    ).toBe("authentication-failed");
  });

  test.each(v.negative)("$name", async (n) => {
    expect(
      await errorCode(() =>
        openApproval(
          fromHex(n.privateKey ?? v.privateKey),
          fromHex(n.sealed ?? v.sealed),
          n.requestId ?? v.requestId,
        ),
      ),
    ).toBe(n.error);
  });
});

describe("epoch vectors", () => {
  interface Wrap {
    epoch: number;
    key: string;
    chain: { epoch: number; key: string; ephemeralIkm?: string }[];
    ephemeralIkm?: string;
  }
  const v = load<{
    projectId: string;
    epochs: {
      epoch: number;
      privateKey: string;
      publicKey: string;
      secret: string;
      objectId: string;
      objectKey: string;
    }[];
    recipientPrivateKey: string;
    recipientPublicKey: string;
    wrap: Wrap;
    negative: {
      name: string;
      wrap?: Wrap;
      recipientPrivateKey?: string;
      projectId?: string;
      epochPublicKeys?: Record<string, string>;
      error: string;
    }[];
  }>("keys-epochs.json");
  const epochKey = (e: (typeof v.epochs)[0]) => ({
    epoch: e.epoch,
    privateKey: fromHex(e.privateKey),
    publicKey: fromHex(e.publicKey),
  });
  const published = (overrides: Record<string, string> = {}) =>
    new Map(
      v.epochs.map((e) => [e.epoch, { publicKey: fromHex(overrides[e.epoch] ?? e.publicKey) }]),
    );
  const asWrap = (w: Wrap): EpochWrap => ({
    epoch: w.epoch,
    key: fromHex(w.key),
    chain: w.chain.map((c) => ({ epoch: c.epoch, key: fromHex(c.key) })),
  });

  test.each(v.epochs)("epoch $epoch: public key, secret and an object key", async (e) => {
    expect(toHex(publicKeyOf(fromHex(e.privateKey)))).toBe(e.publicKey);
    const secret = await epochSecret(v.projectId, epochKey(e));
    expect(toHex(secret)).toBe(e.secret);
    expect(toHex(deriveObjectKey(secret, e.objectId))).toBe(e.objectKey);
  });

  test("the wrap and chain re-seal to the same bytes and open", async () => {
    const [k1, k2, k3] = v.epochs.map(epochKey) as [
      ReturnType<typeof epochKey>,
      ReturnType<typeof epochKey>,
      ReturnType<typeof epochKey>,
    ];
    const recipient = fromHex(v.recipientPublicKey);
    expect(
      toHex(
        await wrapEpochKeyFor(v.projectId, k3, recipient, fromHex(v.wrap.ephemeralIkm as string)),
      ),
    ).toBe(v.wrap.key);
    const [c2, c1] = v.wrap.chain as [Wrap["chain"][0], Wrap["chain"][0]];
    expect(
      toHex(
        await sealChainEntry(v.projectId, k2, k3.publicKey, fromHex(c2.ephemeralIkm as string)),
      ),
    ).toBe(c2.key);
    expect(
      toHex(
        await sealChainEntry(v.projectId, k1, k2.publicKey, fromHex(c1.ephemeralIkm as string)),
      ),
    ).toBe(c1.key);
    const opened = await openEpochChain(
      v.projectId,
      fromHex(v.recipientPrivateKey),
      asWrap(v.wrap),
      published(),
    );
    expect([...opened.keys()]).toEqual([3, 2, 1]);
    for (const e of v.epochs)
      expect(toHex(opened.get(e.epoch)?.privateKey ?? new Uint8Array())).toBe(e.privateKey);
  });

  test.each(v.negative)("$name", async (n) => {
    const run = () =>
      openEpochChain(
        n.projectId ?? v.projectId,
        fromHex(n.recipientPrivateKey ?? v.recipientPrivateKey),
        asWrap(n.wrap ?? v.wrap),
        published(n.epochPublicKeys),
      );
    expect(await errorCode(run)).toBe(n.error);
  });
});

describe("epoch API", () => {
  test("create, rotate twice, wrap to a member and open the chain", async () => {
    const projectId = uuidv7();
    const member = generateIdentity();
    const e1 = createProjectEpoch();
    expect(e1.epoch).toBe(1);
    const r2 = await rotateEpoch(projectId, e1);
    const r3 = await rotateEpoch(projectId, r2.next);
    expect([r2.next.epoch, r3.next.epoch, r2.chainEntry.epoch, r3.chainEntry.epoch]).toEqual([
      2, 3, 1, 2,
    ]);
    const wrap: EpochWrap = {
      epoch: 3,
      key: await wrapEpochKeyFor(projectId, r3.next, member.x25519.publicKey),
      chain: [r3.chainEntry, r2.chainEntry],
    };
    const published = new Map([e1, r2.next, r3.next].map((k) => [k.epoch, k]));
    const keys = await openEpochChain(projectId, member.x25519.privateKey, wrap, published);
    expect(keys.get(1)).toEqual(e1);
    expect(await epochSecret(projectId, keys.get(2) ?? e1)).toEqual(
      await epochSecret(projectId, r2.next),
    );
    expect(await epochSecret(projectId, e1)).not.toEqual(await epochSecret(uuidv7(), e1));
    // A chain that stops early is fine; a missing epoch record is not.
    expect(
      (await openEpochChain(projectId, member.x25519.privateKey, { ...wrap, chain: [] }, published))
        .size,
    ).toBe(1);
    expect(
      await errorCode(() => openEpochChain(projectId, member.x25519.privateKey, wrap, new Map())),
    ).toBe("rejected");
    expect(await errorCode(() => rotateEpoch(projectId, { ...e1, epoch: 0xffff_ffff }))).toBe(
      "invalid-argument",
    );
  });
});

interface HexEntry {
  record: string;
  signature: string;
}

describe("signed log vectors", () => {
  const v = load<{
    projectId: string;
    entries: (HexEntry & { hash: string; fields: Record<string, unknown> })[];
    state: Record<string, unknown>;
    negative: {
      name: string;
      prefix: number;
      incremental?: boolean;
      root?: string;
      extra: HexEntry[];
      error: string;
    }[];
  }>("keys-log.json");
  const bytes = (e: HexEntry): SignedRecordBytes => ({
    record: fromHex(e.record),
    signature: fromHex(e.signature),
  });
  const entries = v.entries.map(bytes);

  test.each(v.entries)(
    "record $fields.seq ($fields.type) decodes, re-encodes and hashes",
    async (e) => {
      const record = fromHex(e.record);
      const decoded = decodeRecord(record);
      expect(
        JSON.parse(JSON.stringify(decoded, (_, x) => (x instanceof Uint8Array ? toHex(x) : x))),
      ).toEqual(e.fields);
      expect(toHex(encodeRecord(decoded))).toBe(e.record);
      expect(toHex(await recordHash(record))).toBe(e.hash);
    },
  );

  test("the log replays to the stated state, in one batch or record by record", async () => {
    const summary = (s: Awaited<ReturnType<typeof replayLog>>) =>
      JSON.parse(
        JSON.stringify(s, (_, x) =>
          x instanceof Uint8Array ? toHex(x) : x instanceof Map ? Object.fromEntries(x) : x,
        ),
      );
    const state = await replayLog(v.projectId, entries);
    const { projectId: _, ...rest } = summary(state);
    expect(rest).toEqual(v.state);
    let stepped = await replayLog(v.projectId, entries.slice(0, 1));
    for (const entry of entries.slice(1))
      stepped = await replayLog(v.projectId, [entry], { state: stepped });
    expect(summary(stepped)).toEqual(summary(state));
    expect([...adminSet(state).keys()]).toEqual(["0190f8a5-3000-7000-8000-000000000b0b"]);
    // Pinning the root it produced is accepted.
    await replayLog(v.projectId, entries, { root: state.root });
  });

  test.each(v.negative)("$name", async (n) => {
    const prefix = entries.slice(0, n.prefix);
    const extra = n.extra.map(bytes);
    const root = n.root ? { root: fromHex(n.root) } : {};
    const run = async () => {
      if (!n.incremental) return replayLog(v.projectId, [...prefix, ...extra], root);
      const state = await replayLog(v.projectId, prefix);
      const before = JSON.stringify(state, (_, x) => (x instanceof Map ? [...x] : x));
      try {
        return await replayLog(v.projectId, extra, { state, ...root });
      } finally {
        // All-or-nothing: the earlier state is untouched.
        expect(JSON.stringify(state, (_, x) => (x instanceof Map ? [...x] : x))).toBe(before);
      }
    };
    expect(await errorCode(run)).toBe(n.error);
  });

  test("the current epoch record verifies; an older one does not", async () => {
    const state = await replayLog(v.projectId, entries);
    const epochRecords = v.entries.filter((e) => e.fields.type === "epoch");
    const latest = epochRecords.at(-1) as HexEntry;
    const checked = await verifyEpochRecord(state, fromHex(latest.record));
    expect(checked.epoch).toBe(3);
    expect(
      await errorCode(() =>
        verifyEpochRecord(state, fromHex((epochRecords[0] as HexEntry).record)),
      ),
    ).toBe("rejected");
  });
});

describe("open project log vectors (YGG1 1.10)", () => {
  const v = load<{
    projectId: string;
    escrowKey: string;
    escrowSigner: string;
    entries: (HexEntry & { hash: string; fields: Record<string, unknown> })[];
    state: Record<string, unknown>;
    negative: { name: string; prefix: number; extra: HexEntry[]; error: string }[];
    serverJob: {
      expected: {
        jobId: string;
        processorId: string;
        targets: { kind: string; id: string }[];
        parameters: null;
        grants: { count: number; sha256: string };
      };
      signed: { statement: string; signature: string };
      negative: {
        name: string;
        log?: string;
        statement: string;
        signature: string;
        error: string;
      }[];
    };
  }>("keys-log-escrow.json");
  const bytes = (e: HexEntry): SignedRecordBytes => ({
    record: fromHex(e.record),
    signature: fromHex(e.signature),
  });
  const entries = v.entries.map(bytes);

  test("the escrow record round-trips and the log replays to the stated state", async () => {
    for (const e of v.entries) {
      expect(toHex(encodeRecord(decodeRecord(fromHex(e.record))))).toBe(e.record);
    }
    const state = await replayLog(v.projectId, entries);
    const { projectId: _, ...rest } = JSON.parse(
      JSON.stringify(state, (_, x) =>
        x instanceof Uint8Array ? toHex(x) : x instanceof Map ? Object.fromEntries(x) : x,
      ),
    );
    expect(rest).toEqual(v.state);
    expect(toHex(state.escrow ?? new Uint8Array())).toBe(v.escrowKey);
    // YGG1 1.11: the server's escrow signer admitted bob, under the project ID as signer.
    expect(toHex(state.escrowSigner ?? new Uint8Array())).toBe(v.escrowSigner);
    const admissions = v.entries.filter((e) => e.fields.type === "escrow-admission");
    expect(admissions.map((e) => e.fields.signer)).toEqual([v.projectId]);
    expect(state.members.has(admissions[0]?.fields.userId as string)).toBe(true);
  });

  test.each(v.negative)("$name", async (n) => {
    const run = () =>
      replayLog(v.projectId, [...entries.slice(0, n.prefix), ...n.extra.map(bytes)]);
    expect(await errorCode(run)).toBe(n.error);
  });

  // YGG1 1.14: a job the server started itself, under the escrow signer.
  const job = v.serverJob;
  const expected = {
    ...job.expected,
    grants: { count: job.expected.grants.count, sha256: fromHex(job.expected.grants.sha256) },
  } as Omit<JobStatement, "root" | "signer">;
  const signed = (s: { statement: string; signature: string }) => ({
    statement: fromHex(s.statement),
    signature: fromHex(s.signature),
  });

  test("a server job statement verifies under the escrow signer", async () => {
    const state = await replayLog(v.projectId, entries);
    expect(verifyJobStatement(state, signed(job.signed), expected).signer).toBe(v.projectId);
  });

  test.each(job.negative)("server job: $name", async (n) => {
    const other = n.log ? load<{ projectId: string; entries: HexEntry[] }>(n.log) : null;
    const state = other
      ? await replayLog(other.projectId, other.entries.map(bytes))
      : await replayLog(v.projectId, entries);
    expect(await errorCode(() => verifyJobStatement(state, signed(n), expected))).toBe(n.error);
  });
});

describe("logs the server is an admin of (YGG1 1.16)", () => {
  const v = load<{
    projectId: string;
    logs: Record<"joined" | "founded", { entries: HexEntry[]; state: Record<string, unknown> }>;
    negative: { name: string; log: HexEntry[]; error: string }[];
  }>("keys-log-server.json");
  const bytes = (e: HexEntry): SignedRecordBytes => ({
    record: fromHex(e.record),
    signature: fromHex(e.signature),
  });

  test.each(["joined", "founded"] as const)("%s: replays to the stated state", async (name) => {
    const log = v.logs[name];
    const state = await replayLog(v.projectId, log.entries.map(bytes));
    const { projectId: _, ...rest } = JSON.parse(
      JSON.stringify(state, (_, x) =>
        x instanceof Uint8Array ? toHex(x) : x instanceof Map ? Object.fromEntries(x) : x,
      ),
    );
    expect(rest).toEqual(log.state);
    expect(serverIsAdmin(state)).toBe(true);
  });

  test("not before an admin made it one", async () => {
    const state = await replayLog(v.projectId, v.logs.joined.entries.slice(0, 5).map(bytes));
    expect(serverIsAdmin(state)).toBe(false);
  });

  test.each(v.negative)("$name", async (n) => {
    expect(await errorCode(() => replayLog(v.projectId, n.log.map(bytes)))).toBe(n.error);
  });
});

describe("records API", () => {
  const header = { projectId: uuidv7(), seq: 1, previous: new Uint8Array(32), signer: uuidv7() };
  let alice: ReturnType<typeof generateIdentity>;
  beforeAll(() => {
    alice = generateIdentity();
  });

  test("sign and verify, any signer key", () => {
    const record = {
      ...header,
      type: "genesis",
      x25519: alice.x25519.publicKey,
      ed25519: alice.ed25519.publicKey,
    } as const;
    const signed = signRecord(alice.ed25519.privateKey, record);
    expect(verifyRecord(signed.record, signed.signature, alice.ed25519.publicKey)).toEqual(record);
    const other = generateIdentity();
    expect(() => verifyRecord(signed.record, signed.signature, other.ed25519.publicKey)).toThrow(
      Ygg1Error,
    );
  });

  test.each<[string, Record<string, unknown>]>([
    ["unknown type", { type: "nope" }],
    ["seq 0", { seq: 0 }],
    ["short previous", { previous: new Uint8Array(31) }],
    ["bad project ID", { projectId: "not-a-uuid" }],
    ["bad role", { role: "Admin" }],
    ["empty email", { email: "" }],
    ["long email", { email: `${"a".repeat(250)}@x.yz` }],
    ["lone surrogate", { email: "\ud800@x.org" }],
  ])("encoding rejects %s", (_, override) => {
    const record = {
      ...header,
      seq: 2,
      type: "invitation",
      invitationId: uuidv7(),
      email: "è@example.org",
      role: "viewer",
      ...override,
    };
    expect(() => encodeRecord(record as LogRecord)).toThrow(
      expect.objectContaining({ code: "invalid-argument" }),
    );
  });

  test("UTF-8 emails round-trip", () => {
    const record = {
      ...header,
      seq: 2,
      type: "invitation",
      invitationId: uuidv7(),
      email: "﻿è@example.org",
      role: "viewer",
    } as const;
    expect(decodeRecord(encodeRecord(record))).toEqual(record);
  });

  test("processor records validate their entry ID and access", () => {
    const record = {
      ...header,
      seq: 2,
      type: "processor",
      processorId: uuidv7(),
      entryId: "total.seg_v2",
      descriptorSha256: new Uint8Array(32),
      x25519: alice.x25519.publicKey,
      ed25519: alice.ed25519.publicKey,
      access: "per-job",
    } as const;
    expect(decodeRecord(encodeRecord(record))).toEqual(record);
    expect(() => encodeRecord({ ...record, entryId: "-x" })).toThrow(Ygg1Error);
    expect(() => encodeRecord({ ...record, access: "all" as "per-job" })).toThrow(Ygg1Error);
  });
});

describe("bundle update vectors", () => {
  interface KeysHex extends Hex2 {
    bundle: string;
    slots: { kind: SlotSecret["kind"]; id: string; wrapped: string; credentialId: string | null }[];
  }
  const v = load<{
    userId: string;
    signerSecret: string;
    signerPublicKeys: Hex2;
    previous: KeysHex & { encoding: string; digest: string };
    next: KeysHex & { encoding: string; digest: string };
    message: string;
    signature: string;
    negative: {
      name: string;
      signerPublicKey?: string;
      previous?: KeysHex;
      next?: KeysHex;
      userId?: string;
      signature?: string;
      error: string;
    }[];
    invalid: { name: string; keys: KeysHex }[];
  }>("keys-bundle-updates.json");
  const stored = (h: KeysHex, userId = v.userId): StoredKeys => ({
    userId,
    ...keys(h),
    bundle: fromHex(h.bundle),
    slots: h.slots.map((slot) => ({
      kind: slot.kind,
      id: slot.id,
      wrapped: fromHex(slot.wrapped),
      credentialId: slot.credentialId === null ? null : fromHex(slot.credentialId),
    })),
  });
  const signerOf = () => identityFromSecret(fromHex(v.signerSecret));

  test("encodings, digests, message and signature", async () => {
    for (const side of [v.previous, v.next]) {
      expect(toHex(encodeKeys(stored(side)))).toBe(side.encoding);
      expect(toHex(await keysDigest(stored(side)))).toBe(side.digest);
    }
    expect(
      toHex(bundleUpdateMessage(v.userId, fromHex(v.previous.digest), fromHex(v.next.digest))),
    ).toBe(v.message);
    const signer = signerOf();
    expect(toHex(signer.ed25519.publicKey)).toBe(v.signerPublicKeys.ed25519);
    const signature = await signBundleUpdate(
      signer.ed25519.privateKey,
      stored(v.previous),
      stored(v.next),
    );
    expect(toHex(signature)).toBe(v.signature);
    await verifyBundleUpdate(
      signer.ed25519.publicKey,
      stored(v.previous),
      stored(v.next),
      fromHex(v.signature),
    );
  });

  test("slot order does not change the digest", async () => {
    const reversed = { ...v.next, slots: [...v.next.slots].reverse() };
    expect(toHex(await keysDigest(stored(reversed)))).toBe(v.next.digest);
  });

  test.each(v.negative)("$name", async (n) => {
    const userId = n.userId ?? v.userId;
    const code = await errorCode(() =>
      verifyBundleUpdate(
        fromHex(n.signerPublicKey ?? v.signerPublicKeys.ed25519),
        stored(n.previous ?? v.previous, userId),
        stored(n.next ?? v.next, userId),
        fromHex(n.signature ?? v.signature),
      ),
    );
    expect(code).toBe(n.error);
  });

  test.each(v.invalid)("invalid: $name", async (n) => {
    expect(await errorCode(() => encodeKeys(stored(n.keys)))).toBe("invalid-argument");
  });

  test("an update stays with one account", async () => {
    const other = stored(v.next, "0190f8a5-0000-7000-8000-00000000b0b0");
    expect(
      await errorCode(() =>
        signBundleUpdate(signerOf().ed25519.privateKey, stored(v.previous), other),
      ),
    ).toBe("invalid-argument");
  });
});

describe("safety codes", () => {
  const v = load<{
    vectors: { name: string; a: Hex2; b: Hex2; code: string }[];
    project: { name: string; root: string; a: Hex2; b: Hex2; code: string }[];
  }>("keys-safety-codes.json");

  test.each(v.project)("project code $name", async (s) => {
    const root = fromHex(s.root);
    expect(await projectSafetyCode(root, keys(s.a), keys(s.b))).toBe(s.code);
    expect(await projectSafetyCode(root, keys(s.b), keys(s.a))).toBe(s.code);
    expect(s.code).toMatch(/^[0-9]{5}( [0-9]{5}){5}$/);
    // Never the identity-only code of the same two people.
    expect(await safetyCode(keys(s.a), keys(s.b))).not.toBe(s.code);
  });

  test("a forged history with the same people gives another project code (G2-H1)", () => {
    const code = (name: string) => v.project.find((p) => p.name === name)?.code;
    expect(code("alice-bob-forged-root")).toBeDefined();
    expect(code("alice-bob-forged-root")).not.toBe(code("alice-bob"));
  });

  test("a project code needs a 32-byte root", async () => {
    const [a, b] = [generateIdentity(), generateIdentity()].map((i) => ({
      x25519: i.x25519.publicKey,
      ed25519: i.ed25519.publicKey,
    }));
    if (!a || !b) throw new Error("two identities");
    expect(await errorCode(() => projectSafetyCode(new Uint8Array(31), a, b))).toBe(
      "invalid-argument",
    );
  });

  test.each(v.vectors)("$name", async (s) => {
    expect(await safetyCode(keys(s.a), keys(s.b))).toBe(s.code);
    expect(await safetyCode(keys(s.b), keys(s.a))).toBe(s.code);
    expect(s.code).toMatch(/^[0-9]{5}( [0-9]{5}){5}$/);
  });
});

describe("local store keys", () => {
  test.each([
    ["YGG1 trust-store", trustStoreKey],
    ["YGG1 draft-store", draftStoreKey],
  ])("%s is HKDF of the identity secret, bound to the user", async (label, derive) => {
    const identity = generateIdentity();
    const userId = uuidv7();
    const secret = new Uint8Array([...identity.x25519.privateKey, ...identity.ed25519.privateKey]);
    const info = new Uint8Array([
      ...new TextEncoder().encode(label),
      ...fromHex(userId.replaceAll("-", "")),
    ]);
    const expected = new Uint8Array(hkdfSync("sha256", secret, new Uint8Array(), info, 32));
    expect(toHex(await derive(identity, userId))).toBe(toHex(expected));
    expect(toHex(await derive(identity, uuidv7()))).not.toBe(toHex(expected));
    // The identity's private keys are left intact.
    expect(toHex(identity.x25519.privateKey)).toBe(toHex(secret.subarray(0, 32)));
  });
});
