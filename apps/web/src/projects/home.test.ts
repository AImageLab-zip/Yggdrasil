import { describe, expect, test } from "vitest";
import type { Schemas } from "../api/client.ts";
import type { Project } from "./data.ts";
import {
  filterProjects,
  hasData,
  needsSetup,
  nextSort,
  parseProjectsSearch,
  primaryAction,
  projectPages,
  sortOf,
  sortParam,
} from "./home.ts";
import { progressRows, type TaskProgress } from "./progress.ts";

type Permission = Schemas["Permission"];

function project(overrides: Partial<Project>, permissions: Permission[] = []): Project {
  return {
    anonymize: false,
    checkFirst: false,
    bannerAssetId: null,
    createdAt: "2026-01-01T00:00:00Z",
    demo: false,
    epoch: 1,
    id: "p",
    manifestVersion: 1,
    membership: {
      role: "annotator",
      permissions,
      siteId: null,
    } as unknown as Project["membership"],
    notes: null,
    open: false,
    encryption: "e2e",
    serverAdmin: false,
    protocol: null,
    publicTasks: [],
    quotas: {} as Project["quotas"],
    slug: "liver-ct",
    status: "active",
    summary: "",
    title: "Liver CT",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const ADMIN: Permission[] = [
  "data.read",
  "data.upload",
  "data.export",
  "members.manage",
  "manifest.edit",
  "usage.read",
];

describe("the project's home", () => {
  test("an admin of an active project sees every page", () => {
    expect(projectPages(project({ manifestVersion: 2 }, ADMIN))).toEqual([
      "upload",
      "statistics",
      "members",
      "processors",
      "export",
      "snapshots",
      "manifest",
      "archive",
    ]);
    expect(primaryAction(project({}, ADMIN))).toBe("workspace");
  });

  test("an annotator sees statistics and processors; no admin pages, no history", () => {
    expect(projectPages(project({}, ["data.read", "annotations.write"]))).toEqual([
      "statistics",
      "processors",
    ]);
  });

  test("a read-only project offers no upload; its settings stay (admin writes are allowed)", () => {
    const pages = projectPages(project({ status: "read-only" }, ADMIN));
    expect(pages).not.toContain("upload");
    expect(pages).toContain("manifest");
    expect(pages).toContain("export");
    // Archived: the settings open read-only, still reachable from the rail.
    expect(projectPages(project({ status: "archived" }, ADMIN))).toContain("manifest");
  });

  test("before setup, admins set the project up and others have no pages yet", () => {
    expect(primaryAction(project({ status: "shell", manifestVersion: null }, ADMIN))).toBe("setup");
    expect(primaryAction(project({ status: "keyed", manifestVersion: null }, []))).toBeNull();
    expect(projectPages(project({ status: "shell", manifestVersion: null, epoch: 0 }, []))).toEqual(
      [],
    );
    expect(projectPages(project({ status: "keyed", manifestVersion: null }, []))).toEqual([]);
    expect(projectPages(project({ membership: null }))).toEqual(["statistics", "processors"]);
  });

  test("an active project with no published manifest still needs its setup", () => {
    const unpublished = { status: "active", manifestVersion: null } as const;
    expect(needsSetup(unpublished)).toBe(true);
    expect(needsSetup({ status: "active", manifestVersion: 1 })).toBe(false);
    expect(needsSetup({ status: "read-only", manifestVersion: null })).toBe(false);
    expect(primaryAction(project(unpublished, ADMIN))).toBe("setup");
    // Nothing to open in the workspace before the first version.
    expect(primaryAction(project(unpublished, ["data.read"]))).toBeNull();
    expect(hasData(project(unpublished))).toBe(false);
    expect(projectPages(project(unpublished, ADMIN))).toEqual(["members"]);
  });
});

describe("the project's annotation progress", () => {
  const entry = (task: string, required: boolean, completed: number, targets: number | null) =>
    ({ task, required, completed, targets, level: "series", readers: 1 }) as TaskProgress;
  const manifest = {
    tasks: [
      { id: "grade", name: "Grade" },
      { id: "lesion", name: "Lesion", showIf: { task: "grade", equals: "high" } },
      { id: "note", name: "Note" },
    ],
  } as unknown as Parameters<typeof progressRows>[1];

  test("the required tasks, named from the manifest, with the server's counts", () => {
    const rows = progressRows(
      [entry("grade", true, 3, 10), entry("lesion", true, 2, 10), entry("note", false, 0, 10)],
      manifest,
    );
    expect(rows).toEqual([
      { id: "grade", name: "Grade", done: 3, total: 10 },
      // A show-if task's targets are no denominator: only clients know where it applies.
      { id: "lesion", name: "Lesion", done: 2, total: null },
    ]);
  });

  test("every task when none is required; IDs while the manifest is closed", () => {
    expect(progressRows([entry("note", false, 1, 4)], undefined)).toEqual([
      { id: "note", name: "note", done: 1, total: 4 },
    ]);
    expect(progressRows([], manifest)).toEqual([]);
  });
});

describe("the projects list's search", () => {
  const list = [
    { title: "Liver CT", slug: "liver-ct", summary: "Segmentation of hepatic lesions" },
    { title: "Polmone", slug: "lung-xr", summary: "Radiografie del torace" },
    { title: "Città dermatology", slug: "derm", summary: "" },
  ];

  test("an empty query keeps every project", () => {
    expect(filterProjects(list, "  ")).toHaveLength(3);
  });

  test("matches title, slug and summary, every word, ignoring case and accents", () => {
    expect(filterProjects(list, "LIVER").map((p) => p.slug)).toEqual(["liver-ct"]);
    expect(filterProjects(list, "lung").map((p) => p.slug)).toEqual(["lung-xr"]);
    expect(filterProjects(list, "torace radiografie").map((p) => p.slug)).toEqual(["lung-xr"]);
    expect(filterProjects(list, "citta").map((p) => p.slug)).toEqual(["derm"]);
    expect(filterProjects(list, "liver torace")).toEqual([]);
  });
});

describe("the table's state in the URL", () => {
  test("keeps a search and a known sort, drops the rest", () => {
    expect(parseProjectsSearch({ q: "liver", sort: "-status" })).toEqual({
      q: "liver",
      sort: "-status",
    });
    expect(parseProjectsSearch({ q: "  ", sort: "size", other: 1 })).toEqual({});
    expect(sortOf("-title")).toEqual({ column: "title", direction: "descending" });
    expect(sortParam({ column: "role", direction: "ascending" })).toBe("role");
  });

  test("cycles a header through ascending, descending and no sort", () => {
    const up = nextSort(null, "title");
    expect(up).toEqual({ column: "title", direction: "ascending" });
    const down = nextSort(up, "title");
    expect(down).toEqual({ column: "title", direction: "descending" });
    expect(nextSort(down, "title")).toBeNull();
    expect(nextSort(down, "role")).toEqual({ column: "role", direction: "ascending" });
  });
});
