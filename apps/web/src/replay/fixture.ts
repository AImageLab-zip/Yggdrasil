/**
 * A small synthetic agent replay (`ygg.agent-replay@1`) for tests: a volume of 4 × 6 × 8 voxels
 * (`a0 = k`, `a1 = j`, `a2 = i`), two objects committed, one discarded, a prompt undone, a look and
 * an error. No real data.
 */
import { packBits, type ReplayMask } from "./document.ts";

/** A full box's mask: every voxel of `[[l0, h0], [l1, h1], [l2, h2]]` set. */
export function boxMask(box: readonly (readonly [number, number])[]): ReplayMask {
  const count = box.reduce((product, [lo, hi]) => product * (hi - lo), 1);
  return {
    voxels: count,
    bbox: box.map(([lo, hi]) => [lo, hi]) as ReplayMask["bbox"],
    bits: packBits(new Array(count).fill(1)),
  };
}

export const FIXTURE_SHAPE = [4, 6, 8] as const;

const liver = boxMask([
  [1, 3],
  [1, 4],
  [1, 6],
]);
const liverSmaller = boxMask([
  [2, 3],
  [1, 3],
  [1, 4],
]);
const kidney = boxMask([
  [0, 2],
  [4, 6],
  [5, 8],
]);
const spleen = boxMask([
  [3, 4],
  [0, 2],
  [0, 2],
]);

/** The fixture document as JSON would hold it. */
export function syntheticReplay(): Record<string, unknown> {
  return {
    format: "ygg.agent-replay@1",
    series: "01890000-0000-7000-8000-000000000001",
    job: null,
    agent: { harness: "claude-code", model: "synthetic-model", effort: "high", mode: null },
    grid: { kind: "volume", shape: [...FIXTURE_SHAPE] },
    window: [-100, 300],
    duration: 43,
    objects: [
      { id: 1, name: "liver" },
      { id: null, name: "kidney" },
      { id: 2, name: "spleen" },
    ],
    steps: [
      { t: 0, kind: "say", text: "Looking at the scan." },
      { t: 1, kind: "view", center: [2, 3, 4], axes: [0], size: 6, window: [-50, 250] },
      { t: 5, kind: "look", tool: "montage", args: { axis: 0 }, text: "8 slices\nmore" },
      { t: 20, kind: "new-object", object: 0 },
      {
        t: 21,
        kind: "prompt",
        object: 0,
        tool: "scribble",
        positive: true,
        points: [
          [2, 1, 1],
          [2, 2, 3],
          [2, 3, 5],
        ],
        mask: liver,
      },
      {
        t: 22,
        kind: "prompt",
        object: 0,
        tool: "point",
        positive: false,
        points: [[2, 2, 2]],
        mask: liverSmaller,
      },
      { t: 23, kind: "undo", object: 0, mask: liver },
      { t: 24, kind: "commit", object: 0, id: 1, confidence: 4, notes: "Good.", mask: liver },
      { t: 30, kind: "new-object", object: 1 },
      {
        t: 31,
        kind: "prompt",
        object: 1,
        tool: "point",
        positive: true,
        points: [[1, 4, 6]],
        mask: kidney,
      },
      { t: 32, kind: "discard", object: 1, mask: null },
      { t: 40, kind: "new-object", object: 2 },
      {
        t: 41,
        kind: "prompt",
        object: 2,
        tool: "box",
        positive: true,
        points: [
          [3, 0, 0],
          [3, 1, 1],
        ],
        mask: spleen,
      },
      { t: 42, kind: "error", tool: "view", text: "center out of range" },
      { t: 43, kind: "commit", object: 2, id: 2, confidence: null, notes: null, mask: spleen },
    ],
  };
}
