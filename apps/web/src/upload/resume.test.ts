// @vitest-environment node
import { describe, expect, it } from "vitest";
import { decodeKept, encodeKept, keptUploadSaver, sourceOf } from "./resume.ts";
import { UploadRun } from "./run.ts";

const PROJECT = "01890a5d-ac96-774b-bcce-b302099a8057";

describe("kept uploads", () => {
  it("read back the site, plan, mapping and run", () => {
    const run = new UploadRun();
    const series = run.id("series:s");
    run.complete.add("s#uid:1");
    const text = encodeKept({
      siteId: "site",
      patients: [
        {
          key: "file:MRN-1",
          sourceId: "MRN-1",
          pseudonym: "P-1",
          form: {},
          formEdited: false,
          studies: [],
        },
      ],
      mapping: new Map([["MRN-1", "P-1"]]),
      folder: { kind: "share" },
      run,
    });
    const kept = decodeKept(text);
    expect(kept?.siteId).toBe("site");
    expect(kept?.folder).toEqual({ kind: "share" });
    expect(kept?.patients[0]?.pseudonym).toBe("P-1");
    expect([...(kept?.mapping ?? [])]).toEqual([["MRN-1", "P-1"]]);
    expect(kept?.run.id("series:s")).toBe(series);
    expect(kept?.run.complete.has("s#uid:1")).toBe(true);
    expect(decodeKept(null)).toBeUndefined();
    expect(decodeKept("{")).toBeUndefined();
    expect(decodeKept(JSON.stringify({ v: 2 }))).toBeUndefined();
  });

  it("keep when the upload started and what was picked", () => {
    const kept = decodeKept(
      encodeKept({
        siteId: undefined,
        patients: [],
        mapping: new Map(),
        run: new UploadRun(),
        startedAt: "2026-11-20T09:41:00.000Z",
        source: { name: "LIDC-IDRI-0001", files: 133 },
      }),
    );
    expect(kept?.startedAt).toBe("2026-11-20T09:41:00.000Z");
    expect(kept?.source).toEqual({ name: "LIDC-IDRI-0001", files: 133 });
    expect(sourceOf([{ path: "LIDC/1.dcm" }, { path: "LIDC/a/2.dcm" }])).toEqual({
      name: "LIDC",
      files: 2,
    });
    expect(sourceOf([{ path: "a.png" }, { path: "b.png" }])).toEqual({ name: "a.png", files: 2 });
    expect(sourceOf([])).toBeUndefined();
  });

  it("keep a plan prepared before the upload started (SETUP-33)", () => {
    const plan = { siteId: undefined, patients: [], mapping: new Map(), run: new UploadRun() };
    expect(decodeKept(encodeKept({ ...plan, prepared: true }))?.prepared).toBe(true);
    expect(decodeKept(encodeKept({ ...plan, prepared: false }))?.prepared).toBeUndefined();
  });

  it("leave out what an older page masked and did not finish, rather than send it unmasked", () => {
    const item = (key: string, masks?: unknown[]) => ({
      key,
      excluded: false,
      scanned: { assets: [[0]] },
      ...(masks ? { masks } : {}),
    });
    const run = new UploadRun();
    run.finished.add("sent");
    const mask = [{ x: 0, y: 0, width: 4, height: 4 }];
    const patients = [
      {
        key: "file:P1",
        studies: [{ key: "s", series: [item("plain"), item("left", mask), item("sent", mask)] }],
      },
    ] as never;
    const kept = decodeKept(encodeKept({ siteId: "s", patients, mapping: new Map(), run }));
    expect(
      kept?.patients[0]?.studies[0]?.series.map(({ key, excluded }) => [key, excluded]),
    ).toEqual([
      ["plain", false],
      ["left", true],
      ["sent", false],
    ]);
    expect(JSON.stringify(kept?.patients)).not.toContain("masks");
  });

  it("save one write at a time, the last state winning, until stopped", async () => {
    let state = 0;
    const writes: number[] = [];
    let release: () => void = () => {};
    const write = async (text: string) => {
      writes.push(JSON.parse(text).patients.length);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    const saver = keptUploadSaver(
      PROJECT,
      () => ({
        siteId: undefined,
        patients: Array.from({ length: state }, () => ({}) as never),
        mapping: new Map(),
        run: new UploadRun(),
      }),
      write,
    );
    state = 1;
    const first = saver.save();
    state = 2;
    const second = saver.save();
    state = 3;
    const third = saver.save();
    expect(second).toBe(third);
    await Promise.resolve();
    expect(writes).toEqual([1]);
    release();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The queued saves share one write, of the state as it is when it starts.
    expect(writes).toEqual([1, 3]);
    release();
    await third;
    const stopping = saver.stop();
    await saver.save();
    await stopping;
    expect(writes).toEqual([1, 3]);
  });
});
