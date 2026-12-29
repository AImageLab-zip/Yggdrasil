import type { AssetMeta, VolumeGeometry } from "@yggdrasil/specs";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CoverBox,
  CoveredPixels,
  coversOn,
  forgetCovers,
  onCovers,
  placeCovers,
  setSeriesCovers,
  touched,
} from "../src/covers.ts";

const geometry: VolumeGeometry = {
  dimensions: [8, 8, 3],
  spacing: [1, 1, 5],
  origin: [10, 20, -30],
  direction: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
};
const slice = (id: string, z: number, extra: object = {}) => ({
  id,
  meta: {
    kind: "asset",
    format: "dicom",
    mediaType: "application/dicom",
    dicom: {
      imagePositionPatient: [10, 20, z],
      imageOrientationPatient: [1, 0, 0, 0, 1, 0],
      ...extra,
    },
  } as AssetMeta,
});
const file = (id: string, format: string) => ({
  id,
  meta: { kind: "asset", format, mediaType: "application/octet-stream" } as AssetMeta,
});
const box = (extra: Partial<CoverBox> = {}): CoverBox => ({
  id: "c",
  asset: null,
  min: [1, 2, 1],
  max: [3, 4, 2],
  first: 0,
  last: 0,
  ...extra,
});

afterEach(forgetCovers);

describe("where a box falls", () => {
  it("covers every pixel any part of which it holds, as the export worker does", () => {
    expect(touched(2, 2)).toEqual([2, 2]);
    expect(touched(2, 5)).toEqual([2, 5]);
    expect(touched(2.4, 5.6)).toEqual([2, 6]);
    expect(touched(2.5, 5)).toEqual([3, 5]);
  });

  it("puts a volume's box on its slices, whatever the order of the files", () => {
    const assets = [slice("c", -20), slice("a", -30), slice("b", -25)];
    const { placed, unplaced } = placeCovers(assets, geometry, [box()]);
    expect(unplaced).toEqual([]);
    expect([...placed.keys()].sort()).toEqual(["b", "c"]);
    expect(placed.get("b")).toEqual([{ x: [1, 3], y: [2, 4], z: [0, 0] }]);
  });

  it("puts it on the slices of a volume file, and a picture's on its frames", () => {
    expect(placeCovers([file("v", "nifti")], geometry, [box()]).placed.get("v")).toEqual([
      { x: [1, 3], y: [2, 4], z: [1, 2] },
    ]);
    const clip = box({ asset: "p", min: [0, 0], max: [1, 1], first: 3, last: null });
    expect(placeCovers([file("p", "dicom")], undefined, [clip]).placed.get("p")).toEqual([
      { x: [0, 1], y: [0, 1], z: [3, null] },
    ]);
  });

  it("says which boxes it cannot draw, rather than leave them out", () => {
    const lost = (
      assets: ReturnType<typeof slice>[],
      given = geometry as VolumeGeometry | undefined,
    ) => placeCovers(assets, given, [box()]).unplaced;
    expect(lost([slice("a", -30)], undefined)).toEqual(["c"]);
    expect(lost([slice("a", -27.5), slice("b", -25)])).toEqual(["c"]);
    expect(lost([slice("a", -25, { imageOrientationPatient: [0, 1, 0, 1, 0, 0] })])).toEqual(["c"]);
    expect(lost([slice("a", -30)])).toEqual(["c"]); // Its slices are not here.
  });
});

describe("the pixels", () => {
  const pixels = () => Int16Array.from({ length: 16 }, (_, n) => n - 5);

  it("go black under the boxes alone, and come back exactly", () => {
    const image = pixels();
    const covered = new CoveredPixels(image, 4, 4, 1);
    const a = { x: [0, 1], y: [0, 1], z: [0, 0] } as const;
    const b = { x: [1, 9], y: [1, 1], z: [0, 0] } as const;
    expect(covered.paint([a, b])).toBe(true);
    expect([...image].map((v, n) => (v === -32_768 ? n : -1)).filter((n) => n >= 0)).toEqual([
      0, 1, 4, 5, 6, 7,
    ]);
    covered.paint([b]);
    expect(image[0]).toBe(-5);
    expect(image[5]).toBe(-32_768);
    covered.paint([]);
    expect(image).toEqual(pixels());
    expect(covered.paint([])).toBe(false);
  });

  it("are black in colour and in inverted images too", () => {
    const colour = new Uint8Array(2 * 1 * 4).fill(9);
    new CoveredPixels(colour, 2, 1, 4).paint([{ x: [0, 0], y: [0, 0], z: [0, 0] }]);
    expect([...colour]).toEqual([0, 0, 0, 255, 9, 9, 9, 9]);
    const inverted = new Uint16Array([7, 7]);
    new CoveredPixels(inverted, 2, 1, 1, true).paint([{ x: [1, 1], y: [0, 0], z: [0, 0] }]);
    expect([...inverted]).toEqual([7, 65_535]);
  });
});

describe("a series' covers", () => {
  it("tell which files changed, and lift while the reader looks under them", () => {
    const seen: string[][] = [];
    const leave = onCovers((assets) => seen.push([...assets]));
    const assets = [file("v", "nifti")];
    expect(setSeriesCovers("s", assets, geometry, [box()])).toEqual([]);
    expect(coversOn("v", 0)).toEqual([]);
    expect(coversOn("v", 2)).toHaveLength(1);
    setSeriesCovers("s", assets, geometry, [box()]);
    expect(seen).toEqual([["v"]]); // Nothing changed the second time.
    setSeriesCovers("s", assets, geometry, [box()], true);
    expect(coversOn("v", 2)).toEqual([]);
    setSeriesCovers("s", assets, geometry, []);
    expect(seen).toHaveLength(3);
    leave();
  });
});
