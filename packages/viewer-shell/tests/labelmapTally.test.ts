/** What a mask counts as it is painted agrees with counting it again, on pictures of any size. */
import { describe, expect, it } from "vitest";
import { applyDiff, BLOCK, Labelmap, LabelmapEdit } from "../src/labelmaps.ts";

const picture = (width: number, height: number, slices = 1) =>
  Labelmap.empty({
    dimensions: [width, height, slices],
    spacing: [1, 1, 1],
    origin: [0, 0, 0],
    direction: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  });

function expectCounted(map: Labelmap) {
  const again = new Labelmap(map.geometry, map.voxels.slice());
  expect([...map.counts()]).toEqual([...again.counts()]);
  expect(map.paintedBlocks()).toEqual(again.paintedBlocks());
  expect(map.isEmpty()).toBe(again.isEmpty());
}

/** A repeatable pseudo-random walk. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return Math.floor((state / 2 ** 31) * below);
  };
}

describe("a mask's counts", () => {
  it("follow strokes, undo, redo and an abandoned stroke, across blocks and slices", () => {
    // Neither side a whole number of blocks.
    const map = picture(2 * BLOCK + 7, BLOCK + 3, 2);
    const next = random(7);
    expect(map.isEmpty()).toBe(true);
    const diffs = [];
    for (let stroke = 0; stroke < 12; stroke++) {
      const before = map.voxels.slice();
      const edit = new LabelmapEdit(map);
      for (let n = 0; n < 400; n++) edit.set(next(map.voxels.length), next(4));
      expectCounted(map);
      if (stroke % 4 === 3) {
        edit.cancel();
        expect(map.voxels).toEqual(before);
      } else {
        const diff = edit.finish();
        if (!diff) throw new Error("nothing changed");
        const changed = [...before.keys()].filter((n) => before[n] !== map.voxels[n]);
        expect([...diff.indices].sort((a, b) => a - b)).toEqual(changed);
        diffs.push({ diff, before, after: map.voxels.slice() });
      }
      map.changed(true);
      expectCounted(map);
    }
    for (const { diff, before, after } of diffs.reverse().slice(0, 1)) {
      applyDiff(map, diff, "before");
      expect(map.voxels).toEqual(before);
      expectCounted(map);
      applyDiff(map, diff, "after");
      expect(map.voxels).toEqual(after);
      expectCounted(map);
    }
  });

  it("a run writes what as many single writes do, keeping other classes", () => {
    for (const paintOver of [false, true]) {
      const [runs, singles] = [picture(150, 80), picture(150, 80)];
      const next = random(3);
      for (let n = 0; n < runs.voxels.length; n++) {
        runs.voxels[n] = next(3);
        singles.voxels[n] = runs.voxels[n] as number;
      }
      runs.changed();
      runs.counts();
      const [a, b] = [runs, singles].map((map) => new LabelmapEdit(map, { value: 1, paintOver }));
      for (const [from, to] of [
        [150 * 9 + 5, 150 * 9 + 149],
        [150 * 63, 150 * 64],
        [150 * 64 + 60, 150 * 64 + 61],
      ] as const) {
        a?.setRun(from, to, 1);
        for (let n = from; n < to; n++) b?.set(n, 1);
      }
      expect(runs.voxels).toEqual(singles.voxels);
      expect(a?.finish()).toEqual(b?.finish());
      expectCounted(runs);
    }
  });

  it("are taken again after voxels written directly", () => {
    const map = picture(100, 100);
    expect(map.isEmpty()).toBe(true);
    map.voxels.fill(3, 0, 50);
    map.changed();
    expect([...map.counts()]).toEqual([[3, 50]]);
  });

  it("records the fill of millions of pixels in a moment", () => {
    const map = picture(4000, 2000);
    const edit = new LabelmapEdit(map, { value: 1, paintOver: false });
    const from = performance.now();
    for (let n = 0; n < 4_000_000; n++) edit.set(n, 1);
    expect(edit.finish()?.indices.length).toBe(4_000_000);
    // An entry per pixel took seconds; blocks take a tenth of one. Room for a loaded machine.
    expect(performance.now() - from).toBeLessThan(1500);
  });
});
