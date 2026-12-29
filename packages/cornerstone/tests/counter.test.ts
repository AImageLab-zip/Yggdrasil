import type { ViewerAsset } from "@yggdrasil/plugin-api";
import type { VolumeGeometry } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import { frameCounter, sliceCounter } from "../src/counter.ts";
import { indexToWorld } from "../src/geometry.ts";

type Vec3 = [number, number, number];
const volume = (direction: Vec3[], dimensions: Vec3 = [48, 40, 24]) =>
  ({
    dimensions,
    spacing: [4, 4, 4],
    origin: [10, 20, 30],
    direction,
  }) as unknown as VolumeGeometry;
const BOX = { min: [5, 5, 5], max: [15, 15, 5] };

const UP = volume([
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
]);
const FLIPPED = volume([
  [-1, 0, 0],
  [0, -1, 0],
  [0, 0, -1],
]);

describe("the slices of a volume, as its viewer counts them", () => {
  it("counts axial slices from the head down, whichever way the file stores them", () => {
    // Stored feet first: index 12 of 24 is the viewer's 12, not 13.
    const up = sliceCounter(UP, 2, BOX);
    expect(up).toMatchObject({ plane: "axial", from: 1, to: 24 });
    expect(up.shown(12, 12)).toEqual([12, 12]);
    expect(up.shown(0, 2)).toEqual([22, 24]);
    expect(up.indices(1, 3)).toEqual([21, 23]);
    // Stored head first (a flipped file): index and number go together.
    const flipped = sliceCounter(FLIPPED, 2, BOX);
    expect(flipped.shown(12, 12)).toEqual([13, 13]);
    expect(flipped.indices(1, 3)).toEqual([0, 2]);
  });

  it("counts the other planes by where their cameras look from", () => {
    expect(sliceCounter(UP, 0, BOX)).toMatchObject({ plane: "sagittal", to: 48 });
    expect(sliceCounter(UP, 0, BOX).shown(0, 3)).toEqual([1, 4]);
    expect(sliceCounter(FLIPPED, 0, BOX).shown(0, 3)).toEqual([45, 48]);
    expect(sliceCounter(UP, 1, BOX)).toMatchObject({ plane: "coronal", to: 40 });
    expect(sliceCounter(UP, 1, BOX).shown(0, 3)).toEqual([37, 40]);
    expect(sliceCounter(FLIPPED, 1, BOX).shown(0, 3)).toEqual([1, 4]);
  });

  it("names the plane of a sagittal or coronal acquisition, whose slices are the file's third axis", () => {
    const sagittal = volume([
      [0, 1, 0],
      [0, 0, -1],
      [-1, 0, 0],
    ]);
    expect(sliceCounter(sagittal, 2, BOX)).toMatchObject({ plane: "sagittal", to: 24 });
    expect(sliceCounter(sagittal, 2, BOX).shown(0, 0)).toEqual([24, 24]);
    const coronal = volume([
      [1, 0, 0],
      [0, 0, -1],
      [0, 1, 0],
    ]);
    expect(sliceCounter(coronal, 2, BOX)).toMatchObject({ plane: "coronal", to: 24 });
    expect(sliceCounter(coronal, 2, BOX).shown(0, 0)).toEqual([24, 24]);
  });

  it("goes there and back for every slice, single ones and ranges", () => {
    for (const geometry of [UP, FLIPPED]) {
      for (const axis of [0, 1, 2]) {
        const counter = sliceCounter(geometry, axis, BOX);
        for (let a = 1; a <= counter.to; a += 5) {
          for (let b = a; b <= counter.to; b += 7) {
            const [first, last] = counter.indices(a, b) ?? [];
            expect(counter.shown(first ?? -1, last ?? -1)).toEqual([a, b]);
          }
        }
      }
    }
  });

  it("covers every slice typed on an oblique volume, never fewer", () => {
    const turn = (20 * Math.PI) / 180;
    const [c, s] = [Math.cos(turn), Math.sin(turn)];
    const oblique = volume([
      [1, 0, 0],
      [0, c, s],
      [0, -s, c],
    ]);
    const counter = sliceCounter(oblique, 2, BOX);
    const [first, last] = counter.indices(18, 20) ?? [0, 0];
    const [from, to] = counter.shown(first, last) ?? [0, 0];
    expect(from).toBeLessThanOrEqual(18);
    expect(to).toBeGreaterThanOrEqual(20);
    // Where the box stands, the three planes lie between the first and the last slice kept.
    const heights = [0, 23].flatMap((k) =>
      [0, 47].flatMap((i) => [0, 39].map((j) => -indexToWorld(oblique, [i, j, k])[2])),
    );
    const low = Math.min(...heights);
    const step = (Math.max(...heights) - low) / (counter.to - 1);
    for (const j of [5, 15]) {
      const at = [first, last].map((k) => (-indexToWorld(oblique, [5, j, k])[2] - low) / step + 1);
      expect(Math.min(...at)).toBeLessThanOrEqual(18.01);
      expect(Math.max(...at)).toBeGreaterThanOrEqual(19.99);
    }
  });
});

describe("frames, as their viewer counts them", () => {
  const asset = (id: string, meta: object) =>
    ({ id, meta: { kind: "asset", ...meta } }) as unknown as ViewerAsset;

  it("counts a loop's from 1", () => {
    const counter = frameCounter([asset("v", { dicom: { frames: 30, frameTime: 40 } })], "v");
    expect(counter).toMatchObject({ from: 1, to: 30, ordered: true });
    expect(counter.shown(0, 9)).toEqual([1, 10]);
    expect(counter.indices(3, 5)).toEqual([2, 4]);
  });

  it("counts a loop's by itself, and an untimed file's in the whole stack", () => {
    const loop = [
      asset("a", { dicom: { frames: 10, frameTime: 40 } }),
      asset("b", { dicom: { frames: 5, frameTime: 40 } }),
    ];
    expect(frameCounter(loop, "b").shown(0, 1)).toEqual([1, 2]);
    const stack = [asset("a", { dicom: { frames: 10 } }), asset("b", { dicom: { frames: 5 } })];
    const counter = frameCounter(stack, "b");
    expect(counter).toMatchObject({ from: 11, to: 15 });
    expect(counter.shown(0, 1)).toEqual([11, 12]);
    expect(counter.indices(12, 99)).toEqual([1, 4]);
  });

  const enhanced = (heights: number[]) =>
    asset("e", {
      dicom: {
        frames: heights.length,
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        framePositions: heights.map((z) => [0, 0, z]),
      },
    });

  it("follows frames stored the other way round", () => {
    const counter = frameCounter([enhanced([30, 20, 10, 0])], "e");
    expect(counter.ordered).toBe(true);
    expect(counter.shown(0, 1)).toEqual([3, 4]);
    expect(counter.indices(1, 2)).toEqual([2, 3]);
  });

  it("offers no range over frames stored out of order, and claims none", () => {
    const counter = frameCounter([enhanced([10, 30, 0, 20])], "e");
    expect(counter.ordered).toBe(false);
    expect(counter.shown(1, 1)).toEqual([4, 4]);
    expect(counter.shown(0, 1)).toBeNull();
  });
});
