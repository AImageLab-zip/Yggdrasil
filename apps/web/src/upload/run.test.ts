// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { UploadSource } from "./client.ts";
import type { PlanPatient } from "./plan.ts";
import {
  assetIdentity,
  type RunDeps,
  runUpload,
  type SealedMeta,
  type SeriesProgress,
  seriesLayout,
  UploadRun,
} from "./run.ts";

const source = (id: string) => ({ slot: { id, size: 10 } }) as unknown as UploadSource;

describe("UploadRun", () => {
  it("drops its plaintext on Lock and keeps what resuming needs", () => {
    const run = new UploadRun();
    const patient = run.id("patient:file:MRN-1");
    run.written.add("patient:file:MRN-1");
    run.complete.add("s#uid:1");
    run.assetIds.set("s#uid:1", "done");
    run.assetMetas.set("s#uid:1", { id: "done", meta: { kind: "asset" } as never });
    run.assetIds.set("s#uid:2", "in-flight");
    run.assetMetas.set("s#uid:2", { id: "in-flight", meta: { kind: "asset" } as never });
    run.batches.set("s", { indices: [1], keys: ["s#uid:2"], sources: [source("in-flight")] });
    run.parts.set("in-flight", new Set([1, 2]));
    run.parts.set("done", new Set([1]));

    run.dropPlaintext();

    expect(run.batches.size).toBe(0);
    expect(run.assetMetas.size).toBe(0);
    expect([...run.pending]).toEqual([["s#uid:2", "in-flight"]]);
    expect(run.parts.has("in-flight")).toBe(false);
    expect(run.parts.has("done")).toBe(true);
    expect(run.assetIds.get("s#uid:1")).toBe("done");
    expect(run.id("patient:file:MRN-1")).toBe(patient);
    expect(run.written.has("patient:file:MRN-1")).toBe(true);
    expect(run.complete.has("s#uid:1")).toBe(true);
  });

  it("keeps its state as JSON, the batches in flight as pending", () => {
    const run = new UploadRun();
    const series = run.id("series:s");
    run.written.add("series:s");
    run.complete.add("s#uid:1");
    run.assetIds.set("s#uid:1", "a1");
    run.assetMetas.set("s#uid:1", { id: "a1", meta: { kind: "asset" } as never });
    run.assetIds.set("s#sha256:ff", "a2");
    run.assetMetas.set("s#sha256:ff", { id: "a2", meta: { kind: "asset" } as never });
    run.batches.set("s", { indices: [1], keys: ["s#sha256:ff"], sources: [source("a2")] });
    run.identities.set("s@0", "uid:1");
    run.finished.add("t");
    run.uploaded.set("t", { patientId: "p", studyId: "st", seriesId: "se", plugin: "x@1" });

    const restored = UploadRun.restore(JSON.parse(JSON.stringify(run.snapshot())));

    expect(restored.id("series:s")).toBe(series);
    expect(restored.written.has("series:s")).toBe(true);
    expect([...restored.complete]).toEqual(["s#uid:1"]);
    expect([...restored.pending]).toEqual([["s#sha256:ff", "a2"]]);
    expect(restored.assetMetas.get("s#uid:1")?.id).toBe("a1");
    expect(restored.assetMetas.get("s#sha256:ff")?.id).toBe("a2");
    expect(restored.batches.size).toBe(0);
    // Indices belong to the files of one page.
    expect(restored.identities.size).toBe(0);
    expect(restored.finished.has("t")).toBe(true);
    expect(restored.uploaded.get("t")?.seriesId).toBe("se");
  });
});

describe("UploadRun.createdRows (SETUP-25)", () => {
  it("names the patients it made, and its studies under patients that were there", () => {
    const run = new UploadRun();
    const made = run.id("patient:p1");
    run.written.add("patient:p1");
    run.written.add("study:p1/s1");
    run.id("study:p1/s1");
    // An existing patient (no ID of the run's), its form rewritten, and a new study under it.
    run.written.add("patient:p2");
    const study = run.id("study:p2/s1");
    run.written.add("study:p2/s1");
    // Assigned but never written.
    run.id("patient:p3");
    expect(run.createdRows()).toEqual({ patients: [made], studies: [study] });
  });
});

describe("UploadRun.unfinishedRows", () => {
  const item = (key: string) => ({ key, excluded: false, scanned: { assets: [[0]] } });
  const patient = (key: string, ...studies: [string, string[]][]) =>
    ({
      key,
      studies: studies.map(([study, keys]) => ({ key: study, series: keys.map(item) })),
    }) as unknown as PlanPatient;

  it("names what a run left half sent, at its top level", () => {
    const run = new UploadRun();
    const write = (key: string) => {
      run.written.add(key);
      return run.id(key);
    };
    // P1: one series finished, one not, and a study with nothing finished.
    write("patient:p1");
    write("study:p1/a");
    write("series:s1");
    run.finished.add("s1");
    const half = write("series:s2");
    const study = write("study:p1/b");
    write("series:s3");
    // P2: nothing finished. P3: finished. P4 was in the project before, with a series of its own.
    const empty = write("patient:p2");
    write("study:p2/a");
    write("series:s4");
    write("patient:p3");
    run.finished.add("s5");
    run.adopt("s6", "stored");
    const plan = [
      patient("p1", ["a", ["s1", "s2"]], ["b", ["s3"]]),
      patient("p2", ["a", ["s4"]]),
      patient("p3", ["a", ["s5"]]),
      patient("p4", ["a", ["s6"]]),
    ];
    expect(run.unfinishedRows(plan)).toEqual({
      patients: [empty],
      studies: [study],
      series: [half],
    });
  });
});

describe("a resumed run's progress", () => {
  it("counts what was sent before, whose files are not matched again yet", async () => {
    const run = new UploadRun();
    // After a reload: "a" is finished, two files of "b" are stored, no identity is known.
    run.finished.add("a");
    for (const key of ["a#sha256:1", "b#uid:1", "b#uid:2"]) run.complete.add(key);
    const item = (key: string, assets: number) => ({
      key,
      excluded: false,
      modality: "gone",
      scanned: { assets: Array.from({ length: assets }, (_, i) => [i]) },
    });
    const plan = [
      { key: "p", pseudonym: "P", studies: [{ key: "s", series: [item("a", 1), item("b", 3)] }] },
    ] as unknown as PlanPatient[];
    const last = new Map<string, SeriesProgress>();
    await runUpload(
      plan,
      run,
      {
        uidSecret: new Uint8Array(32),
        entries: new Map(),
        index: { patients: new Map(), series: new Map(), studiesOf: () => [] },
      } as unknown as RunDeps,
      { onSeries: (key, progress) => last.set(key, progress) },
      new AbortController().signal,
    );
    expect(last.get("a")).toMatchObject({ state: "done", complete: 1 });
    // Its modality is unknown here, so it fails before sending anything: the count stays.
    expect(last.get("b")).toMatchObject({ state: "failed", complete: 2, assets: 3 });
  });
});

describe("assetIdentity", () => {
  it("is the remapped SOP Instance UID, else the hash of the bytes", async () => {
    const bytes = new TextEncoder().encode("abc").buffer as ArrayBuffer;
    const dicom = { kind: "asset", format: "dicom", mediaType: "application/dicom" } as const;
    expect(await assetIdentity(bytes, { ...dicom, dicom: { sopInstanceUid: "2.25.1" } })).toBe(
      "uid:2.25.1",
    );
    expect(await assetIdentity(bytes, dicom)).toBe(
      "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("seriesLayout (volume-v1 §7)", () => {
  const dicom = (id: string, k: number, echoNumber?: number): SealedMeta => ({
    id,
    meta: {
      kind: "asset",
      format: "dicom",
      mediaType: "application/dicom",
      dicom: {
        rows: 2,
        columns: 2,
        imagePositionPatient: [0, 0, 3 * k],
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        ...(echoNumber === undefined ? {} : { echoNumber }),
      },
    },
  });
  const geometry = {
    dimensions: [2, 2, 2],
    spacing: [1, 1, 3],
    origin: [0, 0, 0],
    direction: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  };

  it("gives a dual-echo series volume 0's geometry and both keys", () => {
    const metas = [dicom("a", 0, 2), dicom("b", 1, 2), dicom("c", 0, 1), dicom("d", 1, 1)];
    expect(seriesLayout(metas)).toEqual({
      geometry,
      volumes: [{ echoNumber: 1 }, { echoNumber: 2 }],
    });
    expect(seriesLayout([dicom("a", 0), dicom("b", 1)])).toEqual({ geometry });
    expect(seriesLayout([dicom("a", 0), dicom("b", 0)])).toEqual({});
  });

  it("lists a 4D NIfTI file's volumes by index", () => {
    const nifti: SealedMeta = {
      id: "n",
      meta: { kind: "asset", format: "nifti", mediaType: "application/gzip" },
      volume: geometry as SealedMeta["volume"],
      volumes: 3,
    };
    expect(seriesLayout([nifti])).toEqual({
      geometry,
      volumes: [{ index: 0 }, { index: 1 }, { index: 2 }],
    });
    expect(seriesLayout([{ ...nifti, volumes: undefined }])).toEqual({ geometry });
  });
});
