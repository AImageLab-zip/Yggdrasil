import { describe, expect, it } from "vitest";
import { parseReplay } from "./document.ts";
import { syntheticReplay } from "./fixture.ts";
import { recentStep, replayFrames } from "./state.ts";

const doc = parseReplay(syntheticReplay());
const { frames, names, stepObjects } = replayFrames(doc);
const frame = (n: number) => frames[n] ?? frames[0];

/** What each object shows at a step: its name, and whether the mask is its commit's. */
const shown = (n: number) =>
  frame(n)?.objects.map(({ name, committed, mask }) => [name, committed, mask.voxels]);

describe("replayFrames", () => {
  it("names the objects in order of creation", () => {
    expect(names).toEqual(["liver", "kidney", "spleen"]);
    expect(stepObjects).toEqual([null, null, null, 0, 0, 0, 0, 0, 1, 1, 1, 2, 2, null, 2]);
  });

  it("shows nothing before the first object", () => {
    expect(shown(2)).toEqual([]);
    expect(frame(0)).toMatchObject({ say: 0, view: null, focus: null, open: null });
    expect(frame(1)).toMatchObject({ say: 0, view: 1, focus: 1 });
  });

  it("shows the open object's latest mask and its prompts", () => {
    expect(frame(3)).toMatchObject({ open: 0, prompts: [] });
    expect(shown(3)).toEqual([]);
    expect(shown(4)).toEqual([["liver", false, 30]]);
    expect(frame(4)).toMatchObject({ open: 0, prompts: [4], focus: 4 });
    expect(shown(5)).toEqual([["liver", false, 6]]);
    expect(frame(5)?.prompts).toEqual([4, 5]);
  });

  it("takes back the last prompt on undo", () => {
    expect(shown(6)).toEqual([["liver", false, 30]]);
    expect(frame(6)?.prompts).toEqual([4]);
  });

  it("keeps a committed object's commit mask", () => {
    expect(shown(7)).toEqual([["liver", true, 30]]);
    expect(frame(7)).toMatchObject({ open: null, prompts: [] });
    expect(shown(9)).toEqual([
      ["liver", true, 30],
      ["kidney", false, 12],
    ]);
  });

  it("drops a discarded object", () => {
    expect(shown(10)).toEqual([["liver", true, 30]]);
    expect(frame(10)).toMatchObject({ open: null, prompts: [] });
  });

  it("ends with every commit", () => {
    expect(shown(14)).toEqual([
      ["liver", true, 30],
      ["spleen", true, 4],
    ]);
  });

  it("keeps the same objects on steps that change no mask", () => {
    expect(frame(13)?.objects).toBe(frame(12)?.objects);
    expect(frame(2)?.objects).toBe(frame(1)?.objects);
  });

  it("re-opens a committed object on edit, and goes back to its commit on discard", () => {
    const raw = syntheticReplay() as Record<string, unknown> & { steps: Record<string, unknown>[] };
    const liver = (raw.steps[7] as { mask: unknown }).mask;
    const smaller = (raw.steps[5] as { mask: unknown }).mask;
    raw.steps.push(
      { t: 44, kind: "edit", object: 0, id: 1, mask: liver },
      {
        t: 45,
        kind: "prompt",
        object: 0,
        tool: "point",
        positive: false,
        points: [[2, 2, 2]],
        mask: smaller,
      },
      { t: 46, kind: "discard", object: 0, mask: null },
      { t: 47, kind: "delete", object: 2, id: 2 },
    );
    const result = replayFrames(parseReplay({ ...raw, duration: 47 }));
    const at = (n: number) =>
      result.frames[n]?.objects.map(({ name, committed, mask }) => [name, committed, mask.voxels]);
    // Edited: the liver is the open object, drawn last, with its committed mask.
    expect(result.frames[15]).toMatchObject({ open: 0, prompts: [] });
    expect(at(15)).toEqual([
      ["spleen", true, 4],
      ["liver", false, 30],
    ]);
    expect(at(16)).toEqual([
      ["spleen", true, 4],
      ["liver", false, 6],
    ]);
    // Discarded: back to its commit, in commit order.
    expect(at(17)).toEqual([
      ["liver", true, 30],
      ["spleen", true, 4],
    ]);
    expect(at(18)).toEqual([["liver", true, 30]]);
  });

  it("draws later commits over earlier ones", () => {
    const raw = syntheticReplay() as Record<string, unknown> & { steps: Record<string, unknown>[] };
    // The spleen committed before the liver.
    const steps = raw.steps;
    const reordered = [
      ...steps.slice(0, 3),
      ...steps.slice(11, 13).map((s, n) => ({ ...s, t: 6 + n, object: 0 })),
      { ...steps[14], t: 8, object: 0, id: 1 },
      ...steps.slice(3, 8).map((s) => ({ ...s, object: 1, ...(s.kind === "commit" && { id: 2 }) })),
    ];
    const result = replayFrames(
      parseReplay({
        ...raw,
        objects: [
          { id: 1, name: "spleen" },
          { id: 2, name: "liver" },
        ],
        steps: reordered,
        duration: 24,
      }),
    );
    expect(result.frames.at(-1)?.objects.map(({ name }) => name)).toEqual(["spleen", "liver"]);
  });
});

describe("recentStep", () => {
  const times = doc.steps.map((_, n) => n);
  it("finds the latest step of a kind within the time", () => {
    expect(recentStep(doc.steps, times, 8, 8.5, 2, ["commit"])).toBe(7);
    expect(recentStep(doc.steps, times, 9, 9.5, 2, ["commit"])).toBeNull();
    expect(recentStep(doc.steps, times, 13, 13, 3, ["look", "error"])).toBe(13);
  });
});
