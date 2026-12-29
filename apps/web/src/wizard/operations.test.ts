// @vitest-environment node
import { describe, expect, it } from "vitest";
import { registry } from "../plugins.ts";
import { serialize } from "./canonical.ts";
import { checkDraft } from "./check.ts";
import {
  applyOperation,
  checkInput,
  OPERATIONS,
  type OperationName,
  type OperationResult,
  operationTools,
} from "./operations.ts";

const context = { registry };
const EMPTY = serialize({ manifestVersion: 1, modalities: [], tasks: [] });
const VOLUME = { id: "volume", plugin: "ygg.volume@1", deid: { profile: "ps3.15-basic" } };

/** Applies the operations in turn, each of which must apply. */
function run(text: string, ...steps: [OperationName, unknown][]): OperationResult {
  let result: OperationResult | undefined;
  let current = text;
  for (const [name, input] of steps) {
    result = applyOperation(current, name, input, context);
    expect(result.problems, `${name} ${JSON.stringify(input)}`).toEqual([]);
    expect(result.applied).toBe(true);
    current = result.manifest;
  }
  if (!result) throw new Error("no steps");
  return result;
}

const json = (result: OperationResult) => JSON.parse(result.manifest) as Record<string, unknown>;
const withVolume = () => run(EMPTY, ["add_modality", { plugin: "ygg.volume@1" }]).manifest;

describe("each operation writes exactly its encoding", () => {
  it("add_modality: formats as people write them, by their IDs", () => {
    const made = run(EMPTY, [
      "add_modality",
      { plugin: "ygg.image2d@1", formats: ["PNG", "jpeg"] },
    ]);
    expect(json(made).modalities).toMatchObject([{ formats: ["png", "jpeg"] }]);
    const changed = run(made.manifest, [
      "update_modality",
      { modality: "image2d", formats: ["DICOM"] },
    ]);
    expect(json(changed).modalities).toMatchObject([{ formats: ["dicom"] }]);
  });

  it("set_study_options: a confidence question after its task, known answers, repeats", () => {
    const task = { type: "ygg.classification.single@1", name: "Finding", items: ["Yes", "No"] };
    const base = run(withVolume(), ["add_task", { ...task, modality: "volume" }]).manifest;
    const sure = run(base, [
      "set_study_options",
      { task: "finding", confidence: true, name: "How sure?", levels: ["Low", "High"] },
    ]);
    expect(json(sure).tasks).toMatchObject([
      { id: "finding" },
      {
        name: "How sure?",
        type: "ygg.classification.ordinal@1",
        confidenceOf: "finding",
        modality: "volume",
        config: { scale: [{ name: "Low" }, { name: "High" }] },
      },
    ]);
    const none = run(sure.manifest, ["set_study_options", { task: "finding", confidence: false }]);
    expect(none.manifest).toBe(base);
    const refused = (input: object) =>
      applyOperation(base, "set_study_options", input, context).problems[0]?.pointer;
    expect(refused({ task: "finding", repeatPercent: 10 })).toBe("/input/repeatPercent");
    expect(refused({ task: "nope", knownAnswers: true })).toBe("/input/task");
    const all = run(
      base,
      ["update_task", { task: "finding", required: true }],
      ["set_study_options", { task: "finding", knownAnswers: true, repeatPercent: 20 }],
    );
    expect(json(all).tasks).toMatchObject([{ knownAnswers: true, repeat: { percent: 20 } }]);
  });

  it("add_modality: the plugin's ID, its first de-identification profile, the given sequences", () => {
    const result = run(EMPTY, [
      "add_modality",
      { plugin: "ygg.volume@1", name: "Brain MRI", sequences: ["T1", "FLAIR"], layout: "mpr" },
    ]);
    expect(json(result).modalities).toEqual([
      {
        id: "volume",
        plugin: "ygg.volume@1",
        name: "Brain MRI",
        sequences: [
          { id: "t1", name: "T1" },
          { id: "flair", name: "FLAIR" },
        ],
        deid: { profile: "ps3.15-basic" },
        layout: "mpr",
      },
    ]);
    expect(result.summary).toBe('Added modality entry "volume" (ygg.volume@1) named "Brain MRI".');
    expect(result.diff).toEqual([
      { op: "add", pointer: "/modalities/0", after: json(result).modalities?.[0 as never] },
    ]);
    // A second entry of the same plugin gets a fresh ID.
    const twice = run(result.manifest, ["add_modality", { plugin: "ygg.volume@1" }]);
    expect((json(twice).modalities as { id: string }[]).map((m) => m.id)).toEqual([
      "volume",
      "volume-2",
    ]);
  });

  it("add_modality: refuses what the descriptor does not offer", () => {
    const layout = applyOperation(
      EMPTY,
      "add_modality",
      { plugin: "ygg.video@1", layout: "mpr" },
      context,
    );
    expect(layout.applied).toBe(false);
    expect(layout.manifest).toBe(EMPTY);
    expect(layout.problems.map((p) => [p.pointer, p.code])).toEqual([
      ["/modalities/0/layout", "plugin-id"],
    ]);
    const sequences = applyOperation(
      EMPTY,
      "add_modality",
      { plugin: "ygg.video@1", sequences: ["A"] },
      context,
    );
    expect(sequences.problems.map((p) => p.code)).toEqual(["plugin-id"]);
  });

  it("update_modality: name, formats, sequences by name (kept IDs), layout; the ID stays", () => {
    const start = run(EMPTY, [
      "add_modality",
      { plugin: "ygg.volume@1", sequences: ["T1", "FLAIR"] },
    ]).manifest;
    const result = run(start, [
      "update_modality",
      { modality: "volume", name: "MRI", formats: ["nifti"], sequences: ["FLAIR", "T2"] },
    ]);
    expect(json(result).modalities).toEqual([
      {
        id: "volume",
        plugin: "ygg.volume@1",
        name: "MRI",
        formats: ["nifti"],
        sequences: [
          { id: "flair", name: "FLAIR" },
          { id: "t2", name: "T2" },
        ],
        deid: { profile: "ps3.15-basic" },
      },
    ]);
    // Null returns the formats to all of them.
    const all = run(result.manifest, ["update_modality", { modality: "volume", formats: null }]);
    expect((json(all).modalities as { formats?: unknown }[])[0]?.formats).toBeUndefined();
  });

  it("remove_modality: removes an unused entry, refuses one in use", () => {
    const start = run(withVolume(), [
      "add_task",
      { type: "ygg.geometry.box@1", name: "Nodules", items: ["Nodule"] },
    ]).manifest;
    const refused = applyOperation(start, "remove_modality", { modality: "volume" }, context);
    expect(refused).toMatchObject({ applied: false, manifest: start });
    expect(refused.problems).toEqual([
      {
        where: "input",
        pointer: "/input/modality",
        code: "in-use",
        detail: 'Used by tasks "nodules".',
      },
    ]);
    const added = run(start, ["add_modality", { plugin: "ygg.image2d@1" }]).manifest;
    const removed = run(added, ["remove_modality", { modality: "image2d" }]);
    expect(json(removed).modalities).toEqual([VOLUME]);
  });

  it("add_task: labels with palette colours, the only fitting entry, series level", () => {
    const result = run(withVolume(), [
      "add_task",
      { type: "ygg.segmentation.labelmap@1", name: "Tumour", items: ["Core", "Edema", "Core"] },
    ]);
    expect(json(result).tasks).toEqual([
      {
        id: "tumour",
        name: "Tumour",
        type: "ygg.segmentation.labelmap@1",
        level: "series",
        modality: "volume",
        config: {
          labels: [
            { id: "core", name: "Core", color: "#E5484D" },
            { id: "edema", name: "Edema", color: "#0091FF" },
            { id: "core-2", name: "Core", color: "#FFB224" },
          ],
        },
      },
    ]);
    expect(result.summary).toBe(
      'Added task "Tumour" ("tumour", ygg.segmentation.labelmap@1, series level of "volume") with labels "Core", "Edema", "Core".',
    );
  });

  it("add_task: a patient-level grade with its levels, a guideline, required", () => {
    const result = run(withVolume(), [
      "add_task",
      {
        type: "ygg.classification.ordinal@1",
        name: "WHO grade",
        items: ["Grade 2", "Grade 3", "Grade 4"],
        required: true,
        guideline: "Grade from the report.",
      },
    ]);
    expect(json(result).tasks).toEqual([
      {
        id: "who-grade",
        name: "WHO grade",
        type: "ygg.classification.ordinal@1",
        level: "patient",
        config: {
          scale: [
            { id: "grade-2", name: "Grade 2" },
            { id: "grade-3", name: "Grade 3" },
            { id: "grade-4", name: "Grade 4" },
          ],
        },
        required: true,
      },
    ]);
    expect(json(result).guides).toEqual({ tasks: { "who-grade": "Grade from the report." } });
  });

  it("add_task: what is marked on a still image, or a mask of a video, is of one image", () => {
    const level = (plugin: string, task: object) => {
      const start = run(EMPTY, ["add_modality", { plugin }]).manifest;
      const result = run(start, ["add_task", { name: "Cells", items: ["Glia"], ...task }]);
      return (json(result).tasks as { level: string }[])[0]?.level;
    };
    const mask = "ygg.segmentation.labelmap@1";
    // The histology project whose brush drew nothing: a mask of a series of 2D images.
    expect(level("ygg.image2d@1", { type: mask })).toBe("asset");
    expect(level("ygg.image2d@1", { type: mask, level: "series" })).toBe("asset");
    expect(level("ygg.image2d@1", { type: "ygg.geometry.polygon@1" })).toBe("asset");
    expect(level("ygg.video@1", { type: mask })).toBe("asset");
    expect(level("ygg.volume@1", { type: mask })).toBe("series");
    expect(level("ygg.volume@1", { type: "ygg.geometry.polygon@1" })).toBe("series");
  });

  it("update_task: outlines of a series become a mask of the image", () => {
    const start = run(
      EMPTY,
      ["add_modality", { plugin: "ygg.image2d@1" }],
      [
        "add_task",
        { type: "ygg.geometry.polygon@1", name: "Cells", items: ["Glia"], level: "series" },
      ],
    ).manifest;
    const result = run(start, [
      "update_task",
      { task: "cells", type: "ygg.segmentation.labelmap@1" },
    ]);
    expect((json(result).tasks as { level: string }[])[0]?.level).toBe("asset");
    expect(result.normalisations).toEqual([{ code: "task-level", pointer: "/tasks/0/level" }]);
  });

  it("add_task: refuses a config its schema refuses, and a missing modality", () => {
    const one = applyOperation(
      withVolume(),
      "add_task",
      { type: "ygg.classification.single@1", name: "Side", items: ["Left"] },
      context,
    );
    expect(one.applied).toBe(false);
    expect(one.problems.map((p) => [p.pointer, p.code])).toEqual([
      ["/tasks/0/config/options", "minItems"],
    ]);
    const none = applyOperation(
      EMPTY,
      "add_task",
      { type: "ygg.geometry.box@1", name: "Boxes", items: ["A"] },
      context,
    );
    expect(none.problems.map((p) => [p.pointer, p.code])).toEqual([
      ["/input/modality", "modality"],
    ]);
    // A modality entry the draft does not have: the images come first.
    const unknown = applyOperation(
      EMPTY,
      "add_task",
      { type: "ygg.segmentation.labelmap@1", name: "Seg", modality: "volume", items: ["A"] },
      context,
    );
    expect(unknown.problems.map((p) => [p.pointer, p.code])).toEqual([
      ["/input/modality", "modality"],
    ]);
  });

  it("update_task, remove_task: IDs stay; dependents refuse the removal", () => {
    const start = run(
      withVolume(),
      ["add_task", { type: "ygg.classification.boolean@1", name: "Lesion" }],
      ["add_task", { type: "ygg.value.text@1", name: "Where" }],
      ["set_show_if", { task: "where", condition: { op: "eq", ref: "lesion", value: true } }],
    ).manifest;
    const renamed = run(start, [
      "update_task",
      { task: "lesion", name: "Any lesion", required: true, guideline: "Look everywhere." },
    ]);
    expect((json(renamed).tasks as unknown[])[0]).toEqual({
      id: "lesion",
      name: "Any lesion",
      type: "ygg.classification.boolean@1",
      level: "patient",
      required: true,
    });
    expect(json(renamed).guides).toEqual({ tasks: { lesion: "Look everywhere." } });
    const refused = applyOperation(renamed.manifest, "remove_task", { task: "lesion" }, context);
    expect(refused.problems.map((p) => p.code)).toEqual(["in-use"]);
    const removed = run(
      renamed.manifest,
      ["remove_task", { task: "where" }],
      ["remove_task", { task: "lesion" }],
    );
    expect(json(removed).tasks).toEqual([]);
    expect(json(removed).guides).toBeUndefined();
  });

  it("update_task type: only between ways to mark, and only those its images offer", () => {
    const slide = run(
      EMPTY,
      ["add_modality", { plugin: "ygg.slide@1" }],
      ["add_task", { type: "ygg.geometry.point@1", name: "Cells", items: ["Glia"] }],
      ["add_task", { type: "ygg.value.text@1", name: "Notes" }],
    ).manifest;
    const change = (task: string, type: string) =>
      applyOperation(slide, "update_task", { task, type }, context);
    expect(json(change("cells", "ygg.geometry.box@1")).tasks).toMatchObject([
      { id: "cells", type: "ygg.geometry.box@1", config: { labels: [{ id: "glia" }] } },
      {},
    ]);
    expect(change("cells", "ygg.segmentation.labelmap@1").problems[0]?.code).toBe("modality");
    expect(change("notes", "ygg.geometry.box@1").problems[0]?.code).toBe("type");
    expect(change("cells", "ygg.value.text@1").problems[0]?.pointer).toBe("/input/type");
  });

  it("add_items, update_item, reorder_items, remove_items", () => {
    const start = run(withVolume(), [
      "add_task",
      { type: "ygg.geometry.polygon@1", name: "Organs", items: ["Liver"] },
    ]).manifest;
    const result = run(
      start,
      ["add_items", { task: "organs", items: ["Spleen", "Kidney"] }],
      [
        "update_item",
        { task: "organs", item: "kidney", name: "Left kidney", guideline: "Cortex." },
      ],
      ["reorder_items", { task: "organs", order: ["kidney", "liver", "spleen"] }],
      ["remove_items", { task: "organs", items: ["spleen"] }],
    );
    expect((json(result).tasks as { config: unknown }[])[0]?.config).toEqual({
      labels: [
        { id: "kidney", name: "Left kidney", color: "#FFB224", guideline: "Cortex." },
        { id: "liver", name: "Liver", color: "#E5484D" },
      ],
    });
    // The diff of the last operation: the item it removed, by its index before.
    expect(result.diff).toEqual([
      { op: "remove", pointer: "/tasks/0/config/labels/2", before: expect.anything() },
    ]);
    const reordered = run(start, ["reorder_items", { task: "organs", order: ["liver"] }]);
    expect(reordered.diff).toEqual([]);
    const two = run(start, ["add_items", { task: "organs", items: ["Spleen"] }]).manifest;
    expect(
      run(two, ["reorder_items", { task: "organs", order: ["spleen", "liver"] }]).diff,
    ).toEqual([
      {
        op: "reorder",
        pointer: "/tasks/0/config/labels",
        before: ["liver", "spleen"],
        after: ["spleen", "liver"],
      },
    ]);
    const bad = applyOperation(
      result.manifest,
      "reorder_items",
      { task: "organs", order: ["liver"] },
      context,
    );
    expect(bad.problems.map((p) => p.code)).toEqual(["order"]);
  });

  it("set_reading_plan: one vocabulary, one encoding each", () => {
    const start = run(withVolume(), [
      "add_task",
      { type: "ygg.classification.single@1", name: "Side", items: ["Left", "Right"] },
    ]).manifest;
    const plan = (input: unknown) => {
      const task =
        (
          json(run(start, ["set_reading_plan", { task: "side", ...(input as object) }]))
            .tasks as Record<string, unknown>[]
        )[0] ?? {};
      const { id: _, name: __, type: ___, level: ____, config: _____, ...rest } = task;
      return rest;
    };
    expect(plan({ plan: { kind: "one-reader" } })).toEqual({});
    expect(plan({ plan: { kind: "n-independent", n: 3 }, correction: true })).toEqual({
      readers: 3,
      correction: true,
    });
    // Correction is not for geometry tasks: refused, the draft unchanged.
    const boxes = run(start, [
      "add_task",
      { type: "ygg.geometry.box@1", name: "Boxes", items: ["A"] },
    ]).manifest;
    const refused = applyOperation(
      boxes,
      "set_reading_plan",
      { task: "boxes", plan: { kind: "n-independent", n: 2 }, correction: true },
      context,
    );
    expect(refused).toMatchObject({ applied: false, manifest: boxes });
    expect(refused.problems.map((p) => [p.pointer, p.code])).toEqual([
      ["/tasks/1/correction", "inapplicable"],
    ]);
  });

  it("clinical form fields: add, update, show-if, remove", () => {
    const result = run(
      withVolume(),
      [
        "add_form_field",
        {
          type: "ygg.value.number@1",
          name: "Age",
          unit: "a",
          minimum: 0,
          integer: true,
          required: true,
        },
      ],
      [
        "add_form_field",
        { type: "ygg.classification.single@1", name: "Smoker", items: ["Yes", "No"] },
      ],
      ["add_form_field", { type: "ygg.value.number@1", name: "Pack years" }],
      [
        "set_show_if",
        { field: "pack-years", condition: { op: "eq", ref: "smoker", value: "yes" } },
      ],
      ["update_form_field", { field: "age", name: "Age at diagnosis", required: false }],
    );
    expect(json(result).structure).toEqual({
      clinicalForm: [
        {
          id: "age",
          name: "Age at diagnosis",
          type: "ygg.value.number@1",
          config: { unit: "a", minimum: 0, integer: true },
        },
        {
          id: "smoker",
          name: "Smoker",
          type: "ygg.classification.single@1",
          config: {
            options: [
              { id: "yes", name: "Yes" },
              { id: "no", name: "No" },
            ],
          },
        },
        {
          id: "pack-years",
          name: "Pack years",
          type: "ygg.value.number@1",
          showIf: { op: "eq", ref: "smoker", value: "yes" },
        },
      ],
    });
    expect(
      applyOperation(
        result.manifest,
        "remove_form_field",
        { field: "smoker" },
        context,
      ).problems.map((p) => p.code),
    ).toEqual(["in-use"]);
    const removed = run(result.manifest, ["remove_form_field", { field: "pack-years" }]);
    expect((json(removed).structure as { clinicalForm: unknown[] }).clinicalForm).toHaveLength(2);
  });

  it("set_timepoints and set_required_series", () => {
    const start = run(EMPTY, [
      "add_modality",
      { plugin: "ygg.volume@1", sequences: ["T1"] },
    ]).manifest;
    const result = run(
      start,
      ["set_timepoints", { names: ["Baseline", "Follow-up"] }],
      [
        "set_required_series",
        { series: [{ modality: "volume", sequence: "t1", timepoints: ["baseline"] }] },
      ],
    );
    expect(json(result).structure).toEqual({
      timepoints: [
        { id: "baseline", name: "Baseline" },
        { id: "follow-up", name: "Follow-up" },
      ],
      requiredSeries: [{ modality: "volume", sequence: "t1", timepoints: ["baseline"] }],
    });
    // A timepoint a required series names is not removed behind its back.
    expect(
      applyOperation(
        result.manifest,
        "set_timepoints",
        { names: ["Follow-up"] },
        context,
      ).problems.map((p) => p.code),
    ).toEqual(["in-use"]);
    const unknown = applyOperation(
      start,
      "set_required_series",
      { series: [{ modality: "ct" }] },
      context,
    );
    expect(unknown.problems.map((p) => [p.pointer, p.code])).toEqual([
      ["/structure/requiredSeries/0/modality", "unknown-ref"],
    ]);
  });

  it("set_settings: defaults left out; set_intro_guide", () => {
    const result = run(
      withVolume(),
      [
        "set_settings",
        {
          submission: "explicit",
          retentionMonths: 120,
          ethicsReference: "CE 2026/42",
          processLog: "full",
        },
      ],
      ["set_intro_guide", { text: "Read the protocol first." }],
    );
    expect(json(result).settings).toEqual({
      submission: "explicit",
      retentionMonths: 120,
      ethicsReference: "CE 2026/42",
    });
    expect(json(result).guides).toEqual({ intro: "Read the protocol first." });
    const back = run(
      result.manifest,
      ["set_settings", { submission: "auto", retentionMonths: null, ethicsReference: null }],
      ["set_intro_guide", { text: null }],
    );
    expect(json(back).settings).toBeUndefined();
    expect(json(back).guides).toBeUndefined();
    const pattern = applyOperation(
      withVolume(),
      "set_settings",
      { pseudonymPattern: "no counter" },
      context,
    );
    expect(pattern.problems.map((p) => [p.pointer, p.code])).toEqual([
      ["/settings/pseudonymPattern", "pattern"],
    ]);
  });
});

describe("set_area", () => {
  const histology = () =>
    run(
      EMPTY,
      ["add_modality", { plugin: "ygg.image2d@1", name: "Histology" }],
      [
        "add_task",
        { type: "ygg.segmentation.labelmap@1", name: "Cells", items: ["Tumour", "Stroma"] },
      ],
      ["add_task", { type: "ygg.geometry.point@1", name: "Mitoses", items: ["Mitosis"] }],
    ).manifest;
  const tasksOf = (text: string) =>
    JSON.parse(text).tasks as { id: string; within?: string; config?: unknown }[];

  it("adds the task that draws the area, once, and limits tasks to it", () => {
    const first = run(histology(), [
      "set_area",
      { task: "cells", limited: true, name: "Area da annotare", label: "Area" },
    ]);
    expect(tasksOf(first.manifest).map(({ id, within }) => [id, within])).toEqual([
      ["area-da-annotare", undefined],
      ["cells", "area-da-annotare"],
      ["mitoses", undefined],
    ]);
    expect(tasksOf(first.manifest)[0]).toMatchObject({
      type: "ygg.geometry.polygon@1",
      level: "asset",
      modality: "image2d",
      required: true,
      assignment: "assigned",
    });
    // Another task of the same images shares it.
    const second = run(first.manifest, ["set_area", { task: "mitoses", limited: true }]);
    expect(tasksOf(second.manifest)).toHaveLength(3);
    expect(tasksOf(second.manifest)[2]?.within).toBe("area-da-annotare");
    // Said again, nothing changes; lifted, the area's task stays for the admin to keep or remove.
    const again = applyOperation(
      second.manifest,
      "set_area",
      { task: "cells", limited: true },
      context,
    );
    expect(again.manifest).toBe(second.manifest);
    const refused = applyOperation(
      second.manifest,
      "remove_task",
      { task: "area-da-annotare" },
      context,
    );
    expect(refused.problems.map(({ code }) => code)).toEqual(["in-use"]);
    const whole = run(
      second.manifest,
      ["set_area", { task: "cells", limited: false }],
      ["set_area", { task: "mitoses", limited: false }],
      ["remove_task", { task: "area-da-annotare" }],
    );
    expect(whole.manifest).toBe(histology());
  });

  it("uses the outline or box task it is given", () => {
    const text = run(histology(), [
      "add_task",
      { type: "ygg.geometry.box@1", name: "Tissue", items: ["Tissue"] },
    ]).manifest;
    const result = run(text, ["set_area", { task: "cells", limited: true, area: "tissue" }]);
    expect(tasksOf(result.manifest)[0]?.within).toBe("tissue");
    const wrong = applyOperation(
      text,
      "set_area",
      { task: "cells", limited: true, area: "mitoses" },
      context,
    );
    expect(wrong.problems.map(({ pointer, code }) => [pointer, code])).toEqual([
      ["/input/area", "unknown-ref"],
    ]);
  });

  it("refuses an area on a volume", () => {
    const text = run(withVolume(), [
      "add_task",
      { type: "ygg.segmentation.labelmap@1", name: "Liver", items: ["Liver"] },
    ]).manifest;
    const result = applyOperation(text, "set_area", { task: "liver", limited: true }, context);
    expect(result).toMatchObject({ applied: false, manifest: text });
    expect(result.problems.map(({ code }) => code)).toEqual(["inapplicable"]);
  });
});

describe("operations", () => {
  it("are idempotent where they set a state", () => {
    const start = run(withVolume(), [
      "add_task",
      { type: "ygg.classification.single@1", name: "Side", items: ["Left", "Right"] },
    ]).manifest;
    const steps: [OperationName, unknown][] = [
      ["set_reading_plan", { task: "side", plan: { kind: "n-independent", n: 2 } }],
      ["update_task", { task: "side", name: "Laterality", required: true, guideline: "G." }],
      ["set_show_if", { task: "side", condition: null }],
      ["set_timepoints", { names: ["Baseline"] }],
      ["set_required_series", { series: [{ modality: "volume" }] }],
      ["set_settings", { submission: "explicit" }],
      ["set_intro_guide", { text: "Hello." }],
      ["update_modality", { modality: "volume", name: "CT" }],
      ["update_item", { task: "side", item: "left", name: "Left side" }],
      ["reorder_items", { task: "side", order: ["right", "left"] }],
    ];
    for (const [name, input] of steps) {
      const once = run(start, [name, input]).manifest;
      const twice = applyOperation(once, name, input, context);
      expect(twice.manifest, name).toBe(once);
      expect(twice.diff, name).toEqual([]);
    }
  });

  it("refuse input their schema does not accept, naming where", () => {
    const result = applyOperation(
      EMPTY,
      "add_task",
      { type: "ygg.value.text@1", name: "", extra: 1 },
      context,
    );
    expect(result).toMatchObject({ applied: false, manifest: EMPTY });
    expect(result.problems.map((p) => p.pointer)).toEqual(["/input/name", "/input/extra"]);
    expect(
      checkInput(OPERATIONS.set_reading_plan.input, { task: "a", plan: { kind: "all" } }),
    ).toHaveLength(1);
  });

  it("describe themselves as tools", () => {
    const tools = operationTools();
    expect(tools.map((tool) => tool.name)).toEqual(Object.keys(OPERATIONS));
    expect(tools.every((tool) => tool.description.length > 20 && "type" in tool.input)).toBe(true);
  });

  it("never add a blocking problem: random sequences from an empty draft (property)", () => {
    // A seeded generator: the same sequences on every run.
    let seed = 20261219;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    const names = [
      "Liver",
      "Spleen",
      "Lesion",
      "Grade",
      "Left",
      "Right",
      "T1",
      "Baseline",
      "Ki-67",
    ];
    const plugins = ["ygg.volume@1", "ygg.image2d@1", "ygg.video@1", "ygg.forms@1", "ygg.slide@1"];
    const types = registry
      .annotationTypes()
      .map((type) => `${type.id}@${type.version.split(".")[0]}`);
    const baseline = new Set(
      checkDraft(EMPTY, { latestVersion: 0, epoch: 0 }, registry).map(
        (p) => `${p.pointer} ${p.code}`,
      ),
    );
    let applied = 0;
    for (let sequence = 0; sequence < 60; sequence++) {
      let text = EMPTY;
      for (let step = 0; step < 14; step++) {
        const draft = JSON.parse(text) as {
          modalities: { id: string }[];
          tasks: {
            id: string;
            config?: { labels?: { id: string }[]; options?: { id: string }[] };
          }[];
          structure?: { clinicalForm?: { id: string }[]; timepoints?: { id: string }[] };
        };
        const task = draft.tasks.length > 0 ? pick(draft.tasks).id : "none";
        const field = draft.structure?.clinicalForm?.[0]?.id ?? "none";
        const modality = draft.modalities.length > 0 ? pick(draft.modalities).id : "none";
        const candidates: [OperationName, unknown][] = [
          ["add_modality", { plugin: pick(plugins) }],
          ["remove_modality", { modality }],
          ["add_task", { type: pick(types), name: pick(names), items: [pick(names), pick(names)] }],
          ["add_task", { type: pick(types), name: pick(names), modality, items: [pick(names)] }],
          ["remove_task", { task }],
          ["update_task", { task, name: pick(names), required: random() < 0.5 }],
          ["add_items", { task, items: [pick(names)] }],
          ["remove_items", { task, items: [draft.tasks[0]?.config?.labels?.[0]?.id ?? "x"] }],
          [
            "set_reading_plan",
            {
              task,
              plan: pick([{ kind: "one-reader" }, { kind: "n-independent", n: 2 }]),
              correction: random() < 0.3,
            },
          ],
          [
            "set_show_if",
            { task, condition: { op: "eq", ref: pick(draft.tasks)?.id ?? "x", value: true } },
          ],
          [
            "add_form_field",
            { type: pick(types), name: pick(names), items: [pick(names), pick(names)] },
          ],
          ["remove_form_field", { field }],
          ["set_area", { task, limited: random() < 0.8 }],
          ["set_timepoints", { names: [pick(names)] }],
          ["set_required_series", { series: [{ modality }] }],
          ["set_settings", { submission: pick(["auto", "explicit"]), retentionMonths: 24 }],
          ["set_intro_guide", { text: pick(["Read first.", null]) }],
        ];
        const [name, input] = pick(candidates);
        const result = applyOperation(text, name, input, context);
        if (!result.applied) {
          expect(result.manifest).toBe(text);
          expect(result.problems.length).toBeGreaterThan(0);
          continue;
        }
        applied++;
        const left = checkDraft(result.manifest, { latestVersion: 0, epoch: 0 }, registry);
        const hasModality = (JSON.parse(result.manifest).modalities as unknown[]).length > 0;
        for (const problem of left) {
          // Only the empty draft's own problem (no modality entry yet) may stay.
          expect(
            hasModality,
            `${name} ${JSON.stringify(input)}: ${problem.pointer} ${problem.code}`,
          ).toBe(false);
          expect(baseline.has(`${problem.pointer} ${problem.code}`)).toBe(true);
        }
        text = result.manifest;
      }
    }
    // The generator exercised the operations, not only their refusals.
    expect(applied).toBeGreaterThan(200);
  });
});
