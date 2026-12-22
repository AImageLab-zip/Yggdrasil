import { point } from "@yggdrasil/annotation-geometry";
import { segmentationTypes } from "@yggdrasil/annotation-segmentation";
import { PluginRegistry } from "@yggdrasil/plugin-api";
import type { Task } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import {
  answersMask,
  holdsMask,
  maskComplete,
  masksComplete,
  neededLabels,
  shapesDone,
} from "./completion.ts";
import { labelmapTasks } from "./labelmaps.ts";
import { shapeTasks } from "./shapes.ts";

const registry = new PluginRegistry();
for (const type of [point, ...segmentationTypes]) registry.registerAnnotationType(type);

const labels = [
  { id: "core", name: "Core", color: "#E5484D" },
  { id: "edema", name: "Edema", color: "#FFB224" },
];
const manifest = (tasks: Task[]) => ({ manifestVersion: 1, modalities: [], tasks }) as never;

const maskTask = (config: object = {}) => {
  const task: Task = {
    id: "mask",
    name: "Tumour",
    type: "ygg.segmentation.labelmap@1",
    level: "series",
    config: { labels, ...config },
  };
  const entry = labelmapTasks(manifest([task]), registry).get("mask");
  if (!entry) throw new Error("no labelmap task");
  return entry;
};

const body = (...segments: [string, number?][]) => ({
  mask: { asset: "0192f0c5-1a2b-7c3d-8e4f-5a6b7c8d9e0f", encoding: "nifti+gzip" },
  segments: segments.map(([label, voxels], index) => ({
    value: index + 1,
    label,
    ...(voxels !== undefined && { voxels }),
  })),
});

describe("a mask's completeness", () => {
  it("needs every label of the task by default", () => {
    const entry = maskTask();
    expect(neededLabels(entry)).toEqual(["core", "edema"]);
    expect(maskComplete(entry, undefined)).toBe(false);
    expect(maskComplete(entry, body())).toBe(false);
    expect(maskComplete(entry, body(["core", 12]))).toBe(false);
    expect(maskComplete(entry, body(["core", 12], ["edema", 3]))).toBe(true);
    // A label erased to nothing makes the mask incomplete again.
    expect(maskComplete(entry, body(["core", 12], ["edema", 0]))).toBe(false);
    // A segment without a count (an older writer, a processor) counts as painted.
    expect(maskComplete(entry, body(["core"], ["edema"]))).toBe(true);
  });

  it("needs only the labels requiredLabels lists", () => {
    const entry = maskTask({ requiredLabels: ["edema"] });
    expect(maskComplete(entry, body(["core", 4]))).toBe(false);
    expect(maskComplete(entry, body(["edema", 4]))).toBe(true);
  });

  it("with no label required, is complete once saved, even empty", () => {
    const entry = maskTask({ requiredLabels: [] });
    expect(maskComplete(entry, undefined)).toBe(false);
    expect(maskComplete(entry, body())).toBe(true);
  });

  it("of a video's frames, counts the labels of every frame's mask together", () => {
    const entry = maskTask();
    expect(masksComplete(entry, [body(["core", 1]), undefined])).toBe(false);
    expect(masksComplete(entry, [body(["core", 1]), body(["edema", 2])])).toBe(true);
    expect(masksComplete(entry, [])).toBe(false);
  });
});

describe("a geometry task's completeness", () => {
  const shapeTask = (taskLabels: typeof labels, requiredLabels?: string[]) => {
    const task: Task = {
      id: "points",
      name: "Landmarks",
      type: "ygg.geometry.point@1",
      level: "series",
      config: { labels: taskLabels, ...(requiredLabels && { requiredLabels }) },
    } as Task;
    const entry = shapeTasks(manifest([task]), registry).get("points");
    if (!entry) throw new Error("no shape task");
    return entry;
  };
  const shape = (label: string) => ({ body: { label } });

  it("needs a live shape of each label", () => {
    const entry = shapeTask(labels);
    expect(shapesDone(entry, [])).toBe(false);
    expect(shapesDone(entry, [shape("core"), shape("core")])).toBe(false);
    expect(shapesDone(entry, [shape("core"), shape("edema")])).toBe(true);
  });

  it("needs only the labels its config requires (specs 1.67.0)", () => {
    const entry = shapeTask(labels, ["edema"]);
    expect(shapesDone(entry, [shape("core")])).toBe(false);
    expect(shapesDone(entry, [shape("edema")])).toBe(true);
  });

  it("with no label required, is done with any shape (teeth by FDI number)", () => {
    const entry = shapeTask(labels, []);
    expect(shapesDone(entry, [])).toBe(false);
    expect(shapesDone(entry, [shape("core")])).toBe(true);
  });

  it("with one label, needs one shape", () => {
    const entry = shapeTask(labels.slice(0, 1));
    expect(shapesDone(entry, [])).toBe(false);
    expect(shapesDone(entry, [shape("core")])).toBe(true);
  });
});

describe("answersMask", () => {
  it("counts an empty mask only where no label is needed", () => {
    expect(holdsMask(maskTask(), body())).toBe(false);
    expect(holdsMask(maskTask(), body(["core", 0]))).toBe(false);
    expect(holdsMask(maskTask(), body(["core", 3]))).toBe(true);
    expect(answersMask(maskTask(), body())).toBe(false);
    expect(answersMask(maskTask({ requiredLabels: [] }), body())).toBe(true);
    expect(answersMask(maskTask({ requiredLabels: [] }), undefined)).toBe(false);
  });
});
