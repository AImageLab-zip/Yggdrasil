// Writes the deterministic key-management vectors, specs/ygg1/vectors/keys-*.json (specs/ygg1 §16).
// Run through `make gen`; CI fails if the committed vectors drift.

import { createHash } from "node:crypto";
import { approvalCode, approvalCommitment, sealApproval } from "../src/approval.ts";
import { type SlotSecret, sealBundle, slotKey, stretchPassword, wrapSlot } from "../src/bundle.ts";
import {
  bundleUpdateMessage,
  encodeKeys,
  keysDigest,
  type StoredKeys,
  signBundleUpdate,
} from "../src/bundleUpdate.ts";
import { type EpochKey, epochSecret, sealChainEntry, wrapEpochKeyFor } from "../src/epoch.ts";
import { publicKeyOf } from "../src/hpke.ts";
import {
  type Identity,
  identityFromSecret,
  projectSafetyCode,
  safetyCode,
} from "../src/identity.ts";
import { deriveObjectKey } from "../src/keys.ts";
import { type LogState, replayLog } from "../src/log.ts";
import {
  decodeRecord,
  type LogRecord,
  type RecordBody,
  recordHash,
  type SignedRecordBytes,
  signRecord,
} from "../src/record.ts";
import { ready } from "../src/sodium.ts";
import { type JobStatement, signJobStatement, verifyJobStatement } from "../src/statement.ts";
import { seeded, toHex, write } from "./vector-util.ts";

await ready();

const sha256 = (text: string) => new Uint8Array(createHash("sha256").update(text).digest());
const identity = (name: string): Identity => identityFromSecret(seeded(`identity ${name}`, 64));
const publicHex = (id: Identity) => ({
  x25519: toHex(id.x25519.publicKey),
  ed25519: toHex(id.ed25519.publicKey),
});

/** Deterministic, JSON-ready view of a value: bytes as hex, maps as objects. */
function json(value: unknown): unknown {
  if (value instanceof Uint8Array) return toHex(value);
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, json(v)]));
  if (Array.isArray(value)) return value.map(json);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, json(v)]));
  }
  return value;
}

function flip(bytes: Uint8Array, index: number): Uint8Array {
  const out = bytes.slice();
  out[index] = (out[index] ?? 0) ^ 0x01;
  return out;
}

// Key bundles (§11).

const userId = "0190f8a5-0000-7000-8000-00000000a11c";
const owner = identity("bundle owner");
const bundleKey = seeded("bundle key", 32);
const bundleNonce = seeded("bundle nonce", 24);
const bundle = sealBundle(bundleKey, owner, userId, bundleNonce);

const credentialId = seeded("credential id", 20);
const prfOutput = seeded("prf output", 32);
const deviceKeyRaw = seeded("device key", 32);
const importDeviceKey = (raw: Uint8Array) =>
  crypto.subtle.importKey("raw", raw.slice(), "AES-GCM", false, ["encrypt", "decrypt"]);

const slotIds = {
  prf: "0190f8a5-0001-7000-8000-000000000002",
  device: "0190f8a5-0001-7000-8000-000000000003",
  password: "0190f8a5-0001-7000-8000-000000000005",
};
// NFKC turns the ligature "ﬁ" into "fi" before Argon2id (§11.3).
const password = "Bundle owner's ﬁrst password";
const passwordSecret: SlotSecret = {
  kind: "password",
  ...(await stretchPassword(password, seeded("password salt", 16))),
};
const passwordNonce = seeded("password slot nonce", 24);
const passwordSlot = await wrapSlot(bundleKey, slotIds.password, passwordSecret, passwordNonce);
const prfSecret: SlotSecret = { kind: "passkey-prf", prfOutput, credentialId };
const prfNonce = seeded("prf slot nonce", 24);
const deviceIv = seeded("device slot iv", 12);
const prfSlot = await wrapSlot(bundleKey, slotIds.prf, prfSecret, prfNonce);
const deviceSlot = await wrapSlot(
  bundleKey,
  slotIds.device,
  { kind: "device", key: await importDeviceKey(deviceKeyRaw) },
  deviceIv,
);

write("keys-bundles.json", {
  description:
    "YGG1 key bundles and slots (specs/ygg1 §11, §16). Negative vectors unlock slot `slot` with the listed overrides.",
  userId,
  identitySecret: toHex(seeded("identity bundle owner", 64)),
  publicKeys: publicHex(owner),
  bundleKey: toHex(bundleKey),
  bundleNonce: toHex(bundleNonce),
  bundle: toHex(bundle),
  slots: [
    {
      kind: "passkey-prf",
      id: slotIds.prf,
      prfOutput: toHex(prfOutput),
      credentialId: toHex(credentialId),
      slotKey: toHex(await slotKey(prfSecret, slotIds.prf)),
      nonce: toHex(prfNonce),
      wrapped: toHex(prfSlot.wrapped),
    },
    {
      kind: "device",
      id: slotIds.device,
      deviceKey: toHex(deviceKeyRaw),
      iv: toHex(deviceIv),
      wrapped: toHex(deviceSlot.wrapped),
    },
    {
      kind: "password",
      id: slotIds.password,
      password,
      salt: toHex(passwordSecret.salt),
      stretched: toHex(passwordSecret.stretched),
      slotKey: toHex(await slotKey(passwordSecret, slotIds.password)),
      nonce: toHex(passwordNonce),
      wrapped: toHex(passwordSlot.wrapped),
    },
  ],
  negative: [
    {
      name: "password-wrong",
      slot: "password",
      password: "Bundle owner's first passwort",
      error: "authentication-failed",
    },
    {
      name: "password-slot-truncated",
      slot: "password",
      wrapped: toHex(passwordSlot.wrapped.subarray(0, 89)),
      error: "malformed",
    },
    {
      name: "password-slot-version",
      slot: "password",
      wrapped: toHex(flip(passwordSlot.wrapped, 0)),
      error: "malformed",
    },
    {
      name: "prf-wrong-output",
      slot: "passkey-prf",
      prfOutput: toHex(seeded("other prf output", 32)),
      error: "authentication-failed",
    },
    {
      name: "prf-wrong-credential",
      slot: "passkey-prf",
      credentialId: toHex(seeded("other credential id", 20)),
      error: "authentication-failed",
    },
    {
      name: "device-wrong-key",
      slot: "device",
      deviceKey: toHex(seeded("other device key", 32)),
      error: "authentication-failed",
    },
    {
      name: "device-truncated",
      slot: "device",
      wrapped: toHex(deviceSlot.wrapped.subarray(0, 60)),
      error: "malformed",
    },
    {
      name: "device-bad-version",
      slot: "device",
      wrapped: toHex(flip(deviceSlot.wrapped, 0)),
      error: "malformed",
    },
    {
      name: "slot-wrong-id",
      slot: "passkey-prf",
      slotId: "0190f8a5-0001-7000-8000-000000000009",
      error: "authentication-failed",
    },
    {
      name: "slot-tampered",
      slot: "passkey-prf",
      wrapped: toHex(flip(prfSlot.wrapped, 30)),
      error: "authentication-failed",
    },
    {
      name: "bundle-tampered",
      slot: "passkey-prf",
      bundle: toHex(flip(bundle, 40)),
      error: "authentication-failed",
    },
    {
      name: "bundle-wrong-user",
      slot: "device",
      userId: "0190f8a5-0000-7000-8000-0000000000b0",
      error: "authentication-failed",
    },
    {
      name: "bundle-other-public-keys",
      slot: "device",
      publicKeys: publicHex(identity("someone else")),
      error: "authentication-failed",
    },
  ],
});

// Epochs, wraps and the chain (§12).

const projectId = "0190f8a5-1000-7000-8000-00000000c0de";
const epochKeys: EpochKey[] = [1, 2, 3].map((epoch) => {
  const privateKey = seeded(`epoch private key ${epoch}`, 32);
  return { epoch, privateKey, publicKey: publicKeyOf(privateKey) };
});
const [k1, k2, k3] = epochKeys as [EpochKey, EpochKey, EpochKey];
const recipient = seeded("wrap recipient", 32);
const objectId = "0190f8a5-2000-7000-8000-000000000001";
const ikm = (label: string) => seeded(`ephemeral ${label}`, 32);
const wrap = {
  epoch: 3,
  ephemeralIkm: toHex(ikm("wrap 3")),
  key: toHex(await wrapEpochKeyFor(projectId, k3, publicKeyOf(recipient), ikm("wrap 3"))),
  chain: [
    {
      epoch: 2,
      ephemeralIkm: toHex(ikm("chain 2")),
      key: toHex(await sealChainEntry(projectId, k2, k3.publicKey, ikm("chain 2"))),
    },
    {
      epoch: 1,
      ephemeralIkm: toHex(ikm("chain 1")),
      key: toHex(await sealChainEntry(projectId, k1, k2.publicKey, ikm("chain 1"))),
    },
  ],
};
const [chain2, chain1] = wrap.chain as [(typeof wrap.chain)[0], (typeof wrap.chain)[0]];
// A member who holds sk_3 seals a key that is not sk_2 as the epoch-2 chain entry.
const forgedChain2 = toHex(
  await sealChainEntry(
    projectId,
    { ...k2, privateKey: seeded("not epoch 2", 32) },
    k3.publicKey,
    ikm("forged"),
  ),
);

write("keys-epochs.json", {
  description:
    "YGG1 epoch keys, secrets, wraps and the chain (specs/ygg1 §12, §16). The recipient opens `wrap`; negative vectors override `wrap`, `recipientPrivateKey`, `projectId` or `epochPublicKeys`.",
  projectId,
  epochs: await Promise.all(
    epochKeys.map(async (k) => {
      const secret = await epochSecret(projectId, k);
      return {
        epoch: k.epoch,
        privateKey: toHex(k.privateKey),
        publicKey: toHex(k.publicKey),
        secret: toHex(secret),
        objectId,
        objectKey: toHex(deriveObjectKey(secret, objectId)),
      };
    }),
  ),
  recipientPrivateKey: toHex(recipient),
  recipientPublicKey: toHex(publicKeyOf(recipient)),
  wrap,
  negative: [
    {
      name: "tampered-chain-entry",
      wrap: {
        ...wrap,
        chain: [chain2, { ...chain1, key: toHex(flip(Buffer.from(chain1.key, "hex"), 40)) }],
      },
      error: "authentication-failed",
    },
    {
      name: "tampered-wrap",
      wrap: { ...wrap, key: toHex(flip(Buffer.from(wrap.key, "hex"), 79)) },
      error: "authentication-failed",
    },
    { name: "chain-out-of-order", wrap: { ...wrap, chain: [chain1, chain2] }, error: "malformed" },
    { name: "chain-gap", wrap: { ...wrap, chain: [chain1] }, error: "malformed" },
    {
      name: "wrap-wrong-epoch",
      wrap: { ...wrap, epoch: 2, chain: [chain1] },
      error: "authentication-failed",
    },
    {
      name: "wrong-recipient",
      recipientPrivateKey: toHex(seeded("someone else", 32)),
      error: "authentication-failed",
    },
    {
      name: "wrong-project",
      projectId: "0190f8a5-1000-7000-8000-0000000000ff",
      error: "authentication-failed",
    },
    {
      name: "chain-key-not-published",
      wrap: { ...wrap, chain: [{ ...chain2, key: forgedChain2 }] },
      error: "rejected",
    },
    {
      name: "epoch-key-not-published",
      epochPublicKeys: { "3": toHex(k2.publicKey) },
      error: "rejected",
    },
  ],
});

// The signed log (§13, §14).

const people = {
  alice: { id: "0190f8a5-3000-7000-8000-0000000a11ce", keys: identity("alice") },
  bob: { id: "0190f8a5-3000-7000-8000-000000000b0b", keys: identity("bob") },
  carol: { id: "0190f8a5-3000-7000-8000-00000000ca01", keys: identity("carol") },
  dave: { id: "0190f8a5-3000-7000-8000-00000000da7e", keys: identity("dave") },
};
const bobNew = identity("bob after reset");
const processorKeys = identity("processor");
const invitations = {
  bob: "0190f8a5-4000-7000-8000-000000000001",
  carol: "0190f8a5-4000-7000-8000-000000000002",
  dave: "0190f8a5-4000-7000-8000-000000000003",
};
const processorId = "0190f8a5-5000-7000-8000-000000000001";
const logProject = "0190f8a5-3000-7000-8000-000000000001";
type Person = keyof typeof people;

interface Entry extends SignedRecordBytes {
  readonly hash: Uint8Array;
}
const log: Entry[] = [];

/** Signs `body` as record `seq` on top of `previous` (defaults: the next record of `log`). */
async function record(
  signer: Person,
  body: RecordBody,
  options: {
    seq?: number;
    previous?: Uint8Array;
    key?: Uint8Array;
    projectId?: string;
    signerId?: string;
  } = {},
): Promise<Entry> {
  const last = log.at(-1);
  const fields = {
    projectId: options.projectId ?? logProject,
    seq: options.seq ?? log.length + 1,
    previous: options.previous ?? last?.hash ?? new Uint8Array(32),
    signer: options.signerId ?? people[signer].id,
    ...body,
  } as LogRecord;
  const signed = signRecord(options.key ?? people[signer].keys.ed25519.privateKey, fields);
  return { ...signed, hash: await recordHash(signed.record) };
}
async function append(signer: Person, body: RecordBody): Promise<void> {
  log.push(await record(signer, body));
}
const keysOf = (id: Identity) => ({ x25519: id.x25519.publicKey, ed25519: id.ed25519.publicKey });
const epochPk = (n: number) => publicKeyOf(seeded(`log epoch ${n}`, 32));

await append("alice", { type: "genesis", ...keysOf(people.alice.keys) });
await append("alice", { type: "epoch", epoch: 1, publicKey: epochPk(1) });
await append("alice", { type: "manifest", version: 1, sha256: sha256("manifest 1") });
await append("alice", {
  type: "invitation",
  invitationId: invitations.bob,
  email: "bob@example.org",
  role: "annotator",
});
await append("alice", {
  type: "member-key",
  userId: people.bob.id,
  invitationId: invitations.bob,
  ...keysOf(people.bob.keys),
});
await append("alice", { type: "role-change", userId: people.bob.id, role: "admin" });
await append("bob", {
  type: "invitation",
  invitationId: invitations.carol,
  email: "carol@example.org",
  role: "viewer",
});
await append("bob", {
  type: "member-key",
  userId: people.carol.id,
  invitationId: invitations.carol,
  ...keysOf(people.carol.keys),
});
await append("alice", {
  type: "processor",
  processorId,
  entryId: "totalseg",
  descriptorSha256: sha256("descriptor"),
  ...keysOf(processorKeys),
  access: "full-project",
});
await append("bob", { type: "manifest", version: 2, sha256: sha256("manifest 2") });
await append("alice", {
  type: "invitation",
  invitationId: invitations.dave,
  email: "dave@example.org",
  role: "annotator",
});
await append("alice", { type: "removal", subjectId: invitations.dave });
await append("bob", { type: "removal", subjectId: people.carol.id });
await append("bob", { type: "epoch", epoch: 2, publicKey: epochPk(2) });
await append("alice", {
  type: "member-key",
  userId: people.bob.id,
  invitationId: null,
  ...keysOf(bobNew),
});
// Bob signs with his new key from here on.
log.push(
  await record(
    "bob",
    { type: "role-change", userId: people.alice.id, role: "annotator" },
    { key: bobNew.ed25519.privateKey },
  ),
);
log.push(
  await record(
    "bob",
    { type: "removal", subjectId: processorId },
    { key: bobNew.ed25519.privateKey },
  ),
);
log.push(
  await record(
    "bob",
    { type: "epoch", epoch: 3, publicKey: epochPk(3) },
    { key: bobNew.ed25519.privateKey },
  ),
);
// YGG1 1.14: the processors move to the project's pipeline document, signed apart.
log.push(
  await record(
    "bob",
    { type: "pipeline", version: 1, sha256: sha256("pipeline 1") },
    { key: bobNew.ed25519.privateKey },
  ),
);

const state = await replayLog(logProject, log);
const prefix = (n: number) => log.slice(0, n);
const at = (seq: number): Entry => log[seq - 1] as Entry;
const hex = (e: SignedRecordBytes) => ({ record: toHex(e.record), signature: toHex(e.signature) });
const bytesOf = (e: Entry) => Buffer.from(e.record);

/** Record bytes with a different body, re-signed: the record is authentic but breaks a rule. */
const next = (n: number, signer: Person, body: RecordBody, key?: Uint8Array) =>
  record(signer, body, { seq: n + 1, previous: at(n).hash, ...(key ? { key } : {}) });

const negatives: {
  name: string;
  prefix: number;
  incremental?: boolean;
  extra: Entry[];
  root?: string;
  error: string;
}[] = [
  {
    name: "pipeline-version-skipped",
    prefix: 8,
    extra: [await next(8, "alice", { type: "pipeline", version: 2, sha256: sha256("x") })],
    error: "rejected",
  },
  {
    name: "pipeline-by-non-admin",
    prefix: 8,
    extra: [await next(8, "carol", { type: "pipeline", version: 1, sha256: sha256("x") })],
    error: "rejected",
  },
  {
    name: "non-admin-signer",
    prefix: 8,
    extra: [await next(8, "carol", { type: "manifest", version: 2, sha256: sha256("x") })],
    error: "rejected",
  },
  {
    name: "unknown-signer",
    prefix: 3,
    extra: [await next(3, "dave", { type: "manifest", version: 2, sha256: sha256("x") })],
    error: "rejected",
  },
  {
    name: "wrong-signature",
    prefix: 3,
    extra: [{ ...at(4), signature: flip(at(4).signature, 10) }],
    error: "authentication-failed",
  },
  {
    name: "signed-with-another-admins-key",
    prefix: 6,
    extra: [
      await next(
        6,
        "bob",
        { type: "manifest", version: 2, sha256: sha256("x") },
        people.alice.keys.ed25519.privateKey,
      ),
    ],
    error: "authentication-failed",
  },
  {
    name: "signed-with-replaced-key",
    prefix: 15,
    extra: [await next(15, "bob", { type: "manifest", version: 3, sha256: sha256("x") })],
    error: "authentication-failed",
  },
  {
    name: "tampered-record",
    prefix: 3,
    extra: [{ ...at(4), record: flip(at(4).record, bytesOf(at(4)).indexOf("bob@") + 1) }],
    error: "authentication-failed",
  },
  {
    name: "trailing-bytes",
    prefix: 3,
    extra: [{ ...at(4), record: new Uint8Array([...at(4).record, 0]) }],
    error: "malformed",
  },
  {
    name: "bad-magic",
    prefix: 3,
    extra: [{ ...at(4), record: flip(at(4).record, 0) }],
    error: "malformed",
  },
  {
    name: "bad-version",
    prefix: 3,
    extra: [{ ...at(4), record: flip(at(4).record, 8) }],
    error: "malformed",
  },
  {
    name: "unknown-type",
    prefix: 3,
    extra: [{ ...at(4), record: flip(at(4).record, 10) }],
    error: "malformed",
  },
  {
    name: "forked-log",
    prefix: 13,
    incremental: true,
    extra: [await next(12, "bob", { type: "epoch", epoch: 2, publicKey: epochPk(9) })],
    error: "rejected",
  },
  { name: "replayed-record", prefix: 14, incremental: true, extra: [at(14)], error: "rejected" },
  {
    name: "replayed-epoch",
    prefix: 14,
    extra: [await next(14, "bob", { type: "epoch", epoch: 2, publicKey: epochPk(2) })],
    error: "rejected",
  },
  {
    name: "skipped-epoch",
    prefix: 13,
    extra: [await next(13, "bob", { type: "epoch", epoch: 3, publicKey: epochPk(3) })],
    error: "rejected",
  },
  {
    name: "skipped-manifest-version",
    prefix: 3,
    extra: [await next(3, "alice", { type: "manifest", version: 3, sha256: sha256("x") })],
    error: "rejected",
  },
  {
    name: "gap",
    prefix: 3,
    extra: [
      await record(
        "alice",
        { type: "manifest", version: 2, sha256: sha256("x") },
        { seq: 5, previous: at(3).hash },
      ),
    ],
    error: "rejected",
  },
  {
    name: "wrong-previous",
    prefix: 3,
    extra: [
      await record(
        "alice",
        { type: "manifest", version: 2, sha256: sha256("x") },
        { seq: 4, previous: at(2).hash },
      ),
    ],
    error: "rejected",
  },
  {
    name: "wrong-project",
    prefix: 3,
    extra: [
      await record(
        "alice",
        { type: "manifest", version: 2, sha256: sha256("x") },
        { seq: 4, previous: at(3).hash, projectId },
      ),
    ],
    error: "rejected",
  },
  {
    name: "genesis-not-first",
    prefix: 0,
    extra: [
      await record(
        "alice",
        { type: "epoch", epoch: 1, publicKey: epochPk(1) },
        { seq: 1, previous: new Uint8Array(32) },
      ),
    ],
    error: "rejected",
  },
  {
    name: "second-genesis",
    prefix: 3,
    extra: [await next(3, "alice", { type: "genesis", ...keysOf(people.alice.keys) })],
    error: "rejected",
  },
  {
    name: "root-changed",
    prefix: 18,
    root: toHex(sha256("another genesis")),
    extra: [],
    error: "rejected",
  },
  {
    name: "key-change-of-non-member",
    prefix: 3,
    extra: [
      await next(3, "alice", {
        type: "member-key",
        userId: people.dave.id,
        invitationId: null,
        ...keysOf(people.dave.keys),
      }),
    ],
    error: "rejected",
  },
  {
    name: "accepted-invitation-reused",
    prefix: 5,
    extra: [
      await next(5, "alice", {
        type: "member-key",
        userId: people.dave.id,
        invitationId: invitations.bob,
        ...keysOf(people.dave.keys),
      }),
    ],
    error: "rejected",
  },
  {
    name: "revoked-invitation-used",
    prefix: 12,
    extra: [
      await next(12, "alice", {
        type: "member-key",
        userId: people.dave.id,
        invitationId: invitations.dave,
        ...keysOf(people.dave.keys),
      }),
    ],
    error: "rejected",
  },
  {
    name: "invitation-id-reused",
    prefix: 5,
    extra: [
      await next(5, "alice", {
        type: "invitation",
        invitationId: invitations.bob,
        email: "eve@example.org",
        role: "admin",
      }),
    ],
    error: "rejected",
  },
  {
    name: "last-admin-demoted",
    prefix: 3,
    extra: [
      await next(3, "alice", { type: "role-change", userId: people.alice.id, role: "viewer" }),
    ],
    error: "rejected",
  },
  {
    name: "last-admin-removed",
    prefix: 3,
    extra: [await next(3, "alice", { type: "removal", subjectId: people.alice.id })],
    error: "rejected",
  },
  {
    name: "same-role",
    prefix: 5,
    extra: [
      await next(5, "alice", { type: "role-change", userId: people.bob.id, role: "annotator" }),
    ],
    error: "rejected",
  },
  {
    name: "nothing-to-remove",
    prefix: 3,
    extra: [await next(3, "alice", { type: "removal", subjectId: people.dave.id })],
    error: "rejected",
  },
  // One ID namespace (§14.1, YGG1 1.3; review finding R1-M2): an ID the log used for one kind
  // never names another.
  ...(await Promise.all(
    (
      [
        ["invitation-id-of-member", 5, people.bob.id],
        ["invitation-id-of-former-member", 13, people.carol.id],
        ["invitation-id-of-processor", 9, processorId],
      ] as const
    ).map(async ([name, n, invitationId]) => ({
      name,
      prefix: n,
      extra: [
        await next(n, "alice", {
          type: "invitation",
          invitationId,
          email: "eve@example.org",
          role: "admin",
        }),
      ],
      error: "rejected",
    })),
  )),
  ...(await Promise.all(
    (
      [
        ["member-id-of-the-invitation", invitations.dave],
        ["member-id-of-another-invitation", invitations.carol],
        ["member-id-of-processor", processorId],
      ] as const
    ).map(async ([name, userId]) => ({
      name,
      prefix: 11,
      extra: [
        await next(11, "alice", {
          type: "member-key",
          userId,
          invitationId: invitations.dave,
          ...keysOf(people.dave.keys),
        }),
      ],
      error: "rejected",
    })),
  )),
  ...(await Promise.all(
    (
      [
        ["processor-id-of-member", 9, people.bob.id],
        ["processor-id-of-former-member", 13, people.carol.id],
        ["processor-id-of-invitation", 9, invitations.carol],
      ] as const
    ).map(async ([name, n, id]) => ({
      name,
      prefix: n,
      extra: [
        await next(n, "alice", {
          type: "processor",
          processorId: id,
          entryId: "other",
          descriptorSha256: sha256("d"),
          ...keysOf(processorKeys),
          access: "per-job",
        }),
      ],
      error: "rejected",
    })),
  )),
  {
    name: "processor-id-reused",
    prefix: 9,
    extra: [
      await next(9, "alice", {
        type: "processor",
        processorId,
        entryId: "other",
        descriptorSha256: sha256("d"),
        ...keysOf(processorKeys),
        access: "per-job",
      }),
    ],
    error: "rejected",
  },
];

// Every negative extra must be checked by the TS replayer before it is written.
for (const n of negatives) {
  const run = async () => {
    const base = n.incremental ? await replayLog(logProject, prefix(n.prefix)) : undefined;
    return replayLog(logProject, n.incremental ? n.extra : [...prefix(n.prefix), ...n.extra], {
      ...(base ? { state: base } : {}),
      ...(n.root ? { root: Buffer.from(n.root, "hex") } : {}),
    });
  };
  const code = await run().then(
    () => "no error",
    (e: { code?: string }) => e.code,
  );
  if (code !== n.error) throw new Error(`${n.name}: ${code}`);
}

function summary(s: LogState) {
  return json({
    root: s.root,
    head: s.head,
    members: s.members,
    formerMembers: s.formerMembers,
    retiredKeys: s.retiredKeys,
    formerAdmins: s.formerAdmins,
    invitations: s.invitations,
    processors: s.processors,
    epochs: s.epochs,
    epoch: s.epoch,
    manifest: s.manifest,
    pipeline: s.pipeline ?? null,
    escrow: s.escrow,
    escrowSigner: s.escrowSigner,
  });
}

write("keys-log.json", {
  description:
    "YGG1 signed project log (specs/ygg1 §13, §14, §16). `entries` replay to `state`. A negative vector replays the first `prefix` entries then `extra` (in one batch, or as a second batch when `incremental`), optionally against a pinned `root`, and expects `error`.",
  projectId: logProject,
  people: Object.fromEntries(
    Object.entries(people).map(([name, p]) => [name, { userId: p.id, ...publicHex(p.keys) }]),
  ),
  bobAfterReset: publicHex(bobNew),
  processor: { processorId, ...publicHex(processorKeys) },
  entries: log.map((e) => ({
    ...hex(e),
    hash: toHex(e.hash),
    fields: json(decodeRecord(e.record)),
  })),
  state: summary(state),
  negative: negatives.map((n) => ({
    name: n.name,
    prefix: n.prefix,
    ...(n.incremental ? { incremental: true } : {}),
    ...(n.root ? { root: n.root } : {}),
    extra: n.extra.map(hex),
    error: n.error,
  })),
});

// An open project's log (§13.3 `escrow`, YGG1 1.10).

const escrowProject = "0190f8a5-3000-7000-8000-000000000002";
const escrowKey = publicKeyOf(seeded("escrow key", 32));
const escrowLog: Entry[] = [];
// The server's Ed25519 key of YGG1 1.11, which signs `escrow-admission` records.
const escrowSigner = identity("escrow signer").ed25519;
async function escrowRecord(
  signer: Person | "server",
  body: RecordBody,
  after = escrowLog.length,
  key?: Uint8Array,
) {
  return record(signer === "server" ? "alice" : signer, body, {
    projectId: escrowProject,
    seq: after + 1,
    previous: escrowLog[after - 1]?.hash ?? new Uint8Array(32),
    ...(signer === "server"
      ? { signerId: escrowProject, key: key ?? escrowSigner.privateKey }
      : key
        ? { key }
        : {}),
  });
}
type Invitee = "bob" | "carol" | "dave";
const escrowAdmission = (who: Invitee): RecordBody => ({
  type: "escrow-admission",
  userId: people[who].id,
  invitationId: invitations[who],
  ...keysOf(people[who].keys),
});
const invitationOf = (who: Invitee, role: string): RecordBody => ({
  type: "invitation",
  invitationId: invitations[who],
  email: `${who}@example.org`,
  role,
});
for (const [signer, body] of [
  ["alice", { type: "genesis", ...keysOf(people.alice.keys) }],
  ["alice", { type: "escrow", x25519: escrowKey }],
  ["alice", { type: "epoch", epoch: 1, publicKey: epochPk(1) }],
  ["alice", invitationOf("bob", "viewer")],
  ["alice", { type: "epoch", epoch: 2, publicKey: epochPk(2) }],
  // YGG1 1.11: an admin names the server's signing key, then the server admits bob.
  ["alice", { type: "escrow-signer", ed25519: escrowSigner.publicKey }],
  ["server", escrowAdmission("bob")],
  ["alice", invitationOf("carol", "annotator")],
  ["alice", invitationOf("dave", "admin")],
] as [Person | "server", RecordBody][]) {
  escrowLog.push(await escrowRecord(signer, body));
}
const escrowState = await replayLog(escrowProject, escrowLog);
const escrowNegatives: { name: string; prefix: number; extra: Entry[]; error: string }[] = [
  {
    name: "escrow-after-first-epoch",
    prefix: 3,
    extra: [await escrowRecord("alice", { type: "escrow", x25519: escrowKey }, 3)],
  },
  {
    name: "second-escrow",
    prefix: 2,
    extra: [await escrowRecord("alice", { type: "escrow", x25519: epochPk(9) }, 2)],
  },
  {
    name: "escrow-by-non-admin",
    prefix: 1,
    extra: [await escrowRecord("bob", { type: "escrow", x25519: escrowKey }, 1)],
  },
  {
    name: "escrow-signer-in-end-to-end-log",
    prefix: 1,
    extra: [
      await escrowRecord("alice", { type: "escrow-signer", ed25519: escrowSigner.publicKey }, 1),
    ],
  },
  {
    name: "second-escrow-signer",
    prefix: 6,
    extra: [
      await escrowRecord(
        "alice",
        { type: "escrow-signer", ed25519: people.bob.keys.ed25519.publicKey },
        6,
      ),
    ],
  },
  {
    name: "escrow-signer-by-non-admin",
    prefix: 5,
    extra: [
      await escrowRecord("bob", { type: "escrow-signer", ed25519: escrowSigner.publicKey }, 5),
    ],
  },
  {
    name: "escrow-admission-without-signer",
    prefix: 5,
    extra: [await escrowRecord("server", escrowAdmission("bob"), 5)],
  },
  {
    name: "escrow-admission-signed-by-an-admin",
    prefix: 8,
    extra: [await escrowRecord("alice", escrowAdmission("carol"), 8)],
  },
  {
    name: "escrow-admission-bad-signature",
    prefix: 8,
    extra: [
      await escrowRecord(
        "server",
        escrowAdmission("carol"),
        8,
        people.alice.keys.ed25519.privateKey,
      ),
    ],
    error: "authentication-failed",
  },
  {
    name: "escrow-admission-of-a-member",
    prefix: 8,
    extra: [await escrowRecord("server", escrowAdmission("bob"), 8)],
  },
  {
    name: "escrow-admission-of-an-admin",
    prefix: 9,
    extra: [await escrowRecord("server", escrowAdmission("dave"), 9)],
  },
  {
    name: "escrow-admission-without-invitation",
    prefix: 6,
    extra: [await escrowRecord("server", escrowAdmission("carol"), 6)],
  },
].map((n) => ({ error: "rejected", ...n }));
for (const n of escrowNegatives) {
  const code = await replayLog(escrowProject, [...escrowLog.slice(0, n.prefix), ...n.extra]).then(
    () => "no error",
    (e: { code?: string }) => e.code,
  );
  if (code !== n.error) throw new Error(`${n.name}: ${code}`);
}
// YGG1 1.14: a job the server starts itself in an open project, signed with the escrow signer;
// the same statement over an end-to-end encrypted log has no escrow signer to verify it.
const serverJob = (root: Uint8Array, project: string): JobStatement => ({
  root,
  jobId: "0190f8a5-7000-7000-8000-000000000001",
  signer: project,
  processorId: "0190f8a5-6000-7000-8000-000000000001",
  targets: [{ kind: "series", id: "0190f8a5-5000-7000-8000-000000000001" }],
  parameters: null,
  grants: { count: 1, sha256: sha256("grant") },
});
const serverSigned = signJobStatement(
  escrowSigner.privateKey,
  serverJob(escrowState.root, escrowProject),
);
const {
  root: _root,
  signer: _signer,
  ...serverExpected
} = serverJob(escrowState.root, escrowProject);
verifyJobStatement(escrowState, serverSigned, serverExpected);
const serverForged = signJobStatement(
  people.alice.keys.ed25519.privateKey,
  serverJob(escrowState.root, escrowProject),
);
const serverInEndToEnd = signJobStatement(
  escrowSigner.privateKey,
  serverJob(state.root, logProject),
);
const jobJson = (signed: { statement: Uint8Array; signature: Uint8Array }) => ({
  statement: toHex(signed.statement),
  signature: toHex(signed.signature),
});

write("keys-log-escrow.json", {
  description:
    "YGG1 log of an open project (specs/ygg1 §13.3 `escrow`, §14.1, §16; version 1.10; since 1.11 `escrow-signer` and a server-signed `escrow-admission`; since 1.14 `serverJob`, a job statement the server signs with the escrow signer, §6.3). `entries` replay to `state`. A negative vector replays the first `prefix` entries then `extra` and expects `error`; a `serverJob` negative verifies against this log (or `log`'s) and expects `error`.",
  projectId: escrowProject,
  escrowKey: toHex(escrowKey),
  escrowSigner: toHex(escrowSigner.publicKey),
  entries: escrowLog.map((e) => ({
    ...hex(e),
    hash: toHex(e.hash),
    fields: json(decodeRecord(e.record)),
  })),
  state: summary(escrowState),
  serverJob: {
    expected: json(serverExpected),
    signed: jobJson(serverSigned),
    negative: [
      { name: "not-the-escrow-signer", ...jobJson(serverForged), error: "authentication-failed" },
      {
        name: "end-to-end-log",
        log: "keys-log.json",
        ...jobJson(serverInEndToEnd),
        error: "rejected",
      },
    ],
  },
  negative: escrowNegatives.map((n) => ({
    name: n.name,
    prefix: n.prefix,
    extra: n.extra.map(hex),
    error: n.error,
  })),
});

// The server as an admin of an open project (§13.4, YGG1 1.16): made one by an admin (`joined`), or
// the founder of the log (`founded`). Its member ID is the project's, its keys those the `escrow`
// and `escrow-signer` records name.

const serverKeys = { x25519: escrowKey, ed25519: escrowSigner.publicKey };
const serverInvitation = "0190f8a5-4000-7000-8000-0000000000ff";
/** The next record after the first `after` of `chain`, by a person or by the server. */
const serverRecord = (
  chain: readonly Entry[],
  signer: Person | "server",
  body: RecordBody,
  after = chain.length,
) =>
  record(signer === "server" ? "alice" : signer, body, {
    projectId: escrowProject,
    seq: after + 1,
    previous: chain[after - 1]?.hash ?? new Uint8Array(32),
    ...(signer === "server" ? { signerId: escrowProject, key: escrowSigner.privateKey } : {}),
  });
const memberKey = (who: Person, keys: Identity, invited: boolean): RecordBody => ({
  type: "member-key",
  userId: people[who].id,
  invitationId: invited ? invitations[who as Invitee] : null,
  ...keysOf(keys),
});
const serverBinding: RecordBody = {
  type: "member-key",
  userId: escrowProject,
  invitationId: serverInvitation,
  ...serverKeys,
};
const inviteServer: RecordBody = {
  type: "invitation",
  invitationId: serverInvitation,
  email: "server",
  role: "admin",
};
type Signed = readonly [Person | "server", RecordBody];
const serverLogs = {
  joined: [
    ["alice", { type: "genesis", ...keysOf(people.alice.keys) }],
    ["alice", { type: "escrow", x25519: escrowKey }],
    ["alice", { type: "epoch", epoch: 1, publicKey: epochPk(1) }],
    ["alice", { type: "escrow-signer", ed25519: escrowSigner.publicKey }],
    ["alice", inviteServer],
    ["alice", serverBinding],
    // From here on the server signs: an admin admitted, a member's new keys, a rotation, a
    // promotion, and the only human admins gone.
    ["alice", invitationOf("bob", "admin")],
    ["server", memberKey("bob", people.bob.keys, true)],
    ["server", invitationOf("carol", "annotator")],
    ["server", memberKey("carol", people.carol.keys, true)],
    ["server", memberKey("bob", bobNew, false)],
    ["server", { type: "epoch", epoch: 2, publicKey: epochPk(2) }],
    ["server", { type: "removal", subjectId: people.alice.id }],
    ["server", { type: "removal", subjectId: people.bob.id }],
    ["server", { type: "role-change", userId: people.carol.id, role: "admin" }],
  ],
  founded: [
    ["server", { type: "genesis", ...serverKeys }],
    ["server", { type: "escrow", x25519: escrowKey }],
    ["server", { type: "escrow-signer", ed25519: escrowSigner.publicKey }],
    ["server", { type: "epoch", epoch: 1, publicKey: epochPk(1) }],
    ["server", invitationOf("bob", "admin")],
    ["server", memberKey("bob", people.bob.keys, true)],
    ["bob", invitationOf("carol", "annotator")],
    ["server", memberKey("carol", people.carol.keys, true)],
  ],
} satisfies Record<string, readonly Signed[]>;
/** `base` continued with these records. */
async function chainOf(records: readonly Signed[], base: readonly Entry[] = []): Promise<Entry[]> {
  const chain = [...base];
  for (const [signer, body] of records) chain.push(await serverRecord(chain, signer, body));
  return chain;
}
const serverChains = {
  joined: await chainOf(serverLogs.joined),
  founded: await chainOf(serverLogs.founded),
};
/** An end-to-end encrypted log's first records, as its only admin signs them. */
const endToEnd: readonly Signed[] = [
  ["alice", { type: "genesis", ...keysOf(people.alice.keys) }],
  ["alice", { type: "epoch", epoch: 1, publicKey: epochPk(1) }],
  ["alice", inviteServer],
];
const serverFounds: Signed = ["server", { type: "genesis", ...serverKeys }];
const unjoined = serverChains.joined.slice(0, 5);
const serverNegatives = [
  // Even an admin's own record cannot make the server a member of an end-to-end encrypted log.
  { name: "server-in-end-to-end-log", log: await chainOf([...endToEnd, ["alice", serverBinding]]) },
  {
    name: "server-signs-in-end-to-end-log",
    log: await chainOf([...endToEnd, ["server", memberKey("alice", bobNew, false)]]),
  },
  { name: "founded-by-the-server-without-escrow", log: await chainOf([serverFounds]) },
  {
    name: "founded-by-the-server-and-keyed-without-escrow",
    log: await chainOf([
      serverFounds,
      ["server", { type: "epoch", epoch: 1, publicKey: epochPk(1) }],
    ]),
  },
  {
    name: "server-without-escrow-signer",
    log: await chainOf(
      [
        ["alice", inviteServer],
        ["alice", serverBinding],
      ],
      unjoined.slice(0, 3),
    ),
  },
  {
    name: "server-with-other-keys",
    log: await chainOf(
      [["alice", { ...serverBinding, ...keysOf(people.dave.keys) } as RecordBody]],
      unjoined,
    ),
  },
  {
    name: "server-signs-before-it-is-an-admin",
    log: await chainOf([["server", invitationOf("bob", "admin")]], unjoined),
  },
];
for (const n of serverNegatives) {
  const code = await replayLog(escrowProject, n.log).then(
    () => "no error",
    (e: { code?: string }) => e.code,
  );
  if (code !== "rejected") throw new Error(`${n.name}: ${code}`);
}
write("keys-log-server.json", {
  description:
    "YGG1 logs of open projects in which the server is an admin (specs/ygg1 §13.4, §14.1, §16; version 1.16): `joined`, made one by an admin's records, and `founded`, by the server. Each log's `entries` replay to its `state`; each negative's `log` is refused with `error`.",
  projectId: escrowProject,
  escrowKey: toHex(escrowKey),
  escrowSigner: toHex(escrowSigner.publicKey),
  logs: Object.fromEntries(
    await Promise.all(
      Object.entries(serverChains).map(async ([name, chain]) => [
        name,
        {
          entries: chain.map((e) => ({
            ...hex(e),
            hash: toHex(e.hash),
            fields: json(decodeRecord(e.record)),
          })),
          state: summary(await replayLog(escrowProject, chain)),
        },
      ]),
    ),
  ),
  negative: serverNegatives.map((n) => ({ name: n.name, log: n.log.map(hex), error: "rejected" })),
});

// Safety codes (§15).

const pairs: [string, Identity, Identity][] = [
  ["alice-bob", people.alice.keys, people.bob.keys],
  ["bob-alice", people.bob.keys, people.alice.keys],
  ["alice-bob-after-reset", people.alice.keys, bobNew],
  ["carol-dave", people.carol.keys, people.dave.keys],
];
write("keys-safety-codes.json", {
  description:
    "YGG1 safety codes (specs/ygg1 §15, §16): `vectors` of two identities, and `project` codes of two identities under a project's log `root` (§15.1, YGG1 1.2). A code is the same in both argument orders.",
  vectors: await Promise.all(
    pairs.map(async ([name, a, b]) => ({
      name,
      a: publicHex(a),
      b: publicHex(b),
      code: await safetyCode(keysOf(a), keysOf(b)),
    })),
  ),
  // Project safety codes (§15.1, YGG1 1.2): the same identities under the root of keys-log.json
  // and under the root of a forged history of the project, which gives another code.
  project: await Promise.all(
    (
      [
        ["alice-bob", state.root, people.alice.keys, people.bob.keys],
        ["bob-alice", state.root, people.bob.keys, people.alice.keys],
        [
          "alice-bob-forged-root",
          seeded("forged project root", 32),
          people.alice.keys,
          people.bob.keys,
        ],
        ["alice-bob-after-reset", state.root, people.alice.keys, bobNew],
      ] as const
    ).map(async ([name, root, a, b]) => ({
      name,
      root: toHex(root),
      a: publicHex(a),
      b: publicHex(b),
      code: await projectSafetyCode(root, keysOf(a), keysOf(b)),
    })),
  ),
});

// Bundle updates (§11.5).

const storedSlot = (
  slot: { kind: SlotSecret["kind"]; id: string; wrapped: Uint8Array },
  credential: Uint8Array | null = null,
) => ({ kind: slot.kind, id: slot.id, wrapped: slot.wrapped, credentialId: credential });
// A second device approved by the first (§11.6) adds its own device slot.
const newDeviceSlot = await wrapSlot(
  bundleKey,
  "0190f8a5-0001-7000-8000-000000000004",
  { kind: "device", key: await importDeviceKey(seeded("new device key", 32)) },
  seeded("new device slot iv", 12),
);
const storedKeys = (slots: StoredKeys["slots"], bundleBytes = bundle): StoredKeys => ({
  userId,
  x25519: owner.x25519.publicKey,
  ed25519: owner.ed25519.publicKey,
  bundle: bundleBytes,
  slots,
});
// Listed out of slot ID order: the encoding sorts them.
const previousKeys = storedKeys([storedSlot(deviceSlot), storedSlot(prfSlot, credentialId)]);
const nextKeys = storedKeys([
  storedSlot(newDeviceSlot),
  storedSlot(passwordSlot),
  storedSlot(deviceSlot),
  storedSlot(prfSlot, credentialId),
]);
const keysJson = (keys: StoredKeys) => ({
  x25519: toHex(keys.x25519),
  ed25519: toHex(keys.ed25519),
  bundle: toHex(keys.bundle),
  slots: keys.slots.map((slot) => ({
    kind: slot.kind,
    id: slot.id,
    wrapped: toHex(slot.wrapped),
    credentialId: slot.credentialId ? toHex(slot.credentialId) : null,
  })),
});
const updateSignature = await signBundleUpdate(owner.ed25519.privateKey, previousKeys, nextKeys);
const stranger = identity("bundle stranger");
const firstSlot = nextKeys.slots[0];
if (!firstSlot) throw new Error("no slot");
write("keys-bundle-updates.json", {
  description:
    "YGG1 bundle updates (specs/ygg1 §11.5, §16). Negative vectors verify the update with the listed overrides; invalid keys fail to encode.",
  userId,
  signerSecret: toHex(seeded("identity bundle owner", 64)),
  signerPublicKeys: publicHex(owner),
  previous: {
    ...keysJson(previousKeys),
    encoding: toHex(encodeKeys(previousKeys)),
    digest: toHex(await keysDigest(previousKeys)),
  },
  next: {
    ...keysJson(nextKeys),
    encoding: toHex(encodeKeys(nextKeys)),
    digest: toHex(await keysDigest(nextKeys)),
  },
  message: toHex(
    bundleUpdateMessage(userId, await keysDigest(previousKeys), await keysDigest(nextKeys)),
  ),
  signature: toHex(updateSignature),
  negative: [
    {
      name: "wrong-signer",
      signerPublicKey: toHex(stranger.ed25519.publicKey),
      error: "authentication-failed",
    },
    {
      name: "wrong-previous",
      previous: keysJson(storedKeys(previousKeys.slots.slice(0, 1))),
      error: "authentication-failed",
    },
    {
      name: "tampered-slot",
      next: keysJson(
        storedKeys([
          { ...firstSlot, wrapped: flip(firstSlot.wrapped, 30) },
          ...nextKeys.slots.slice(1),
        ]),
      ),
      error: "authentication-failed",
    },
    {
      name: "tampered-bundle",
      next: keysJson(storedKeys(nextKeys.slots, flip(bundle, 40))),
      error: "authentication-failed",
    },
    {
      name: "reversed",
      previous: keysJson(nextKeys),
      next: keysJson(previousKeys),
      error: "authentication-failed",
    },
    {
      name: "other-user",
      userId: "0190f8a5-0000-7000-8000-00000000b0b0",
      error: "authentication-failed",
    },
    {
      name: "bad-signature",
      signature: toHex(flip(updateSignature, 10)),
      error: "authentication-failed",
    },
  ],
  invalid: [
    { name: "no-slots", keys: keysJson(storedKeys([])) },
    {
      name: "duplicate-slot-ids",
      keys: keysJson(storedKeys([storedSlot(deviceSlot), storedSlot(deviceSlot)])),
    },
    {
      name: "credential-on-device-slot",
      keys: keysJson(storedKeys([storedSlot(deviceSlot, credentialId)])),
    },
    {
      // Recovery-code slots were withdrawn in 1.4.
      name: "withdrawn-recovery-kind",
      keys: {
        ...keysJson(storedKeys([storedSlot(deviceSlot)])),
        slots: [{ ...keysJson(storedKeys([storedSlot(deviceSlot)])).slots[0], kind: "recovery" }],
      },
    },
    { name: "passkey-without-credential", keys: keysJson(storedKeys([storedSlot(prfSlot)])) },
    { name: "empty-bundle", keys: keysJson(storedKeys(nextKeys.slots, new Uint8Array())) },
  ],
});

// Device approval (§11.6, 1.4): the new device's ephemeral key, the trusted device's nonce, the
// commitment, the verification code and the bundle key sealed to the new device.

const approvalRequestId = "0190f8a5-3000-7000-8000-000000000001";
// Keys already published in keys-epochs.json (its recipient and epoch 1), so that no new
// private-key strings reach the vectors (secret scanners flag each new one).
const approvalPrivateKey = seeded("wrap recipient", 32);
const approvalPublicKey = publicKeyOf(approvalPrivateKey);
const approvalNonce = seeded("approval nonce", 32);
const approvalIkm = seeded("ephemeral approval", 32);
const approvalSealed = await sealApproval(
  approvalPublicKey,
  bundleKey,
  approvalRequestId,
  approvalIkm,
);
const otherApprovalKey = publicKeyOf(seeded("epoch private key 1", 32));
write("keys-device-approval.json", {
  description:
    "YGG1 device approval (specs/ygg1 §11.6, §16): commitment, verification code and the sealed bundle key. Negative vectors open `sealed` with the listed overrides; `codes` give the code another key or nonce yields.",
  userId,
  requestId: approvalRequestId,
  bundleKey: toHex(bundleKey),
  privateKey: toHex(approvalPrivateKey),
  publicKey: toHex(approvalPublicKey),
  commitment: toHex(await approvalCommitment(userId, approvalRequestId, approvalPublicKey)),
  nonce: toHex(approvalNonce),
  code: await approvalCode(userId, approvalRequestId, approvalPublicKey, approvalNonce),
  ephemeralIkm: toHex(approvalIkm),
  sealed: toHex(approvalSealed),
  codes: [
    {
      name: "other-public-key",
      publicKey: toHex(otherApprovalKey),
      code: await approvalCode(userId, approvalRequestId, otherApprovalKey, approvalNonce),
    },
    {
      name: "other-nonce",
      nonce: toHex(seeded("other approval nonce", 32)),
      code: await approvalCode(
        userId,
        approvalRequestId,
        approvalPublicKey,
        seeded("other approval nonce", 32),
      ),
    },
  ],
  negative: [
    {
      name: "other-request",
      requestId: "0190f8a5-3000-7000-8000-000000000002",
      error: "authentication-failed",
    },
    {
      name: "other-recipient",
      privateKey: toHex(seeded("epoch private key 1", 32)),
      error: "authentication-failed",
    },
    { name: "tampered", sealed: toHex(flip(approvalSealed, 50)), error: "authentication-failed" },
    { name: "truncated", sealed: toHex(approvalSealed.subarray(0, 79)), error: "malformed" },
  ],
});
