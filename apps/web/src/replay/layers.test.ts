import { pixelGeometry } from "@yggdrasil/cornerstone/labelmap";
import type { VolumeGeometry } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import { parseReplay } from "./document.ts";
import { boxMask, syntheticReplay } from "./fixture.ts";
import {
  FrameMasks,
  fitsGeometry,
  followOf,
  frameOf,
  NEGATIVE_COLOR,
  objectColor,
  POSITIVE_COLOR,
  promptShapes,
  segmentsOf,
  sharedAxis,
  VolumeMasks,
} from "./layers.ts";
import { replayFrames } from "./state.ts";

const SERIES = "01890000-0000-7000-8000-0000000000aa";
const doc = parseReplay(syntheticReplay());
const { frames, names } = replayFrames(doc);

/** The fixture's canonical grid: i = a2 (8), j = a1 (6), k = a0 (4). */
const geometry: VolumeGeometry = {
  dimensions: [8, 6, 4],
  spacing: [0.5, 0.5, 2],
  origin: [0, 0, 0],
  direction: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
};

/** The labelmap's value at voxel `[i, j, k]`. */
const at = (voxels: ArrayLike<number>, i: number, j: number, k: number) =>
  voxels[i + 8 * (j + 6 * k)];

describe("VolumeMasks", () => {
  it("draws each object with its value at voxel [a2, a1, a0]", () => {
    expect(fitsGeometry(doc.grid.shape, geometry)).toBe(true);
    expect(fitsGeometry([8, 6, 4], geometry)).toBe(false);
    const masks = new VolumeMasks(geometry, names.length);
    const version = masks.labelmap.version;
    masks.show(frames[9]?.objects ?? []);
    expect(masks.labelmap.version).toBe(version + 1);
    const { voxels } = masks.labelmap;
    // Liver: a0 1..2, a1 1..3, a2 1..5 is value 1.
    expect(at(voxels, 1, 1, 1)).toBe(1);
    expect(at(voxels, 5, 3, 2)).toBe(1);
    expect(at(voxels, 6, 3, 2)).toBe(0);
    expect(at(voxels, 1, 1, 3)).toBe(0);
    // Kidney: a0 0..1, a1 4..5, a2 5..7 is value 2.
    expect(at(voxels, 7, 5, 0)).toBe(2);
    expect(masks.labelmap.counts()).toEqual(
      new Map([
        [1, 30],
        [2, 12],
      ]),
    );
    // The kidney discarded: only the liver stays.
    masks.show(frames[10]?.objects ?? []);
    expect(masks.labelmap.counts()).toEqual(new Map([[1, 30]]));
    // The same objects draw nothing again.
    const drawn = masks.labelmap.version;
    masks.show(frames[10]?.objects ?? []);
    expect(masks.labelmap.version).toBe(drawn);
    // Back to the start.
    masks.show(frames[0]?.objects ?? []);
    expect(masks.labelmap.counts().size).toBe(0);
  });

  it("colours each object", () => {
    expect(segmentsOf(names)).toEqual([
      { value: 1, color: objectColor(0), label: "liver" },
      { value: 2, color: objectColor(1), label: "kidney" },
      { value: 3, color: objectColor(2), label: "spleen" },
    ]);
  });
});

describe("FrameMasks", () => {
  it("draws the masks of one frame of a video on its pixel grid", () => {
    // A video of 4 frames of 8 × 6 pixels: a0 the frame, a1 the row, a2 the column.
    const masks = new FrameMasks(pixelGeometry(8, 6), names.length);
    const objects = [
      {
        instance: 0,
        name: "grasper",
        committed: true,
        mask: boxMask([
          [1, 3],
          [2, 4],
          [3, 5],
        ]),
      },
    ];
    expect(masks.at(objects, 0)).toBeNull();
    const frame = masks.at(objects, 2);
    expect(frame?.geometry.dimensions).toEqual([8, 6, 1]);
    expect(frame?.voxels[3 + 8 * 2]).toBe(1);
    expect(frame?.voxels[5 + 8 * 2]).toBe(0);
    expect(frame?.counts()).toEqual(new Map([[1, 4]]));
    expect(masks.at(objects, 2)).toBe(frame);
  });
});

describe("prompt shapes", () => {
  it("draws scribbles as lines and points as markers, on the canonical grid", () => {
    const shapes = promptShapes(doc, [4, 5, 12], SERIES);
    expect(
      shapes.map(({ kind, color, editable, marker }) => [kind, color, editable, marker]),
    ).toEqual([
      ["polyline", POSITIVE_COLOR, false, "recent"],
      ["point", NEGATIVE_COLOR, false, "recent"],
      // The latest prompt stands out.
      ["box", POSITIVE_COLOR, false, "current"],
    ]);
    expect(shapes[0]?.selector).toEqual({
      space: "voxel",
      frameOfReference: "series",
      geometry: {
        type: "LineString",
        coordinates: [
          [1, 1, 2],
          [3, 2, 2],
          [5, 3, 2],
        ],
      },
    });
    expect(shapes[2]?.selector.geometry).toEqual({ type: "Box", min: [0, 0, 3], max: [1, 1, 3] });
    expect(shapes[0]?.target).toEqual({ kind: "series", id: SERIES });
  });

  it("draws a video's prompts on their frame", () => {
    const raw = syntheticReplay() as Record<string, unknown>;
    const video = parseReplay({ ...raw, grid: { kind: "video", shape: [4, 6, 8] } });
    const [shape] = promptShapes(video, [9], SERIES, "video-asset");
    expect(shape?.target).toEqual({ kind: "asset", id: "video-asset" });
    expect(shape?.selector).toEqual({
      space: "pixel",
      frame: 1,
      geometry: { type: "Point", coordinates: [6, 4] },
    });
    expect(frameOf(video, 9)).toBe(1);
    expect(frameOf(video, 1)).toBe(2);
  });
});

describe("followOf", () => {
  it("turns a view into a voxel, an index axis, a window and a size", () => {
    expect(followOf(doc, 1, 1, SERIES)).toEqual({
      seriesId: SERIES,
      nonce: 1,
      center: [4, 3, 2],
      // a0 held fixed: the k slice.
      axis: 2,
      window: { lower: -50, upper: 250 },
      size: 6,
    });
    expect(followOf(doc, null, null, SERIES)).toBeNull();
  });

  it("goes to the slice a prompt lies on, with the last view's window", () => {
    expect(sharedAxis([[2, 1, 1]])).toBeNull();
    expect(
      sharedAxis([
        [2, 1, 1],
        [2, 3, 5],
      ]),
    ).toBe(0);
    expect(followOf(doc, 4, 1, SERIES)).toMatchObject({
      center: [3, 2, 2],
      axis: 2,
      window: { lower: -50, upper: 250 },
    });
    // Without a view, the document's window.
    expect(followOf(doc, 4, null, SERIES)).toMatchObject({
      window: { lower: -100, upper: 300 },
      size: null,
    });
  });
});
