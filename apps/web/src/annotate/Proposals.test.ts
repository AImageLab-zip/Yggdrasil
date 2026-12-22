import { uuidv7 } from "@yggdrasil/crypto";
import type { Task } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import { type Annotation, type ItemStage, isGroundTruth, type OpenedAnnotation } from "./api.ts";
import {
  adoptableByAuthor,
  correctable,
  derivesAny,
  jobFrames,
  processorAnswers,
  processorProposals,
} from "./Proposals.tsx";

const video = uuidv7();
// Annotation IDs in the order made (UUIDv7s of one millisecond need not sort so).
let made = 0;
const nextId = () => `0192f000-0000-7000-8000-${(++made).toString(16).padStart(12, "0")}`;

function mask(
  frame: number | null,
  {
    job = "job-a",
    task = "tissue",
    target = video,
    processor = true,
    deleted = false,
    readable = true,
  }: {
    job?: string;
    task?: string;
    target?: string;
    processor?: boolean;
    deleted?: boolean;
    readable?: boolean;
  } = {},
): OpenedAnnotation {
  const row = {
    id: nextId(),
    task: `${task}@1`,
    type: "ygg.segmentation.labelmap@1",
    target: { kind: "asset", id: target },
    status: processor ? "proposal" : "draft",
    revision: 1,
    deletedAt: deleted ? "2026-10-27T10:00:00Z" : null,
    frame,
    provenance: processor
      ? { actor: { kind: "processor", id: "sam2", version: "1.0.0" }, method: "automatic", job }
      : { actor: { kind: "user", id: uuidv7() }, method: "manual" },
  } as unknown as Annotation;
  return readable ? { row, body: { segments: [] } } : { row, error: "unreadable" };
}

describe("a propagation's frames", () => {
  it("lists one mask per frame of the same job, task and target, in frame order", () => {
    const first = mask(10);
    const earlier = mask(0);
    const replaced = mask(20);
    const newer = mask(20);
    const all = [
      first,
      replaced,
      earlier,
      newer,
      // Another job's, another task's, another video's, a member's, a deleted one, one that
      // does not open, and a mask of no frame: none of them.
      mask(30, { job: "job-b" }),
      mask(30, { task: "organs" }),
      mask(30, { target: uuidv7() }),
      mask(30, { processor: false }),
      mask(30, { deleted: true }),
      mask(30, { readable: false }),
      mask(null),
    ];
    expect(jobFrames(all, first)).toEqual([earlier, first, newer]);
    expect(jobFrames(all, newer)).toEqual([earlier, first, newer]);
  });

  it("lists a processor's runs latest first", () => {
    const first = mask(10, { job: "job-a" });
    const second = mask(10, { job: "job-b" });
    const list = processorProposals([first, second], "tissue", video, 10);
    expect(list).toEqual([second, first]);
  });

  it("has none for a member's mask or a mask of no frame", () => {
    const member = mask(10, { processor: false });
    const still = mask(null);
    expect(jobFrames([member, still, mask(10)], member)).toEqual([]);
    expect(jobFrames([member, still, mask(10)], still)).toEqual([]);
  });
});

function reading(id: string, user: string, extra: Partial<Annotation> = {}): OpenedAnnotation {
  const row = {
    id,
    task: "grade@1",
    type: "ygg.classification.ordinal@1",
    target: { kind: "series", id: "s1" },
    status: "submitted",
    revision: 1,
    modified: "2026-10-11T10:00:00Z",
    deletedAt: null,
    seriesId: "s1",
    siteId: "site",
    consensus: null,
    correction: false,
    reference: false,
    published: false,
    provenance: { actor: { kind: "user", id: user }, method: "manual" },
    ...extra,
  } as unknown as Annotation;
  return { row, body: { value: "g1" } };
}

const task = {
  id: "grade",
  name: "Grade",
  type: "ygg.classification.ordinal@1",
  level: "series",
  readers: 2,
  correction: true,
} as unknown as Task;
const split = { ...task, split: { design: "overlap", overlap: 0, seed: 1 } } as Task;
const stage = (value: Partial<ItemStage>): ItemStage => ({
  task: "grade",
  targetId: "s1",
  stage: null,
  corrects: true,
  readers: 1,
  ...value,
});

describe("the readers' annotations to correct", () => {
  const one = [reading("a1", "u1")];
  const two = [...one, reading("a2", "u2")];

  it("waits for the task's readers without a split", () => {
    expect(correctable(one, task, "s1", "me")).toEqual([]);
    expect(correctable(two, task, "s1", "me").map(({ row }) => row.id)).toEqual(["a1", "a2"]);
    // A reader of the item corrects nothing.
    expect(correctable(two, task, "s1", "u1")).toEqual([]);
  });

  it("asks the server who corrects an item of a split task, and its readers", () => {
    // Not answered yet: nothing.
    expect(correctable(one, split, "s1", "me")).toEqual([]);
    // The split's readers of the item, not the task's `readers`.
    expect(correctable(one, split, "s1", "me", undefined, stage({})).length).toBe(1);
    expect(correctable(one, split, "s1", "me", undefined, stage({ readers: 2 }))).toEqual([]);
    // Not the item's corrector (another is assigned), or one of its readers.
    expect(correctable(one, split, "s1", "me", undefined, stage({ corrects: false }))).toEqual([]);
    expect(
      correctable(one, split, "s1", "me", undefined, stage({ stage: "reader", corrects: false })),
    ).toEqual([]);
  });
});

describe("community correction (derive: any)", () => {
  const shapes = {
    id: "grade",
    name: "Teeth",
    type: "ygg.geometry.polygon@1",
    level: "asset",
    independent: false,
    derive: "any",
  } as unknown as Task;

  it("offers every other member's submitted work at once, never their drafts or one's own", () => {
    const rows = [
      reading("a1", "u1"),
      reading("a2", "u2", { status: "draft" }),
      reading("mine", "me"),
      reading("c1", "u3", { correction: true }),
    ];
    expect(derivesAny(shapes)).toBe(true);
    // No readers to wait for, and holding one's own work does not hide the others'.
    expect(correctable(rows, shapes, "s1", "me").map(({ row }) => row.id)).toEqual(["a1"]);
  });

  it("only on tasks that are not independent", () => {
    const independent = { ...shapes, independent: true } as Task;
    expect(derivesAny(independent)).toBe(false);
    expect(correctable([reading("a1", "u1")], independent, "s1", "me")).toEqual([]);
  });
});

describe("use all (one author's whole outline set)", () => {
  const processor = (id: string, extra: Partial<OpenedAnnotation> = {}): OpenedAnnotation => ({
    ...reading(id, "unused", {
      status: "submitted",
      provenance: { actor: { kind: "processor", id: "importer", version: "1.0.0" } },
    } as unknown as Partial<Annotation>),
    ...extra,
  });

  it("groups the sources per author, in order of appearance, two or more each", () => {
    const groups = adoptableByAuthor([
      reading("a1", "u1"),
      processor("p1"),
      reading("b1", "u2"),
      reading("a2", "u1"),
      processor("p2"),
      processor("p3"),
    ]);
    // u2 has a single shape: its own "Use" takes it.
    expect(groups.map((items) => items.map(({ row }) => row.id))).toEqual([
      ["a1", "a2"],
      ["p1", "p2", "p3"],
    ]);
  });

  it("leaves out what is taken, what does not open and, when correcting, unverified authors", () => {
    const unverified = {
      ...reading("a3", "u1"),
      authorship: { verified: false, reason: "invalid" },
    } as unknown as OpenedAnnotation;
    const unreadable = { row: reading("a4", "u1").row, error: "unreadable" } as OpenedAnnotation;
    const sources = [reading("a1", "u1"), reading("a2", "u1"), unverified, unreadable];
    const ids = (groups: OpenedAnnotation[][]) =>
      groups.map((items) => items.map(({ row }) => row.id));
    expect(ids(adoptableByAuthor(sources))).toEqual([["a1", "a2", "a3"]]);
    expect(ids(adoptableByAuthor(sources, { correcting: true }))).toEqual([["a1", "a2"]]);
    // One left untaken: nothing to take at once.
    expect(adoptableByAuthor(sources, { correcting: true, taken: new Set(["a1"]) })).toEqual([]);
  });
});

describe("imported annotations (ygg annotate)", () => {
  const imported = (id: string) => reading(id, "importer", { dataset: "CholecSeg8k" });

  it("are ground truth: never a proposal to decide on, but marked on a form's question", () => {
    const rows = [imported("gt"), reading("a1", "u1")];
    expect(processorProposals(rows, "grade", "s1")).toEqual([]);
    expect(processorAnswers(rows, "grade", "s1").map(({ row }) => row.id)).toEqual(["gt"]);
    expect(isGroundTruth(rows[0]?.row as Annotation)).toBe(true);
  });

  it("leave a processor's auto-accepted outputs out of the proposals too", () => {
    const output = (id: string, status: string) =>
      reading(id, "unused", {
        status,
        provenance: { actor: { kind: "processor", id: "importer", version: "1.0.0" } },
      } as unknown as Partial<Annotation>);
    const rows = [output("accepted", "submitted"), output("pending", "proposal")];
    expect(processorProposals(rows, "grade", "s1").map(({ row }) => row.id)).toEqual(["pending"]);
    expect(processorAnswers(rows, "grade", "s1").map(({ row }) => row.id)).toEqual([
      "accepted",
      "pending",
    ]);
  });

  it("are taken all at once by dataset, whoever imported them", () => {
    const rows = [
      reading("g1", "importer", { dataset: "A" }),
      reading("g2", "other", { dataset: "A" }),
      reading("g3", "importer", { dataset: "B" }),
    ];
    expect(adoptableByAuthor(rows).map((group) => group.map(({ row }) => row.id))).toEqual([
      ["g1", "g2"],
    ]);
  });

  it("are no reading to correct, nor others' work", () => {
    const solo = { ...task, readers: 1 } as Task;
    expect(correctable([imported("gt")], solo, "s1", "me")).toEqual([]);
    const open = { ...task, correction: false, independent: false, derive: "any" } as Task;
    expect(
      correctable([imported("gt"), reading("a1", "u1")], open, "s1", "me").map(({ row }) => row.id),
    ).toEqual(["a1"]);
  });
});
