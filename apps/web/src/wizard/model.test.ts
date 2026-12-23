// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  bindConfidenceTasks,
  type Draft,
  dropRefs,
  freshId,
  idFollowingName,
  readDraft,
  renamed,
  renameRefs,
  repeatable,
  slugOf,
} from "./model.ts";
import { hasEncryptedText, mapManifestText } from "./text.ts";

const templateText = (id: string) =>
  readFileSync(new URL(`../../../../specs/templates/${id}.json`, import.meta.url), "utf8");

const draft = (): Draft =>
  readDraft(
    JSON.stringify({
      manifestVersion: 1,
      modalities: [{ id: "mri", plugin: "ygg.volume@1", sequences: [{ id: "T1", name: "T1" }] }],
      structure: {
        timepoints: [
          { id: "baseline", name: "Baseline" },
          { id: "follow-up", name: "Follow-up" },
        ],
        requiredSeries: [{ modality: "mri", sequence: "T1", timepoints: ["baseline"] }],
        clinicalForm: [
          { id: "smoker", name: "Smoker", type: "ygg.classification.boolean@1" },
          {
            id: "packs",
            name: "Packs",
            type: "ygg.value.number@1",
            showIf: { op: "eq", ref: "smoker", value: true },
          },
        ],
      },
      tasks: [
        {
          id: "seg",
          name: "Seg",
          type: "ygg.segmentation.labelmap@1",
          level: "series",
          modality: "mri",
        },
        { id: "size", name: "Size", type: "ygg.value.number@1", level: "region", regionOf: "seg" },
        {
          id: "grade",
          name: "Grade",
          type: "ygg.value.text@1",
          level: "patient",
          showIf: {
            op: "not",
            arg: {
              op: "and",
              args: [
                { op: "eq", ref: "seg", value: "x" },
                { op: "in", ref: "size", values: [1] },
              ],
            },
          },
        },
      ],
      guides: { tasks: { seg: "Outline it." } },
    }),
  );

describe("draft model", () => {
  it("finds fresh IDs and single in-place renames", () => {
    expect(freshId("volume", ["mri"])).toBe("volume");
    expect(freshId("volume", ["volume", "volume-2"])).toBe("volume-3");
    expect(renamed([{ id: "a" }, { id: "b" }], [{ id: "a" }, { id: "c" }])).toEqual(["b", "c"]);
    expect(renamed([{ id: "a" }, { id: "b" }], [{ id: "b" }, { id: "a" }])).toBeUndefined();
    expect(renamed([{ id: "a" }], [{ id: "a" }, { id: "b" }])).toBeUndefined();
  });

  it("renames follow every reference", () => {
    const d = draft();
    renameRefs(d, "modality", ["mri"], "mri", "brain");
    renameRefs(d, "timepoint", ["baseline", "follow-up"], "baseline", "t0");
    renameRefs(d, { sequenceOf: "brain" }, ["T1"], "T1", "t1w");
    renameRefs(d, "task", ["seg", "size", "grade"], "seg", "tumour");
    renameRefs(d, "field", ["smoker", "packs"], "smoker", "smokes");
    expect(d.structure?.requiredSeries).toEqual([
      { modality: "brain", sequence: "t1w", timepoints: ["t0"] },
    ]);
    expect(d.tasks[0]?.modality).toBe("brain");
    expect(d.tasks[1]?.regionOf).toBe("tumour");
    expect(JSON.stringify(d.tasks[2]?.showIf)).toBe(
      JSON.stringify({
        op: "not",
        arg: {
          op: "and",
          args: [
            { op: "eq", ref: "tumour", value: "x" },
            { op: "in", ref: "size", values: [1] },
          ],
        },
      }),
    );
    expect(d.guides?.tasks).toEqual({ tumour: "Outline it." });
    expect(d.structure?.clinicalForm?.[1]?.showIf).toEqual({
      op: "eq",
      ref: "smokes",
      value: true,
    });
  });

  it("the area to annotate follows its task's ID, and goes with it", () => {
    const d = draft();
    const [seg, size] = d.tasks;
    if (!seg || !size) throw new Error("the draft's tasks");
    size.within = "seg";
    renameRefs(d, "task", ["seg", "size", "grade"], "seg", "region");
    expect(size.within).toBe("region");
    dropRefs(d, "task", "region");
    expect(size.within).toBeUndefined();
  });

  it("references stay put while an ID is typed through another item's ID", () => {
    const d = draft();
    // "size" → "seg" collides with the other task: its references do not move.
    renameRefs(d, "task", ["seg", "size", "grade"], "size", "seg");
    expect(JSON.stringify(d.tasks[2]?.showIf)).toContain('"ref":"size"');
    // Nor do references to an ID two items share.
    renameRefs(d, "task", ["seg", "seg", "grade"], "seg", "segx");
    expect(d.tasks[1]?.regionOf).toBe("seg");
  });
});

describe("manifest text", () => {
  it("covers every name and guideline, and nothing else", async () => {
    const text = templateText("brain-tumour-mri");
    const seen: unknown[] = [];
    const mapped = await mapManifestText(text, async (value) => {
      seen.push(value);
      return { enc: "AAAA", id: "0192f0c4-7d1e-7a51-9b3e-5c2a1f0e8d77", epoch: 1 };
    });
    expect(seen).toEqual([
      "Brain MRI",
      "T1",
      "T1 post-contrast",
      "T2",
      "FLAIR",
      "Baseline",
      "Follow-up",
      "Age at diagnosis",
      "IDH status",
      "Wild type",
      "Mutant",
      "Unknown",
      "Tumour segmentation",
      "Necrotic core",
      "Edema",
      "Enhancing tumour",
      "Grade",
      "Low-grade glioma",
      "High-grade glioma",
      "Segment on T1c and FLAIR. Edema is the FLAIR hyperintensity outside the enhancing rim.",
    ]);
    expect(hasEncryptedText(text)).toBe(false);
    expect(hasEncryptedText(mapped)).toBe(true);
    // IDs, units and colours stay plaintext.
    const manifest = JSON.parse(mapped);
    expect(manifest.modalities[0].id).toBe("mri");
    expect(manifest.structure.clinicalForm[0].config.unit).toBe("a");
    expect(manifest.tasks[0].config.labels[0]).toMatchObject({ id: "core", color: "#E5484D" });
  });
});

describe("bindConfidenceTasks", () => {
  const scale = {
    scale: [
      { id: "1", name: "1" },
      { id: "2", name: "2" },
    ],
  };
  const confidence = (of: string, extra: object = {}) => ({
    id: `${of}-confidence`,
    name: "Confidence",
    type: "ygg.classification.ordinal@1",
    level: "patient" as const,
    config: scale,
    confidenceOf: of,
    ...extra,
  });
  const research = (): Draft =>
    readDraft(
      JSON.stringify({
        manifestVersion: 1,
        modalities: [{ id: "ct", plugin: "ygg.volume@1" }],
        tasks: [
          {
            id: "mask",
            name: "Mask",
            type: "ygg.segmentation.labelmap@1",
            level: "series",
            modality: "ct",
            independent: false,
          },
          confidence("mask", { required: true, split: { design: "everyone" } }),
          {
            id: "boxes",
            name: "Boxes",
            type: "ygg.geometry.box@1",
            level: "series",
            modality: "ct",
          },
          confidence("boxes"),
          confidence("missing"),
        ],
      }),
    );

  it("binds each like the task it rates, a geometry task's to its shapes", () => {
    const d = research();
    bindConfidenceTasks(d);
    expect(d.tasks.map((task) => task.id)).toEqual([
      "mask",
      "mask-confidence",
      "boxes",
      "boxes-confidence",
    ]);
    expect(d.tasks[1]).toMatchObject({ level: "series", modality: "ct", independent: false });
    expect(d.tasks[1]?.required).toBeUndefined();
    expect(d.tasks[1]?.split).toBeUndefined();
    expect(d.tasks[3]).toMatchObject({ level: "region", regionOf: "boxes" });
    expect(d.tasks[3]?.modality).toBeUndefined();
  });

  it("follows renames and goes with its task", () => {
    const d = research();
    renameRefs(
      d,
      "task",
      d.tasks.map((task) => task.id),
      "mask",
      "lesion",
    );
    expect(d.tasks[1]?.confidenceOf).toBe("lesion");
    dropRefs(d, "task", "boxes");
    expect(d.tasks.some((task) => task.confidenceOf === "boxes")).toBe(false);
  });
});

describe("repeatable", () => {
  const grade = {
    id: "grade",
    name: "Grade",
    type: "ygg.classification.single@1",
    level: "series" as const,
    modality: "ct",
    required: true,
  };

  it("takes required tasks without a show-if condition, shapes and masks too", () => {
    expect(repeatable(grade)).toBe(true);
    expect(repeatable({ ...grade, required: false })).toBe(false);
    expect(repeatable({ ...grade, showIf: { op: "eq", ref: "x", value: true } })).toBe(false);
    expect(repeatable({ ...grade, type: "ygg.segmentation.labelmap@1" })).toBe(true);
    expect(repeatable({ ...grade, type: "ygg.geometry.box@1" })).toBe(true);
    expect(repeatable({ ...grade, type: "ygg.temporal.interval@1" })).toBe(false);
    expect(repeatable({ ...grade, type: "ygg.signal.event@1" })).toBe(false);
    expect(repeatable({ ...grade, level: "region" })).toBe(false);
    expect(repeatable({ ...grade, confidenceOf: "other" })).toBe(false);
  });
});

describe("IDs following names", () => {
  it("follows the name while the ID is the counter's or an earlier name's", () => {
    expect(slugOf("Lésion grade 2")).toBe("lesion-grade-2");
    expect(idFollowingName("task-1", "", "Finding", "task", ["task-1"])).toBe("finding");
    expect(idFollowingName("finding", "Finding", "Findings", "task", ["finding"])).toBe("findings");
    expect(idFollowingName("task-2", "", "Finding", "task", ["finding", "task-2"])).toBe(
      "finding-2",
    );
  });

  it("keeps an ID the admin typed, and keeps the ID when the name has no letters", () => {
    expect(idFollowingName("grade", "Finding", "Findings", "task", ["grade"])).toBeUndefined();
    expect(idFollowingName("task-1", "", "???", "task", ["task-1"])).toBeUndefined();
  });
});
