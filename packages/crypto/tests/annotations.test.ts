import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { fromHex, toHex } from "../scripts/vector-util.ts";
import {
  type AnnotationSignature,
  annotationMessage,
  type LogState,
  ready,
  replayLog,
  signAnnotation,
  verifyAnnotation,
  Ygg1Error,
} from "../src/index.ts";

// Annotation signatures of YGG1 1.7 (specs/ygg1 §6.5, vectors annotation-signatures.json),
// checked by both reference implementations.

function load<T>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`../../../specs/ygg1/vectors/${name}`, import.meta.url), "utf8"),
  ) as T;
}

interface Fields {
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
interface Positive {
  name: string;
  seed: string;
  fields: Fields;
  message: string;
  signature: string;
  current: boolean;
  admin: boolean;
}
interface Negative {
  name: string;
  base: string;
  fields?: Partial<Fields>;
  root?: string;
  signature?: string;
  error: string;
}
interface Vectors {
  root: string;
  positive: Positive[];
  negative: Negative[];
  invalid: { name: string; fields: Partial<Fields> }[];
}
interface LogVectors {
  projectId: string;
  people: Record<string, { userId: string; ed25519: string }>;
  bobAfterReset: { ed25519: string };
  entries: { record: string; signature: string }[];
}

const V = load<Vectors>("annotation-signatures.json");
const LOG = load<LogVectors>("keys-log.json");
let state: LogState;

beforeAll(async () => {
  await ready();
  state = await replayLog(
    LOG.projectId,
    LOG.entries.map((e) => ({ record: fromHex(e.record), signature: fromHex(e.signature) })),
  );
});

const signed = (f: Fields, root: Uint8Array): AnnotationSignature => ({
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
const unrooted = (f: Fields) => {
  const { root: _, ...rest } = signed(f, new Uint8Array(32));
  return rest;
};

function code(run: () => unknown): string {
  try {
    run();
    return "no error";
  } catch (error) {
    if (error instanceof Ygg1Error) return error.code;
    throw error;
  }
}

describe("replay retires keys (§14.1, 1.7)", () => {
  test("a key change and a removal retire the key with the current epoch", () => {
    const bob = LOG.people.bob?.userId ?? "";
    const carol = LOG.people.carol?.userId ?? "";
    expect(state.retiredKeys.get(bob)?.map((k) => [toHex(k.ed25519), k.untilEpoch])).toEqual([
      [LOG.people.bob?.ed25519, 2],
    ]);
    expect(state.retiredKeys.get(carol)?.map((k) => [toHex(k.ed25519), k.untilEpoch])).toEqual([
      [LOG.people.carol?.ed25519, 1],
    ]);
    expect(state.retiredKeys.has(LOG.people.alice?.userId ?? "")).toBe(false);
  });
});

describe("replay keeps former admins (§14.1, 1.15)", () => {
  test("a demotion and an admin's key change end the key with the epoch and manifest", () => {
    const former = [...state.formerAdmins].map(([id, keys]) => [
      id,
      keys.map((k) => [toHex(k.ed25519), k.untilEpoch, k.untilManifest]),
    ]);
    expect(former).toEqual([
      [LOG.people.bob?.userId, [[LOG.people.bob?.ed25519, 2, 2]]],
      [LOG.people.alice?.userId, [[LOG.people.alice?.ed25519, 2, 2]]],
    ]);
  });
});

describe("annotation signatures (§6.5)", () => {
  test.each(V.positive)("$name", (v) => {
    const root = fromHex(V.root);
    expect(toHex(annotationMessage(signed(v.fields, root)))).toBe(v.message);
    expect(toHex(signAnnotation(fromHex(v.seed), signed(v.fields, root)))).toBe(v.signature);
    expect(verifyAnnotation(state, unrooted(v.fields), fromHex(v.signature))).toEqual({
      current: v.current,
      admin: v.admin,
    });
  });

  test.each(V.negative)("$name", (n) => {
    const base = V.positive.find((p) => p.name === n.base);
    if (!base) throw new Error(n.base);
    const fields = { ...base.fields, ...n.fields } as Fields;
    const checked = n.root ? { ...state, root: fromHex(n.root) } : state;
    expect(
      code(() =>
        verifyAnnotation(checked, unrooted(fields), fromHex(n.signature ?? base.signature)),
      ),
    ).toBe(n.error);
  });

  test.each(V.invalid)("encoder refuses $name", (n) => {
    const base = V.positive[0];
    if (!base) throw new Error("no vectors");
    const fields = { ...base.fields, ...n.fields } as Fields;
    expect(code(() => annotationMessage(signed(fields, fromHex(V.root))))).toBe("invalid-argument");
  });
});
