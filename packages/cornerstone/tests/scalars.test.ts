/**
 * The types voxels are kept in: a file whose scaling is whole keeps 16-bit integers (a cone-beam CT
 * stored unsigned with an intercept of -1000 took 4 bytes a voxel as float32 and did not open), and
 * the values are those of `scl_slope * stored + scl_inter` whatever the type.
 */
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readLabelmap } from "../src/labelmapFile.ts";
import { readVolumeFile, voxelRange } from "../src/volumeFile.ts";

type Stored =
  | Uint8Array<ArrayBuffer>
  | Int8Array<ArrayBuffer>
  | Int16Array<ArrayBuffer>
  | Uint16Array<ArrayBuffer>
  | Int32Array<ArrayBuffer>
  | Uint32Array<ArrayBuffer>
  | Float32Array<ArrayBuffer>;

const CODES = new Map<unknown, number>([
  [Uint8Array, 2],
  [Int16Array, 4],
  [Int32Array, 8],
  [Float32Array, 16],
  [Int8Array, 256],
  [Uint16Array, 512],
  [Uint32Array, 768],
]);

/** An N × 1 × 1 NIfTI-1 file of `stored`. */
function nifti(stored: Stored, slope: number, inter: number): Uint8Array<ArrayBuffer> {
  const file = new Uint8Array(352 + stored.byteLength);
  const view = new DataView(file.buffer);
  view.setInt32(0, 348, true);
  for (const [i, n] of [3, stored.length, 1, 1, 1, 1, 1, 1].entries())
    view.setInt16(40 + 2 * i, n, true);
  view.setInt16(70, CODES.get(stored.constructor) ?? 0, true);
  for (let i = 0; i < 8; i++) view.setFloat32(76 + 4 * i, 1, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, slope, true);
  view.setFloat32(116, inter, true);
  file.set([0x6e, 0x2b, 0x31, 0], 344);
  file.set(new Uint8Array(stored.buffer), 352);
  return file;
}

const CASES: readonly [
  name: string,
  stored: Stored,
  slope: number,
  inter: number,
  kept: unknown,
][] = [
  ["uint16, -1000", Uint16Array.of(0, 1, 1000, 4095, 32767), 1, -1000, Int16Array],
  ["uint16, -32768", Uint16Array.of(0, 1, 31768, 32768, 65535), 1, -32768, Int16Array],
  ["uint16, unscaled", Uint16Array.of(0, 40000, 65535), 1, 0, Uint16Array],
  ["uint16, slope 0 (no scaling)", Uint16Array.of(0, 40000, 65535), 0, 7, Uint16Array],
  ["uint16, past int16", Uint16Array.of(1000, 40000, 65535), 1, -1000, Uint16Array],
  ["uint16, past 16 bits", Uint16Array.of(0, 40000, 65535), 1, -1000, Float32Array],
  ["int16, unscaled", Int16Array.of(-32768, -1, 0, 32767), 1, 0, Int16Array],
  ["int16, -1000", Int16Array.of(0, 500, 3000), 1, -1000, Int16Array],
  ["int16, -1024", Int16Array.of(-2000, 0, 24, 4095), 1, -1024, Int16Array],
  ["int16, past 16 bits", Int16Array.of(-32768, 0, 4095), 1, -1024, Float32Array],
  ["int16, slope 2", Int16Array.of(-100, 0, 4095), 2, -1024, Int16Array],
  ["int16, slope -1", Int16Array.of(-100, 0, 4095), -1, 0, Int16Array],
  ["int16, fractional slope", Int16Array.of(-100, 0, 4095), 0.25, -1024, Float32Array],
  ["int16, fractional intercept", Int16Array.of(-100, 0, 4095), 1, 0.5, Float32Array],
  ["uint8, -100", Uint8Array.of(0, 7, 255), 1, -100, Int16Array],
  ["int8, unscaled", Int8Array.of(-128, 0, 127), 1, 0, Int16Array],
  ["int32, small", Int32Array.of(-1000, 0, 3071), 1, 0, Int16Array],
  ["uint32, small", Uint32Array.of(0, 40000, 65535), 1, 0, Uint16Array],
  ["int32, past 16 bits", Int32Array.of(-100000, 0, 3071), 1, 0, Float32Array],
  ["float32", Float32Array.of(-1000, 0.5, 3071), 1, 0, Float32Array],
  ["float32, -1000", Float32Array.of(0, 0.5, 3071), 1, -1000, Float32Array],
];

describe("voxel types", () => {
  it.each(CASES)("%s", async (_name, stored, slope, inter, kept) => {
    const expected = Array.from(stored, (value) =>
      Math.fround(slope === 0 ? value : value * slope + inter),
    );
    for (const file of [nifti(stored, slope, inter), gzipSync(nifti(stored, slope, inter))]) {
      const { scalars } = await readVolumeFile(new Uint8Array(file), "nifti");
      expect(scalars.constructor).toBe(kept);
      expect(Array.from(scalars, (value) => value + 0)).toEqual(expected);
    }
  });

  it("rewrites 16-bit voxels in the buffer they were inflated into", async () => {
    const stored = Uint16Array.of(0, 1000, 4095);
    const { scalars } = await readVolumeFile(gzipSync(nifti(stored, 1, -1000)), "nifti");
    expect(scalars.buffer.byteLength).toBe(stored.byteLength);
  });

  it("gives a scan the same window and Hounsfield reading as its float32 voxels", async () => {
    const stored = Uint16Array.from({ length: 5000 }, (_, i) =>
      i % 7 === 0 ? 0 : (i * 37) % 4000,
    );
    const { scalars } = await readVolumeFile(nifti(stored, 1, -1000), "nifti");
    const floats = Float32Array.from(stored, (value) => value - 1000);
    expect(voxelRange(scalars)).toEqual(voxelRange(floats));
    expect(voxelRange(scalars).hounsfield).toBe(true);
  });

  it("does not take a scaled or converted file for a mask", async () => {
    for (const file of [
      nifti(Uint16Array.of(0, 1, 2), 1, 1),
      nifti(Uint32Array.of(0, 40000, 2), 1, 0),
      nifti(Int8Array.of(0, 1, 2), 1, 0),
    ]) {
      await expect(readLabelmap(file)).rejects.toMatchObject({ code: "datatype" });
    }
    expect((await readLabelmap(nifti(Uint16Array.of(0, 1, 2), 1, 0))).voxels).toEqual(
      Uint16Array.of(0, 1, 2),
    );
  });
});
