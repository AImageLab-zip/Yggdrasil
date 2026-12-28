// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { Folder } from "../folders/model.ts";
import { placed, shareOut, topFolders, withoutDeleted } from "./folders.ts";
import type { PlanPatient } from "./plan.ts";

vi.mock("../folders/data.ts", () => ({ createFolder: vi.fn() }));

const folder = (id: string, patients: number, readers: string[] = ["u"]): Folder => ({
  id,
  name: id,
  revision: 0,
  readers: readers.map((userId) => ({ userId, done: 0, total: 0 })),
  patients,
  done: 0,
  total: 0,
});

/** A patient whose files are those of `files` at `at`. */
const patient = (key: string, ...at: number[]) =>
  ({
    key,
    studies: [{ key: "s", series: at.map((n) => ({ scanned: { assets: [[n]] } })) }],
  }) as unknown as PlanPatient;

const plan = ["a", "b", "c", "d", "e"].map((key) => patient(key));

describe("the folder of new patients", () => {
  it("shares them evenly, the smaller folders first", () => {
    const places = shareOut(["a", "b", "c", "d", "e"], [folder("big", 9), folder("small", 1)]);
    const counts = (id: string) => [...places.values()].filter((at) => at === id).length;
    expect([counts("small"), counts("big")]).toEqual([3, 2]);
    expect(shareOut(["a"], []).size).toBe(0);
  });

  it("uses folders with names only, and leaves the project's patients where they are", () => {
    const folders = [folder("named", 0), folder("open", 0, [])];
    const isNew = ({ key }: PlanPatient) => key !== "a";
    const shared = placed(plan, isNew, { kind: "share" }, folders);
    expect(shared.map(({ folderId }) => folderId)).toEqual([
      undefined,
      "named",
      "named",
      "named",
      "named",
    ]);
    const chosen = placed(plan, isNew, { kind: "folder", id: "open" }, folders);
    expect(chosen.map(({ folderId }) => folderId)).toEqual([
      undefined,
      "open",
      "open",
      "open",
      "open",
    ]);
    expect(placed(plan, isNew, { kind: "none" }, folders)).toEqual(plan);
    expect(withoutDeleted(chosen, [folders[0] as Folder]).some((p) => "folderId" in p)).toBe(false);
  });
});

describe("top folders", () => {
  const tops = (paths: string[], patients: PlanPatient[]) =>
    Object.fromEntries(
      topFolders(
        patients,
        paths.map((path) => ({ path })),
      ),
    );

  it("are those above the patients' own folders", () => {
    const paths = [
      "data/Batch 1/P1/a.nii.gz",
      "data/Batch 1/P1/b.nii.gz",
      "data/Batch 1/P2/a.nii.gz",
      "data/Batch 2/P3/scan/1.dcm",
    ];
    const patients = [patient("P1", 0, 1), patient("P2", 2), patient("P3", 3)];
    expect(tops(paths, patients)).toEqual({ P1: "Batch 1", P2: "Batch 1", P3: "Batch 2" });
  });

  it("are none when folders are the patients, visits or a single one", () => {
    expect(
      tops(["data/P1/ct/a.dcm", "data/P2/ct/a.dcm"], [patient("P1", 0), patient("P2", 1)]),
    ).toEqual({});
    // Visits: each patient is under both.
    expect(
      tops(
        ["d/base/P1/a", "d/later/P1/a", "d/base/P2/a", "d/later/P2/a"],
        [patient("P1", 0, 1), patient("P2", 2, 3)],
      ),
    ).toEqual({});
    expect(
      tops(["d/Batch 1/P1/a", "d/Batch 1/P2/a"], [patient("P1", 0), patient("P2", 1)]),
    ).toEqual({});
    // Files straight in the top folders: no folder says whose they are.
    expect(
      tops(
        ["d/x/1.dcm", "d/x/2.dcm", "d/y/3.dcm"],
        [patient("A", 0), patient("B", 1), patient("C", 2)],
      ),
    ).toEqual({});
    expect(tops(["a.dcm"], [patient("A", 0)])).toEqual({});
  });
});
