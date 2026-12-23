import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { encodePng, stretchGrey, THUMBNAIL_SIZE, thumbnailOf } from "../src/thumbnail.ts";

/** A `width` × `height` RGBA picture whose every pixel is `(x, y, 7, 255)`. */
function gradient(width: number, height: number) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgba.set([x % 256, y % 256, 7, 255], (y * width + x) * 4);
  }
  return { width, height, rgba: rgba.buffer };
}

describe("thumbnailOf", () => {
  it("scales the longest side down to the thumbnail size, by area", () => {
    const thumbnail = thumbnailOf(gradient(512, 256));
    expect([thumbnail.width, thumbnail.height]).toEqual([THUMBNAIL_SIZE, 64]);
    // Pixel (0, 0) averages source columns 0–3 and rows 0–3.
    expect([...thumbnail.rgba.subarray(0, 4)]).toEqual([2, 2, 7, 255]);
  });

  it("never scales up", () => {
    const thumbnail = thumbnailOf(gradient(20, 10));
    expect([thumbnail.width, thumbnail.height]).toEqual([20, 10]);
    expect([...thumbnail.rgba.subarray(4 * 21, 4 * 22)]).toEqual([1, 1, 7, 255]);
  });

  it("refuses pixels of another size", () => {
    expect(() => thumbnailOf({ width: 4, height: 4, rgba: new ArrayBuffer(8) })).toThrow();
  });
});

describe("stretchGrey", () => {
  const grey = (levels: readonly number[]) =>
    Uint8Array.from(levels.flatMap((level) => [level, level, level, 255]));

  it("stretches dim tissue on a black border to the full range, black kept", () => {
    // Half border, half tissue between 20 and 60.
    const rgba = grey([
      ...Array(100).fill(0),
      ...Array.from({ length: 100 }, (_, i) => 20 + Math.round((i * 40) / 99)),
    ]);
    stretchGrey(rgba);
    expect(rgba[0]).toBe(0);
    const tissue = Array.from({ length: 100 }, (_, i) => rgba[(100 + i) * 4] ?? 0);
    expect(Math.min(...tissue)).toBeLessThanOrEqual(10);
    expect(Math.max(...tissue)).toBe(255);
  });

  it("leaves colour pictures and well-spread greys alone", () => {
    const colour = Uint8Array.from(
      Array.from({ length: 50 }, (_, i) => [30 + i, 20, 40, 255]).flat(),
    );
    const before = [...colour];
    stretchGrey(colour);
    expect([...colour]).toEqual(before);
    const spread = grey(Array.from({ length: 256 }, (_, i) => i));
    const kept = [...spread];
    stretchGrey(spread);
    expect([...spread]).toEqual(kept);
  });
});

describe("encodePng", () => {
  it("writes an RGBA PNG whose image data holds the pixels", async () => {
    const picture = thumbnailOf(gradient(3, 2));
    const png = await encodePng(picture);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer);
    expect(String.fromCharCode(...png.subarray(12, 16))).toBe("IHDR");
    expect([view.getUint32(16), view.getUint32(20), png[24], png[25]]).toEqual([3, 2, 8, 6]);
    const idatLength = view.getUint32(33);
    expect(String.fromCharCode(...png.subarray(37, 41))).toBe("IDAT");
    const raw = inflateSync(png.subarray(41, 41 + idatLength));
    expect(raw.length).toBe(2 * (1 + 3 * 4));
    expect([...raw.subarray(0, 5)]).toEqual([0, 0, 0, 7, 255]);
    expect(String.fromCharCode(...png.subarray(png.length - 8, png.length - 4))).toBe("IEND");
  });
});
