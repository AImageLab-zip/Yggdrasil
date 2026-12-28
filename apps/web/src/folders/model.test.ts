// @vitest-environment node
import type { Manifest } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import {
  divide,
  type Folder,
  type Folders,
  freeName,
  freeNumbers,
  kindOf,
  lastNameOf,
  progressFor,
  shuffled,
} from "./model.ts";
import { manifestIn, patientFolder } from "./patientFolder.ts";

const folder = (id: string, ...readers: string[]): Folder => ({
  id,
  name: id,
  revision: 0,
  readers: readers.map((userId, i) => ({ userId, done: i, total: 4 })),
  patients: 4,
  done: 3,
  total: 4,
});
const patients = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);

describe("folders", () => {
  it("are one's own, open, or the others', with one's own figure in one's own", () => {
    expect(kindOf(folder("a", "x", "me"), "me")).toBe("own");
    expect(kindOf(folder("a"), "me")).toBe("open");
    expect(kindOf(folder("a", "x"), "me")).toBe("others");
    expect(progressFor(folder("a", "x", "me"), "me")).toMatchObject({ done: 1, total: 4 });
    expect(progressFor(folder("a", "x"), "me")).toMatchObject({ done: 3, total: 4 });
  });

  it("know who is the last name", () => {
    const all = [folder("a", "x"), folder("b", "x", "y"), folder("c")];
    expect(lastNameOf(all, "x").map(({ id }) => id)).toEqual(["a"]);
    expect(lastNameOf(all, "y")).toEqual([]);
  });
});

describe("dividing patients", () => {
  it("deals every patient once, in sizes that differ by one at most", () => {
    const plan = divide(patients(11), { into: { kind: "readers", userIds: ["a", "b", "c"] } });
    expect(plan.map((f) => [f.readers, f.patientIds.length])).toEqual([
      [["a"], 4],
      [["b"], 4],
      [["c"], 3],
    ]);
    expect(plan.flatMap((f) => f.patientIds).sort()).toEqual(patients(11).sort());
  });

  it("gives two people a folder of their own first, and shares out the rest", () => {
    const plan = divide(patients(10), {
      into: { kind: "folders", count: 2 },
      twice: { count: 4, userIds: ["a", "b"] },
    });
    expect(plan.map((f) => [f.key, f.readers, f.patientIds.length])).toEqual([
      ["1", [], 3],
      ["2", [], 3],
      ["twice", ["a", "b"], 4],
    ]);
    // Never more than there are; a folder that would be empty is not made.
    const few = divide(patients(2), {
      into: { kind: "folders", count: 5 },
      twice: { count: 9, userIds: ["a", "b"] },
    });
    expect(few.map((f) => [f.key, f.patientIds.length])).toEqual([["twice", 2]]);
  });

  it("shuffles without losing anybody", () => {
    expect(shuffled(patients(50)).sort()).toEqual(patients(50).sort());
    expect(shuffled(["a", "b", "c"], () => 0)).toEqual(["b", "c", "a"]);
  });

  it("names new folders apart from those there are", () => {
    const taken = new Set(["Batch 1", "Batch 3", "Anna"]);
    expect(freeNumbers(3, (n) => `Batch ${n}`, taken)).toEqual([2, 4, 5]);
    expect(freeName("Anna", taken)).toBe("Anna 2");
    expect(freeName("Marco", taken)).toBe("Marco");
  });
});

describe("the folder of the patient on screen", () => {
  const folders: Folders = {
    items: [folder("two", "a", "b"), folder("open")],
    none: { patients: 0, done: 0, total: 0 },
    people: new Map(),
  };

  it("is one with names, and only the names who may see the patient read it", () => {
    expect(patientFolder(folders, "open", "p", "me", undefined)).toBeUndefined();
    expect(patientFolder(folders, undefined, "p", "me", undefined)).toBeUndefined();
    expect(patientFolder(folders, "two", "p", "me", undefined)).toMatchObject({
      own: false,
      readers: ["a", "b"],
    });
    const work = { patients: [{ patientId: "p", readers: [{ userId: "a", done: true }] }] };
    expect(patientFolder(folders, "two", "p", "a", work)).toMatchObject({
      own: true,
      readers: ["a"],
    });
  });

  it("sets how many read an item, but on a task with people of its own", () => {
    const manifest = {
      tasks: [{ id: "open" }, { id: "own", assignment: "assigned", readers: 3 }],
    } as unknown as Manifest;
    expect(manifestIn(manifest, 2).tasks.map(({ readers }) => readers)).toEqual([2, 3]);
    expect(manifestIn(manifest, 0)).toBe(manifest);
  });
});
