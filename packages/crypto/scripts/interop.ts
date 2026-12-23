// Live TypeScript ⇄ Python cross-check, driven by sdk/python-processor/tests/test_crypto_interop.py.
// Reads objects Python encrypted on stdin, prints their plaintexts plus fresh objects encrypted here
// for Python to decrypt.

import { readFileSync } from "node:fs";
import {
  BOUND_PURPOSES,
  type BoundContext,
  decryptAsset,
  EXPORT_PURPOSES,
  encryptAsset,
  generateIdentity,
  type KeyMode,
  type LogState,
  type OutputType,
  openBoundObject,
  openKey,
  openSmallObject,
  publicKeyOf,
  randomObjectKey,
  ready,
  sealBoundObject,
  sealKey,
  sealSmallObject,
  signExportStatement,
  signJobStatement,
  signOutput,
  uuidv7,
  verifyExportStatement,
  verifyJobStatement,
  verifyOutput,
} from "../src/index.ts";
import { fromHex, toHex } from "./vector-util.ts";

interface Input {
  assets: { key: string; assetId: string; container: string }[];
  small: { key: string; type: string; objectId: string; revision: number; sealed: string }[];
  sealedKeys: {
    recipientPrivateKey: string;
    purpose: string;
    subjectId: string;
    epoch: number;
    root?: string | null;
    exportId?: string | null;
    sealed: string;
  }[];
  bound: {
    key: string;
    context: BoundContext;
    objectId: string;
    revision: number;
    sealed: string;
  }[];
  statements: StatementJson[];
  outputs: {
    processorId: string;
    publicKey: string;
    root: string;
    type: OutputType;
    objectId: string;
    revision: number;
    epoch: number;
    sealedKey: string;
    content: string;
    statementHash: string | null;
    signature: string;
  }[];
}

interface OutputJson {
  processorId: string;
  type: OutputType;
  objectId: string;
  revision: number;
  epoch: number;
  sealedKey: string;
  content: string;
  statementHash: string | null;
}
interface StatementJson {
  kind: "export" | "job";
  root: string;
  signer: string;
  publicKey: string;
  statement: string;
  signature: string;
  fields: Record<string, unknown>;
}
const outputOf = (o: OutputJson) => ({
  statementHash: o.statementHash === null ? null : fromHex(o.statementHash),
  processorId: o.processorId,
  type: o.type,
  objectId: o.objectId,
  revision: o.revision,
  epoch: o.epoch,
  sealedKey: fromHex(o.sealedKey),
  content: fromHex(o.content),
});
/** The part of a replayed log `verifyOutput` reads: its root and one processor's key. */
function stateFor(
  root: Uint8Array,
  processorId: string,
  ed25519: Uint8Array,
  signer?: { id: string; member: { role: string; x25519: Uint8Array; ed25519: Uint8Array } },
): LogState {
  const processor = {
    entryId: "interop",
    descriptorSha256: new Uint8Array(32),
    x25519: new Uint8Array(32),
    ed25519,
    access: "per-job" as const,
    active: true,
  };
  return {
    projectId: uuidv7(),
    root,
    head: { seq: 1, hash: root },
    members: new Map(signer ? [[signer.id, signer.member]] : []),
    formerMembers: new Map(),
    retiredKeys: new Map(),
    formerAdmins: new Map(),
    invitations: new Map(),
    processors: new Map([[processorId, processor]]),
    epochs: new Map(),
    epoch: 0,
    manifest: null,
    escrow: null,
    escrowSigner: null,
  };
}

await ready();
const input = JSON.parse(readFileSync(0, "utf8")) as Input;
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));

/** The statement's expected fields as the verifier takes them (hex bytes decoded). */
function parametersOf(raw: unknown) {
  if (raw === null) return null;
  const p = raw as { id: string; epoch: number; sha256: string };
  return { id: p.id, epoch: p.epoch, sha256: fromHex(p.sha256) };
}
function verifyStatement(s: StatementJson): string {
  const state = stateFor(fromHex(s.root), uuidv7(), new Uint8Array(32), {
    id: s.signer,
    member: { role: "admin", x25519: new Uint8Array(32), ed25519: fromHex(s.publicKey) },
  });
  const signed = { statement: fromHex(s.statement), signature: fromHex(s.signature) };
  const f = s.fields;
  if (s.kind === "export") {
    verifyExportStatement(state, signed, {
      exportId: f.exportId as string,
      workerId: f.workerId as string,
      destination: f.destination as string,
      days: f.days as number,
      parameters: parametersOf(f.parameters) as NonNullable<ReturnType<typeof parametersOf>>,
    });
  } else {
    const grants = f.grants as { count: number; sha256: string } | null;
    verifyJobStatement(state, signed, {
      jobId: f.jobId as string,
      processorId: f.processorId as string,
      targets: f.targets as { kind: "series"; id: string }[],
      parameters: parametersOf(f.parameters),
      grants: grants === null ? null : { count: grants.count, sha256: fromHex(grants.sha256) },
    });
  }
  return "verified";
}

const opened = {
  assets: await Promise.all(
    input.assets.map(async (a) =>
      toHex(await decryptAsset(fromHex(a.key), a.assetId, fromHex(a.container))),
    ),
  ),
  small: input.small.map((s) => toHex(openSmallObject(fromHex(s.key), fromHex(s.sealed), s))),
  sealedKeys: await Promise.all(
    input.sealedKeys.map(async (k) =>
      toHex(
        await openKey(fromHex(k.recipientPrivateKey), fromHex(k.sealed), {
          purpose: k.purpose,
          subjectId: k.subjectId,
          epoch: k.epoch,
          ...(k.root ? { root: fromHex(k.root) } : {}),
          ...(k.exportId ? { exportId: k.exportId } : {}),
        }),
      ),
    ),
  ),
  bound: input.bound.map((b) => toHex(openBoundObject(fromHex(b.key), fromHex(b.sealed), b))),
  outputs: input.outputs.map((o) => {
    const state = stateFor(fromHex(o.root), o.processorId, fromHex(o.publicKey));
    verifyOutput(state, outputOf(o), fromHex(o.signature));
    return "verified";
  }),
  statements: input.statements.map(verifyStatement),
};

const assets = [];
for (const [i, size] of [0, 1, 65536, 2 * 65536 + 7].entries()) {
  const plaintext = new Uint8Array(size).map(() => random(1)[0] ?? 0);
  const params = {
    key: randomObjectKey(),
    assetId: uuidv7(),
    epoch: i + 1,
    keyMode: (i % 2 ? "sealed" : "derived") as KeyMode,
    plaintextLength: size,
  };
  const parts: Uint8Array[] = [];
  for await (const part of encryptAsset(params, [plaintext])) parts.push(part);
  assets.push({
    key: toHex(params.key),
    assetId: params.assetId,
    plaintext: toHex(plaintext),
    container: toHex(Buffer.concat(parts)),
  });
}

const small = [0, 5].map((revision) => {
  const key = randomObjectKey();
  const context = { type: "annotation-draft", objectId: uuidv7(), revision };
  const plaintext = random(50 + revision);
  return {
    key: toHex(key),
    ...context,
    plaintext: toHex(plaintext),
    sealed: toHex(sealSmallObject(key, plaintext, context)),
  };
});

const root = random(32);
const sealedKeys = await Promise.all(
  [
    "object-key",
    "object-key-grant",
    "bound-object-key-grant",
    "bound-epoch-key",
    "export-key-grant",
  ].map(async (purpose, i) => {
    const recipientPrivateKey = randomObjectKey();
    const key = randomObjectKey();
    const isBound = BOUND_PURPOSES.includes(purpose);
    const exportId = EXPORT_PURPOSES.includes(purpose) ? uuidv7() : null;
    const context = { purpose, subjectId: uuidv7(), epoch: 3 + i };
    const sealed = await sealKey(publicKeyOf(recipientPrivateKey), key, {
      ...context,
      ...(isBound ? { root } : {}),
      ...(exportId ? { exportId } : {}),
    });
    return {
      recipientPrivateKey: toHex(recipientPrivateKey),
      ...context,
      root: isBound ? toHex(root) : null,
      exportId,
      key: toHex(key),
      sealed: toHex(sealed),
    };
  }),
);

const projectId = uuidv7();
const contexts: BoundContext[] = [
  { type: "entity-meta", projectId, kind: "series", parentId: uuidv7() },
  {
    type: "annotation-payload",
    projectId,
    targetKind: "asset",
    targetId: uuidv7(),
    task: "lesions@7",
  },
  { type: "job-log", projectId, jobId: uuidv7() },
  { type: "audit-reason", projectId },
  { type: "bound-job-parameters", projectId, jobId: uuidv7() },
  { type: "bound-export-parameters", projectId, exportId: uuidv7(), destination: "host" },
];
const bound = contexts.map((context, revision) => {
  const key = randomObjectKey();
  const ref = { context, objectId: uuidv7(), revision };
  const plaintext = random(40 + revision);
  return {
    key: toHex(key),
    ...ref,
    plaintext: toHex(plaintext),
    sealed: toHex(sealBoundObject(key, plaintext, ref)),
  };
});

const processor = generateIdentity().ed25519;
const processorId = uuidv7();
const outputs = (["asset", "annotation-payload", "job-log", "entity-meta"] as const).map(
  (type, i) => {
    const output = {
      processorId,
      type,
      objectId: uuidv7(),
      revision: i,
      epoch: 2 + i,
      sealedKey: random(80),
      content: random(37 + i),
      statementHash: i % 2 ? random(32) : null,
    };
    return {
      processorId,
      publicKey: toHex(processor.publicKey),
      root: toHex(root),
      type,
      objectId: output.objectId,
      revision: output.revision,
      epoch: output.epoch,
      sealedKey: toHex(output.sealedKey),
      content: toHex(output.content),
      statementHash: output.statementHash ? toHex(output.statementHash) : null,
      signature: toHex(signOutput(processor.privateKey, { ...output, root })),
    };
  },
);

const member = generateIdentity();
const memberId = uuidv7();
const exportFields = {
  exportId: uuidv7(),
  workerId: uuidv7(),
  destination: "worker",
  days: 9,
  parameters: { id: uuidv7(), epoch: 4, sha256: random(32) },
};
const jobFields = {
  jobId: uuidv7(),
  processorId: uuidv7(),
  targets: [
    { kind: "series" as const, id: uuidv7() },
    { kind: "annotation" as const, id: uuidv7() },
  ],
  parameters: null,
  grants: { count: 12, sha256: random(32) },
};
const hexed = (fields: Record<string, unknown>) =>
  JSON.parse(JSON.stringify(fields, (_, x) => (x instanceof Uint8Array ? toHex(x) : x)));
const exportSigned = signExportStatement(member.ed25519.privateKey, {
  ...exportFields,
  root,
  signer: memberId,
});
const jobSigned = signJobStatement(member.ed25519.privateKey, {
  ...jobFields,
  root,
  signer: memberId,
});
const statements = [
  { kind: "export", signed: exportSigned, fields: exportFields },
  { kind: "job", signed: jobSigned, fields: jobFields },
].map(({ kind, signed, fields }) => ({
  kind,
  root: toHex(root),
  signer: memberId,
  publicKey: toHex(member.ed25519.publicKey),
  statement: toHex(signed.statement),
  signature: toHex(signed.signature),
  fields: hexed(fields),
}));

process.stdout.write(
  JSON.stringify({ opened, fresh: { assets, small, sealedKeys, bound, outputs, statements } }),
);
