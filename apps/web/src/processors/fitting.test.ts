// Which models fit a project: invented ones, by what their descriptors say. The images they read,
// a place for everything they write (type, images, level, labels), what they read first, and one
// entry a processor, its newest version.
import type { Manifest, ProcessorDescriptor } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import type { OfferedProcessor } from "./catalog.ts";
import { addable, notRunning, offers } from "./fitting.ts";
import { inventedModel as entry } from "./inventedModels.ts";

const MASK = "ygg.segmentation.labelmap@1";
const POINT = "ygg.geometry.point@1";

const task = (id: string, type: string, labels: string[] = [], over: object = {}) => ({
  id,
  name: id,
  type,
  level: "series",
  modality: "ct",
  config: { labels: labels.map((label) => ({ id: label, name: label })) },
  ...over,
});
const project = (tasks: object[], modalities: object[] = [{ id: "ct", plugin: "ygg.volume@1" }]) =>
  ({ manifestVersion: 1, modalities, tasks }) as unknown as Manifest;

const LIVER = project([task("organs", MASK, ["liver", "tumour"]), task("marks", POINT, ["x"])]);
const only = (offered: OfferedProcessor, manifest: Manifest) => offers([offered], manifest, [])[0];

describe("what fits", () => {
  it("needs the images and a place for what it writes", () => {
    expect(only(entry({ labels: ["liver"] }), LIVER)).toMatchObject({
      fits: true,
      candidates: ["organs"],
      step: { outputs: [{ output: "mask", task: "organs" }] },
    });
    // Other images: not listed at all.
    const video = entry({ inputs: { level: "series", modalities: ["ygg.video@1"] } });
    expect(only(video, LIVER)).toBeUndefined();
    // The right type of task, with none of the labels it writes: it needs one of its own.
    const other = only(entry({ labels: ["canine", "molar"] }), LIVER);
    expect(other).toMatchObject({ fits: false, candidates: [] });
    expect(other?.lacking.outputs.map(({ id }) => id)).toEqual(["mask"]);
    // A type no task records.
    const box = entry({ outputs: [{ id: "boxes", type: "ygg.geometry.box@1" }] });
    expect(only(box, LIVER)?.fits).toBe(false);
  });

  it("offers to suggest covers only for images that can be covered", () => {
    const BOX = "ygg.geometry.box@1";
    const finder = (modalities: string[]) =>
      entry({
        inputs: { level: "series", modalities } as never,
        outputs: [{ id: "boxes", type: BOX }],
      });
    const outputs = (modalities: string[]) => {
      const manifest = project(
        [],
        modalities.map((plugin, n) => ({ id: `m${n}`, plugin })),
      );
      return offers([finder(modalities)], manifest, [], new Map(), true)[0]?.step.outputs;
    };
    const covers = [{ output: "boxes", task: "ygg.covers" }];
    expect(outputs(["ygg.image2d@1"])).toEqual(covers);
    expect(outputs(["ygg.ultrasound@1"])).toEqual(covers);
    expect(outputs(["ygg.video@1", "ygg.volume@1"])).toEqual(covers);
    expect(outputs(["ygg.video@1"])).toBeUndefined();
    expect(outputs(["ygg.slide@1"])).toBeUndefined();
  });

  it("matches labels by name, and leaves out those the task lacks", () => {
    const model = entry({ labels: ["a1", "a2"], labelNames: { a1: "Liver", a2: "Spleen" } });
    expect(only(model, LIVER)?.step.outputs).toEqual([
      { output: "mask", task: "organs", labels: { a1: "liver", a2: null } },
    ]);
  });

  it("asks for a place for everything it writes, and all it reads", () => {
    const two = entry({
      outputs: [
        { id: "mask", type: MASK },
        { id: "report", type: "ygg.value.text@1" },
      ],
    });
    expect(only(two, LIVER)?.lacking.outputs.map(({ id }) => id)).toEqual(["report"]);
    const reading = (type: string, optional: boolean) =>
      entry({
        inputs: {
          level: "series",
          modalities: ["ygg.volume@1"],
          annotations: [{ id: "in", type, optional }],
        } as ProcessorDescriptor["inputs"],
      });
    expect(only(reading(POINT, false), LIVER)?.fits).toBe(true);
    expect(only(reading("ygg.geometry.box@1", false), LIVER)?.lacking.inputs).toEqual([
      "ygg.geometry.box@1",
    ]);
    expect(only(reading("ygg.geometry.box@1", true), LIVER)?.fits).toBe(true);
    const sequences = entry({
      inputs: { level: "series", modalities: ["ygg.volume@1"], sequences: ["t1", "flair"] },
    });
    expect(only(sequences, LIVER)?.lacking.sequences).toEqual(["t1", "flair"]);
    const named = project(
      [task("organs", MASK, ["x"])],
      [
        {
          id: "ct",
          plugin: "ygg.volume@1",
          sequences: [
            { id: "s1", name: "T1" },
            { id: "s2", name: "FLAIR" },
          ],
        },
      ],
    );
    expect(only(sequences, named)?.fits).toBe(true);
  });

  it("writes only into tasks on images it reads, at a level it can be about", () => {
    const both = project(
      [task("photos", MASK, ["x"], { modality: "photo", level: "asset" })],
      [
        { id: "ct", plugin: "ygg.volume@1" },
        { id: "photo", plugin: "ygg.image2d@1" },
      ],
    );
    expect(only(entry({}), both)?.fits).toBe(false);
    for (const [level, fits] of [
      ["patient", false],
      ["region", false],
      ["series", true],
    ] as const) {
      const note = project([
        task("note", "ygg.value.text@1", [], {
          level,
          ...(level !== "series" && { modality: undefined }),
        }),
      ]);
      const model = entry({ outputs: [{ id: "note", type: "ygg.value.text@1" }] });
      expect(only(model, note)?.fits, level).toBe(fits);
    }
  });

  it("connects one that helps readers to every task it can, one that runs by itself to the best", () => {
    const tasks = project([
      task("few", MASK, ["liver"]),
      task("most", MASK, ["liver", "tumour"]),
      task("none", MASK, ["bone"]),
    ]);
    const tool = entry({ triggers: ["interactive"] });
    expect(only(tool, tasks)?.step.outputs?.map((o) => o.task)).toEqual(["few", "most", "none"]);
    const labels = ["liver", "tumour"];
    const alone = entry({ labels });
    expect(only(alone, tasks)?.step.outputs?.map((o) => o.task)).toEqual(["most"]);
    // The person's own pick, among those that can hold it.
    const [picked] = offers([alone], tasks, [], new Map([[alone.id, ["few", "none"]]]));
    expect(picked?.step.outputs?.map((o) => o.task)).toEqual(["few"]);
  });
});

describe("what the catalog can add", () => {
  it("one a processor, its newest version, which the installation runs with per-job access", () => {
    const id = "org.example.same";
    const versions = ["1.9.0", "1.10.0-rc.1", "1.10.0", "1.2.0"].map((version) =>
      entry({ id, version }),
    );
    const other = entry({});
    expect(addable([...versions, other])).toEqual([versions[2], other]);
    expect(addable([entry({}, { publicKeys: null }), entry({ access: "full-project" })])).toEqual(
      [],
    );
    // A newer version nobody runs here does not hide the one that works.
    const old = entry({ id: "org.example.kept", version: "1.0.0" });
    const unrun = entry({ id: "org.example.kept", version: "2.0.0" }, { publicKeys: null });
    expect(addable([unrun, old])).toEqual([old]);
  });

  it("lists those that fit first, and says when nothing runs one", () => {
    const apart = entry({ labels: ["canine"] });
    const fits = entry({ labels: ["liver"] });
    expect(offers([apart, fits], LIVER, []).map(({ offer }) => offer)).toEqual([fits, apart]);
    const now = Date.parse("2026-12-28T12:00:00Z");
    expect(notRunning({ lastSeenAt: "2026-12-28T11:58:00Z" }, now)).toBe(false);
    expect(notRunning({ lastSeenAt: "2026-12-28T11:00:00Z" }, now)).toBe(true);
    expect(notRunning({ lastSeenAt: null }, now)).toBe(true);
  });
});
