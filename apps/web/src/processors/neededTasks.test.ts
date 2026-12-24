import type { Manifest, ProcessorDescriptor } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import { serialize } from "../wizard/manifest.ts";
import { labelColors, type Need, needOf, plannedLabels, readable } from "./neededTasks.ts";

const LABELMAP = "ygg.segmentation.labelmap@1";

const descriptor = (over: Partial<ProcessorDescriptor>): ProcessorDescriptor =>
  ({
    id: "ygg.x",
    version: "1.0.0",
    name: "X",
    inputs: { level: "series", modalities: ["ygg.volume@1"] },
    outputs: [{ id: "mask", type: LABELMAP }],
    triggers: ["manual", "on-upload"],
    access: "per-job",
    ...over,
  }) as ProcessorDescriptor;

const manifest = (over: Partial<Manifest>): Manifest =>
  ({ manifestVersion: 1, modalities: [], tasks: [], ...over }) as Manifest;

const tasksOf = (need: Need | null) => {
  if (need?.kind !== "tasks") throw new Error(`expected tasks, got ${JSON.stringify(need)}`);
  return need;
};

// "Surgical Seg": a video entry and a freehand task; SAM 3 writes masks.
const SURGICAL = manifest({
  modalities: [{ id: "video", plugin: "ygg.video@1", name: "Video" }],
  tasks: [
    {
      id: "instruments",
      name: "Instruments",
      type: "ygg.geometry.freehand@1",
      level: "series",
      modality: "video",
      config: { labels: [{ id: "tool", name: "Tool", color: "#E5484D" }] },
    },
  ] as Manifest["tasks"],
});
const SAM3 = descriptor({
  id: "org.example.sam3-video",
  name: "SAM 3 video segmentation",
  inputs: { level: "series", modalities: ["ygg.video@1"] },
  outputs: [{ id: "mask", type: LABELMAP }],
  triggers: ["interactive"],
});

describe("needOf", () => {
  it("asks for no task for an optional input", () => {
    const box = { id: "boxes", type: "ygg.geometry.box@1" as const };
    const reads = (optional: boolean) =>
      descriptor({
        inputs: {
          level: "series",
          modalities: ["ygg.volume@1"],
          annotations: [{ ...box, optional }],
        },
        outputs: [{ id: "note", type: "ygg.value.text@1" }],
      });
    const published = manifest({
      modalities: [{ id: "ct", plugin: "ygg.volume@1" }],
      tasks: [
        { id: "note", name: "Note", type: "ygg.value.text@1", level: "series", modality: "ct" },
      ] as Manifest["tasks"],
    });
    expect(needOf(reads(true), published, undefined)).toBeNull();
    expect(needOf(reads(false), published, undefined)).not.toBeNull();
  });

  it("is null when a published task takes every output", () => {
    const ct = manifest({
      modalities: [{ id: "ct", plugin: "ygg.volume@1" }],
      tasks: [
        {
          id: "seg",
          name: "Seg",
          type: LABELMAP,
          level: "series",
          modality: "ct",
          config: { labels: [{ id: "a", name: "A", color: "#E5484D" }] },
        },
      ] as Manifest["tasks"],
    });
    expect(needOf(descriptor({}), ct, undefined)).toBeNull();
  });

  it("plans a mask task on a video's frames (asset level) with one default label", () => {
    const need = tasksOf(needOf(SAM3, SURGICAL, undefined));
    expect(need.modalities).toEqual([]);
    expect(need.tasks).toHaveLength(1);
    const [planned] = need.tasks;
    expect(planned?.role).toBe("output");
    expect(planned?.binding).toBe("mask");
    expect(planned?.fromDraft).toBe(false);
    expect(planned?.task).toMatchObject({
      id: "sam-3-video-segmentation",
      name: "SAM 3 video segmentation",
      type: LABELMAP,
      level: "asset",
      modality: "video",
    });
    expect(plannedLabels(planned?.task ?? ({} as never))).toEqual([{ id: "mask", name: "Mask" }]);
  });

  it("keeps the series level off videos and defines every declared label", () => {
    const ids = Array.from({ length: 29 }, (_, i) => `structure_${i + 1}`);
    const atlas = descriptor({
      name: "ATLAS",
      outputs: [
        {
          id: "mask",
          type: LABELMAP,
          labels: ids as [string, ...string[]],
          labelNames: { structure_1: "Liver" },
        },
      ],
    });
    const ct = manifest({ modalities: [{ id: "ct", plugin: "ygg.volume@1", name: "CT" }] });
    const [planned] = tasksOf(needOf(atlas, ct, undefined)).tasks;
    expect(planned?.task).toMatchObject({ level: "series", modality: "ct", id: "atlas" });
    const config = planned?.task.config as
      | { labels: { id: string; name: string; color: string }[] }
      | undefined;
    const labels = config?.labels ?? [];
    expect(labels.map((l) => l.id)).toEqual(ids);
    expect(labels[0]?.name).toBe("Liver");
    expect(labels[1]?.name).toBe("Structure 2");
    expect(new Set(labels.map((l) => l.color)).size).toBe(29);
  });

  it("takes the settings draft's task, and the draft's entry it binds to", () => {
    const draft = serialize({
      manifestVersion: 2,
      modalities: [
        ...SURGICAL.modalities,
        { id: "endo", plugin: "ygg.video@1", name: "Endoscopy" },
      ],
      tasks: [
        ...SURGICAL.tasks,
        {
          id: "masks",
          name: "Masks",
          type: LABELMAP,
          level: "asset",
          modality: "endo",
          config: { labels: [{ id: "tool", name: "Tool", color: "#0091FF" }] },
        },
      ],
    });
    const need = tasksOf(needOf(SAM3, SURGICAL, draft));
    expect(need.tasks.map((t) => [t.task.id, t.fromDraft])).toEqual([["masks", true]]);
    expect(need.modalities.map((m) => m.id)).toEqual(["endo"]);
  });

  it("names a missing modality rather than inventing one", () => {
    const writer = descriptor({
      outputs: [{ id: "png", kind: "series", modality: "ygg.image2d@1" }],
    });
    const ct = manifest({ modalities: [{ id: "ct", plugin: "ygg.volume@1" }] });
    expect(needOf(writer, ct, undefined)).toEqual({
      kind: "modality",
      plugins: ["ygg.image2d@1"],
    });
  });

  it("sends a type whose options it cannot know to Settings", () => {
    const grader = descriptor({ outputs: [{ id: "grade", type: "ygg.classification.single@1" }] });
    const ct = manifest({ modalities: [{ id: "ct", plugin: "ygg.volume@1" }] });
    expect(needOf(grader, ct, undefined)).toEqual({
      kind: "type",
      type: "ygg.classification.single@1",
    });
  });

  it("plans the task an input reads, with the labels it reads", () => {
    const stacked = descriptor({
      name: "Refiner",
      inputs: {
        level: "series",
        modalities: ["ygg.volume@1"],
        annotations: [{ id: "seeds", type: "ygg.geometry.point@1", labels: ["seed"] }],
      },
    });
    const ct = manifest({
      modalities: [{ id: "ct", plugin: "ygg.volume@1" }],
      tasks: [
        {
          id: "seg",
          name: "Seg",
          type: LABELMAP,
          level: "series",
          modality: "ct",
          config: { labels: [{ id: "a", name: "A", color: "#E5484D" }] },
        },
      ] as Manifest["tasks"],
    });
    const [planned] = tasksOf(needOf(stacked, ct, undefined)).tasks;
    expect(planned).toMatchObject({ role: "input", binding: "seeds" });
    expect(planned?.task).toMatchObject({ id: "seeds", type: "ygg.geometry.point@1" });
    expect(plannedLabels(planned?.task ?? ({} as never))).toEqual([{ id: "seed", name: "Seed" }]);
  });
});

describe("labels", () => {
  it("reads IDs as words", () => {
    expect(readable("left-kidney")).toBe("Left kidney");
    expect(readable("IAN_canal")).toBe("IAN canal");
  });

  it("gives distinct colours past the palette", () => {
    const colors = labelColors(60);
    expect(new Set(colors).size).toBe(60);
    for (const color of colors) expect(color).toMatch(/^#[0-9A-F]{6}$/);
  });
});
