// Writes the deterministic test vectors of YGG1 1.1 to 1.3 to specs/ygg1/vectors (specs/ygg1
// §9.1): context-bound small objects, bound grants and wraps, key modes, output signatures, log
// anchors and (1.3) signed statements. Runs after gen-key-vectors.ts, whose signed log the
// signatures, statements and anchors reuse.
// Run through `make gen`; CI fails if the committed vectors drift.

import { readFileSync } from "node:fs";
import { sha256 } from "@noble/hashes/sha2.js";
import { buildHeader } from "../src/asset.ts";
import {
  type AnnotationSignature,
  annotationMessage,
  signAnnotation,
  verifyAnnotation,
} from "../src/authorship.ts";
import {
  type BoundRef,
  boundAad,
  type EntityKind,
  encodeBoundContext,
  sealBoundObjectWithNonce,
} from "../src/bound.ts";
import { hpkeInfo, publicKeyOf, type SealContext, sealKeyWithEphemeral } from "../src/hpke.ts";
import { identityFromSecret } from "../src/identity.ts";
import { deriveObjectKey } from "../src/keys.ts";
import { replayLog } from "../src/log.ts";
import {
  checkKeyMode,
  type ObjectKind,
  type Output,
  outputMessage,
  signOutput,
} from "../src/output.ts";
import { NO_PARAMETERS_HASH, parametersHash } from "../src/parameters.ts";
import { type LogRecord, type RecordBody, recordHash, signRecord } from "../src/record.ts";
import { sealSmallObjectWithNonce } from "../src/small.ts";
import { ready } from "../src/sodium.ts";
import {
  type ExportStatement,
  encodeExportStatement,
  encodeJobStatement,
  encodeSnapshotStatement,
  entriesDigest,
  grantsDigest,
  type JobStatement,
  type SnapshotEntry,
  type SnapshotStatement,
  type StatementGrant,
  signExportStatement,
  signJobStatement,
  signSnapshotStatement,
  statementHash,
  statementParameters,
} from "../src/statement.ts";
import { fromHex, type Mutation, seeded, toHex, write } from "./vector-util.ts";

await ready();

const project = "0190f8a5-3000-7000-8000-000000000001";
const ids = {
  patient: "0190f8a6-1000-7000-8000-000000000001",
  study: "0190f8a6-1000-7000-8000-000000000002",
  series: "0190f8a6-1000-7000-8000-000000000003",
  asset: "0190f8a6-1000-7000-8000-000000000004",
  annotation: "0190f8a6-2000-7000-8000-000000000001",
  region: "0190f8a6-2000-7000-8000-000000000002",
  text: "0190f8a6-3000-7000-8000-000000000001",
  job: "0190f8a6-4000-7000-8000-000000000001",
  logLine: "0190f8a6-4000-7000-8000-000000000002",
  jobParameters: "0190f8a6-4000-7000-8000-000000000003",
  export: "0190f8a6-5000-7000-8000-000000000001",
  exportParameters: "0190f8a6-5000-7000-8000-000000000002",
  session: "0190f8a6-6000-7000-8000-000000000001",
  logBatch: "0190f8a6-6000-7000-8000-000000000002",
  folder: "0190f8a6-7000-7000-8000-000000000001",
  other: "0190f8a6-ffff-7000-8000-000000000001",
  otherProject: "0190f8a6-ffff-7000-8000-000000000002",
};
const epochSecret = seeded("v1.1 epoch secret", 32);

function splice(offset: number, deleteCount: number, insert: Uint8Array): Mutation {
  return { op: "splice", offset, deleteCount, insert: toHex(insert) };
}
function flipBit(bytes: Uint8Array, offset: number): Mutation {
  return splice(offset, 1, Uint8Array.of((bytes[offset] ?? 0) ^ 1));
}

// Context-bound small objects (§4.1).

const bound: Record<string, unknown>[] = [];
const boundSealed = new Map<string, Uint8Array>();
function boundObject(
  name: string,
  ref: Required<BoundRef>,
  text: string,
  extra: Record<string, unknown> = {},
): void {
  const key = deriveObjectKey(epochSecret, ref.objectId);
  const nonce = seeded(`bound nonce ${name}`, 24);
  const plaintext = new TextEncoder().encode(text);
  const sealed = sealBoundObjectWithNonce(key, plaintext, ref, nonce);
  boundSealed.set(name, sealed);
  bound.push({
    name,
    key: toHex(key),
    type: ref.context.type,
    objectId: ref.objectId,
    revision: ref.revision,
    context: ref.context,
    ...extra,
    contextBytes: toHex(encodeBoundContext(ref.context)),
    aad: toHex(boundAad(ref)),
    nonce: toHex(nonce),
    plaintext: toHex(plaintext),
    sealed: toHex(sealed),
  });
}
const meta = (kind: EntityKind | "folder", parentId: string | null) =>
  ({ type: "entity-meta", projectId: project, kind, parentId }) as const;

boundObject(
  "patient",
  { context: meta("patient", null), objectId: ids.patient, revision: 0 },
  '{"kind":"patient","pseudonym":"P-0001"}',
);
boundObject(
  "study",
  { context: meta("study", ids.patient), objectId: ids.study, revision: 3 },
  '{"kind":"study","timepoint":"baseline"}',
  { minRevision: 3 },
);
boundObject(
  "series",
  { context: meta("series", ids.study), objectId: ids.series, revision: 1 },
  '{"kind":"series","sequence":"t1"}',
);
boundObject(
  "asset",
  { context: meta("asset", ids.series), objectId: ids.asset, revision: 0 },
  '{"kind":"asset","format":"dicom"}',
);
boundObject(
  "annotation-payload",
  {
    context: {
      type: "annotation-payload",
      projectId: project,
      targetKind: "series",
      targetId: ids.series,
      task: "tumor-seg@3",
    },
    objectId: ids.annotation,
    revision: 2,
  },
  '{"body":{"value":"glioma"}}',
);
boundObject(
  "annotation-payload-region",
  {
    context: {
      type: "annotation-payload",
      projectId: project,
      targetKind: "annotation",
      targetId: ids.annotation,
      task: "Region.grade_2@12",
    },
    objectId: ids.region,
    revision: 1,
  },
  '{"body":{"level":"g2"}}',
);
for (const type of [
  "manifest-text",
  "audit-reason",
  "project-secret",
  "project-text",
  "export-parameters",
  "export-link",
] as const) {
  boundObject(
    type,
    { context: { type, projectId: project }, objectId: ids.text, revision: 0 },
    `${type} text`,
  );
}
boundObject(
  "job-log",
  {
    context: { type: "job-log", projectId: project, jobId: ids.job },
    objectId: ids.logLine,
    revision: 0,
  },
  '{"level":"info","message":"started"}',
);

// YGG1 1.2: job and export parameters bound to their job and export (§4.1, §4.2).
boundObject(
  "bound-job-parameters",
  {
    context: { type: "bound-job-parameters", projectId: project, jobId: ids.job },
    objectId: ids.jobParameters,
    revision: 0,
  },
  '{"threshold":0.5}',
);
boundObject(
  "bound-export-parameters",
  {
    context: {
      type: "bound-export-parameters",
      projectId: project,
      exportId: ids.export,
      destination: "worker",
    },
    objectId: ids.exportParameters,
    revision: 0,
  },
  '{"formats":["ygg-native"]}',
);

// YGG1 1.9: a batch of a member's process log, bound to its session and place (§4.1).
boundObject(
  "annotation-log",
  {
    context: { type: "annotation-log", projectId: project, sessionId: ids.session, seq: 2 },
    objectId: ids.logBatch,
    revision: 0,
  },
  '{"events":[{"type":"undo"}]}',
);

// YGG1 1.18: a folder of patients, which has no parent, as a patient (§4.1).
boundObject(
  "folder",
  { context: meta("folder", null), objectId: ids.folder, revision: 1 },
  '{"kind":"folder","name":"Batch 1"}',
);

const study = boundSealed.get("study") ?? new Uint8Array();
const v1Study = sealSmallObjectWithNonce(
  deriveObjectKey(epochSecret, ids.study),
  new TextEncoder().encode('{"kind":"study","timepoint":"baseline"}'),
  { type: "entity-meta", objectId: ids.study, revision: 3 },
  seeded("bound nonce study", 24),
);
const v1JobParameters = sealSmallObjectWithNonce(
  deriveObjectKey(epochSecret, ids.jobParameters),
  new TextEncoder().encode('{"threshold":0.5}'),
  { type: "job-parameters", objectId: ids.jobParameters },
  seeded("bound nonce bound-job-parameters", 24),
);
const otherKey = toHex(seeded("v1.1 other key", 32));
write("small-objects-v2.json", {
  description:
    'YGG1 1.1, 1.2 and 1.9 context-bound small objects (specs/ygg1 §4.1, §9.1). A negative vector opens `sealed` of `base` after `mutations`, with `context` merged over the base context and optional `objectId`, `revision`, `key`, `minRevision` or `sealed` overrides; `reader` "version-1" opens it with the version 1 reader of §4 instead, with the base\'s type, ID and revision.',
  positive: bound,
  negative: [
    {
      name: "study-moved-to-another-patient",
      base: "study",
      mutations: [],
      context: { parentId: ids.other },
      error: "authentication-failed",
    },
    {
      name: "series-moved-to-another-study",
      base: "series",
      mutations: [],
      context: { parentId: ids.other },
      error: "authentication-failed",
    },
    {
      name: "asset-moved-to-another-series",
      base: "asset",
      mutations: [],
      context: { parentId: ids.other },
      error: "authentication-failed",
    },
    {
      name: "entity-of-another-project",
      base: "patient",
      mutations: [],
      context: { projectId: ids.otherProject },
      error: "authentication-failed",
    },
    {
      name: "study-read-as-series",
      base: "study",
      mutations: [],
      context: { kind: "series" },
      error: "authentication-failed",
    },
    {
      name: "other-row",
      base: "series",
      mutations: [],
      objectId: ids.other,
      error: "authentication-failed",
    },
    {
      name: "revision-relabelled",
      base: "study",
      mutations: [],
      revision: 4,
      error: "authentication-failed",
    },
    { name: "revision-rollback", base: "study", mutations: [], minRevision: 4, error: "rejected" },
    {
      name: "annotation-retargeted",
      base: "annotation-payload",
      mutations: [],
      context: { targetId: ids.other },
      error: "authentication-failed",
    },
    {
      name: "annotation-target-kind",
      base: "annotation-payload",
      mutations: [],
      context: { targetKind: "study" },
      error: "authentication-failed",
    },
    {
      name: "annotation-other-task",
      base: "annotation-payload",
      mutations: [],
      context: { task: "tumor-seg@4" },
      error: "authentication-failed",
    },
    {
      name: "annotation-older-revision",
      base: "annotation-payload",
      mutations: [],
      revision: 1,
      error: "authentication-failed",
    },
    {
      name: "job-log-of-another-job",
      base: "job-log",
      mutations: [],
      context: { jobId: ids.other },
      error: "authentication-failed",
    },
    {
      name: "job-parameters-of-another-job",
      base: "bound-job-parameters",
      mutations: [],
      context: { jobId: ids.other },
      error: "authentication-failed",
    },
    {
      name: "job-parameters-read-as-job-log",
      base: "bound-job-parameters",
      mutations: [],
      context: { type: "job-log" },
      error: "authentication-failed",
    },
    {
      name: "job-parameters-version-1",
      base: "bound-job-parameters",
      mutations: [],
      sealed: toHex(v1JobParameters),
      error: "malformed",
    },
    {
      name: "export-parameters-of-another-export",
      base: "bound-export-parameters",
      mutations: [],
      context: { exportId: ids.other },
      error: "authentication-failed",
    },
    {
      name: "export-parameters-to-another-destination",
      base: "bound-export-parameters",
      mutations: [],
      context: { destination: "host" },
      error: "authentication-failed",
    },
    {
      name: "export-parameters-read-as-unbound",
      base: "bound-export-parameters",
      mutations: [],
      context: { type: "export-parameters" },
      error: "authentication-failed",
    },
    {
      name: "export-parameters-bad-destination",
      base: "bound-export-parameters",
      mutations: [],
      context: { destination: "Host" },
      error: "invalid-argument",
    },
    {
      name: "log-batch-of-another-session",
      base: "annotation-log",
      mutations: [],
      context: { sessionId: ids.other },
      error: "authentication-failed",
    },
    {
      name: "log-batch-reordered",
      base: "annotation-log",
      mutations: [],
      context: { seq: 1 },
      error: "authentication-failed",
    },
    {
      name: "log-batch-read-as-job-log",
      base: "annotation-log",
      mutations: [],
      context: { type: "job-log", jobId: ids.session },
      error: "authentication-failed",
    },
    {
      name: "log-batch-seq-out-of-range",
      base: "annotation-log",
      mutations: [],
      context: { seq: 4294967296 },
      error: "invalid-argument",
    },
    {
      name: "project-text-of-another-project",
      base: "project-text",
      mutations: [],
      context: { projectId: ids.otherProject },
      error: "authentication-failed",
    },
    {
      name: "manifest-text-read-as-project-text",
      base: "manifest-text",
      mutations: [],
      context: { type: "project-text" },
      error: "authentication-failed",
    },
    {
      name: "wrong-key",
      base: "patient",
      mutations: [],
      key: otherKey,
      error: "authentication-failed",
    },
    {
      name: "flipped-ciphertext-bit",
      base: "study",
      mutations: [flipBit(study, 30)],
      error: "authentication-failed",
    },
    {
      name: "version-1-object",
      base: "study",
      mutations: [],
      sealed: toHex(v1Study),
      error: "malformed",
    },
    {
      name: "version-byte-1",
      base: "study",
      mutations: [splice(0, 1, Uint8Array.of(1))],
      error: "malformed",
    },
    {
      name: "unknown-version",
      base: "study",
      mutations: [splice(0, 1, Uint8Array.of(3))],
      error: "malformed",
    },
    {
      name: "truncated",
      base: "study",
      mutations: [{ op: "truncate", length: 40 }],
      error: "malformed",
    },
    {
      name: "read-by-version-1-reader",
      base: "study",
      mutations: [],
      reader: "version-1",
      error: "malformed",
    },
    {
      name: "patient-with-a-parent",
      base: "patient",
      mutations: [],
      context: { parentId: ids.other },
      error: "invalid-argument",
    },
    {
      name: "study-without-a-parent",
      base: "study",
      mutations: [],
      context: { parentId: null },
      error: "invalid-argument",
    },
    {
      name: "bad-task-ref",
      base: "annotation-payload",
      mutations: [],
      context: { task: "tumor-seg" },
      error: "invalid-argument",
    },
    {
      name: "unbound-type",
      base: "patient",
      mutations: [],
      context: { type: "key-bundle" },
      error: "invalid-argument",
    },
  ],
});

// Bound grants and processor wraps (§6.1).

const log = JSON.parse(
  readFileSync(new URL("../../../specs/ygg1/vectors/keys-log.json", import.meta.url), "utf8"),
) as {
  projectId: string;
  processor: { processorId: string; x25519: string; ed25519: string };
  people: Record<string, { userId: string; ed25519: string }>;
  bobAfterReset: { ed25519: string };
  entries: { record: string; signature: string }[];
  state: { root: string };
};
const entries = log.entries.map((e) => ({
  record: fromHex(e.record),
  signature: fromHex(e.signature),
}));
const state = await replayLog(log.projectId, entries);
const root = state.root;
if (toHex(root) !== log.state.root) throw new Error("keys-log.json does not replay");
const identity = (name: string) => identityFromSecret(seeded(`identity ${name}`, 64));
const processorKeys = identity("processor");
if (toHex(processorKeys.ed25519.publicKey) !== log.processor.ed25519) {
  throw new Error("not the log's processor");
}
const otherRoot = seeded("v1.1 another root", 32);

// The recipients of hpke.json: the same public test keys, not new ones.
const grantRecipient = seeded("processor private key", 32);
const grants: Record<string, unknown>[] = [];
async function grant(name: string, context: SealContext, key: Uint8Array): Promise<Uint8Array> {
  const recipientPublic = publicKeyOf(grantRecipient);
  const ephemeralIkm = seeded(`ephemeral v1.1 ${name}`, 32);
  const sealed = await sealKeyWithEphemeral(recipientPublic, key, context, ephemeralIkm);
  grants.push({
    name,
    recipientPrivateKey: toHex(grantRecipient),
    recipientPublicKey: toHex(recipientPublic),
    ephemeralIkm: toHex(ephemeralIkm),
    purpose: context.purpose,
    subjectId: context.subjectId,
    epoch: context.epoch,
    root: toHex(context.root ?? new Uint8Array()),
    ...(context.exportId === undefined ? {} : { exportId: context.exportId }),
    info: toHex(await hpkeInfo(recipientPublic, context)),
    key: toHex(key),
    sealed: toHex(sealed),
  });
  return sealed;
}
const grantSealed = await grant(
  "bound-object-key-grant",
  { purpose: "bound-object-key-grant", subjectId: ids.series, epoch: 3, root },
  deriveObjectKey(epochSecret, ids.series),
);
await grant(
  "bound-epoch-key",
  { purpose: "bound-epoch-key", subjectId: project, epoch: 3, root },
  seeded("log epoch 3", 32),
);
const exportGrantSealed = await grant(
  "export-key-grant",
  { purpose: "export-key-grant", subjectId: ids.asset, epoch: 3, root, exportId: ids.export },
  deriveObjectKey(epochSecret, ids.asset),
);
write("hpke-bound.json", {
  description:
    "YGG1 1.1 bound grants and processor wraps, and the export grant of 1.2 (specs/ygg1 §6.1, §9.1): `info` ends with the project's log `root` (that of keys-log.json), and for `export-key-grant` then with `exportId`. The recipients are those of hpke.json. Negative vectors open `sealed` of `base` after `mutations`, with overrides; a `root` or `exportId` of null opens without one.",
  positive: grants,
  negative: [
    {
      name: "another-root",
      base: "bound-object-key-grant",
      mutations: [],
      root: toHex(otherRoot),
      error: "authentication-failed",
    },
    {
      name: "epoch-key-another-root",
      base: "bound-epoch-key",
      mutations: [],
      root: toHex(otherRoot),
      error: "authentication-failed",
    },
    {
      name: "opened-as-unbound-grant",
      base: "bound-object-key-grant",
      mutations: [],
      purpose: "object-key-grant",
      root: null,
      error: "authentication-failed",
    },
    {
      name: "opened-as-member-wrap",
      base: "bound-epoch-key",
      mutations: [],
      purpose: "epoch-key",
      root: null,
      error: "authentication-failed",
    },
    {
      name: "without-root",
      base: "bound-object-key-grant",
      mutations: [],
      root: null,
      error: "invalid-argument",
    },
    {
      name: "short-root",
      base: "bound-object-key-grant",
      mutations: [],
      root: toHex(root.subarray(0, 31)),
      error: "invalid-argument",
    },
    {
      name: "root-on-unbound-purpose",
      base: "bound-object-key-grant",
      mutations: [],
      purpose: "object-key-grant",
      error: "invalid-argument",
    },
    {
      name: "another-subject",
      base: "bound-object-key-grant",
      mutations: [],
      subjectId: ids.other,
      error: "authentication-failed",
    },
    {
      name: "another-recipient",
      base: "bound-object-key-grant",
      mutations: [],
      recipientPrivateKey: toHex(seeded("stranger private key", 32)),
      error: "authentication-failed",
    },
    {
      name: "export-grant-of-another-export",
      base: "export-key-grant",
      mutations: [],
      exportId: ids.other,
      error: "authentication-failed",
    },
    {
      name: "export-grant-another-root",
      base: "export-key-grant",
      mutations: [],
      root: toHex(otherRoot),
      error: "authentication-failed",
    },
    {
      name: "export-grant-opened-as-job-grant",
      base: "export-key-grant",
      mutations: [],
      purpose: "bound-object-key-grant",
      exportId: null,
      error: "authentication-failed",
    },
    {
      name: "job-grant-opened-as-export-grant",
      base: "bound-object-key-grant",
      mutations: [],
      purpose: "export-key-grant",
      exportId: ids.export,
      error: "authentication-failed",
    },
    {
      name: "export-grant-without-export",
      base: "export-key-grant",
      mutations: [],
      exportId: null,
      error: "invalid-argument",
    },
    {
      name: "export-on-a-job-grant",
      base: "bound-object-key-grant",
      mutations: [],
      exportId: ids.export,
      error: "invalid-argument",
    },
    {
      name: "export-grant-flipped-bit",
      base: "export-key-grant",
      mutations: [flipBit(exportGrantSealed, 60)],
      error: "authentication-failed",
    },
    {
      name: "flipped-bit",
      base: "bound-object-key-grant",
      mutations: [flipBit(grantSealed, 50)],
      error: "authentication-failed",
    },
  ],
});

// Key modes by writer (§2.3).

const kinds: ObjectKind[] = [
  "patient",
  "study",
  "series",
  "asset",
  "folder",
  "annotation",
  "job-log",
  "manifest-text",
  "audit-reason",
  "project-secret",
  "project-text",
  "export-parameters",
  "bound-export-parameters",
  "export-link",
];
const modes: Record<string, unknown>[] = [];
for (const kind of kinds) {
  for (const writer of ["member", "processor"] as const) {
    for (const keyMode of ["derived", "sealed"] as const) {
      let error: string | null = null;
      try {
        checkKeyMode(kind, writer, keyMode);
      } catch (e) {
        error = (e as { code: string }).code;
      }
      modes.push({ kind, writer, keyMode, error });
    }
  }
}
modes.push({
  kind: "entity-meta",
  writer: "member",
  keyMode: "derived",
  error: "invalid-argument",
});
modes.push({ kind: "asset", writer: "server", keyMode: "derived", error: "invalid-argument" });
modes.push({ kind: "asset", writer: "member", keyMode: "random", error: "invalid-argument" });
write("key-modes.json", {
  description:
    "YGG1 key modes by writer (specs/ygg1 §2.3, §9.1; 1.1, and since 1.8 a processor's series, a derived series): every object kind, writer and key mode, with the error a reader raises (null when the combination is valid).",
  cases: modes,
});

// Signed export and job statements (§6.3, YGG1 1.3).

const alice = identity("alice");
const signers = {
  bob: { userId: log.people.bob?.userId ?? "", keys: identity("bob after reset") },
  bobOldKey: { userId: log.people.bob?.userId ?? "", keys: identity("bob") },
  alice: { userId: log.people.alice?.userId ?? "", keys: alice },
  carol: { userId: log.people.carol?.userId ?? "", keys: identity("carol") },
  dave: { userId: log.people.dave?.userId ?? "", keys: identity("dave") },
};
const statementIds = {
  worker: "0190f8a6-7000-7000-8000-000000000001",
  processor: "0190f8a6-7000-7000-8000-000000000002",
  exportParameters: ids.exportParameters,
  jobParameters: ids.jobParameters,
  series: ids.series,
  asset: ids.asset,
  patient: ids.patient,
};
const exportCiphertext = seeded("v1.3 export parameters", 97);
const jobCiphertext = seeded("v1.3 job parameters", 71);
const exportParameters = statementParameters({
  id: statementIds.exportParameters,
  epoch: 3,
  ciphertext: exportCiphertext,
});
const jobParameters = statementParameters({
  id: statementIds.jobParameters,
  epoch: 3,
  ciphertext: jobCiphertext,
});
const statementGrants: StatementGrant[] = [ids.asset, ids.series, ids.study].map((objectId, i) => ({
  objectId,
  epoch: 3 - (i % 2),
  key: seeded(`v1.3 grant ${objectId}`, 80),
}));
const jobGrants = grantsDigest(statementGrants);
const hexParameters = (p: typeof exportParameters) => ({
  id: p.id,
  epoch: p.epoch,
  sha256: toHex(p.sha256),
});
type Signer = keyof typeof signers;

const exportFields = (over: Partial<ExportStatement> = {}): ExportStatement => ({
  root,
  exportId: ids.export,
  signer: signers.bob.userId,
  workerId: statementIds.worker,
  destination: "worker",
  days: 7,
  parameters: exportParameters,
  ...over,
});
function exportVector(name: string, signer: Signer, over: Partial<ExportStatement> = {}) {
  const fields = exportFields({ signer: signers[signer].userId, ...over });
  const signed = signExportStatement(signers[signer].keys.ed25519.privateKey, fields);
  return {
    name,
    seed: toHex(signers[signer].keys.ed25519.privateKey),
    fields: {
      exportId: fields.exportId,
      signer: fields.signer,
      workerId: fields.workerId,
      destination: fields.destination,
      days: fields.days,
      parameters: hexParameters(fields.parameters),
    },
    statement: toHex(signed.statement),
    signature: toHex(signed.signature),
  };
}
const jobTargets = [
  { kind: "series" as const, id: statementIds.series },
  { kind: "asset" as const, id: statementIds.asset },
];
const jobFields = (over: Partial<JobStatement> = {}): JobStatement => ({
  root,
  jobId: ids.job,
  signer: signers.alice.userId,
  processorId: statementIds.processor,
  targets: jobTargets,
  parameters: jobParameters,
  grants: jobGrants,
  ...over,
});
function jobVector(name: string, signer: Signer, over: Partial<JobStatement> = {}) {
  const fields = jobFields({ signer: signers[signer].userId, ...over });
  const signed = signJobStatement(signers[signer].keys.ed25519.privateKey, fields);
  return {
    name,
    seed: toHex(signers[signer].keys.ed25519.privateKey),
    fields: {
      jobId: fields.jobId,
      signer: fields.signer,
      processorId: fields.processorId,
      targets: fields.targets,
      parameters: fields.parameters ? hexParameters(fields.parameters) : null,
      grants:
        fields.grants === null ? null : statementGrants.map((g) => ({ ...g, key: toHex(g.key) })),
      grantsDigest:
        fields.grants === null
          ? null
          : { count: fields.grants.count, sha256: toHex(fields.grants.sha256) },
    },
    statement: toHex(signed.statement),
    signature: toHex(signed.signature),
  };
}
const exportHost = exportVector("host", "bob", { destination: "host", days: 30 });
const exportWorker = exportVector("worker", "bob");
const jobPerJob = jobVector("per-job", "alice");
const jobFullProject = jobVector("full-project", "bob", {
  targets: [{ kind: "patient", id: statementIds.patient }],
  parameters: null,
  grants: null,
});
const withByte = (hex: string, offset: number, value: number) => {
  const bytes = fromHex(hex);
  bytes[offset] = value;
  return toHex(bytes);
};
const flipHex = (hex: string, offset: number) =>
  withByte(hex, offset, (fromHex(hex)[offset] ?? 0) ^ 1);
const exportHostBytes = fromHex(exportHost.statement);
const destinationOffset = 11 + 1 + 32 + 48;
// The per-job statement's two targets as encoded (ID order), then swapped or repeated.
const jobBytes = fromHex(jobPerJob.statement);
const targetsAt = 9 + 32 + 48 + 2;
const firstTarget = jobBytes.slice(targetsAt, targetsAt + 1 + 6 + 16);
const secondTarget = jobBytes.slice(targetsAt + 23, targetsAt + 23 + 1 + 5 + 16);
const rest = jobBytes.slice(targetsAt + 23 + 22);
const head = jobBytes.slice(0, targetsAt);
const reordered = toHex(new Uint8Array([...head, ...secondTarget, ...firstTarget, ...rest]));
const repeated = new Uint8Array([...head, ...firstTarget, ...firstTarget, ...rest]);
const regionKind = (() => {
  // A third kind, `region`, of the same length as `series` (6 bytes), in place of the first.
  const bytes = jobBytes.slice();
  bytes.set(new TextEncoder().encode("region"), targetsAt + 1);
  return toHex(bytes);
})();
const flagAt = targetsAt + 23 + 22;
const otherGrants = grantsDigest(
  statementGrants.map((g, i) => (i === 0 ? { ...g, key: seeded("v1.3 operator grant", 80) } : g)),
);
write("statements.json", {
  description:
    "YGG1 1.3 signed export and job statements (specs/ygg1 §6.3, §9.1). Statements are verified against the state keys-log.json's entries replay to (`root` that state's root; bob, with his keys after the reset, is its only admin; alice is a member; carol was removed; dave never joined). A positive vector's `fields` encode to `statement` (targets and grants in any order; the encoder sorts them) and its signer's `seed` signs it to `signature`; `fields.parameters.sha256` is the SHA-256 of `parametersCiphertext`, and `grantsDigest` that of `grants`. A negative vector verifies `base` with `expected` fields merged over the base's (or `root` replacing the state's root), or with `statement` and/or `signature` replaced, and expects `error`. `invalid` lists fields an encoder MUST refuse (`invalid-argument`).",
  root: toHex(root),
  exportParametersCiphertext: toHex(exportCiphertext),
  jobParametersCiphertext: toHex(jobCiphertext),
  export: {
    positive: [exportHost, exportWorker],
    negative: [
      {
        name: "another-export",
        base: "host",
        expected: { exportId: ids.other },
        error: "rejected",
      },
      {
        name: "another-worker",
        base: "host",
        expected: { workerId: ids.other },
        error: "rejected",
      },
      {
        name: "another-destination",
        base: "worker",
        expected: { destination: "host" },
        error: "rejected",
      },
      { name: "another-days", base: "host", expected: { days: 7 }, error: "rejected" },
      {
        name: "another-parameters",
        base: "host",
        expected: { parameters: { ...hexParameters(exportParameters), id: ids.other } },
        error: "rejected",
      },
      {
        name: "another-parameters-epoch",
        base: "host",
        expected: { parameters: { ...hexParameters(exportParameters), epoch: 2 } },
        error: "rejected",
      },
      {
        name: "another-parameters-object",
        base: "host",
        expected: {
          parameters: { ...hexParameters(exportParameters), sha256: toHex(sha256(jobCiphertext)) },
        },
        error: "rejected",
      },
      { name: "another-root", base: "host", root: toHex(otherRoot), error: "rejected" },
      {
        name: "signer-not-admin",
        base: "host",
        ...pick(exportVector("x", "alice", { destination: "host", days: 30 })),
        error: "rejected",
      },
      {
        name: "signer-removed",
        base: "host",
        ...pick(exportVector("x", "carol", { destination: "host", days: 30 })),
        error: "rejected",
      },
      {
        name: "signer-never-a-member",
        base: "host",
        ...pick(exportVector("x", "dave", { destination: "host", days: 30 })),
        error: "rejected",
      },
      {
        name: "signer-old-key",
        base: "host",
        ...pick(exportVector("x", "bobOldKey", { destination: "host", days: 30 })),
        error: "authentication-failed",
      },
      {
        name: "flipped-signature",
        base: "host",
        signature: flipHex(exportHost.signature, 7),
        error: "authentication-failed",
      },
      {
        name: "destination-changed-after-signing",
        base: "worker",
        statement: toHex(encodeExportStatement(exportFields({ destination: "host" }))),
        expected: { destination: "host" },
        error: "authentication-failed",
      },
      {
        name: "trailing-byte",
        base: "host",
        statement: `${exportHost.statement}00`,
        error: "malformed",
      },
      {
        name: "short",
        base: "host",
        statement: exportHost.statement.slice(0, -2),
        error: "malformed",
      },
      {
        name: "another-domain",
        base: "host",
        statement: flipHex(exportHost.statement, 6),
        error: "malformed",
      },
      {
        name: "another-version",
        base: "host",
        statement: withByte(exportHost.statement, 11, 2),
        error: "malformed",
      },
      { name: "job-statement", base: "host", statement: jobPerJob.statement, error: "malformed" },
      {
        name: "zero-days",
        base: "host",
        statement: withByte(exportHost.statement, destinationOffset + 1 + 4, 0),
        error: "malformed",
      },
      {
        name: "bad-destination",
        base: "host",
        statement: withByte(exportHost.statement, destinationOffset + 1, 0x48),
        error: "malformed",
      },
      {
        name: "parameters-epoch-zero",
        base: "host",
        statement: toHex(
          new Uint8Array([
            ...exportHostBytes.slice(0, exportHostBytes.length - 36),
            0,
            0,
            0,
            0,
            ...exportHostBytes.slice(exportHostBytes.length - 32),
          ]),
        ),
        error: "malformed",
      },
    ],
  },
  job: {
    positive: [jobPerJob, jobFullProject],
    negative: [
      { name: "another-job", base: "per-job", expected: { jobId: ids.other }, error: "rejected" },
      {
        name: "another-processor",
        base: "per-job",
        expected: { processorId: ids.other },
        error: "rejected",
      },
      {
        name: "another-target",
        base: "per-job",
        expected: { targets: [jobTargets[0], { kind: "asset", id: ids.other }] },
        error: "rejected",
      },
      {
        name: "another-target-kind",
        base: "per-job",
        expected: { targets: [jobTargets[0], { kind: "annotation", id: statementIds.asset }] },
        error: "rejected",
      },
      {
        name: "a-target-missing",
        base: "per-job",
        expected: { targets: [jobTargets[0]] },
        error: "rejected",
      },
      {
        name: "parameters-missing",
        base: "per-job",
        expected: { parameters: null },
        error: "rejected",
      },
      {
        name: "parameters-added",
        base: "full-project",
        expected: { parameters: hexParameters(jobParameters) },
        error: "rejected",
      },
      {
        name: "another-parameters-object",
        base: "per-job",
        expected: {
          parameters: { ...hexParameters(jobParameters), sha256: toHex(sha256(exportCiphertext)) },
        },
        error: "rejected",
      },
      {
        name: "another-grant",
        base: "per-job",
        expected: { grantsDigest: { count: otherGrants.count, sha256: toHex(otherGrants.sha256) } },
        error: "rejected",
      },
      {
        name: "a-grant-missing",
        base: "per-job",
        expected: { grantsDigest: { count: 2, sha256: toHex(jobGrants.sha256) } },
        error: "rejected",
      },
      {
        name: "grants-of-a-full-project-job",
        base: "full-project",
        expected: { grantsDigest: { count: jobGrants.count, sha256: toHex(jobGrants.sha256) } },
        error: "rejected",
      },
      {
        name: "no-grants-for-a-per-job-job",
        base: "per-job",
        expected: { grantsDigest: null },
        error: "rejected",
      },
      { name: "another-root", base: "per-job", root: toHex(otherRoot), error: "rejected" },
      {
        name: "signer-removed",
        base: "per-job",
        ...pick(jobVector("x", "carol")),
        error: "rejected",
      },
      {
        name: "signer-never-a-member",
        base: "per-job",
        ...pick(jobVector("x", "dave")),
        error: "rejected",
      },
      {
        name: "signer-old-key",
        base: "per-job",
        ...pick(jobVector("x", "bobOldKey")),
        error: "authentication-failed",
      },
      {
        name: "flipped-signature",
        base: "per-job",
        signature: flipHex(jobPerJob.signature, 40),
        error: "authentication-failed",
      },
      { name: "targets-out-of-order", base: "per-job", statement: reordered, error: "malformed" },
      { name: "repeated-target", base: "per-job", statement: toHex(repeated), error: "malformed" },
      { name: "unknown-target-kind", base: "per-job", statement: regionKind, error: "malformed" },
      {
        name: "no-targets",
        base: "per-job",
        statement: toHex(new Uint8Array([...jobBytes.slice(0, targetsAt - 2), 0, 0, ...rest])),
        error: "malformed",
      },
      {
        name: "bad-parameters-flag",
        base: "per-job",
        statement: withByte(jobPerJob.statement, flagAt, 2),
        error: "malformed",
      },
      {
        name: "trailing-byte",
        base: "per-job",
        statement: `${jobPerJob.statement}00`,
        error: "malformed",
      },
      {
        name: "export-statement",
        base: "per-job",
        statement: exportHost.statement,
        error: "malformed",
      },
    ],
  },
  invalid: {
    export: [
      { name: "upper-case-destination", fields: { destination: "Host" } },
      { name: "empty-destination", fields: { destination: "" } },
      { name: "zero-days", fields: { days: 0 } },
      { name: "too-many-days", fields: { days: 256 } },
      {
        name: "parameters-epoch-zero",
        fields: { parameters: { ...hexParameters(exportParameters), epoch: 0 } },
      },
      { name: "export-id-not-v7", fields: { exportId: "0190f8a6-1000-4000-8000-000000000001" } },
    ],
    job: [
      { name: "no-targets", fields: { targets: [] } },
      { name: "repeated-target", fields: { targets: [jobTargets[0], jobTargets[0]] } },
      {
        name: "same-id-two-kinds",
        fields: { targets: [jobTargets[0], { kind: "patient", id: statementIds.series }] },
      },
      {
        name: "unknown-target-kind",
        fields: { targets: [{ kind: "region", id: statementIds.series }] },
      },
      {
        name: "short-grants-digest",
        fields: { grantsDigest: { count: 3, sha256: toHex(jobGrants.sha256.subarray(0, 31)) } },
      },
    ],
    grants: [
      {
        name: "granted-twice",
        grants: [statementGrants[0], statementGrants[0]].map((g) => ({
          ...g,
          key: toHex(g?.key ?? new Uint8Array()),
        })),
      },
      { name: "short-key", grants: [{ ...statementGrants[0], key: toHex(seeded("short", 79)) }] },
      {
        name: "epoch-zero",
        grants: [
          {
            ...statementGrants[0],
            epoch: 0,
            key: toHex(statementGrants[0]?.key ?? new Uint8Array()),
          },
        ],
      },
    ],
  },
});
function pick(vector: { statement: string; signature: string }) {
  return { statement: vector.statement, signature: vector.signature };
}
if (encodeJobStatement(jobFields()).length !== jobBytes.length) throw new Error("job encoding");

// Signed snapshot statements (§6.4, YGG1 1.6).

const snapshotIds = {
  snapshot: "0190f8a6-8000-7000-8000-000000000001",
  annotation: "0190f8a6-8000-7000-8000-000000000002",
};
const snapshotEntries: SnapshotEntry[] = [
  { kind: "series", id: ids.series, revision: 0 },
  { kind: "patient", id: ids.patient, revision: 0 },
  { kind: "annotation", id: snapshotIds.annotation, revision: 3 },
  { kind: "asset", id: ids.asset, revision: 0 },
];
const snapshotDigest = entriesDigest(snapshotEntries);
const notesCiphertext = seeded("v1.6 snapshot notes", 83);
const snapshotFields = (over: Partial<SnapshotStatement> = {}): SnapshotStatement => ({
  root,
  snapshotId: snapshotIds.snapshot,
  signer: signers.bob.userId,
  manifestVersion: 4,
  consensus: true,
  entries: snapshotDigest,
  notes: sha256(notesCiphertext),
  ...over,
});
const hexDigest = (d: { count: number; sha256: Uint8Array }) => ({
  count: d.count,
  sha256: toHex(d.sha256),
});
function snapshotVector(name: string, signer: Signer, over: Partial<SnapshotStatement> = {}) {
  const fields = snapshotFields({ signer: signers[signer].userId, ...over });
  const signed = signSnapshotStatement(signers[signer].keys.ed25519.privateKey, fields);
  return {
    name,
    seed: toHex(signers[signer].keys.ed25519.privateKey),
    fields: {
      snapshotId: fields.snapshotId,
      signer: fields.signer,
      manifestVersion: fields.manifestVersion,
      consensus: fields.consensus,
      entries: hexDigest(fields.entries),
      notes: toHex(fields.notes),
    },
    statement: toHex(signed.statement),
    signature: toHex(signed.signature),
  };
}
const snapshotApplied = snapshotVector("consensus-applied", "bob");
const snapshotOpinions = snapshotVector("opinions", "bob", {
  consensus: false,
  manifestVersion: 1,
});
// YGG1 1.15: signed under manifest version 2, while alice was an admin and bob had his old key.
const snapshotsByFormer = [
  snapshotVector("signer-demoted-since", "alice", { manifestVersion: 2 }),
  snapshotVector("signer-replaced-the-key-since", "bobOldKey", { manifestVersion: 2 }),
];
const snapshotBytes = fromHex(snapshotApplied.statement);
// Offsets: domain 13, version 1, root 32, snapshot 16, signer 16 = 78; version 4; flag; count 4.
const SNAPSHOT_FLAG_AT = 78 + 4;
const SNAPSHOT_COUNT_AT = SNAPSHOT_FLAG_AT + 1;
if (snapshotBytes.length !== 151) throw new Error("snapshot encoding");
write("snapshot-statements.json", {
  description:
    "YGG1 1.6 signed snapshot statements (specs/ygg1 §6.4, §9.3). Statements are verified against the state keys-log.json's entries replay to (`root` that state's root; bob, with his keys after the reset, is its only admin; alice is a member, an admin until manifest version 2; bob had his old key until then (1.15); carol was removed; dave never joined). `entries` lists a snapshot's objects in any order; `entriesDigest` is their count and the SHA-256 of their encodings `u8(len(kind)) ‖ kind ‖ objectId ‖ u32be(revision)` in object ID order. `notes` is the SHA-256 of `notesCiphertext`. A positive vector's `fields` encode to `statement` and its signer's `seed` signs it to `signature`. A negative vector verifies `base` with `expected` fields merged over the base's (or `root` replacing the state's root), or with `statement` and/or `signature` replaced, and expects `error`. `invalid.statement` lists fields an encoder MUST refuse and `invalid.entries` entry lists a digest MUST refuse (`invalid-argument`).",
  root: toHex(root),
  notesCiphertext: toHex(notesCiphertext),
  entries: snapshotEntries,
  entriesDigest: hexDigest(snapshotDigest),
  positive: [snapshotApplied, snapshotOpinions, ...snapshotsByFormer],
  negative: [
    {
      name: "another-snapshot",
      base: "consensus-applied",
      expected: { snapshotId: ids.other },
      error: "rejected",
    },
    {
      name: "another-manifest-version",
      base: "consensus-applied",
      expected: { manifestVersion: 5 },
      error: "rejected",
    },
    {
      name: "another-consensus",
      base: "consensus-applied",
      expected: { consensus: false },
      error: "rejected",
    },
    {
      name: "an-entry-missing",
      base: "consensus-applied",
      expected: { entries: hexDigest(entriesDigest(snapshotEntries.slice(1))) },
      error: "rejected",
    },
    {
      name: "another-revision",
      base: "consensus-applied",
      expected: {
        entries: hexDigest(
          entriesDigest(
            snapshotEntries.map((e) => (e.kind === "annotation" ? { ...e, revision: 2 } : e)),
          ),
        ),
      },
      error: "rejected",
    },
    {
      name: "another-notes",
      base: "consensus-applied",
      expected: { notes: toHex(sha256(exportCiphertext)) },
      error: "rejected",
    },
    { name: "another-root", base: "consensus-applied", root: toHex(otherRoot), error: "rejected" },
    {
      name: "signer-not-admin",
      base: "consensus-applied",
      ...pick(snapshotVector("x", "alice")),
      error: "rejected",
    },
    {
      name: "signer-removed",
      base: "consensus-applied",
      ...pick(snapshotVector("x", "carol")),
      error: "rejected",
    },
    {
      name: "signer-never-a-member",
      base: "consensus-applied",
      ...pick(snapshotVector("x", "dave")),
      error: "rejected",
    },
    {
      name: "signer-old-key",
      base: "consensus-applied",
      ...pick(snapshotVector("x", "bobOldKey")),
      error: "authentication-failed",
    },
    {
      name: "flipped-signature",
      base: "consensus-applied",
      signature: flipHex(snapshotApplied.signature, 9),
      error: "authentication-failed",
    },
    {
      name: "consensus-changed-after-signing",
      base: "consensus-applied",
      statement: toHex(encodeSnapshotStatement(snapshotFields({ consensus: false }))),
      expected: { consensus: false },
      error: "authentication-failed",
    },
    {
      name: "trailing-byte",
      base: "consensus-applied",
      statement: `${snapshotApplied.statement}00`,
      error: "malformed",
    },
    {
      name: "short",
      base: "consensus-applied",
      statement: snapshotApplied.statement.slice(0, -2),
      error: "malformed",
    },
    {
      name: "another-domain",
      base: "consensus-applied",
      statement: flipHex(snapshotApplied.statement, 6),
      error: "malformed",
    },
    {
      name: "another-version",
      base: "consensus-applied",
      statement: withByte(snapshotApplied.statement, 13, 2),
      error: "malformed",
    },
    {
      name: "export-statement",
      base: "consensus-applied",
      statement: exportHost.statement,
      error: "malformed",
    },
    {
      name: "manifest-version-zero",
      base: "consensus-applied",
      statement: toHex(
        new Uint8Array([...snapshotBytes.slice(0, 78), 0, 0, 0, 0, ...snapshotBytes.slice(82)]),
      ),
      error: "malformed",
    },
    {
      name: "bad-consensus-flag",
      base: "consensus-applied",
      statement: withByte(snapshotApplied.statement, SNAPSHOT_FLAG_AT, 2),
      error: "malformed",
    },
    {
      name: "no-entries",
      base: "consensus-applied",
      statement: toHex(
        new Uint8Array([
          ...snapshotBytes.slice(0, SNAPSHOT_COUNT_AT),
          0,
          0,
          0,
          0,
          ...snapshotBytes.slice(SNAPSHOT_COUNT_AT + 4),
        ]),
      ),
      error: "malformed",
    },
  ],
  invalid: {
    statement: [
      { name: "manifest-version-zero", fields: { manifestVersion: 0 } },
      {
        name: "no-entries",
        fields: { entries: { count: 0, sha256: toHex(snapshotDigest.sha256) } },
      },
      {
        name: "short-entries-digest",
        fields: { entries: { count: 4, sha256: toHex(snapshotDigest.sha256.subarray(0, 31)) } },
      },
      {
        name: "short-notes-hash",
        fields: { notes: toHex(sha256(notesCiphertext).subarray(0, 31)) },
      },
      {
        name: "snapshot-id-not-v7",
        fields: { snapshotId: "0190f8a6-1000-4000-8000-000000000001" },
      },
    ],
    entries: [
      { name: "none", entries: [] },
      { name: "listed-twice", entries: [snapshotEntries[0], snapshotEntries[0]] },
      {
        name: "annotation-at-revision-zero",
        entries: [{ kind: "annotation", id: snapshotIds.annotation, revision: 0 }],
      },
      { name: "series-at-a-revision", entries: [{ kind: "series", id: ids.series, revision: 1 }] },
      { name: "unknown-kind", entries: [{ kind: "region", id: ids.series, revision: 0 }] },
    ],
  },
});

// Processor output signatures (§6.2): version 1 (1.1) and version 2 (1.3), sealed to epoch 2, at
// which keys-log.json removes its processor (§6.2: an output of a later epoch is rejected).

async function sealedKeyFor(objectId: string, epoch = 2): Promise<Uint8Array> {
  return sealKeyWithEphemeral(
    publicKeyOf(seeded(`log epoch ${epoch}`, 32)),
    seeded(`v1.1 output key ${objectId}`, 32),
    { purpose: "object-key", subjectId: objectId, epoch },
    seeded(`ephemeral v1.1 output ${objectId} ${epoch}`, 32),
  );
}
const jobStatementHash = statementHash(fromHex(jobPerJob.statement));
const outputs: Record<string, unknown>[] = [];
async function output(
  name: string,
  fields: Omit<Output, "root" | "processorId" | "sealedKey" | "epoch">,
  epoch = 2,
): Promise<Output> {
  const full: Output = {
    ...fields,
    root,
    processorId: log.processor.processorId,
    epoch,
    sealedKey: await sealedKeyFor(fields.objectId, epoch),
  };
  outputs.push({
    name,
    type: full.type,
    objectId: full.objectId,
    revision: full.revision ?? 0,
    epoch: full.epoch,
    sealedKey: toHex(full.sealedKey),
    content: toHex(full.content),
    statementHash: full.statementHash ? toHex(full.statementHash) : null,
    message: toHex(outputMessage(full)),
    signature: toHex(signOutput(processorKeys.ed25519.privateKey, full)),
  });
  return full;
}
const outputAsset = "0190f8a6-5000-7000-8000-000000000001";
const outputAnnotation = "0190f8a6-5000-7000-8000-000000000002";
const assetHeader = buildHeader("sealed", 2, 70_000, seeded("v1.1 output prefix", 15));
for (const statement of [null, jobStatementHash]) {
  const suffix = statement ? "-v2" : "";
  await output(`asset${suffix}`, {
    type: "asset",
    objectId: outputAsset,
    content: assetHeader,
    statementHash: statement,
  });
  await output(`annotation-payload${suffix}`, {
    type: "annotation-payload",
    objectId: outputAnnotation,
    revision: 1,
    content: seeded("v1.1 output payload", 120),
    statementHash: statement,
  });
  await output(`job-log${suffix}`, {
    type: "job-log",
    objectId: "0190f8a6-5000-7000-8000-000000000003",
    content: seeded("v1.1 output log line", 75),
    statementHash: statement,
  });
}
// YGG1 1.8: a derived series' metadata, and its asset's (under the asset's sealed key, beside the
// container signature), signed as `entity-meta` at revision 0.
await output("entity-meta-series-v2", {
  type: "entity-meta",
  objectId: "0190f8a6-5000-7000-8000-000000000004",
  content: seeded("v1.8 output series meta", 140),
  statementHash: jobStatementHash,
});
await output("entity-meta-asset-v2", {
  type: "entity-meta",
  objectId: outputAsset,
  content: seeded("v1.8 output asset meta", 110),
  statementHash: jobStatementHash,
});
// The removed processor's key signs an output sealed to epoch 3, after its removal at epoch 2.
const afterRemoval: Output = {
  root,
  processorId: log.processor.processorId,
  type: "asset",
  objectId: outputAsset,
  epoch: 3,
  sealedKey: await sealedKeyFor(outputAsset, 3),
  content: assetHeader,
  statementHash: jobStatementHash,
};
const forgedAsset: Output = {
  root,
  processorId: log.processor.processorId,
  type: "asset",
  objectId: outputAsset,
  epoch: 2,
  sealedKey: await sealedKeyFor(outputAsset),
  content: assetHeader,
};
const otherSealedKey = await sealKeyWithEphemeral(
  publicKeyOf(seeded("log epoch 2", 32)),
  seeded("v1.1 operator key", 32),
  { purpose: "object-key", subjectId: outputAsset, epoch: 2 },
  seeded("ephemeral v1.1 operator", 32),
);
const assetSignature = fromHex(String(outputs[0]?.signature));
write("output-signatures.json", {
  description:
    "YGG1 processor output signatures (specs/ygg1 §6.2, §9.1): version 1 (1.1) and, with a `statementHash`, version 2 (1.3; the hash of statements.json's per-job statement); since 1.8 also type `entity-meta` (a derived series' metadata and its asset's). The signer is keys-log.json's processor, the root that of keys-log.json, and a reader verifies against the state keys-log.json's entries replay to, in which the processor was removed at epoch 2; the positive outputs are sealed to epoch 2. A negative vector verifies `base` with overrides (`root` replaces the state's root; a `statementHash` of null verifies as version 1) and expects `error`.",
  processorId: log.processor.processorId,
  processorSeed: toHex(processorKeys.ed25519.privateKey),
  processorPublicKey: toHex(processorKeys.ed25519.publicKey),
  root: toHex(root),
  positive: outputs,
  negative: [
    {
      name: "signed-by-another-key",
      base: "asset",
      signature: toHex(signOutput(alice.ed25519.privateKey, forgedAsset)),
      error: "authentication-failed",
    },
    {
      name: "another-sealed-key",
      base: "asset",
      sealedKey: toHex(otherSealedKey),
      error: "authentication-failed",
    },
    { name: "another-object", base: "asset", objectId: ids.other, error: "authentication-failed" },
    {
      name: "another-revision",
      base: "annotation-payload",
      revision: 2,
      error: "authentication-failed",
    },
    { name: "another-epoch", base: "asset", epoch: 1, error: "authentication-failed" },
    {
      name: "another-content",
      base: "annotation-payload",
      content: toHex(seeded("v1.1 operator payload", 120)),
      error: "authentication-failed",
    },
    {
      name: "another-type",
      base: "job-log",
      type: "annotation-payload",
      error: "authentication-failed",
    },
    { name: "another-root", base: "asset", root: toHex(otherRoot), error: "authentication-failed" },
    { name: "another-processor", base: "asset", processorId: ids.other, error: "rejected" },
    {
      name: "flipped-signature-bit",
      base: "asset",
      signature: toHex(Uint8Array.from(assetSignature, (b, i) => (i === 10 ? b ^ 1 : b))),
      error: "authentication-failed",
    },
    {
      name: "short-sealed-key",
      base: "asset",
      sealedKey: toHex(otherSealedKey.subarray(0, 79)),
      error: "invalid-argument",
    },
    {
      name: "version-2-read-as-version-1",
      base: "asset-v2",
      statementHash: null,
      error: "authentication-failed",
    },
    {
      name: "version-1-read-as-version-2",
      base: "asset",
      statementHash: toHex(jobStatementHash),
      error: "authentication-failed",
    },
    {
      name: "another-statement",
      base: "annotation-payload-v2",
      statementHash: toHex(statementHash(fromHex(jobFullProject.statement))),
      error: "authentication-failed",
    },
    {
      name: "short-statement-hash",
      base: "job-log-v2",
      statementHash: toHex(jobStatementHash.subarray(0, 31)),
      error: "invalid-argument",
    },
    {
      name: "entity-meta-another-revision",
      base: "entity-meta-series-v2",
      revision: 1,
      error: "authentication-failed",
    },
    {
      name: "entity-meta-another-content",
      base: "entity-meta-series-v2",
      content: toHex(seeded("v1.8 operator series meta", 140)),
      error: "authentication-failed",
    },
    {
      name: "entity-meta-another-series",
      base: "entity-meta-series-v2",
      objectId: ids.other,
      error: "authentication-failed",
    },
    {
      name: "entity-meta-read-as-asset",
      base: "entity-meta-asset-v2",
      type: "asset",
      error: "authentication-failed",
    },
    {
      name: "asset-read-as-entity-meta",
      base: "asset-v2",
      type: "entity-meta",
      error: "authentication-failed",
    },
    {
      name: "after-removal",
      base: "asset-v2",
      epoch: 3,
      sealedKey: toHex(afterRemoval.sealedKey),
      signature: toHex(signOutput(processorKeys.ed25519.privateKey, afterRemoval)),
      error: "rejected",
    },
  ],
});

// Trust anchors of a processor's first replay (§14.2).

const mallory = identity("mallory");
const malloryId = "0190f8a6-6000-7000-8000-00000000bad1";
const aliceId = log.people.alice?.userId ?? "";
const forged: { record: Uint8Array; signature: Uint8Array }[] = [];
async function forge(body: RecordBody) {
  const last = forged.at(-1);
  const signed = signRecord(mallory.ed25519.privateKey, {
    projectId: project,
    seq: forged.length + 1,
    previous: last ? await recordHash(last.record) : new Uint8Array(32),
    signer: malloryId,
    ...body,
  } as LogRecord);
  forged.push(signed);
}
// The operator's own history: its genesis, the real admin's public keys made an admin, the
// processor registered with its real public keys, and an epoch key of its own.
await forge({
  type: "genesis",
  x25519: mallory.x25519.publicKey,
  ed25519: mallory.ed25519.publicKey,
});
await forge({
  type: "invitation",
  invitationId: "0190f8a6-6000-7000-8000-000000000001",
  email: "alice@example.org",
  role: "admin",
});
await forge({
  type: "member-key",
  userId: aliceId,
  invitationId: "0190f8a6-6000-7000-8000-000000000001",
  x25519: alice.x25519.publicKey,
  ed25519: alice.ed25519.publicKey,
});
await forge({
  type: "processor",
  processorId: log.processor.processorId,
  entryId: "totalseg",
  descriptorSha256: seeded("v1.1 descriptor", 32),
  x25519: processorKeys.x25519.publicKey,
  ed25519: processorKeys.ed25519.publicKey,
  access: "full-project",
});
await forge({ type: "epoch", epoch: 1, publicKey: publicKeyOf(seeded("v1.1 operator epoch", 32)) });
const forgedState = await replayLog(project, forged);
const forgedHex = forged.map((e) => ({ record: toHex(e.record), signature: toHex(e.signature) }));
const bob = log.people.bob?.ed25519 ?? "";
write("log-anchors.json", {
  description:
    "YGG1 1.1 trust anchors of a processor's first replay (specs/ygg1 §14.2, §9.1). A vector replays from seq 1 either the first `prefix` entries of keys-log.json or its own `entries` (an operator's forged history of the same project ID), against a `root` anchor and/or an `anchorSigner` (an admin's Ed25519 key). A positive vector expects the replayed `root`; a negative one `error`.",
  forgedEntries: forgedHex,
  positive: [
    { name: "root", prefix: entries.length, root: toHex(root), expectRoot: toHex(root) },
    {
      name: "creator-key",
      prefix: entries.length,
      anchorSigner: log.people.alice?.ed25519,
      expectRoot: toHex(root),
    },
    { name: "later-admin-key", prefix: entries.length, anchorSigner: bob, expectRoot: toHex(root) },
    {
      name: "admin-key-after-reset",
      prefix: entries.length,
      anchorSigner: log.bobAfterReset.ed25519,
      expectRoot: toHex(root),
    },
    {
      name: "forged-history-without-anchor",
      entries: "forged",
      expectRoot: toHex(forgedState.root),
    },
  ],
  negative: [
    { name: "another-root", prefix: entries.length, root: toHex(otherRoot), error: "rejected" },
    {
      name: "key-that-never-signed",
      prefix: entries.length,
      anchorSigner: log.people.carol?.ed25519,
      error: "rejected",
    },
    {
      name: "processor-key",
      prefix: entries.length,
      anchorSigner: log.processor.ed25519,
      error: "rejected",
    },
    { name: "admin-before-signing", prefix: 6, anchorSigner: bob, error: "rejected" },
    { name: "forged-history-real-root", entries: "forged", root: toHex(root), error: "rejected" },
    {
      name: "forged-history-real-admin-key",
      entries: "forged",
      anchorSigner: log.people.alice?.ed25519,
      error: "rejected",
    },
    {
      name: "short-anchor-key",
      prefix: entries.length,
      anchorSigner: toHex(root.subarray(0, 31)),
      error: "invalid-argument",
    },
  ],
});

// Job parameters' hash (§4.2; review finding L20): HMAC under the parameters' derived key.
const parameterIds = [
  "0190f8a6-4000-7000-8000-000000000003",
  "0190f8a6-4000-7000-8000-000000000004",
  "0190f8a6-4000-7000-8000-000000000005",
];
const parameterTexts = ['{"threshold":300}', "{}", '{"organs":["liver","spleen"],"fast":true}'];
write("parameters-hash.json", {
  description:
    'YGG1 1.1 job parameters (specs/ygg1 §4.2, §9.1): `key` is the `job-parameters` object key derived from `epochSecret` and `parametersId`; `parametersHash` is HMAC-SHA256(key, "YGG1 parameters-hash" ‖ plaintext). `sha256` is the plain SHA-256 of the plaintext that processors stated before 1.1, which a reader MUST NOT accept. `noParameters` is the hash of a job without parameters.',
  epochSecret: toHex(epochSecret),
  noParameters: NO_PARAMETERS_HASH,
  positive: parameterIds.map((parametersId, i) => {
    const plaintext = new TextEncoder().encode(parameterTexts[i]);
    const key = deriveObjectKey(epochSecret, parametersId);
    return {
      name: `parameters-${i}`,
      parametersId,
      key: toHex(key),
      plaintext: toHex(plaintext),
      parametersHash: parametersHash(key, plaintext),
      sha256: toHex(sha256(plaintext)),
    };
  }),
});

// Annotation signatures (§6.5, YGG1 1.7), verified against the state keys-log.json
// replays to: alice and bob are members (bob with his keys after the reset, his old key retired
// at epoch 2), carol was removed at epoch 1, dave never joined.

const annotationIds = {
  annotation: "0190f8a6-9000-7000-8000-000000000001",
  consensus: "0190f8a6-9000-7000-8000-000000000002",
  region: "0190f8a6-9000-7000-8000-000000000003",
  inputA: "0190f8a6-9000-7000-8000-00000000000a",
  inputB: "0190f8a6-9000-7000-8000-00000000000b",
};
const annotationPayload = seeded("v1.7 annotation payload", 121);
const otherPayload = seeded("v1.7 another payload", 121);
interface AnnotationFieldsJson {
  signer: string;
  author: string;
  annotationId: string;
  revision: number;
  epoch: number;
  context: { projectId: string; targetKind: string; targetId: string; task: string };
  consensus: string | null;
  derivedFrom: string[];
  payload: string;
}
const annotationFields = (over: Partial<AnnotationFieldsJson> = {}): AnnotationFieldsJson => ({
  signer: signers.alice.userId,
  author: over.signer ?? signers.alice.userId,
  annotationId: annotationIds.annotation,
  revision: 2,
  epoch: 3,
  context: {
    projectId: log.projectId,
    targetKind: "series",
    targetId: ids.series,
    task: "grade@4",
  },
  consensus: null,
  derivedFrom: [],
  payload: toHex(annotationPayload),
  ...over,
});
const annotationOf = (f: AnnotationFieldsJson): AnnotationSignature => ({
  root,
  signer: f.signer,
  author: f.author,
  annotationId: f.annotationId,
  revision: f.revision,
  epoch: f.epoch,
  context: f.context as AnnotationSignature["context"],
  consensus: f.consensus,
  derivedFrom: f.derivedFrom,
  payload: fromHex(f.payload),
});
function annotationVector(
  name: string,
  signer: Signer,
  over: Partial<AnnotationFieldsJson> = {},
  current = true,
  admin = signer === "bob",
) {
  const fields = annotationFields({ signer: signers[signer].userId, ...over });
  const signature = signAnnotation(signers[signer].keys.ed25519.privateKey, annotationOf(fields));
  const { root: _, ...unrooted } = annotationOf(fields);
  const verified = verifyAnnotation(state, unrooted, signature);
  if (verified.current !== current || verified.admin !== admin) {
    throw new Error(`annotation vector ${name}`);
  }
  return {
    name,
    seed: toHex(signers[signer].keys.ed25519.privateKey),
    fields,
    message: toHex(annotationMessage(annotationOf(fields))),
    signature: toHex(signature),
    current,
    admin,
  };
}
const annotationPositive = [
  annotationVector("reader", "alice"),
  annotationVector("consensus", "bob", {
    annotationId: annotationIds.consensus,
    revision: 1,
    consensus: "majority-vote",
    // Listed out of ID order: the message sorts them.
    derivedFrom: [annotationIds.inputB, annotationIds.inputA],
  }),
  annotationVector("region", "alice", {
    annotationId: annotationIds.region,
    revision: 1,
    context: {
      projectId: log.projectId,
      targetKind: "annotation",
      targetId: annotationIds.annotation,
      task: "margin@4",
    },
  }),
  // An admin's manifest edit migrated alice's annotation: bob signs, alice stays its author.
  annotationVector("migrated", "bob", { revision: 3, author: signers.alice.userId }),
  annotationVector("retired-key-before-the-change", "bobOldKey", { epoch: 2 }, false),
  annotationVector("removed-member-before-removal", "carol", { epoch: 1 }, false),
  // YGG1 1.15: a migration counts when its signer was an admin at its epoch and manifest version.
  ...[
    { name: "migrated-while-an-admin", epoch: 2, task: "grade@2", admin: true },
    { name: "migrated-in-an-epoch-after-the-demotion", epoch: 3, task: "grade@2", admin: false },
    { name: "migrated-to-a-version-after-the-demotion", epoch: 2, task: "grade@3", admin: false },
  ].map(({ name, epoch, task, admin }) =>
    annotationVector(
      name,
      "alice",
      { author: signers.carol.userId, epoch, context: { ...annotationFields().context, task } },
      true,
      admin,
    ),
  ),
  annotationVector(
    "migrated-with-an-admin-key-replaced-since",
    "bobOldKey",
    {
      author: signers.alice.userId,
      epoch: 2,
      context: { ...annotationFields().context, task: "grade@2" },
    },
    false,
    true,
  ),
];
const annotationSigned = (signer: Signer, over: Partial<AnnotationFieldsJson> = {}) =>
  toHex(
    signAnnotation(
      signers[signer].keys.ed25519.privateKey,
      annotationOf(annotationFields({ signer: signers[signer].userId, ...over })),
    ),
  );
const readerSignature = annotationPositive[0]?.signature ?? "";
const annotationNegative = [
  {
    name: "retired-key-after-the-change",
    base: "reader",
    fields: { signer: signers.bob.userId, author: signers.bob.userId, epoch: 3 },
    signature: annotationSigned("bobOldKey", { epoch: 3 }),
    error: "authentication-failed",
  },
  {
    name: "removed-member-after-removal",
    base: "reader",
    fields: { signer: signers.carol.userId, author: signers.carol.userId, epoch: 2 },
    signature: annotationSigned("carol", { epoch: 2 }),
    error: "rejected",
  },
  {
    name: "never-a-member",
    base: "reader",
    fields: { signer: signers.dave.userId, author: signers.dave.userId },
    signature: annotationSigned("dave"),
    error: "rejected",
  },
  {
    name: "another-signer-named",
    base: "reader",
    fields: { signer: signers.bob.userId, author: signers.bob.userId },
    error: "authentication-failed",
  },
  {
    name: "another-author",
    base: "reader",
    fields: { author: signers.bob.userId },
    error: "authentication-failed",
  },
  {
    name: "migration-presented-as-the-signer-s-own",
    base: "migrated",
    fields: { author: signers.bob.userId },
    error: "authentication-failed",
  },
  {
    name: "another-annotation",
    base: "reader",
    fields: { annotationId: annotationIds.consensus },
    error: "authentication-failed",
  },
  {
    name: "another-revision",
    base: "reader",
    fields: { revision: 3 },
    error: "authentication-failed",
  },
  { name: "another-epoch", base: "reader", fields: { epoch: 2 }, error: "authentication-failed" },
  {
    name: "another-target",
    base: "reader",
    fields: {
      context: { ...annotationFields().context, targetKind: "study", targetId: ids.study },
    },
    error: "authentication-failed",
  },
  {
    name: "another-task",
    base: "reader",
    fields: { context: { ...annotationFields().context, task: "grade@5" } },
    error: "authentication-failed",
  },
  {
    name: "another-project",
    base: "reader",
    fields: { context: { ...annotationFields().context, projectId: ids.otherProject } },
    error: "authentication-failed",
  },
  {
    name: "another-payload",
    base: "reader",
    fields: { payload: toHex(otherPayload) },
    error: "authentication-failed",
  },
  {
    name: "presented-as-consensus",
    base: "reader",
    fields: { consensus: "majority-vote" },
    error: "authentication-failed",
  },
  {
    name: "consensus-presented-as-reader",
    base: "consensus",
    fields: { consensus: null },
    error: "authentication-failed",
  },
  {
    name: "an-input-dropped",
    base: "consensus",
    fields: { derivedFrom: [annotationIds.inputA] },
    error: "authentication-failed",
  },
  { name: "another-root", base: "reader", root: toHex(otherRoot), error: "authentication-failed" },
  {
    name: "flipped-signature",
    base: "reader",
    signature: flipHex(readerSignature, 5),
    error: "authentication-failed",
  },
  {
    name: "short-signature",
    base: "reader",
    signature: readerSignature.slice(0, -2),
    error: "authentication-failed",
  },
];
const annotationInvalid = [
  { name: "revision-zero", fields: { revision: 0 } },
  { name: "epoch-zero", fields: { epoch: 0 } },
  { name: "bad-consensus-rule", fields: { consensus: "Majority" } },
  {
    name: "derived-from-twice",
    fields: { derivedFrom: [annotationIds.inputA, annotationIds.inputA] },
  },
  {
    name: "bad-task-ref",
    fields: { context: { ...annotationFields().context, task: "grade" } },
  },
  {
    name: "bad-target-kind",
    fields: { context: { ...annotationFields().context, targetKind: "region" } },
  },
];
for (const n of annotationNegative) {
  const base = annotationPositive.find((p) => p.name === n.base);
  if (!base) throw new Error(n.name);
  const fields = { ...base.fields, ...(n.fields ?? {}) } as AnnotationFieldsJson;
  const { root: _, ...unrooted } = annotationOf(fields);
  const checked = n.root ? { ...state, root: fromHex(n.root) } : state;
  const code = (() => {
    try {
      verifyAnnotation(checked, unrooted, fromHex(n.signature ?? base.signature));
      return "no error";
    } catch (e) {
      return (e as { code?: string }).code;
    }
  })();
  if (code !== n.error) throw new Error(`${n.name}: ${code}`);
}
for (const n of annotationInvalid) {
  const code = (() => {
    try {
      annotationMessage(annotationOf(annotationFields(n.fields as Partial<AnnotationFieldsJson>)));
      return "no error";
    } catch (e) {
      return (e as { code?: string }).code;
    }
  })();
  if (code !== "invalid-argument") throw new Error(`${n.name}: ${code}`);
}
write("annotation-signatures.json", {
  description:
    "YGG1 1.7 annotation signatures (specs/ygg1 §6.5, §9.4); `author` is the annotation's author, the signer's own ID except for a migrated revision; verified against the state keys-log.json's entries replay to (`root` that state's root): alice and bob are members, bob with his keys after the reset (his old key retired at epoch 2), carol was removed at epoch 1 (her key retired then), dave never joined. A positive vector's `fields` (with `root`) give `message`; the signer's `seed` signs it to `signature`, which verifies under the signer's current key when `current`, else under a retired key. A negative vector verifies `base` with `fields` merged over the base's (or `root` replacing the state's root, or `signature` replacing the base's) and expects `error`. `invalid` lists fields merged over the reader vector's that an encoder MUST refuse (`invalid-argument`).",
  root: toHex(root),
  positive: annotationPositive,
  negative: annotationNegative,
  invalid: annotationInvalid,
});
