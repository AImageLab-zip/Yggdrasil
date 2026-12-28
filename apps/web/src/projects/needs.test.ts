import { describe, expect, it } from "vitest";
import type { Project } from "./data.ts";
import {
  canSetUp,
  consensusTasks,
  type Need,
  pendingConsensus,
  sortNeeds,
  waitingForKey,
} from "./needs.ts";

type Row = Parameters<typeof pendingConsensus>[0][number];

let rowIds = 0;
const row = (reader: string, target: string, extra: Partial<Row> = {}): Row => ({
  id: `r${++rowIds}`,
  target: { id: target, kind: "series" },
  patientId: "p",
  studyId: "s",
  seriesId: target,
  modified: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  published: false,
  frame: null,
  status: "submitted",
  provenance: { actor: { kind: "user", id: reader } } as Row["provenance"],
  consensus: null,
  correction: false,
  reference: false,
  reading: 1,
  deletedAt: null,
  ...extra,
});

const project = (
  id: string,
  status: Project["status"],
  permissions: string[] | null,
  updatedAt = "2026-11-01T00:00:00Z",
) =>
  ({
    id,
    title: id,
    status,
    updatedAt,
    manifestVersion: 1,
    membership: permissions && { role: "admin", permissions },
  }) as unknown as Project;

describe("pendingConsensus", () => {
  it("counts targets with enough readers' submitted opinions and no consensus", () => {
    const rows = [
      row("a", "t1"),
      row("b", "t1"),
      row("a", "t2"),
      row("b", "t2"),
      row("x", "t2", { consensus: "majority" as Row["consensus"] }),
      row("a", "t3"),
      row("b", "t3", { status: "draft" }),
      row("a", "t4"),
      row("a", "t4"),
    ];
    const pending = pendingConsensus(rows, 2);
    expect(pending).toMatchObject({ count: 1, first: { id: "t1", kind: "series" } });
    // t2's consensus names none of its opinions: outdated.
    expect([...pending.items]).toEqual([
      ["t1", "waiting"],
      ["t2", "outdated"],
    ]);
  });

  it("waits for each name of the patient's folder, two at least, whatever the task asks", () => {
    const rows = [row("a", "t1"), row("b", "t1"), row("c", "t1")];
    const waiting = (names: string[], readers = 1) =>
      pendingConsensus(rows, readers, () => names).count;
    expect(waiting(["a", "b"])).toBe(1);
    expect(waiting(["a", "d"], 2)).toBe(0);
    expect(waiting(["a"], 2)).toBe(0);
    // Any reader may, and the task asks for one: there is nothing to reconcile.
    expect(pendingConsensus(rows, 1).count).toBe(0);
  });

  it("leaves out corrections, known answers, second readings and deleted rows", () => {
    const rows = [
      row("a", "t1"),
      row("b", "t1", { correction: true }),
      row("c", "t1", { reference: true }),
      row("d", "t1", { reading: 2 }),
      row("f", "t1", { dataset: "public" }),
      row("e", "t1", { deletedAt: "2026-11-02T00:00:00Z" }),
    ];
    expect(pendingConsensus(rows, 2)).toEqual({ count: 0, items: new Map() });
  });

  it("keeps video frames apart, and a deleted consensus does not count", () => {
    const rows = [
      row("a", "v", { frame: 1 }),
      row("b", "v", { frame: 1 }),
      row("a", "v", { frame: 2 }),
      row("b", "v", { frame: 2 }),
      row("x", "v", { frame: 2, consensus: "majority" as Row["consensus"] }),
      row("a", "w"),
      row("b", "w"),
      row("x", "w", {
        consensus: "majority" as Row["consensus"],
        deletedAt: "2026-11-02T00:00:00Z",
      }),
    ];
    expect(pendingConsensus(rows, 2).count).toBe(2);
  });

  it("finds a consensus outdated once an opinion is revised, added or removed", () => {
    const a = row("a", "t");
    const b = row("b", "t");
    const consensus = (inputs: string[], modified = "2026-11-02T00:00:00Z") =>
      row("x", "t", {
        consensus: "majority-vote" as Row["consensus"],
        modified,
        provenance: { actor: { kind: "user", id: "x" }, derivedFrom: inputs } as Row["provenance"],
      });
    const state = (rows: Row[]) => pendingConsensus(rows, 2).items.get("t");
    expect(state([a, b, consensus([a.id, b.id])])).toBeUndefined();
    expect(state([a, { ...b, modified: "2026-11-03T00:00:00Z" }, consensus([a.id, b.id])])).toBe(
      "outdated",
    );
    expect(state([a, b, row("c", "t"), consensus([a.id, b.id])])).toBe("outdated");
    expect(state([a, consensus([a.id, b.id])])).toBe("outdated");
    // An adjudicator's pick names one opinion of them all, and holds until one is added.
    const pick = {
      ...consensus([a.id]),
      consensus: "adjudicator" as Row["consensus"],
      provenance: {
        actor: { kind: "user", id: "x" },
        method: "manual",
        derivedFrom: [a.id],
      } as Row["provenance"],
    };
    expect(state([a, b, pick])).toBeUndefined();
    const after = "2026-11-03T00:00:00Z";
    expect(state([a, b, row("c", "t", { modified: after, updatedAt: after }), pick])).toBe(
      "outdated",
    );
    // The item a target lies in: an image's series.
    const image = row("a", "img", { target: { id: "img", kind: "asset" }, seriesId: "s1" });
    const other = row("b", "img", { target: { id: "img", kind: "asset" }, seriesId: "s1" });
    expect([...pendingConsensus([image, other], 2).items]).toEqual([["s1", "waiting"]]);
  });
});

describe("the other items", () => {
  it("picks members waiting with keys set up, at most twenty", () => {
    const waiting = { state: "awaiting_key", keys: {} as never } as const;
    expect(
      waitingForKey([
        waiting,
        { state: "awaiting_key", keys: null },
        { state: "active", keys: {} as never },
      ]),
    ).toEqual([waiting]);
    expect(waitingForKey(Array.from({ length: 30 }, () => waiting))).toHaveLength(20);
  });

  it("picks multi-reader tasks with completed targets", () => {
    expect(
      consensusTasks([
        { task: "a", readers: 2, completed: 4 },
        { task: "b", readers: 1, completed: 9 },
        { task: "c", readers: 3, completed: 0 },
      ]),
    ).toEqual([{ task: "a", readers: 2 }]);
  });

  it("offers setup to admins of shell and keyed projects", () => {
    expect(canSetUp(project("a", "shell", ["manifest.edit"]))).toBe(true);
    expect(canSetUp(project("b", "active", ["manifest.edit"]))).toBe(false);
    expect(canSetUp(project("c", "keyed", ["data.read"]))).toBe(false);
    // Active before its first version (the key activated it): still set up in the wizard.
    const unpublished = { ...project("d", "active", ["manifest.edit"]), manifestVersion: null };
    expect(canSetUp(unpublished)).toBe(true);
  });
});

describe("sortNeeds", () => {
  it("orders by kind, then project title, and drops empty lines", () => {
    const need = (kind: Need["kind"], title: string, count = 1): Need => ({
      kind,
      project: { id: title, title },
      count,
    });
    const sorted = sortNeeds(
      [
        need("setup", "Zeta"),
        need("drafts", "Alpha"),
        need("consensus", "Beta"),
        need("consensus", "Alpha"),
        need("keys", "Gamma", 0),
        need("keys", "Delta"),
      ],
      "en",
    );
    expect(sorted.map((n) => `${n.kind}:${n.project.title}`)).toEqual([
      "keys:Delta",
      "consensus:Alpha",
      "consensus:Beta",
      "drafts:Alpha",
      "setup:Zeta",
    ]);
  });
});
