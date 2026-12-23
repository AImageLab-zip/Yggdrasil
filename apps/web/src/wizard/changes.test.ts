// @vitest-environment node
// What a draft changes in the published version, in the terms a person would use, and taking one
// change back: the part as the published version has it, its ID and place included.
import { describe, expect, it } from "vitest";
import { registry } from "../plugins.ts";
import { parseManifest, serialize, stable } from "./canonical.ts";
import { type DraftChange, draftChanges, nextVersionText, takeBack } from "./changes.ts";
import { readDraft } from "./model.ts";
import { applyOperation, type OperationName } from "./operations.ts";
import { STARTER_TEMPLATES } from "./templates.ts";

const context = { registry };

const PUBLISHED = serialize({
  manifestVersion: 2,
  settings: { retentionMonths: 12 },
  modalities: [
    { id: "ct", plugin: "ygg.volume@1", name: "CT" },
    { id: "photo", plugin: "ygg.image2d@1", name: "Photos" },
  ],
  structure: {
    timepoints: [{ id: "baseline", name: "Baseline" }],
    clinicalForm: [
      {
        id: "sex",
        name: "Sex",
        type: "ygg.classification.single@1",
        config: {
          options: [
            { id: "male", name: "Male" },
            { id: "female", name: "Female" },
          ],
        },
      },
    ],
  },
  tasks: [
    {
      id: "lesions",
      name: "Lesions",
      type: "ygg.segmentation.labelmap@1",
      level: "series",
      modality: "ct",
      config: {
        labels: [
          { id: "nodule", name: "Nodule", color: "#E5484D" },
          { id: "cyst", name: "Cyst", color: "#0091FF" },
          { id: "vessel", name: "Vessel", color: "#30A46C" },
        ],
      },
      readers: 2,
      split: { design: "balanced" },
      correction: true,
    },
    {
      id: "finding",
      name: "Finding",
      type: "ygg.classification.single@1",
      level: "patient",
      config: {
        options: [
          { id: "present", name: "Present" },
          { id: "absent", name: "Absent" },
        ],
      },
    },
    { id: "note", name: "Note", type: "ygg.value.text@1", level: "patient" },
  ],
  guides: { intro: "Read all slices.", tasks: { finding: "Any size counts." } },
});
const START = nextVersionText(PUBLISHED, 3);

function change(...operations: [OperationName, unknown][]): string {
  let text = START;
  for (const [name, input] of operations) {
    const result = applyOperation(text, name, input, context);
    if (!result.applied) throw new Error(result.problems.map((p) => p.detail).join(" "));
    text = result.manifest;
  }
  return text;
}

const said = (changes: readonly DraftChange[]) =>
  changes.map((c) => (c.kind === "setting" ? c.key : `${c.key} ${c.what}`));

const body = (text: string) => {
  const { manifestVersion: _version, ...rest } = parseManifest(text) ?? {};
  return stable(rest);
};

const undo = (text: string, key: string) =>
  takeBack(
    PUBLISHED,
    text,
    draftChanges(PUBLISHED, text).filter((c) => c.key === key),
    context,
  );

describe("what a draft changes", () => {
  it("is nothing when only the version differs", () => {
    expect(draftChanges(PUBLISHED, START)).toEqual([]);
  });

  it("names each thing once: labels, names, readers, guidelines, tasks, form fields", () => {
    const text = change(
      ["add_items", { task: "lesions", items: ["Necrosis"] }],
      ["remove_items", { task: "lesions", items: ["cyst"] }],
      ["update_item", { task: "lesions", item: "nodule", name: "Node" }],
      ["update_task", { task: "finding", name: "Findings", required: true, guideline: null }],
      ["set_reading_plan", { task: "finding", plan: { kind: "everyone" } }],
      ["remove_task", { task: "note" }],
      ["add_task", { type: "ygg.value.text@1", name: "Comment" }],
      ["add_form_field", { type: "ygg.value.number@1", name: "Age", unit: "years" }],
      ["set_timepoints", { names: ["Baseline", "Follow-up"] }],
      ["update_modality", { modality: "ct", name: "Chest CT" }],
      ["set_intro_guide", { text: "Read every slice." }],
    );
    expect(said(draftChanges(PUBLISHED, text))).toEqual([
      "modality:ct renamed",
      "task:lesions:labels:nodule renamed",
      "task:lesions:labels:necrosis added",
      "task:lesions:labels:cyst removed",
      "task:finding:renamed renamed",
      "task:finding:required required",
      "task:finding:plan plan",
      "task:finding:guideline guideline",
      "task:comment added",
      "task:note removed",
      "field:age added",
      "timepoints timepoints",
      "intro intro",
    ]);
  });

  it("names the area a task is limited to, and takes it back before the task that draws it", () => {
    const photos = change([
      "add_task",
      {
        type: "ygg.segmentation.labelmap@1",
        name: "Cells",
        items: ["Tumour"],
        modality: "photo",
      },
    ]);
    const published = serialize({ ...parseManifest(photos), manifestVersion: 2 });
    const start = nextVersionText(published, 3);
    const limited = applyOperation(start, "set_area", { task: "cells", limited: true }, context);
    if (!limited.applied) throw new Error("set_area was refused");
    const text = limited.manifest;
    const changes = draftChanges(published, text);
    expect(said(changes)).toEqual(["task:area-to-annotate added", "task:cells:area area"]);
    const back = (from: string, key: string) =>
      takeBack(
        published,
        from,
        draftChanges(published, from).filter((c) => c.key === key),
        context,
      );
    expect(back(text, "task:area-to-annotate").problems.length).toBeGreaterThan(0);
    const whole = back(text, "task:cells:area");
    expect(whole.problems).toEqual([]);
    expect(body(back(whole.text, "task:area-to-annotate").text)).toBe(body(published));
  });

  it("leaves out the manifest's processors once a pipeline holds them", () => {
    const legacy = serialize({
      ...parseManifest(PUBLISHED),
      processors: [{ id: "seg", trigger: "manual", access: "per-job" }],
    });
    expect(said(draftChanges(legacy, START))).toEqual(["processors processors"]);
    expect(draftChanges(legacy, START, { pipeline: true })).toEqual([]);
  });
});

describe("taking a change back", () => {
  it("puts a removed task back whole, in its place, with its guideline", () => {
    const text = change(
      ["remove_task", { task: "finding" }],
      ["add_items", { task: "lesions", items: ["Necrosis"] }],
    );
    const taken = undo(text, "task:finding");
    expect(taken.problems).toEqual([]);
    const draft = readDraft(taken.text);
    expect(draft.tasks.map((task) => task.id)).toEqual(["lesions", "finding", "note"]);
    expect(draft.guides?.tasks).toEqual({ finding: "Any size counts." });
    // The other change stands.
    expect(said(draftChanges(PUBLISHED, taken.text))).toEqual([
      "task:lesions:labels:necrosis added",
    ]);
  });

  it("puts a removed label back with its ID, its colour and its place", () => {
    const text = change(
      ["remove_items", { task: "lesions", items: ["cyst"] }],
      ["update_item", { task: "lesions", item: "vessel", name: "Vessels" }],
    );
    const labels = readDraft(undo(text, "task:lesions:labels:cyst").text).tasks[0]?.config?.labels;
    expect(labels).toEqual([
      { id: "nodule", name: "Nodule", color: "#E5484D" },
      { id: "cyst", name: "Cyst", color: "#0091FF" },
      { id: "vessel", name: "Vessels", color: "#30A46C" },
    ]);
  });

  it("puts back how a task is marked, with its correction stage, keeping new labels", () => {
    const text = change(
      ["update_task", { task: "lesions", type: "ygg.geometry.polygon@1", name: "Findings" }],
      ["add_items", { task: "lesions", items: ["Necrosis"] }],
    );
    expect(readDraft(text).tasks[0]?.correction).toBeUndefined();
    const [task] = readDraft(undo(text, "task:lesions:type").text).tasks;
    expect(task).toMatchObject({
      name: "Findings",
      type: "ygg.segmentation.labelmap@1",
      correction: true,
      readers: 2,
    });
    const labels = (task?.config?.labels ?? []) as { id: string }[];
    expect(labels.map((label) => label.id)).toEqual(["nodule", "cyst", "vessel", "necrosis"]);
  });

  it("is refused while something else in the draft needs it", () => {
    const text = change(
      ["add_modality", { plugin: "ygg.video@1" }],
      ["add_task", { type: "ygg.temporal.phases@1", name: "Phases", items: ["Start"] }],
    );
    const taken = undo(text, "modality:video");
    expect(taken.problems.length).toBeGreaterThan(0);
    expect(taken.text).toBe(text);
  });

  it("one by one, in any order, leads back to the published version", () => {
    const text = change(
      ["add_items", { task: "lesions", items: ["Necrosis"] }],
      ["remove_items", { task: "lesions", items: ["cyst"] }],
      ["reorder_items", { task: "lesions", order: ["vessel", "nodule", "necrosis"] }],
      ["update_task", { task: "finding", name: "Findings", required: true, guideline: "New." }],
      ["set_reading_plan", { task: "lesions", plan: { kind: "everyone" }, correction: false }],
      ["remove_task", { task: "note" }],
      ["add_form_field", { type: "ygg.value.number@1", name: "Age" }],
      ["add_items", { field: "sex", items: ["Other"] }],
      ["update_item", { field: "sex", item: "male", name: "Man" }],
      ["set_timepoints", { names: ["Baseline", "Follow-up"] }],
      ["update_modality", { modality: "photo", name: "Pictures" }],
      ["set_intro_guide", { text: null }],
      ["set_settings", { retentionMonths: 24 }],
    );
    for (const order of ["first", "last"] as const) {
      let left = text;
      for (let turn = 0; turn < 40; turn++) {
        const changes = draftChanges(PUBLISHED, left);
        const next = order === "first" ? changes[0] : changes.at(-1);
        if (!next) break;
        const taken = takeBack(PUBLISHED, left, [next], context);
        expect(taken.problems, next.key).toEqual([]);
        left = taken.text;
      }
      expect(body(left)).toBe(body(PUBLISHED));
    }
  });

  it("undoes what an edit of any starter template made", () => {
    for (const template of STARTER_TEMPLATES) {
      const published = serialize(parseManifest(template.text) ?? {});
      const draft = parseManifest(nextVersionText(published, 2)) ?? {};
      draft.tasks = (draft.tasks as unknown[]).slice(1);
      const text = serialize(draft);
      const taken = takeBack(published, text, draftChanges(published, text), context);
      expect(body(taken.text), template.id).toBe(body(published));
    }
  });
});
