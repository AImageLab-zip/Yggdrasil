import { classificationTypes } from "@yggdrasil/annotation-classification";
import { segmentationTypes } from "@yggdrasil/annotation-segmentation";
import { valueTypes } from "@yggdrasil/annotation-values";
import { readLabelmap } from "@yggdrasil/cornerstone/labelmap";
import { uuidv7 } from "@yggdrasil/crypto";
import { PluginRegistry } from "@yggdrasil/plugin-api";
import type { Task, VolumeGeometry } from "@yggdrasil/specs";
import { LABEL_PALETTE } from "@yggdrasil/ui";
import { describe, expect, it } from "vitest";
import type { Annotation, OpenedAnnotation } from "./api.ts";
import {
  agreementOf,
  answerConsensus,
  consensusOf,
  maskConsensus,
  opinionsOf,
  readerColours,
  ruleOf,
  upToDate,
} from "./consensus.ts";
import { labelmapTasks } from "./labelmaps.ts";

const registry = new PluginRegistry();
for (const type of [...classificationTypes, ...valueTypes, ...segmentationTypes]) {
  registry.registerAnnotationType(type);
}

const grade: Task = {
  id: "grade",
  name: "Grade",
  type: "ygg.classification.single@1",
  level: "series",
  modality: "ct",
  readers: 3,
  config: {
    options: [
      { id: "low", name: "Low" },
      { id: "high", name: "High" },
    ],
  },
};
const size: Task = {
  id: "size",
  name: "Size",
  type: "ygg.value.number@1",
  level: "series",
  modality: "ct",
  readers: 2,
  consensus: "mean",
};
const mask: Task = {
  id: "mask",
  name: "Mask",
  type: "ygg.segmentation.labelmap@1",
  level: "series",
  modality: "ct",
  readers: 3,
  config: {
    labels: [
      { id: "core", name: "Core", color: "#E5484D" },
      { id: "edema", name: "Edema", color: "#0091FF" },
    ],
  },
};
const series = uuidv7();

function opened(
  task: Task,
  body: object,
  {
    reader = uuidv7(),
    status = "submitted",
    consensus,
    derivedFrom,
    modified = "2026-10-11T10:00:00Z",
    updatedAt = modified,
    processor = false,
  }: {
    reader?: string;
    status?: Annotation["status"];
    consensus?: Annotation["consensus"];
    derivedFrom?: string[];
    modified?: string;
    updatedAt?: string;
    processor?: boolean;
  } = {},
): OpenedAnnotation {
  const row = {
    id: uuidv7(),
    task: `${task.id}@1`,
    type: task.type,
    target: { kind: "series", id: series },
    status,
    revision: 1,
    modified,
    updatedAt,
    deletedAt: null,
    seriesId: series,
    provenance: {
      actor: processor
        ? { kind: "processor", id: "nnunet", version: "1.0.0" }
        : { kind: "user", id: reader },
      // As `recordConsensus` writes them: a pick is the admin's own act, a rule's result computed.
      method: consensus && consensus !== "adjudicator" ? "automatic" : "manual",
      ...(derivedFrom && { derivedFrom }),
    },
    ...(consensus && { consensus }),
  } as unknown as Annotation;
  return { row, body };
}

describe("opinions and their consensus", () => {
  it("lists the readers' work, not drafts, corrections or the consensus", () => {
    const a = opened(grade, { choice: "low" });
    const b = opened(grade, { choice: "high" });
    const corrected = opened(grade, { choice: "low" });
    (corrected.row as { correction: boolean }).correction = true;
    const draft = opened(grade, { choice: "high" }, { status: "draft" });
    const proposal = opened(grade, { choice: "low" }, { status: "proposal", processor: true });
    const made = opened(grade, { choice: "low" }, { consensus: "majority-vote" });
    const all = [a, b, draft, proposal, made, corrected];
    expect(opinionsOf(all, "grade", series)).toEqual([a, b, proposal]);
    expect(consensusOf(all, "grade", series)).toBe(made);
    expect(opinionsOf(all, "grade", uuidv7())).toEqual([]);
  });

  it("follows the task's rule, else the type's", () => {
    expect(ruleOf(grade, registry.annotationType(grade.type))).toBe("majority-vote");
    expect(ruleOf(size, registry.annotationType(size.type))).toBe("mean");
    const text = { ...size, type: "ygg.value.text@1", consensus: undefined };
    expect(ruleOf(text, registry.annotationType(text.type))).toBe("adjudicator");
  });

  it("computes answers through the type", () => {
    const votes = [{ choice: "low" }, { choice: "high" }, { choice: "low" }].map((body) =>
      opened(grade, body),
    );
    const type = registry.annotationType(grade.type);
    expect(answerConsensus(type, grade, "majority-vote", votes)).toEqual({ choice: "low" });
    expect(answerConsensus(type, grade, "majority-vote", votes.slice(0, 2))).toBeUndefined();
    const sizes = [opened(size, { value: 2 }), opened(size, { value: 5 })];
    expect(answerConsensus(registry.annotationType(size.type), size, "mean", sizes)).toEqual({
      value: 3.5,
    });
  });

  it("is up to date while its inputs are the opinions, none revised since", () => {
    const a = opened(grade, { choice: "low" });
    const b = opened(grade, { choice: "low" });
    const made = opened(
      grade,
      { choice: "low" },
      {
        consensus: "majority-vote",
        derivedFrom: [a.row.id, b.row.id],
        modified: "2026-10-11T11:00:00Z",
      },
    );
    expect(upToDate(made, [a, b])).toBe(true);
    expect(upToDate(made, [a])).toBe(false);
    const c = opened(grade, { choice: "high" });
    expect(upToDate(made, [a, b, c])).toBe(false);
    const revised = { ...b, row: { ...b.row, modified: "2026-10-11T12:00:00Z" } };
    expect(upToDate(made, [a, revised])).toBe(false);
  });

  it("keeps a pick current until an opinion is added or changed after it", () => {
    const at = (time: string) => `2026-10-11T${time}:00Z`;
    const a = opened(grade, { choice: "low" });
    const b = opened(grade, { choice: "high" });
    const pick = (consensus: Annotation["consensus"]) => {
      const made = opened(
        grade,
        { choice: "high" },
        { consensus, derivedFrom: [b.row.id], modified: at("11:00") },
      );
      return {
        ...made,
        row: { ...made.row, provenance: { ...made.row.provenance, method: "manual" } },
      } as OpenedAnnotation;
    };
    // The row keeps its first revision's rule when a pick replaces a computed consensus.
    for (const picked of [pick("adjudicator"), pick("majority-vote")]) {
      expect(upToDate(picked, [a, b])).toBe(true);
      const revised = opened(grade, { choice: "high" }, { modified: at("12:00") });
      expect(upToDate(picked, [a, b, revised])).toBe(false);
      // A draft from before, submitted since: its revision's time does not say so.
      const late = opened(grade, { choice: "low" }, { updatedAt: at("12:00") });
      expect(upToDate(picked, [a, b, late])).toBe(false);
      // Published since: no opinion changed.
      const published = { ...late, row: { ...late.row, published: true } };
      expect(upToDate(picked, [published, b])).toBe(true);
      // The opinion it takes is gone.
      expect(upToDate(picked, [a])).toBe(false);
    }
  });

  it("gives each reader a colour, in order, and none to a consensus", () => {
    const first = uuidv7();
    const second = uuidv7();
    const colours = readerColours([
      opened(grade, {}, { reader: first }),
      opened(grade, {}, { reader: second }),
      opened(grade, {}, { reader: first, consensus: "majority-vote" }),
      opened(grade, {}, { processor: true }),
    ]);
    expect([...colours]).toEqual([
      [first, LABEL_PALETTE[0]],
      [second, LABEL_PALETTE[1]],
      ["processor:nnunet", LABEL_PALETTE[2]],
    ]);
  });
});

describe("mask consensus", () => {
  const geometry: VolumeGeometry = {
    dimensions: [3, 2, 1],
    spacing: [1, 1, 1],
    origin: [0, 0, 0],
    direction: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  };
  const entry = labelmapTasks(
    { manifestVersion: 1, modalities: [], tasks: [mask] } as never,
    registry,
  ).get("mask");
  if (!entry) throw new Error("no labelmap task");

  // Three readers; the third numbered the labels the other way round (core 2, edema 1).
  const voxels: Record<string, number[]> = {
    a: [1, 1, 0, 2, 2, 0],
    b: [1, 1, 0, 2, 0, 0],
    c: [2, 0, 2, 1, 1, 0],
  };
  const segments: Record<string, { value: number; label: string }[]> = {
    a: [
      { value: 1, label: "core" },
      { value: 2, label: "edema" },
    ],
    b: [
      { value: 1, label: "core" },
      { value: 2, label: "edema" },
    ],
    c: [
      { value: 2, label: "core" },
      { value: 1, label: "edema" },
    ],
  };
  const opinions = Object.keys(voxels).map((asset) =>
    opened(mask, { mask: { asset, encoding: "nifti+gzip" }, segments: segments[asset] }),
  );
  const io = {
    read: async (asset: string) => new TextEncoder().encode(asset),
    parse: async (bytes: Uint8Array) => ({
      geometry,
      voxels: Uint8Array.from(voxels[new TextDecoder().decode(bytes)] ?? []),
    }),
  };

  for (const rule of ["majority-vote", "staple"] as const) {
    it(`combines the readers' masks by ${rule}, in the task's label values`, async () => {
      const { plaintext, segments: found } = await maskConsensus(
        io,
        entry,
        geometry,
        rule,
        opinions,
      );
      const read = await readLabelmap(plaintext, geometry);
      expect(Array.from(read.voxels)).toEqual([1, 1, 0, 2, 2, 0]);
      // Each label's voxel count, for the statistics' volumes.
      expect(found).toEqual([
        { value: 1, label: "core", voxels: 2 },
        { value: 2, label: "edema", voxels: 2 },
      ]);
    });
  }
});

describe("agreement of answers", () => {
  const opinion = (id: string, body: unknown) => ({ row: { id }, body });
  it("the most common answer's share, and who gave another", () => {
    const result = agreementOf([
      opinion("a", { choice: "x" }),
      opinion("b", { choice: "x" }),
      opinion("c", { choice: "y" }),
    ]);
    expect(result?.agree).toBe(2);
    expect(result?.total).toBe(3);
    expect([...(result?.odd ?? [])]).toEqual(["c"]);
  });

  it("a tie marks everyone; one answer is no agreement", () => {
    const tie = agreementOf([opinion("a", { level: "1" }), opinion("b", { level: "2" })]);
    expect(tie?.agree).toBe(1);
    expect(tie?.odd.size).toBe(2);
    expect(agreementOf([opinion("a", { level: "1" })])).toBeUndefined();
    expect(
      agreementOf([opinion("a", { level: "1" }), opinion("b", { level: "1" })])?.odd.size,
    ).toBe(0);
  });
});
