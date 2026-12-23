import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { fromHex, toHex } from "../scripts/vector-util.ts";
import {
  decodeExportStatement,
  decodeJobStatement,
  type ExportStatement,
  encodeExportStatement,
  encodeJobStatement,
  type GrantsDigest,
  grantsDigest,
  type JobStatement,
  type LogState,
  ready,
  replayLog,
  type StatementParameters,
  type StatementTarget,
  signExportStatement,
  signJobStatement,
  statementParameters,
  verifyExportStatement,
  verifyJobStatement,
  Ygg1Error,
} from "../src/index.ts";

// The signed statements of YGG1 1.3 (specs/ygg1 §6.3, vectors statements.json), checked by both
// reference implementations.

function load<T>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`../../../specs/ygg1/vectors/${name}`, import.meta.url), "utf8"),
  ) as T;
}

interface HexParameters {
  id: string;
  epoch: number;
  sha256: string;
}
interface HexGrant {
  objectId: string;
  epoch: number;
  key: string;
}
interface ExportFields {
  exportId: string;
  signer: string;
  workerId: string;
  destination: string;
  days: number;
  parameters: HexParameters;
}
interface JobFields {
  jobId: string;
  signer: string;
  processorId: string;
  targets: StatementTarget[];
  parameters: HexParameters | null;
  grants: HexGrant[] | null;
  grantsDigest: { count: number; sha256: string } | null;
}
interface Positive<F> {
  name: string;
  seed: string;
  fields: F;
  statement: string;
  signature: string;
}
interface Negative<F> {
  name: string;
  base: string;
  expected?: Partial<F>;
  root?: string;
  statement?: string;
  signature?: string;
  error: string;
}
const v = load<{
  root: string;
  exportParametersCiphertext: string;
  jobParametersCiphertext: string;
  export: { positive: Positive<ExportFields>[]; negative: Negative<ExportFields>[] };
  job: { positive: Positive<JobFields>[]; negative: Negative<JobFields>[] };
  invalid: {
    export: { name: string; fields: Partial<ExportFields> }[];
    job: { name: string; fields: Partial<JobFields> }[];
    grants: { name: string; grants: HexGrant[] }[];
  };
}>("statements.json");
const log = load<{ projectId: string; entries: { record: string; signature: string }[] }>(
  "keys-log.json",
);

const parametersOf = (p: HexParameters): StatementParameters => ({
  id: p.id,
  epoch: p.epoch,
  sha256: fromHex(p.sha256),
});
const digestOf = (d: { count: number; sha256: string } | null): GrantsDigest | null =>
  d === null ? null : { count: d.count, sha256: fromHex(d.sha256) };
const exportOf = (f: ExportFields): ExportStatement => ({
  root: fromHex(v.root),
  exportId: f.exportId,
  signer: f.signer,
  workerId: f.workerId,
  destination: f.destination,
  days: f.days,
  parameters: parametersOf(f.parameters),
});
const jobOf = (f: JobFields): JobStatement => ({
  root: fromHex(v.root),
  jobId: f.jobId,
  signer: f.signer,
  processorId: f.processorId,
  targets: f.targets,
  parameters: f.parameters === null ? null : parametersOf(f.parameters),
  grants: digestOf(f.grantsDigest),
});

function byName<T extends { name: string }>(list: T[], name: string): T {
  const found = list.find((x) => x.name === name);
  if (!found) throw new Error(`no vector ${name}`);
  return found;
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

let state: LogState;
beforeAll(async () => {
  await ready();
  state = await replayLog(
    log.projectId,
    log.entries.map((e) => ({ record: fromHex(e.record), signature: fromHex(e.signature) })),
  );
});

describe("export statements (§6.3)", () => {
  test("the parameters are the ciphertext's", () => {
    const [first] = v.export.positive;
    const p = first?.fields.parameters as HexParameters;
    const computed = statementParameters({
      id: p.id,
      epoch: p.epoch,
      ciphertext: fromHex(v.exportParametersCiphertext),
    });
    expect(toHex(computed.sha256)).toBe(p.sha256);
  });

  test.each(v.export.positive)("$name encodes, signs and verifies", (p) => {
    const fields = exportOf(p.fields);
    expect(toHex(encodeExportStatement(fields))).toBe(p.statement);
    const signed = signExportStatement(fromHex(p.seed), fields);
    expect(toHex(signed.signature)).toBe(p.signature);
    const decoded = decodeExportStatement(fromHex(p.statement));
    expect(toHex(encodeExportStatement(decoded))).toBe(p.statement);
    const { root: _, signer: __, ...expected } = fields;
    const verified = verifyExportStatement(
      state,
      { statement: fromHex(p.statement), signature: fromHex(p.signature) },
      expected,
    );
    expect(verified.signer).toBe(p.fields.signer);
  });

  test.each(v.export.negative)("$name fails with $error", async (n) => {
    const base = byName(v.export.positive, n.base);
    const fields = exportOf({ ...base.fields, ...n.expected });
    const { root: _, signer: __, ...expected } = fields;
    const s = n.root ? { ...state, root: fromHex(n.root) } : state;
    const signed = {
      statement: fromHex(n.statement ?? base.statement),
      signature: fromHex(n.signature ?? base.signature),
    };
    expect(await errorCode(() => verifyExportStatement(s, signed, expected))).toBe(n.error);
  });

  test.each(v.invalid.export)("an encoder refuses $name", async (n) => {
    const base = v.export.positive[0] as Positive<ExportFields>;
    const fields = exportOf({ ...base.fields, ...n.fields });
    expect(await errorCode(() => encodeExportStatement(fields))).toBe("invalid-argument");
  });
});

describe("an export of a former admin (§6.3, 1.15)", () => {
  // In keys-log.json alice was an admin until epoch 2 and is a member since, under the same key.
  const alice = load<{ positive: { name: string; seed: string; fields: { signer: string } }[] }>(
    "annotation-signatures.json",
  ).positive.find((p) => p.name === "reader");

  test.each([
    ["an open project, parameters of her last epoch as an admin", true, 2, "no error"],
    ["an open project, parameters of a later epoch", true, 3, "rejected"],
    ["an end-to-end encrypted project", false, 2, "rejected"],
  ])("%s", async (_, open, epoch, error) => {
    if (!alice) throw new Error("no vector");
    const base = exportOf((v.export.positive[0] as Positive<ExportFields>).fields);
    const { root, ...fields } = { ...base, parameters: { ...base.parameters, epoch } };
    const signer = alice.fields.signer;
    const signed = signExportStatement(fromHex(alice.seed), { root, ...fields, signer });
    const s = { ...state, escrow: open ? new Uint8Array(32) : null };
    expect(await errorCode(() => verifyExportStatement(s, signed, fields))).toBe(error);
  });
});

describe("job statements (§6.3)", () => {
  test.each(v.job.positive)("$name encodes, signs and verifies", (p) => {
    const fields = jobOf(p.fields);
    if (p.fields.grants) {
      const digest = grantsDigest(
        p.fields.grants.map((g) => ({ ...g, key: fromHex(g.key) })).reverse(),
      );
      expect({ count: digest.count, sha256: toHex(digest.sha256) }).toEqual(p.fields.grantsDigest);
    }
    expect(toHex(encodeJobStatement(fields))).toBe(p.statement);
    const signed = signJobStatement(fromHex(p.seed), fields);
    expect(toHex(signed.signature)).toBe(p.signature);
    expect(toHex(encodeJobStatement(decodeJobStatement(fromHex(p.statement))))).toBe(p.statement);
    const { root: _, signer: __, ...expected } = fields;
    const verified = verifyJobStatement(
      state,
      { statement: fromHex(p.statement), signature: fromHex(p.signature) },
      { ...expected, targets: [...expected.targets].reverse() },
    );
    expect(verified.signer).toBe(p.fields.signer);
  });

  test.each(v.job.negative)("$name fails with $error", async (n) => {
    const base = byName(v.job.positive, n.base);
    const fields = jobOf({ ...base.fields, ...n.expected });
    const { root: _, signer: __, ...expected } = fields;
    const s = n.root ? { ...state, root: fromHex(n.root) } : state;
    const signed = {
      statement: fromHex(n.statement ?? base.statement),
      signature: fromHex(n.signature ?? base.signature),
    };
    expect(await errorCode(() => verifyJobStatement(s, signed, expected))).toBe(n.error);
  });

  test.each(v.invalid.job)("an encoder refuses $name", async (n) => {
    const base = v.job.positive[0] as Positive<JobFields>;
    expect(await errorCode(() => encodeJobStatement(jobOf({ ...base.fields, ...n.fields })))).toBe(
      "invalid-argument",
    );
  });

  test.each(v.invalid.grants)("the grants digest refuses $name", async (n) => {
    const grants = n.grants.map((g) => ({ ...g, key: fromHex(g.key) }));
    expect(await errorCode(() => grantsDigest(grants))).toBe("invalid-argument");
  });
});

describe("one ID namespace per log (§14.1, R1-M2)", () => {
  test("a removed member may join again under their user ID, never as another kind", async () => {
    const { generateIdentity, signRecord, recordHash, uuidv7 } = await import("../src/index.ts");
    const projectId = uuidv7();
    const admin = generateIdentity();
    const adminId = uuidv7();
    const bob = generateIdentity();
    const bobId = uuidv7();
    const records: { record: Uint8Array; signature: Uint8Array }[] = [];
    const keys = (id: typeof bob) => ({
      x25519: id.x25519.publicKey,
      ed25519: id.ed25519.publicKey,
    });
    const append = async (body: Record<string, unknown>) => {
      const last = records.at(-1);
      records.push(
        signRecord(admin.ed25519.privateKey, {
          projectId,
          seq: records.length + 1,
          previous: last ? await recordHash(last.record) : new Uint8Array(32),
          signer: adminId,
          ...body,
        } as never),
      );
    };
    await append({ type: "genesis", ...keys(admin) });
    await append({ type: "epoch", epoch: 1, publicKey: new Uint8Array(32).fill(9) });
    const first = uuidv7();
    await append({ type: "invitation", invitationId: first, email: "b@x.org", role: "annotator" });
    await append({ type: "member-key", userId: bobId, invitationId: first, ...keys(bob) });
    await append({ type: "removal", subjectId: bobId });
    const second = uuidv7();
    await append({ type: "invitation", invitationId: second, email: "b@x.org", role: "viewer" });
    await append({ type: "member-key", userId: bobId, invitationId: second, ...keys(bob) });
    const processorId = uuidv7();
    await append({
      type: "processor",
      processorId,
      entryId: "seg",
      descriptorSha256: new Uint8Array(32),
      ...keys(bob),
      access: "full-project",
    });
    await append({ type: "removal", subjectId: processorId });
    const state = await replayLog(projectId, records);
    expect(state.members.get(bobId)?.role).toBe("viewer");
    expect(state.formerMembers.get(bobId)).toBe(5);
    expect(state.processors.get(processorId)).toMatchObject({ active: false, removedEpoch: 1 });
    // Bob's user ID as a processor ID: refused, whatever the order.
    await append({
      type: "processor",
      processorId: bobId,
      entryId: "seg",
      descriptorSha256: new Uint8Array(32),
      ...keys(bob),
      access: "per-job",
    });
    expect(await errorCode(() => replayLog(projectId, records))).toBe("rejected");
  });
});
