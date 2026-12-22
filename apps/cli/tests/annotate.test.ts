import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { labelmapNifti, pixelGeometry } from "@yggdrasil/cornerstone/labelmap";
import { generateIdentity, ready, uuidv7 } from "@yggdrasil/crypto";
import { encodePng } from "@yggdrasil/ingest/thumbnail";
import type { AssetMeta, Manifest, Task, VolumeGeometry } from "@yggdrasil/specs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  filesUnder,
  ImportPlanError,
  type ImportTargets,
  MaskError,
  match,
  parseImportPlan,
  readMask,
  readShapes,
} from "../src/annotate.ts";
import { ImportState, runImport } from "../src/importRun.ts";
import type { Project } from "../src/project.ts";

const dir = mkdtempSync(join(tmpdir(), "ygg-annotate-"));
const config = mkdtempSync(join(tmpdir(), "ygg-config-"));
const previous = process.env.YGG_CONFIG_DIR;

beforeAll(async () => {
  process.env.YGG_CONFIG_DIR = config;
  await ready();
});
afterAll(() => {
  if (previous === undefined) delete process.env.YGG_CONFIG_DIR;
  else process.env.YGG_CONFIG_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
  rmSync(config, { recursive: true, force: true });
});

const LABELS = { labels: [{ id: "liver" }, { id: "tumour" }, { id: "tool" }] };
const volumeTask = {
  id: "anatomy",
  type: "ygg.segmentation.labelmap@1",
  level: "series",
  modality: "ct",
  config: LABELS,
} as unknown as Task;
const frameTask = {
  id: "tools",
  type: "ygg.segmentation.labelmap@1",
  level: "asset",
  modality: "video",
  config: LABELS,
} as unknown as Task;
const manifest = { manifestVersion: 4, tasks: [volumeTask, frameTask] } as unknown as Manifest;

const volume: VolumeGeometry = {
  dimensions: [2, 2, 2],
  spacing: [1, 1, 2],
  origin: [0, 0, 0],
  direction: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
};

function project(): ImportTargets {
  return {
    manifest,
    patients: [
      { id: "p1", pseudonym: "UNIMORE-0001" },
      { id: "p2", pseudonym: "UNIMORE-0002" },
    ],
    studies: [
      { id: "s1", patientId: "p1" },
      { id: "s2", patientId: "p2" },
    ],
    series: [
      { id: "ct1", studyId: "s1", modality: "ct", geometry: volume },
      { id: "vid2", studyId: "s2", modality: "video", description: "case 2" },
    ],
    assetsOf: async (seriesId) =>
      seriesId === "vid2"
        ? [
            {
              id: "a2",
              meta: { kind: "asset", video: { width: 2, height: 1, frames: 10 } } as AssetMeta,
            },
          ]
        : [],
  };
}

const plan = parseImportPlan(
  JSON.stringify({
    dataset: "Lab ground truth",
    outputs: [
      { task: "anatomy", file: "labels/{patient}.nii", labels: { "1": "liver", "2": "tumour" } },
      { task: "tools", file: "frames/{series}/f_{frame}.png", labels: { "#ff0000": "tool" } },
      { id: "grade", type: "ygg.classification.single@1", table: "grades.csv" },
    ],
  }),
);

describe("the import plan", () => {
  it("reads the SDK importer's format, outputs by task, and leaves what is not a mask out", () => {
    expect(plan.dataset).toBe("Lab ground truth");
    expect(plan.outputs.map(({ task }) => task)).toEqual(["anatomy", "tools"]);
    expect(plan.skipped).toEqual(["grade"]);
    expect(plan.outputs[1]?.labels.get("#ff0000")).toBe("tool");
  });

  it("needs a dataset's name and labels", () => {
    expect(() => parseImportPlan(JSON.stringify({ outputs: [] }))).toThrow(ImportPlanError);
    expect(() =>
      parseImportPlan(JSON.stringify({ dataset: "d", outputs: [{ task: "t", file: "x.png" }] })),
    ).toThrow(/map values/);
  });
});

describe("matching files to targets", () => {
  it("finds a volume's mask by pseudonym and a video's frames by series and frame", async () => {
    const files = [
      "labels/UNIMORE-0001.nii",
      "labels/UNIMORE-0009.nii",
      "frames/case 2/f_3.png",
      "frames/case 2/f_12.png",
      "readme.txt",
    ];
    const matched = await match(plan, project(), files);
    expect(matched.candidates.map(({ file, target, frame }) => [file, target.id, frame])).toEqual([
      ["labels/UNIMORE-0001.nii", "ct1", undefined],
      ["frames/case 2/f_3.png", "a2", 3],
    ]);
    // A patient the project lacks; a frame past the video's end is a problem, not a mask.
    expect(matched.unmatched).toEqual(["labels/UNIMORE-0009.nii", "frames/case 2/f_12.png"]);
    expect(matched.problems.some((problem) => problem.includes("frame 12"))).toBe(true);
  });

  it("says when the task is missing or a label is unknown", async () => {
    const wrong = parseImportPlan(
      JSON.stringify({
        dataset: "d",
        outputs: [
          { task: "nope", file: "x/{patient}.nii", labels: { "1": "liver" } },
          { task: "anatomy", file: "x/{patient}.nii", labels: { "1": "spleen" } },
        ],
      }),
    );
    const { problems, candidates, unmatched } = await match(wrong, project(), [
      "x/UNIMORE-0001.nii",
    ]);
    expect(candidates).toEqual([]);
    expect(problems).toEqual([
      "task nope: the project has no such task",
      "task anatomy: no label spleen",
    ]);
    // The plan's problem is reported once, not as every file of the refused output unmatched.
    expect(unmatched).toEqual([]);
  });
});

describe("reading masks", () => {
  it("maps a NIfTI's values onto the task's labels, and refuses another geometry", async () => {
    const file = labelmapNifti({
      geometry: volume,
      voxels: new Uint8Array([0, 1, 2, 2, 0, 0, 1, 0]),
    });
    const output = plan.outputs[0];
    if (!output) throw new Error("no output");
    const mask = await readMask(file, "m.nii", { geometry: volume, task: volumeTask, output });
    expect([...mask.voxels]).toEqual([0, 1, 2, 2, 0, 0, 1, 0]);
    expect(mask.segments).toEqual([
      { value: 1, label: "liver" },
      { value: 2, label: "tumour" },
    ]);
    const other = { ...volume, spacing: [1, 1, 3] } as VolumeGeometry;
    await expect(
      readMask(file, "m.nii", { geometry: other, task: volumeTask, output }),
    ).rejects.toThrow(MaskError);
  });

  it("reads a colour PNG's colours, and fails on a value the plan does not map", async () => {
    const output = plan.outputs[1];
    if (!output) throw new Error("no output");
    const png = await encodePng({
      width: 2,
      height: 1,
      rgba: new Uint8Array([255, 0, 0, 255, 0, 0, 0, 255]),
    });
    const mask = await readMask(png, "f.png", {
      geometry: pixelGeometry(2, 1),
      task: frameTask,
      output,
    });
    expect([...mask.voxels]).toEqual([3, 0]);
    expect(mask.segments).toEqual([{ value: 3, label: "tool" }]);
    const green = await encodePng({
      width: 2,
      height: 1,
      rgba: new Uint8Array([0, 255, 0, 255, 0, 0, 0, 255]),
    });
    await expect(
      readMask(green, "f.png", { geometry: pixelGeometry(2, 1), task: frameTask, output }),
    ).rejects.toThrow(/#00ff00/);
    await expect(
      readMask(png, "f.png", { geometry: pixelGeometry(3, 1), task: frameTask, output }),
    ).rejects.toThrow(/2 × 1/);
  });
});

describe("running an import", () => {
  it("checks every mask in a dry run, and skips what an earlier run stored", async () => {
    mkdirSync(join(dir, "labels"), { recursive: true });
    writeFileSync(
      join(dir, "labels/UNIMORE-0001.nii"),
      labelmapNifti({ geometry: volume, voxels: new Uint8Array(8).fill(1) }),
    );
    const { candidates } = await match(plan, project(), await filesUnder(dir));
    expect(candidates).toHaveLength(1);
    const identity = generateIdentity();
    const user = uuidv7();
    const projectId = uuidv7();
    const state = await ImportState.of(identity, user, "https://ygg.test", projectId, "gt", dir);
    // Nothing of the project is touched in a dry run.
    const fake = { id: projectId, session: { api: {} } } as unknown as Project;
    const options = {
      project: fake,
      folder: dir,
      dataset: "gt",
      manifestVersion: 4,
      state,
    };
    expect(await runImport(candidates, { ...options, dryRun: true })).toMatchObject({
      failed: 0,
      done: 1,
      already: 0,
    });
    const [first] = candidates;
    if (!first) throw new Error("no candidate");
    await state.set(first.key, { annotationId: uuidv7(), done: true });
    // Kept on disk: another run reads it back.
    const again = await ImportState.of(identity, user, "https://ygg.test", projectId, "gt", dir);
    await again.load();
    expect(await runImport(candidates, { ...options, state: again })).toMatchObject({
      failed: 0,
      done: 0,
      already: 1,
    });
  });
});

describe("shapes (GeoJSON, LabelMe)", () => {
  const teeth = {
    id: "teeth",
    type: "ygg.geometry.polygon@1",
    level: "asset",
    modality: "photo",
    config: { labels: [{ id: "11" }, { id: "21" }] },
  } as unknown as Task;
  const shapesPlan = parseImportPlan(
    JSON.stringify({
      dataset: "IOP release",
      outputs: [
        {
          task: "teeth",
          file: "{patient}/{series}.geojson",
          labels: { "11": "11", "21": "21" },
          ignore: ["99"],
          origin: "center",
        },
      ],
    }),
  );
  const output = shapesPlan.outputs[0];
  if (!output) throw new Error("no output");

  it("matches each picture's file by pseudonym and series description", async () => {
    const targets: ImportTargets = {
      manifest: { manifestVersion: 2, tasks: [teeth] } as unknown as Manifest,
      patients: [{ id: "p", pseudonym: "Patient_1" }],
      studies: [{ id: "s", patientId: "p" }],
      series: [{ id: "x", studyId: "s", modality: "photo", description: "IOP_Frontal_1" }],
      assetsOf: async () => [
        { id: "a", meta: { kind: "asset", image: { width: 100, height: 80 } } as AssetMeta },
      ],
    };
    const { candidates, problems } = await match(shapesPlan, targets, [
      "Patient_1/IOP_Frontal_1.geojson",
    ]);
    expect(problems).toEqual([]);
    expect(candidates.map(({ kind, target }) => [kind, target.id])).toEqual([["shapes", "a"]]);
  });

  it("reads GeoJSON polygons with their class, at pixel centres, and leaves ignored ones out", () => {
    const file = new TextEncoder().encode(
      JSON.stringify({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { label: 11 },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [1, 1],
                  [5, 1],
                  [5, 4],
                ],
              ],
            },
          },
          {
            type: "Feature",
            properties: { label: "99" },
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [0, 0],
                  [1, 0],
                  [1, 1],
                ],
              ],
            },
          },
        ],
      }),
    );
    expect(readShapes(file, output, "ygg.geometry.polygon@1")).toEqual([
      {
        label: "11",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [1, 1],
              [5, 1],
              [5, 4],
              [1, 1],
            ],
          ],
        },
      },
    ]);
    const unknown = new TextEncoder().encode(
      JSON.stringify([
        {
          type: "Feature",
          properties: { label: "48" },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [1, 1],
                [5, 1],
                [5, 4],
              ],
            ],
          },
        },
      ]),
    );
    expect(() => readShapes(unknown, output, "ygg.geometry.polygon@1")).toThrow(/48/);
  });

  it('maps each class to the label of the same ID with "*": "*", only labels the task has', async () => {
    const identity = parseImportPlan(
      JSON.stringify({
        dataset: "IOP release",
        outputs: [{ task: "teeth", file: "{patient}/{series}.geojson", labels: { "*": "*" } }],
      }),
    );
    const out = identity.outputs[0];
    if (!out) throw new Error("no output");
    const targets: ImportTargets = {
      manifest: { manifestVersion: 2, tasks: [teeth] } as unknown as Manifest,
      patients: [{ id: "p", pseudonym: "Patient_1" }],
      studies: [{ id: "s", patientId: "p" }],
      series: [{ id: "x", studyId: "s", modality: "photo", description: "IOP_Frontal_1" }],
      assetsOf: async () => [
        { id: "a", meta: { kind: "asset", image: { width: 100, height: 80 } } as AssetMeta },
      ],
    };
    const matched = await match(identity, targets, ["Patient_1/IOP_Frontal_1.geojson"]);
    expect(matched.problems).toEqual([]);
    expect(matched.candidates).toHaveLength(1);
    const feature = (label: string) => ({
      type: "Feature",
      properties: { label },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [1, 1],
            [5, 1],
            [5, 4],
          ],
        ],
      },
    });
    const known = new Set(["11", "21"]);
    const file = new TextEncoder().encode(JSON.stringify([feature("21")]));
    expect(
      readShapes(file, out, "ygg.geometry.polygon@1", known).map(({ label }) => label),
    ).toEqual(["21"]);
    const stranger = new TextEncoder().encode(JSON.stringify([feature("48")]));
    expect(() => readShapes(stranger, out, "ygg.geometry.polygon@1", known)).toThrow(/48/);
  });

  it("reads LabelMe rectangles as boxes, corners moved to pixel centres", () => {
    const corner = { ...output, origin: "corner" as const };
    const file = new TextEncoder().encode(
      JSON.stringify({
        shapes: [
          {
            label: "21",
            shape_type: "rectangle",
            points: [
              [10, 20],
              [2, 4],
            ],
          },
        ],
      }),
    );
    expect(readShapes(file, corner, "ygg.geometry.box@1")).toEqual([
      { label: "21", geometry: { type: "Box", min: [1.5, 3.5], max: [9.5, 19.5] } },
    ]);
  });
});

describe("attached files (ygg.attachment.file@1)", () => {
  const REPLAY = "application/vnd.yggdrasil.agent-replay+gzip";
  const traceTask = {
    id: "trace",
    type: "ygg.attachment.file@1",
    level: "series",
    modality: "ct",
    config: { mediaTypes: [REPLAY, "application/json"], maxFiles: 2 },
  } as unknown as Task;
  const withTrace = (): ImportTargets => ({
    ...project(),
    manifest: { manifestVersion: 4, tasks: [volumeTask, traceTask] } as unknown as Manifest,
  });
  const replays = parseImportPlan(
    JSON.stringify({
      dataset: "Agent runs",
      outputs: [{ task: "trace", files: "replays/{seriesId}/*.json.gz", mediaType: REPLAY }],
    }),
  );

  it("reads a files output: no labels, a media type, never {frame}", () => {
    const [output] = replays.outputs;
    expect(output).toMatchObject({ task: "trace", attach: true, mediaType: REPLAY });
    const bad = (spec: object) => () =>
      parseImportPlan(JSON.stringify({ dataset: "d", outputs: [{ task: "t", ...spec }] }));
    expect(bad({ files: "a/*.gz", mediaType: "not a type" })).toThrow(/mediaType/);
    expect(bad({ files: "a/{frame}.gz" })).toThrow(/frame/);
    expect(bad({ type: "ygg.attachment.file@1" })).toThrow(/"files"/);
  });

  it("puts every file of a series, found by its ID, in one candidate", async () => {
    const matched = await match(replays, withTrace(), [
      "replays/ct1/run-1.json.gz",
      "replays/ct1/run-2.json.gz",
      "replays/ct9/run-1.json.gz",
    ]);
    expect(matched.problems).toEqual([]);
    expect(matched.unmatched).toEqual(["replays/ct9/run-1.json.gz"]);
    expect(matched.candidates).toHaveLength(1);
    expect(matched.candidates[0]).toMatchObject({
      kind: "files",
      key: "trace|ct1",
      target: { kind: "series", id: "ct1" },
      files: [
        { path: "replays/ct1/run-1.json.gz", name: "run-1.json.gz", mediaType: REPLAY },
        { path: "replays/ct1/run-2.json.gz", name: "run-2.json.gz", mediaType: REPLAY },
      ],
    });
  });

  it("refuses more files than maxFiles, media types the task does not take, and wrong tasks", async () => {
    const many = await match(replays, withTrace(), [
      "replays/ct1/a.json.gz",
      "replays/ct1/b.json.gz",
      "replays/ct1/c.json.gz",
    ]);
    expect(many.candidates).toEqual([]);
    expect(many.problems).toEqual(["UNIMORE-0001: 3 files for task trace, which takes at most 2"]);
    const byExtension = parseImportPlan(
      JSON.stringify({
        dataset: "d",
        outputs: [
          { task: "trace", files: "{seriesId}/*" },
          { task: "anatomy", files: "{seriesId}/*" },
          { task: "trace", file: "{seriesId}/*", labels: { "1": "liver" } },
        ],
      }),
    );
    const { candidates, problems } = await match(byExtension, withTrace(), [
      "ct1/trace.json",
      "ct1/notes.pdf",
    ]);
    expect(candidates).toEqual([]);
    expect(problems).toEqual([
      "ct1/notes.pdf: task trace takes no application/pdf files",
      "task anatomy: files are attached to an attachment task (ygg.attachment.file@1)",
      'task trace: an attachment task: name its files with "files"',
    ]);
  });

  it("uploads the files and creates one annotation, and never twice", async () => {
    const root = mkdtempSync(join(tmpdir(), "ygg-attach-"));
    mkdirSync(join(root, "replays/ct1"), { recursive: true });
    writeFileSync(join(root, "replays/ct1/run-1.json.gz"), new Uint8Array([1, 2, 3]));
    writeFileSync(join(root, "replays/ct1/run-2.json.gz"), new Uint8Array([4, 5]));
    const { candidates } = await match(replays, withTrace(), await filesUnder(root));
    const projectId = uuidv7();
    const created: { body: Record<string, unknown>; payload: unknown }[] = [];
    const slots: string[] = [];
    const existing: { id: string; dataset?: string; target: { id: string } }[] = [];
    const ok = <T>(data: T) => ({ data, response: new Response(null, { status: 200 }) });
    const api = {
      GET: async () => ok({ items: existing, next: null }),
      POST: async (path: string, init: { body?: { assets?: { id: string }[] } }) => {
        if (path.endsWith("/assets")) {
          const ids = (init.body?.assets ?? []).map(({ id }) => id);
          slots.push(...ids);
          return ok({
            slots: ids.map((id) => ({
              id,
              upload: { method: "put", url: `https://s3.test/${id}`, headers: {} },
            })),
          });
        }
        if (path.endsWith("/complete")) return ok({});
        created.push({ body: init.body as Record<string, unknown>, payload: sealed.at(-1) });
        return ok({});
      },
    };
    const sealed: unknown[] = [];
    const fake = {
      id: projectId,
      epoch: 1,
      session: { api },
      objectKey: () => new Uint8Array(32).fill(7),
      sealMeta: () => ({ enc: "", epoch: 1, keyMode: "derived", revision: 0 }),
      sealAnnotation: (_id: string, _target: unknown, _task: string, payload: unknown) => {
        sealed.push(payload);
        return { enc: "", epoch: 1, keyMode: "derived" };
      },
    } as unknown as Project;
    const puts: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      puts.push(String(url));
      return new Response(null, { status: 200, headers: { ETag: '"e"' } });
    }) as typeof fetch;
    try {
      const identity = generateIdentity();
      const state = await ImportState.of(identity, uuidv7(), "https://t", projectId, "runs", root);
      const options = {
        project: fake,
        folder: root,
        dataset: "Agent runs",
        manifestVersion: 4,
        state,
      };
      // Counted in files: two files, one annotation.
      expect(await runImport(candidates, options)).toMatchObject({ done: 2, failed: 0 });
      expect(puts).toHaveLength(2);
      expect(created).toHaveLength(1);
      const [{ body, payload } = { body: {}, payload: undefined }] = created;
      expect(body).toMatchObject({
        task: "trace@4",
        type: "ygg.attachment.file@1",
        target: { kind: "series", id: "ct1" },
        status: "submitted",
        dataset: "Agent runs",
        assets: slots,
      });
      expect(payload).toEqual({
        body: {
          files: [
            { asset: slots[0], name: "run-1.json.gz", mediaType: REPLAY, size: 3 },
            { asset: slots[1], name: "run-2.json.gz", mediaType: REPLAY, size: 2 },
          ],
        },
      });
      // Again, with the kept state: nothing sent.
      expect(await runImport(candidates, options)).toMatchObject({ done: 0, already: 2 });
      // Again without it, the dataset's attachment on the server: nothing sealed or uploaded.
      existing.push({ id: uuidv7(), dataset: "Agent runs", target: { id: "ct1" } });
      await state.discard();
      expect(await runImport(candidates, options)).toMatchObject({ done: 0, already: 2 });
      expect(puts).toHaveLength(2);
      expect(created).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
