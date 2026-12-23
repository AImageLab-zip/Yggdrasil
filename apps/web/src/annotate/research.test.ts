import { describe, expect, it } from "vitest";
import type { OpenedAnnotation } from "./api.ts";
import { assistOffered, inReading, slotInReading, withholdsTools } from "./research.ts";

const PROJECT = "0192f0c4-0000-7000-8000-000000000001";
const TARGETS = Array.from(
  { length: 8 },
  (_, i) => `0192f0c4-0000-7000-8000-${(i + 1).toString(16).padStart(12, "0")}`,
);

describe("withholdsTools", () => {
  it("withholds the tools of a randomised task unless it keeps them", () => {
    expect(withholdsTools({})).toBe(false);
    expect(withholdsTools({ randomAssist: { percent: 50 } })).toBe(true);
    expect(withholdsTools({ randomAssist: { percent: 50, tools: "withheld" } })).toBe(true);
    expect(withholdsTools({ randomAssist: { percent: 50, tools: "kept" } })).toBe(false);
  });
});

describe("assistOffered", () => {
  // The same vectors as apps/api/tests/test_research.py.
  it.each([
    [50, 7, [true, true, false, true, false, true, false, true]],
    [20, undefined, [false, false, false, false, true, false, false, false]],
  ] as const)("gives %i%% of the items help (seed %s)", async (percent, seed, arms) => {
    const task = {
      id: "finding",
      randomAssist: { percent, ...(seed !== undefined && { seed }) },
    };
    const found = await Promise.all(TARGETS.map((target) => assistOffered(PROJECT, task, target)));
    expect(found).toEqual(arms);
  });

  it("offers help everywhere unless it is randomised", async () => {
    expect(await assistOffered(PROJECT, { id: "finding" }, TARGETS[2] ?? "")).toBe(true);
  });
});

describe("inReading", () => {
  const row = (id: string, reader: string, reading?: 2, kind = "user", target = "c") =>
    ({
      row: {
        id,
        task: "finding@3",
        target: { kind: "series", id: target },
        provenance: { actor: { kind, id: reader }, method: "manual" },
        ...(reading && { reading }),
      },
    }) as unknown as OpenedAnnotation;
  const rows = [
    row("first", "me"),
    row("second", "me", 2),
    row("theirs", "other"),
    row("their-second", "other", 2),
    row("proposal", "sam", undefined, "processor"),
    row("elsewhere", "me", 2, "user", "d"),
  ];
  const region = {
    row: {
      id: "region",
      task: "kind@3",
      target: { kind: "annotation", id: "second" },
      provenance: { actor: { kind: "user", id: "me" }, method: "manual" },
      reading: 2,
    },
  } as unknown as OpenedAnnotation;
  const ids = (list: readonly OpenedAnnotation[]) => list.map(({ row }) => row.id);

  it("leaves second readings out of every other view", () => {
    expect(ids(inReading(rows, undefined, "me"))).toEqual(["first", "theirs", "proposal"]);
  });

  it("shows only the reader's second reading and processors' annotations in one", () => {
    const repeat = { target: "c", tasks: ["finding"] };
    expect(ids(inReading(rows, repeat, "me"))).toEqual(["second", "proposal"]);
    // And the region answers on its shapes and masks.
    expect(ids(inReading([...rows, region], repeat, "me"))).toEqual([
      "second",
      "proposal",
      "region",
    ]);
  });

  it("keeps the area to annotate in a second reading: it is no reading", () => {
    const repeat = { target: "c", tasks: ["finding"] };
    const area = { row: { ...row("area", "other").row, task: "area@3" } } as OpenedAnnotation;
    const all = [...rows, area];
    expect(ids(inReading(all, repeat, "me"))).not.toContain("area");
    expect(ids(inReading(all, repeat, "me", new Set(["area"])))).toEqual([
      "second",
      "proposal",
      "area",
    ]);
  });
});

describe("slotInReading", () => {
  const slot = (taskId: string, target: string, reading?: 2, kind = "series") => ({
    taskId,
    target: { kind, id: target } as never,
    ...(reading && { reading }),
  });
  const repeat = { target: "c", tasks: ["finding"] };

  it("keeps a second reading's slots, and only them, on screen in one", () => {
    expect(slotInReading(slot("finding", "c"), undefined)).toBe(true);
    expect(slotInReading(slot("finding", "c", 2), undefined)).toBe(false);
    expect(slotInReading(slot("finding", "c", 2), repeat)).toBe(true);
    expect(slotInReading(slot("finding", "c"), repeat)).toBe(false);
    expect(slotInReading(slot("other", "c", 2), repeat)).toBe(false);
    expect(slotInReading(slot("finding", "d", 2), repeat)).toBe(false);
    // Region answers of its shapes and masks.
    expect(slotInReading(slot("kind", "b2", 2, "annotation"), repeat)).toBe(true);
  });
});
