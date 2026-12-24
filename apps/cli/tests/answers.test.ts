import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AnnotationPayload, type AssetMeta, type Manifest, validate } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import {
  type AnswerProject,
  canonical,
  compareAnswers,
  contentOf,
  countLines,
  type Held,
  heldAnswers,
  linesOf,
  readAnswers,
  SPACES,
  sendAnswers,
} from "../src/answers.ts";
import { ApiError } from "../src/api.ts";
import type { Project } from "../src/project.ts";

const labels = (...ids: string[]) => ({
  labels: ids.map((id) => ({ id, name: id, color: "#E5484D" })),
});
const options = (...ids: string[]) => ({ options: ids.map((id) => ({ id, name: id })) });
const manifest = {
  manifestVersion: 3,
  tasks: [
    { id: "report", type: "ygg.value.text@1", level: "study", config: { maxLength: 40 } },
    { id: "age", type: "ygg.value.number@1", level: "patient", config: { maximum: 120 } },
    { id: "side", type: "ygg.classification.single@1", level: "study", config: options("a", "b") },
    {
      id: "signs",
      type: "ygg.classification.multi@1",
      level: "series",
      modality: "ios",
      config: { ...options("x", "y", "z"), maxSelected: 2 },
    },
    {
      id: "length",
      type: "ygg.geometry.line@1",
      level: "series",
      modality: "mri",
      config: labels("size"),
    },
    {
      id: "teeth",
      type: "ygg.geometry.polygon@1",
      level: "asset",
      modality: "photo",
      config: labels("11", "12"),
    },
    {
      id: "marks",
      type: "ygg.geometry.point@1",
      level: "asset",
      modality: "photo",
      config: labels("tip"),
    },
    {
      id: "events",
      type: "ygg.temporal.frame-tag@1",
      level: "asset",
      modality: "video",
      config: labels("q1"),
    },
    {
      id: "mask",
      type: "ygg.segmentation.labelmap@1",
      level: "series",
      modality: "mri",
      config: labels("size"),
    },
    { id: "broken", type: "ygg.classification.single@1", level: "study", config: {} },
  ],
} as unknown as Manifest;

const row = <T extends { id: string }>(...rows: T[]) => new Map(rows.map((r) => [r.id, r]));
const project: AnswerProject = {
  manifest,
  index: {
    patients: row(
      { id: "p1", meta: { kind: "patient", pseudonym: "P-1" } },
      { id: "p2", meta: { kind: "patient", pseudonym: "P-2" } },
    ),
    studies: row(
      { id: "s1", patientId: "p1", meta: { kind: "study", description: "visit" } },
      { id: "s2", patientId: "p2", meta: { kind: "study", timepoint: "first" } },
      { id: "s3", patientId: "p2", meta: { kind: "study", timepoint: "second" } },
    ),
    series: row(
      {
        id: "up",
        studyId: "s1",
        modality: "ios",
        plugin: "ygg.mesh@1",
        meta: { sequence: "upper" },
      },
      {
        id: "lo",
        studyId: "s1",
        modality: "ios",
        plugin: "ygg.mesh@1",
        meta: { sequence: "lower" },
      },
      {
        id: "ph",
        studyId: "s1",
        modality: "photo",
        plugin: "ygg.image2d@1",
        meta: { description: "front" },
      },
      { id: "two", studyId: "s2", modality: "photo", plugin: "ygg.image2d@1", meta: {} },
      { id: "vid", studyId: "s1", modality: "video", plugin: "ygg.video@1", meta: {} },
      { id: "mr", studyId: "s2", modality: "mri", plugin: "ygg.volume@1", meta: {} },
      { id: "mr2", studyId: "s3", modality: "mri", plugin: "ygg.volume@1", meta: {} },
    ),
  } as unknown as AnswerProject["index"],
  assetsOf: async (seriesId) =>
    (seriesId === "two" ? ["i1", "i2"] : [`image-of-${seriesId}`]).map((id) => ({
      id,
      meta: {
        kind: "asset",
        ...(seriesId === "vid" && { video: { frames: 100 } }),
      } as unknown as AssetMeta,
    })),
};

const ORIGIN = {
  system: "Yggdrasil 3",
  authorKind: "person",
  author: "Federico Rizzo",
  created: "2025-11-02T09:14:07Z",
};
const D = "Yggdrasil 3: FR";
const read = (...answers: object[]) =>
  readAnswers(
    answers.map((answer) => JSON.stringify({ dataset: D, ...answer })),
    project,
  );
const square = (x: number) => [
  [
    [x, 0],
    [x + 5, 0],
    [x + 5, 5],
    [x, 0],
  ],
];
const pixel = (geometry: object, extra: object = {}) => ({ space: "pixel", ...extra, geometry });
const report = (text: string, extra: object = {}) => ({
  task: "report",
  patient: "P-1",
  body: { text },
  ...extra,
});

describe("reading ready answers", () => {
  it("finds the item of each level and keeps the origin in the payload", async () => {
    const { answers, problems, lines } = await read(
      { task: "age", patient: "P-2", body: { value: 40 } },
      report("Class I.", { study: "visit", origin: ORIGIN }),
      { task: "side", patient: "P-2", timepoint: "second", body: { choice: "a" } },
      { task: "signs", patient: "P-1", sequence: "lower", body: { choices: ["x", "z"] } },
      {
        task: "length",
        patient: "P-2",
        timepoint: "first",
        body: { label: "size" },
        selector: {
          space: "voxel",
          frameOfReference: "series",
          geometry: {
            type: "LineString",
            coordinates: [
              [1, 2, 3],
              [4, 5, 3],
            ],
          },
        },
      },
      {
        task: "marks",
        patient: "P-1",
        series: "front",
        body: { label: "tip" },
        selector: pixel({ type: "Point", coordinates: [3.5, 4] }),
      },
      { task: "events", patient: "P-1", body: { tags: [{ label: "q1", frame: 99, time: 3 }] } },
    );
    expect(problems).toEqual([]);
    expect(lines).toBe(7);
    expect(answers.map(({ target }) => `${target.kind} ${target.id}`)).toEqual([
      "patient p2",
      "study s1",
      "study s3",
      "series lo",
      "series mr",
      "asset image-of-ph",
      "asset image-of-vid",
    ]);
    expect(JSON.parse(answers[1]?.payload ?? "")).toEqual({
      body: { text: "Class I." },
      origin: ORIGIN,
    });
  });

  it("makes one annotation of each part of a polygon", async () => {
    const { answers, problems, lines } = await read({
      task: "teeth",
      patient: "P-1",
      body: { label: "11" },
      selector: pixel({ type: "MultiPolygon", coordinates: [square(0), square(20)] }),
      origin: ORIGIN,
    });
    expect(problems).toEqual([]);
    expect([lines, answers.length]).toEqual([1, 2]);
    expect(answers.map(({ payload }) => JSON.parse(payload))).toEqual(
      [0, 20].map((x) => ({
        body: { label: "11" },
        selector: pixel({ type: "Polygon", coordinates: square(x) }),
        origin: ORIGIN,
      })),
    );
    expect(countLines(answers)).toEqual([`  2  teeth  ${D}`]);
  });

  const polygon = (x: number, extra: object = {}) => ({
    task: "teeth",
    patient: "P-1",
    body: { label: "11" },
    selector: pixel({ type: "Polygon", coordinates: square(x) }),
    ...extra,
  });

  it.each<[string, object[], RegExp]>([
    ["an unknown task", [report("a", { task: "none" })], /no task none/],
    ["an unknown field", [report("a", { stduy: "x" })], /additional properties.*stduy/],
    ["an unknown patient", [report("a", { patient: "P-9" })], /no patient P-9/],
    ["several studies left", [report("a", { patient: "P-2" })], /2 studies of P-2 match/],
    ["no such study", [report("a", { study: "other" })], /no such study/],
    ["a series for a study's answer", [report("a", { series: "front" })], /leave series out/],
    [
      "several series left",
      [{ task: "signs", patient: "P-1", body: { choices: [] } }],
      /2 series of P-1 match/,
    ],
    ["the wrong body", [report("a", { body: { choice: "a" } })], /body/],
    ["a text longer than the task's", [report("x".repeat(41))], /too-long/],
    [
      "an option the task has not",
      [{ task: "side", patient: "P-1", body: { choice: "c" } }],
      /unknown-option/,
    ],
    [
      "too many options",
      [{ task: "signs", patient: "P-1", sequence: "upper", body: { choices: ["x", "y", "z"] } }],
      /too-many/,
    ],
    ["a label the task has not", [polygon(0, { body: { label: "48" } })], /unknown-label/],
    ["a shape without a place", [polygon(0, { selector: undefined })], /selector-required/],
    [
      "another geometry",
      [polygon(0, { selector: pixel({ type: "Point", coordinates: [1, 1] }) })],
      /selector-geometry/,
    ],
    [
      "an open ring",
      [
        polygon(0, {
          selector: pixel({
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 1],
              ],
            ],
          }),
        }),
      ],
      /ring-open/,
    ],
    [
      "another space",
      [
        polygon(0, {
          selector: { space: "slide", geometry: { type: "Point", coordinates: [1, 1] } },
        }),
      ],
      /not in slide coordinates/,
    ],
    [
      "a selector on an answer",
      [report("a", { selector: { space: "pixel" } })],
      /only shapes have a selector/,
    ],
    [
      "a mask",
      [{ task: "mask", patient: "P-2", timepoint: "first", body: {} }],
      /imported with --plan/,
    ],
    ["a task with broken settings", [report("a", { task: "broken" })], /settings are not valid/],
    ["a series of several images", [polygon(0, { patient: "P-2" })], /series of one image.*2/],
    [
      "a frame past the video's end",
      [{ task: "events", patient: "P-1", body: { tags: [{ label: "q1", frame: 100, time: 4 }] } }],
      /past the video's last \(99\)/,
    ],
    [
      "a person without a name",
      [report("a", { origin: { system: "S", authorKind: "person" } })],
      /needs an author/,
    ],
    ["a second answer", [report("a"), report("b")], /line 2: .* already answers report .* line 1/],
    ["a shape twice", [polygon(0), polygon(9), polygon(0)], /line 3: the same shape as line 1/],
  ])("refuses %s, by its line", async (_, answers, problem) => {
    const { problems } = await read(...answers);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(problem);
    expect(problems[0]).toMatch(/^line \d+: /);
  });

  it("says which line is not JSON, counting empty ones", async () => {
    const { problems, lines } = await readAnswers(["", "{", ""], project);
    expect(lines).toBe(1);
    expect(problems[0]).toMatch(/^line 2: not JSON/);
  });

  it("reads a file's lines whenever they are asked for", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ygg-lines-"));
    try {
      writeFileSync(join(dir, "a.jsonl"), "one\r\ntwo\n");
      const lines = linesOf(join(dir, "a.jsonl"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const read: string[] = [];
      for await (const line of lines) read.push(line);
      expect(read).toEqual(["one", "two"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("holds the format's document to its own schema", () => {
    const text = readFileSync(
      new URL("../../../specs/annotation/imported-answer-v1.md", import.meta.url),
      "utf8",
    );
    const example = /```jsonl\n([\s\S]*?)```/.exec(text)?.[1]?.trim().split("\n") ?? [];
    expect(example.length).toBeGreaterThan(5);
    for (const line of example) {
      expect(
        validate("urn:ygg:schema:annotation:imported-answer:1", JSON.parse(line)),
      ).toMatchObject({
        ok: true,
      });
    }
  });

  it("knows the coordinate spaces of the built-in modalities", () => {
    for (const [ref, spaces] of Object.entries(SPACES)) {
      const name = ref.slice("ygg.".length, ref.indexOf("@"));
      const { coordinateSpaces } = JSON.parse(
        readFileSync(
          new URL(`../../../plugins/modality-${name}/descriptor.json`, import.meta.url),
          "utf8",
        ),
      ) as { coordinateSpaces: string[] };
      expect(coordinateSpaces.filter((space) => space !== "media-time")).toEqual(spaces);
    }
  });
});

/** A project whose server keeps what is sent, and may lose an answer or rotate the key once. */
function fakeProject(fail: { lose?: number; stale?: number; refuse?: boolean } = {}) {
  const rows: Record<string, unknown>[] = [];
  const posts: Record<string, unknown>[] = [];
  let epoch = 1;
  const fake = {
    id: "project",
    get epoch() {
      return epoch;
    },
    refreshKeys: async () => {
      epoch++;
    },
    sealAnnotation: (_id: string, _target: unknown, _task: string, payload: unknown) => ({
      payload,
      epoch,
    }),
    signatureVerifies: () => true,
    openAnnotation: (row: { payload: { payload: AnnotationPayload } }) => row.payload.payload,
    session: {
      api: {
        GET: async (_: string, { params }: { params: { query: { dataset: string } } }) => ({
          response: new Response(),
          data: {
            // As a server without the filter answers: everything.
            items: rows.map((row) => ({ ...row, deletedAt: null })),
            next: null,
          },
          query: params.query,
        }),
        POST: async (_: string, { body }: { body: Record<string, unknown> }) => {
          posts.push(body);
          const refused = (slug: string, status = 409) => ({
            response: new Response(null, { status }),
            error: { type: `urn:ygg:problem:${slug}`, title: slug },
          });
          if (fail.refuse) return refused("read-only", 403);
          if (posts.length === fail.stale) return refused("stale-epoch");
          if (!rows.some(({ id }) => id === body.id)) rows.push(body);
          if (posts.length === fail.lose) throw new TypeError("connection lost");
          return { response: new Response(null, { status: 201 }), data: body };
        },
      },
    },
  };
  return { project: fake as unknown as Project, rows, posts };
}

describe("sending ready answers", () => {
  const send = (fake: { project: Project }, answers: Parameters<typeof sendAnswers>[0]) =>
    sendAnswers(answers, { project: fake.project, manifestVersion: 3 });
  const texts = async (count: number) =>
    (await read(...Array.from({ length: count }, (_, i) => report("a", { dataset: `D${i}` }))))
      .answers;

  it("sends submitted annotations named by their dataset, once each", async () => {
    const fake = fakeProject();
    const { answers } = await read(report("Class I.", { origin: ORIGIN }));
    expect(await send(fake, answers)).toEqual({ sent: 1, failed: 0, stopped: false });
    expect(fake.rows).toMatchObject([
      {
        task: "report@3",
        type: "ygg.value.text@1",
        target: { kind: "study", id: "s1" },
        status: "submitted",
        dataset: D,
        payload: { payload: { body: { text: "Class I." }, origin: ORIGIN } },
      },
    ]);
    // Run again: what the project holds is found there, not in a file of this machine.
    const held = await heldAnswers(fake.project, new Set([D]));
    expect(compareAnswers(answers, held)).toMatchObject({ missing: [], differing: [] });
    // Another dataset's annotations are not this one's.
    expect((await heldAnswers(fake.project, new Set(["other"]))).size).toBe(0);
  });

  it("sends the same bytes again when an answer was lost", async () => {
    const fake = fakeProject({ lose: 1 });
    expect(await send(fake, await texts(1))).toMatchObject({ sent: 1, failed: 0 });
    expect(fake.posts).toHaveLength(2);
    expect(fake.posts[1]).toEqual(fake.posts[0]);
    expect(fake.rows).toHaveLength(1);
  });

  it("seals again under the new key when the project's rotated", async () => {
    const fake = fakeProject({ stale: 3 });
    expect(await send(fake, await texts(12))).toMatchObject({ sent: 12, failed: 0 });
    expect(fake.rows).toHaveLength(12);
    expect(fake.project.epoch).toBe(2);
  });

  it("stops when the server refuses one after the other", async () => {
    const fake = fakeProject({ refuse: true });
    const failures: unknown[] = [];
    const result = await sendAnswers(
      await texts(60),
      { project: fake.project, manifestVersion: 3 },
      { failed: (_, error) => failures.push(error) },
    );
    expect(result).toMatchObject({ sent: 0, stopped: true });
    expect(result.failed).toBeLessThan(30);
    expect(failures[0]).toBeInstanceOf(ApiError);
  });

  it("tells what is missing from what differs, and never overwrites", async () => {
    const [first, second] = (await read(report("one"), report("two", { dataset: "E" }))).answers;
    const [shape, other] = (
      await read(
        ...[0, 9].map((x) => ({
          task: "teeth",
          patient: "P-1",
          body: { label: "11" },
          selector: pixel({ type: "Polygon", coordinates: square(x) }),
          origin: ORIGIN,
        })),
      )
    ).answers;
    if (!first || !second || !shape || !other) throw new Error("four answers");
    const held = new Map<string, Held[]>([
      ["report|s1|E", [{ id: "x", content: "something else", origin: "", signed: true }]],
      [
        `teeth|image-of-ph|${D}`,
        [{ id: "y", content: shape.content, origin: "another", signed: true }],
      ],
    ]);
    expect(compareAnswers([first, second, shape, other], held)).toEqual({
      missing: [first, other],
      already: [],
      differing: [second, shape],
    });
  });

  it("tells answers apart by what they say, whatever the order of their keys", () => {
    expect(canonical({ b: [{ d: 1, c: 2 }], a: 1 })).toBe('{"a":1,"b":[{"c":2,"d":1}]}');
    const body = { text: "a" };
    expect(contentOf({ body, origin: ORIGIN } as AnnotationPayload).content).toBe(
      contentOf({ body } as AnnotationPayload).content,
    );
  });

  it("reads and compares 88,000 outlines in seconds", async () => {
    function* lines() {
      for (let i = 0; i < 88_000; i++) {
        const outline = Array.from({ length: 60 }, (_, k) => [i % 997, k * 1.25 + i]);
        yield JSON.stringify({
          task: "teeth",
          patient: "P-1",
          dataset: D,
          body: { label: "11" },
          selector: pixel({ type: "Polygon", coordinates: [[...outline, outline[0]]] }),
          origin: ORIGIN,
        });
      }
    }
    const started = performance.now();
    const { answers, problems } = await readAnswers(lines(), project);
    expect(problems).toEqual([]);
    const held = new Map<string, Held[]>([
      [
        `teeth|image-of-ph|${D}`,
        answers
          .slice(0, 1000)
          .map(({ content, origin }) => ({ id: "x", content, origin, signed: true })),
      ],
    ]);
    const { missing, already } = compareAnswers(answers, held);
    expect([missing.length, already.length]).toEqual([87_000, 1000]);
    expect(performance.now() - started).toBeLessThan(60_000);
  }, 90_000);
});
