import { describe, expect, test } from "vitest";
import type { OpenedRow } from "../crypto/service.ts";
import { type ListedRow, ProjectIndex } from "../data/projectIndex.ts";
import type { Folder } from "../folders/model.ts";
import { firstOwnItem, firstToSee } from "./entry.ts";
import { rowWork } from "./work.ts";

const at = "2026-10-04T10:00:00Z";
const encMeta = { enc: "", epoch: 1, keyMode: "derived" as const, revision: 0 };
const row = { siteId: "s1", encMeta, createdAt: at, updatedAt: at, deletedAt: null };

/** Patients P-1 to P-4, each with one study and one series; P-1 has no images yet. */
function index(folderOf: Record<string, string> = {}): ProjectIndex {
  const made = new ProjectIndex();
  const ids = [1, 2, 3, 4];
  made.apply(
    "patient",
    ids.map((n) => ({
      ...row,
      id: `p${n}`,
      completion: {},
      folderId: folderOf[`p${n}`],
    })) as unknown as ListedRow[],
    ids.map((n) => ({
      id: `p${n}`,
      meta: { kind: "patient", pseudonym: `P-${n}` },
      revision: 0,
    })) as OpenedRow[],
  );
  made.apply(
    "study",
    ids.map((n) => ({
      ...row,
      id: `st${n}`,
      patientId: `p${n}`,
      ordinal: 0,
    })) as unknown as ListedRow[],
    ids.map((n) => ({ id: `st${n}`, meta: { kind: "study" }, revision: 0 })) as OpenedRow[],
  );
  const imaged = ids.slice(1);
  made.apply(
    "series",
    imaged.map((n) => ({
      ...row,
      id: `se${n}`,
      studyId: `st${n}`,
      modality: "photo",
      plugin: "ygg.image2d@1",
      assetCount: 1,
      totalBytes: 1,
      deidReceipt: null,
    })) as unknown as ListedRow[],
    imaged.map((n) => ({ id: `se${n}`, meta: { kind: "series" }, revision: 0 })) as OpenedRow[],
  );
  return made;
}

const folder = (id: string, ...readers: string[]): Folder => ({
  id,
  name: id,
  revision: 0,
  readers: readers.map((userId) => ({ userId, done: 0, total: 1 })),
  patients: 1,
  done: 0,
  total: 1,
});
const work = (statuses: Record<string, "todo" | "draft" | "submitted">) =>
  rowWork(
    Object.entries(statuses).map(([n, status]) => ({
      patientId: `p${n}`,
      studyId: `st${n}`,
      seriesId: `se${n}`,
      status,
    })),
  );

const none = work({});

describe("what the workspace opens first", () => {
  test("without folders: the first patient with images", () => {
    const shown = { index: index(), folders: [], userId: "me" };
    expect(firstToSee(shown, none)).toBe("se2");
    expect(firstOwnItem(shown, work({ 2: "todo" }))).toBeUndefined();
  });

  test("a reader's own folders come first, in the project's order", () => {
    const folders = [
      folder("theirs", "other"),
      folder("mine", "me"),
      folder("both", "other", "me"),
    ];
    const shown = {
      index: index({ p2: "theirs", p3: "both", p4: "mine" }),
      folders,
      userId: "me",
    };
    expect(firstToSee(shown, none)).toBe("se4");
    expect(firstOwnItem(shown, work({ 3: "todo", 4: "todo" }))).toEqual({
      patientId: "p4",
      item: "se4",
    });
    // Finished there: on to the next of theirs, and then to none.
    expect(firstOwnItem(shown, work({ 3: "draft", 4: "submitted" }))?.patientId).toBe("p3");
    expect(firstOwnItem(shown, work({ 3: "submitted", 4: "submitted" }))).toBeUndefined();
  });

  test("a member no folder names starts on the first folder's patient", () => {
    const folders = [folder("a", "x"), folder("b", "y")];
    const shown = { index: index({ p2: "b", p3: "a" }), folders, userId: "me" };
    expect(firstToSee(shown, none)).toBe("se3");
    expect(firstToSee({ ...shown, index: new ProjectIndex() }, none)).toBeUndefined();
  });
});
