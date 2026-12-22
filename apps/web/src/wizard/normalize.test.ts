// @vitest-environment node
import { describe, expect, it } from "vitest";
import { registry } from "../plugins.ts";
import { serialize } from "./canonical.ts";
import { checkDraft } from "./check.ts";
import { enterDraft } from "./normalize.ts";
import { STARTER_TEMPLATES } from "./templates.ts";

const context = { registry };
const labels = [{ id: "tool", name: "Tool", color: "#E5484D" }];
const grade = {
  scale: [
    { id: "low", name: "Low" },
    { id: "high", name: "High" },
  ],
};

describe("enterDraft", () => {
  it("keeps every starter template's exact bytes: they need no normalising", () => {
    for (const { id, text } of STARTER_TEMPLATES) {
      expect(enterDraft(text, context), id).toEqual({ text, normalisations: [] });
    }
  });

  it("keeps the exact text of a manifest that needs nothing, tabs and all", () => {
    const text = JSON.stringify(
      { manifestVersion: 1, modalities: [{ id: "forms", plugin: "ygg.forms@1" }], tasks: [] },
      null,
      "\t",
    );
    expect(enterDraft(text, context)).toEqual({ text, normalisations: [] });
  });

  it("leaves what is no manifest to the checks", () => {
    for (const text of ["{oops", "[]", '{"tasks": [{"id": "a"}], "modalities": []}']) {
      expect(enterDraft(text, context)).toEqual({ text, normalisations: [] });
    }
  });

  it("drops the deprecated review and manifest processors, and says so", () => {
    const input = {
      manifestVersion: 1,
      modalities: [{ id: "ct", plugin: "ygg.volume@1" }],
      tasks: [
        {
          id: "seg",
          name: "Organs",
          type: "ygg.segmentation.labelmap@1",
          level: "series",
          modality: "ct",
          config: { labels },
          review: "adjudicator",
        },
      ],
      processors: [{ id: "p", trigger: "manual", access: "per-job" }],
    };
    const entered = enterDraft(JSON.stringify(input), context);
    expect(entered.normalisations).toEqual([
      { code: "deprecated-processors", pointer: "/processors" },
      { code: "deprecated-review", pointer: "/tasks/0/review" },
    ]);
    const { processors: _, ...rest } = input;
    const { review: __, ...task } = input.tasks[0] as (typeof input.tasks)[number];
    expect(entered.text).toBe(serialize({ ...rest, tasks: [task] }));
    // A project with no pipeline yet keeps the processors its draft is given.
    const legacy = enterDraft(JSON.stringify(input), { registry, legacyProcessors: true });
    expect(legacy.normalisations).toEqual([
      { code: "deprecated-review", pointer: "/tasks/0/review" },
    ]);
    expect(JSON.parse(legacy.text).processors).toEqual(input.processors);
  });

  it("moves a video's mask task to the asset level, as the server requires", () => {
    const input = {
      manifestVersion: 1,
      modalities: [{ id: "lap", plugin: "ygg.video@1" }],
      tasks: [
        {
          id: "masks",
          name: "Masks",
          type: "ygg.segmentation.labelmap@1",
          level: "series",
          modality: "lap",
          config: { labels },
        },
        {
          id: "boxes",
          name: "Boxes",
          type: "ygg.geometry.box@1",
          level: "series",
          modality: "lap",
          config: { labels },
        },
      ],
    };
    const before = checkDraft(JSON.stringify(input), { latestVersion: 0, epoch: 0 }, registry);
    expect(before.map((p) => [p.pointer, p.code])).toEqual([
      ["/tasks/0/level", "video-mask-level"],
    ]);
    const entered = enterDraft(JSON.stringify(input), context);
    expect(entered.normalisations).toEqual([
      { code: "video-mask-level", pointer: "/tasks/0/level" },
    ]);
    expect(JSON.parse(entered.text).tasks.map((t: { level: string }) => t.level)).toEqual([
      "asset",
      "series",
    ]);
    expect(checkDraft(entered.text, { latestVersion: 0, epoch: 0 }, registry)).toEqual([]);
  });

  it("binds confidence tasks like the task they rate, and drops orphaned or second ones", () => {
    const input = {
      manifestVersion: 1,
      modalities: [{ id: "ct", plugin: "ygg.volume@1" }],
      tasks: [
        {
          id: "nodule",
          name: "Nodule",
          type: "ygg.classification.boolean@1",
          level: "series",
          modality: "ct",
        },
        {
          id: "sure",
          name: "Confidence",
          type: "ygg.classification.ordinal@1",
          level: "patient",
          config: grade,
          confidenceOf: "nodule",
          readers: 3,
        },
        {
          id: "again",
          name: "Confidence again",
          type: "ygg.classification.ordinal@1",
          level: "series",
          modality: "ct",
          config: grade,
          confidenceOf: "nodule",
        },
        {
          id: "gone",
          name: "Confidence in nothing",
          type: "ygg.classification.ordinal@1",
          level: "patient",
          config: grade,
          confidenceOf: "missing",
        },
      ],
    };
    const entered = enterDraft(JSON.stringify(input), context);
    expect(entered.normalisations).toEqual([
      { code: "confidence-bound", pointer: "/tasks/1" },
      { code: "confidence-dropped", pointer: "/tasks/2" },
      { code: "confidence-dropped", pointer: "/tasks/3" },
    ]);
    expect(JSON.parse(entered.text).tasks).toEqual([
      input.tasks[0],
      {
        id: "sure",
        name: "Confidence",
        type: "ygg.classification.ordinal@1",
        level: "series",
        config: grade,
        confidenceOf: "nodule",
        modality: "ct",
      },
    ]);
  });

  it("drops defaults and members that do not apply, and sets what the rest implies", () => {
    const input = {
      manifestVersion: 1,
      modalities: [{ id: "ct", plugin: "ygg.volume@1", sequences: [] }],
      structure: { timepoints: [] },
      tasks: [
        {
          id: "box",
          name: "Box",
          type: "ygg.geometry.box@1",
          level: "series",
          modality: "ct",
          config: { labels },
          readers: 1,
          required: false,
          correction: true,
        },
        {
          id: "seg",
          name: "Seg",
          type: "ygg.segmentation.labelmap@1",
          level: "series",
          modality: "ct",
          config: { labels },
          derive: "any",
        },
      ],
    };
    const entered = enterDraft(JSON.stringify(input), context);
    expect(entered.normalisations).toEqual([
      { code: "default-dropped", pointer: "/modalities/0/sequences" },
      { code: "default-dropped", pointer: "/structure" },
      { code: "default-dropped", pointer: "/tasks/0/readers" },
      { code: "default-dropped", pointer: "/tasks/0/required" },
      { code: "inapplicable-dropped", pointer: "/tasks/0/correction" },
      { code: "implied-value", pointer: "/tasks/1/independent" },
    ]);
    expect(checkDraft(entered.text, { latestVersion: 0, epoch: 0 }, registry)).toEqual([]);
  });

  it("is idempotent", () => {
    const input = {
      manifestVersion: 1,
      modalities: [{ id: "lap", plugin: "ygg.video@1" }],
      tasks: [
        {
          id: "masks",
          name: "Masks",
          type: "ygg.segmentation.labelmap@1",
          level: "series",
          modality: "lap",
          config: { labels },
          readers: 1,
          review: "none",
        },
      ],
    };
    const once = enterDraft(JSON.stringify(input), context);
    expect(once.normalisations.length).toBeGreaterThan(0);
    expect(enterDraft(once.text, context)).toEqual({ text: once.text, normalisations: [] });
  });
});
