// @vitest-environment node
// Snapshots of the tours generated from the starter templates, as readers see them in English:
// a change to a template, a plugin or the generator shows up here for review.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Manifest } from "@yggdrasil/specs";
import { createIntl } from "react-intl";
import { describe, expect, it } from "vitest";
import { locale, messages } from "../i18n/index.ts";
import { registry } from "../plugins.ts";
import { projectRoleStep, taskSteps, uploadTour, workspaceTour } from "./generate.ts";
import { resolveTour, tourText } from "./resolve.ts";

const intl = createIntl({ locale, messages });
const templatesDir = path.resolve(import.meta.dirname, "../../../../specs/templates");
const templates = readdirSync(templatesDir)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => ({
    name: file.replace(/\.json$/, ""),
    manifest: JSON.parse(readFileSync(path.join(templatesDir, file), "utf8")) as Manifest,
  }));

const options = {
  registry,
  text: (value: unknown) => (typeof value === "string" ? value : ""),
  list: (items: readonly string[]) => intl.formatList(items, { type: "conjunction" }),
};

/** A tour as text: one line per step, `anchor (within) | title | paragraphs`. */
function readable(tour: Parameters<typeof resolveTour>[1]): string[] {
  return resolveTour(intl, tour).map((step) =>
    [
      step.within ? `${step.anchor} (in ${step.within})` : step.anchor,
      ...(step.title ? [step.title] : []),
      ...step.body,
    ].join(" | "),
  );
}

/** `manifest` with a required and an optional region task on its point task (`landmarks`). */
function withRegionTasks(manifest: Manifest): Manifest {
  return {
    ...manifest,
    tasks: [
      ...manifest.tasks,
      {
        id: "visibility",
        name: "Visibility",
        type: "ygg.classification.single@1",
        level: "region",
        regionOf: "landmarks",
        required: true,
        config: {
          options: [
            { id: "clear", name: "Clear" },
            { id: "faint", name: "Faint" },
          ],
        },
      },
      {
        id: "note",
        name: "Note",
        type: "ygg.value.text@1",
        level: "region",
        regionOf: "landmarks",
      },
    ] as Manifest["tasks"],
  };
}

describe.each(templates)("the $name template", ({ name, manifest }) => {
  it("generates the workspace tour", () => {
    expect(readable(workspaceTour({ ...options, manifest }))).toMatchSnapshot(`workspace ${name}`);
  });

  it("generates the upload tour", () => {
    expect(readable(uploadTour({ ...options, manifest }))).toMatchSnapshot(`upload ${name}`);
  });
});

describe("generated tours", () => {
  const brain = templates.find((t) => t.name === "brain-tumour-mri")?.manifest as Manifest;

  it("say what the spec's example says, in the project's words", () => {
    const lines = readable(workspaceTour({ ...options, manifest: brain }));
    expect(lines).toContain(
      "labelmap-label-core (in task-tumor-seg) | Tumour segmentation | Segment Necrotic core with the brush (B). | Segment on T1c and FLAIR. Edema is the FLAIR hyperintensity outside the enhancing rim. | Required before the section can be submitted.",
    );
    expect(lines).toContain(
      "task-grade | Grade | Click an option, or press 1 to 2. | Required before the section can be submitted.",
    );
  });

  it("point at Paint over other classes, with its key unless the task sets it", () => {
    const line = (tour: string[]) => tour.filter((l) => l.startsWith("palette-paint-over"));
    expect(line(readable(workspaceTour({ ...options, manifest: brain })))).toEqual([
      "palette-paint-over | Paint over other classes (Shift+B): off, painting and erasing leave other classes as they are; on, they replace them.",
    ]);
    const locked = {
      ...brain,
      tasks: brain.tasks.map((task) =>
        task.type.startsWith("ygg.segmentation.labelmap")
          ? { ...task, config: { ...(task.config as object), paintOverLocked: true } }
          : task,
      ),
    } as Manifest;
    expect(line(readable(workspaceTour({ ...options, manifest: locked })))).toEqual([
      "palette-paint-over | Paint over other classes is set by the task: on, painting and erasing replace other classes; off, they leave them as they are.",
    ]);
  });

  it("follow the tasks on screen, and give a tool's key to the first task it arms", () => {
    const point = { id: "a", name: "A", type: "ygg.geometry.point@1", level: "series" as const };
    const tasks = [
      { ...point, config: { labels: [{ id: "x", name: "X", color: "#E5484D" }] } },
      {
        ...point,
        id: "b",
        name: "B",
        config: { labels: [{ id: "y", name: "Y", color: "#0091FF" }] },
      },
    ];
    const manifest = { ...brain, tasks } as Manifest;
    const lines = readable(workspaceTour({ ...options, manifest, tasks: [tasks[1] as never] }));
    expect(lines.filter((line) => line.startsWith("shape-label-"))).toEqual([
      "shape-label-y (in task-b) | B | Pick Y, then click the image (P).",
    ]);
    // Then how to change shapes without dragging.
    expect(lines.filter((line) => line.startsWith("shape-labels"))).toEqual([
      "shape-labels (in task-b) | B | The panel lists the shapes in a compact list: click one to select it and move the view to it, or its bin to delete it; a mark says it still needs an answer. To change the selected shape, click a handle, then where it goes, or press the arrow keys (Shift: further). Its row changes its label. Enter draws at the centre of the view, without a pointer.",
    ]);
    const both = readable(workspaceTour({ ...options, manifest }));
    expect(both.filter((line) => line.startsWith("shape-label-"))).toEqual([
      "shape-label-x (in task-a) | A | Pick X, then click the image (P).",
      "shape-label-y (in task-b) | B | Pick Y, then click the image.",
    ]);
  });

  it("tell the region tasks of a shape task with it, once, after its labels", () => {
    const dental = templates.find((t) => t.name === "dental-cbct")?.manifest as Manifest;
    const manifest = withRegionTasks(dental);
    const lines = readable(workspaceTour({ ...options, manifest }));
    const at = lines.findIndex((line) => line.startsWith("task-landmarks |"));
    expect(lines[at]).toBe(
      "task-landmarks | Mental foramina: region tasks | Each shape or mask of Mental foramina has its own answers: select one, and answer Visibility and Note under it. | A dot marks a shape still missing a required answer. Next item counts them as open work.",
    );
    expect(lines[at - 3]).toMatch(/^shape-label-foramen-right/);
    expect(lines[at - 2]).toMatch(/^shape-labels \(in task-landmarks\)/);
    expect(lines[at - 1]).toMatch(/^slice-scope \(in task-landmarks\)/);
    // The region tasks have no step of their own, and the on-screen tasks give the same step.
    expect(lines.some((line) => /task-(visibility|note)\b/.test(line))).toBe(false);
    const onScreen = manifest.tasks.filter((task) => task.level !== "region");
    expect(readable(workspaceTour({ ...options, manifest, tasks: onScreen }))).toEqual(lines);
    // A manifest without region tasks has no such step.
    expect(readable(workspaceTour({ ...options, manifest: dental })).join("\n")).not.toMatch(
      /region tasks/,
    );
  });

  it("tell 2D labelmap tasks as masks painted on the image, without interpolation", () => {
    const seg = brain.tasks.find((task) => task.id === "tumor-seg");
    if (!seg) throw new Error("no labelmap task");
    const image = { ...seg, id: "lesion", name: "Lesion", level: "asset" as const };
    const manifest = { ...brain, tasks: [image, ...brain.tasks] } as Manifest;
    const lines = readable(workspaceTour({ ...options, manifest }));
    const ofImage = lines.filter((line) => line.includes("(in task-lesion)"));
    // The first labelmap task on screen takes the brush key, the image's here.
    expect(ofImage[0]).toBe(
      "labelmap-label-core (in task-lesion) | Lesion | Segment Necrotic core with the brush (B) on the image shown: each image has its own mask. | Required before the section can be submitted.",
    );
    expect(ofImage).toContain(
      "labelmap-size (in task-lesion) | The brush diameter in millimetres, or in pixels on images without a pixel spacing; [ and ] change it.",
    );
    expect(ofImage.some((line) => line.startsWith("labelmap-range"))).toBe(false);
    expect(lines).toContain(
      "labelmap-label-core (in task-tumor-seg) | Tumour segmentation | Segment Necrotic core with the brush. | Segment on T1c and FLAIR. Edema is the FLAIR hyperintensity outside the enhancing rim. | Required before the section can be submitted.",
    );
    // Interpolation is the toolbar's, told once: for the volume's task.
    expect(lines.some((line) => line.startsWith("labelmap-range (in task-tumor-seg)"))).toBe(true);
    expect(lines.filter((line) => line.startsWith("palette-interpolate |"))).toHaveLength(1);
  });

  it("tell the area a task is limited to first, with its keys", () => {
    const task = (id: string, within?: string) => ({
      id,
      name: id,
      type: "ygg.geometry.box@1",
      level: "asset",
      modality: "photo",
      config: { labels: [{ id: "x", name: "X", color: "#E5484D" }] },
      ...(within && { within }),
    });
    const manifest = {
      manifestVersion: 1,
      modalities: [{ id: "photo", plugin: "ygg.image2d@1" }],
      tasks: [task("area"), task("cells", "area")],
    } as Manifest;
    const steps = readable(workspaceTour({ ...options, manifest })).filter((step) =>
      step.startsWith("area-section"),
    );
    expect(steps).toHaveLength(1);
    expect(steps[0]).toContain("area-section (in task-cells)");
    expect(steps[0]).toContain("Shift+Z zooms to the area, Shift+Q hides it for a moment.");
  });

  it("tell coded terms and attachments how their controls work", () => {
    const tasks = [
      { id: "code", name: "Code", type: "ygg.ontology.term@1", level: "series", modality: "mri" },
      { id: "file", name: "File", type: "ygg.attachment.file@1", level: "study" },
    ];
    const manifest = { ...brain, tasks } as unknown as Manifest;
    const lines = readable(workspaceTour({ ...options, manifest }));
    expect(lines.find((line) => line.startsWith("task-code"))).toMatch(
      /^task-code \| Code \| Type part of a meaning or a code/,
    );
    expect(lines.find((line) => line.startsWith("task-file"))).toMatch(
      /^task-file \| File \| Attach files such as reports or archives\./,
    );
  });

  it("tell video tasks how to mark frames and which frames they annotate", () => {
    const labels = [{ id: "a", name: "Cutting", color: "#E5484D" }];
    const tasks = [
      {
        id: "phases",
        name: "Phases",
        type: "ygg.temporal.interval@1",
        level: "series",
        modality: "mri",
        config: { labels },
      },
      {
        id: "events",
        name: "Events",
        type: "ygg.temporal.frame-tag@1",
        level: "series",
        modality: "mri",
        config: { labels },
      },
      {
        id: "tools",
        name: "Tools",
        type: "ygg.geometry.box@1",
        level: "series",
        modality: "mri",
        frameRate: 1,
        config: { labels },
      },
    ];
    const manifest = { ...brain, tasks } as unknown as Manifest;
    const lines = readable(workspaceTour({ ...options, manifest }));
    expect(lines.find((line) => line.startsWith("task-phases"))).toMatch(
      /^task-phases \| Phases \| Mark runs of frames of the video:/,
    );
    expect(lines.find((line) => line.startsWith("task-events"))).toMatch(
      /^task-events \| Events \| Tag single frames of the video:/,
    );
    expect(lines.find((line) => line.startsWith("shape-label-a (in task-tools)"))).toContain(
      "This task annotates 1 frame per second",
    );
  });

  it("tell readers where their work stands, and how answers are submitted", () => {
    const auto = readable(workspaceTour({ ...options, manifest: brain }));
    expect(auto.find((line) => line.startsWith("sync-state"))).toContain(
      "submitted once it is complete",
    );
    const explicit = { ...brain, settings: { submission: "explicit" as const } };
    const lines = readable(workspaceTour({ ...options, manifest: explicit }));
    expect(lines.find((line) => line.startsWith("sync-state"))).toContain(
      "Leaving annotation mode submits your answers.",
    );
  });

  it("tell viewers they only read, and leave out submitting and the queue", () => {
    const lines = readable(workspaceTour({ ...options, manifest: brain, canWrite: false }));
    expect(lines.some((line) => line.includes("change nothing"))).toBe(true);
    expect(lines.some((line) => line.startsWith("sync-state"))).toBe(false);
    expect(lines.some((line) => line.startsWith("next-item"))).toBe(false);
  });

  it("tell readers the way into annotation mode, and out of it", () => {
    const viewing = readable(workspaceTour({ ...options, manifest: brain }));
    expect(viewing.find((line) => line.startsWith("annotate-mode"))).toContain("Shift+A");
    expect(viewing.some((line) => line.startsWith("view-mode"))).toBe(false);
    // View mode has no task panel: the reader's answers are the side bar's.
    expect(viewing.some((line) => line.startsWith("workspace-task-panel"))).toBe(false);
    expect(viewing.find((line) => line.startsWith("rail-answers"))).toContain("read-only");
    const annotating = readable(workspaceTour({ ...options, manifest: brain, annotating: true }));
    expect(annotating.find((line) => line.startsWith("view-mode"))).toContain("already saved");
    expect(annotating.some((line) => line.startsWith("workspace-task-panel"))).toBe(true);
    expect(annotating.some((line) => line.startsWith("rail-answers"))).toBe(false);
    const explicit = { ...brain, settings: { submission: "explicit" as const } };
    const submits = readable(workspaceTour({ ...options, manifest: explicit, annotating: true }));
    expect(submits.find((line) => line.startsWith("view-mode"))).toContain("submits");
    const viewer = readable(workspaceTour({ ...options, manifest: brain, canWrite: false }));
    expect(viewer.some((line) => line.startsWith("annotate-mode"))).toBe(false);
    expect(viewer.some((line) => line.startsWith("rail-answers"))).toBe(false);
  });

  it("survive configs a type cannot read, as drafts have", () => {
    const task = { id: "t", name: "T", type: "ygg.geometry.box@1", level: "series" as const };
    expect(taskSteps(task as never, { ...options, manifest: brain })).toEqual([]);
  });

  it("say how smart segment works on tasks bound to an interactive processor", () => {
    const tasks = [
      {
        id: "seg",
        name: "Seg",
        type: "ygg.segmentation.labelmap@1",
        level: "series" as const,
        config: { labels: [{ id: "a", name: "A", color: "#E5484D" }] },
      },
      {
        id: "outline",
        name: "Outline",
        type: "ygg.geometry.polygon@1",
        level: "series" as const,
        config: { labels: [{ id: "a", name: "A", color: "#E5484D" }] },
      },
    ];
    const manifest = {
      ...brain,
      tasks: [...brain.tasks, ...tasks],
      processors: [
        {
          id: "sam",
          trigger: "interactive",
          access: "per-job",
          outputs: [
            { output: "mask", task: "seg" },
            { output: "outline", task: "outline" },
          ],
        },
      ],
    } as Manifest;
    for (const task of tasks) {
      const steps = taskSteps(task as never, { ...options, manifest });
      // The toolbar's AI button, whichever task it arms.
      const anchor = "palette-smart-segment";
      expect(steps.at(-1)?.anchor).toBe(anchor);
      expect(steps.at(-1)?.within).toBeUndefined();
      const unbound = taskSteps(task as never, { ...options, manifest: brain });
      expect(unbound.some((step) => step.anchor === anchor)).toBe(false);
    }
  });

  it("say how dictation works on free-text tasks bound to a transcription processor", () => {
    const task = {
      id: "caption",
      name: "Caption",
      type: "ygg.value.text@1",
      level: "series" as const,
    };
    const manifest = {
      ...brain,
      tasks: [...brain.tasks, task],
      processors: [
        {
          id: "whisper",
          trigger: "interactive",
          access: "per-job",
          outputs: [{ output: "caption", task: "caption" }],
        },
      ],
    } as Manifest;
    const steps = taskSteps(task as never, { ...options, manifest });
    expect(steps.map((step) => step.anchor)).toEqual(["task-caption", "dictation"]);
    expect(steps.at(-1)?.within).toBe("task-caption");
    expect(tourText(intl, steps[1]?.body[0] ?? { text: "" })).toMatch(/^Press Dictate and speak/);
    const unbound = taskSteps(task as never, {
      ...options,
      manifest: { ...brain, tasks: [...brain.tasks, task] },
    });
    expect(unbound.some((step) => step.anchor === "dictation")).toBe(false);
  });

  it("start the project page with the reader's role", () => {
    expect(tourText(intl, projectRoleStep("annotator").body[0])).toBe(
      "As an annotator you answer the project's tasks in the workspace.",
    );
    expect(tourText(intl, projectRoleStep(undefined).body[0])).toBe("Your role in this project.");
  });
});
