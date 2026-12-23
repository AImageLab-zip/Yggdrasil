// @vitest-environment jsdom
import { metaData, type Types, utilities } from "@cornerstonejs/core";
import { fillShape, Labelmap, LabelmapEdit } from "@yggdrasil/viewer-shell";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { failureCause } from "../src/failure.ts";
import { checkImageSize, ImageTooLargeError } from "../src/imageSize.ts";
import { imageFill, maskImages, maskPixels, type ViewPlane } from "../src/LabelmapOverlay.tsx";
import { detailPixels, drawable, reducedPixels, shownImage } from "../src/largeImage.ts";
import { pixelFrame } from "../src/shapes.ts";

beforeAll(() => {
  // jsdom has no `ImageData`.
  vi.stubGlobal(
    "ImageData",
    class {
      readonly data: Uint8ClampedArray;
      constructor(
        readonly width: number,
        readonly height: number,
      ) {
        this.data = new Uint8ClampedArray(width * height * 4);
      }
    },
  );
});

/** A picture of `width` × `height` whose pixel `[x, y]` is grey `value(x, y)`. */
function grey(width: number, height: number, value: (x: number, y: number) => number) {
  const pixels = new Uint16Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) pixels[x + width * y] = value(x, y);
  }
  return {
    imageId: "ygg:picture",
    columns: width,
    rows: height,
    numberOfComponents: 1,
    columnPixelSpacing: 1,
    rowPixelSpacing: 1,
    slope: 1,
    intercept: 0,
    getPixelData: () => pixels,
    voxelManager: utilities.VoxelManager.createImageVoxelManager({
      scalarData: pixels,
      width,
      height,
      numberOfComponents: 1,
    }),
  } as unknown as Types.IImage;
}

/** A viewport showing `image` placed as `plane` says, as Cornerstone lays its image data out. */
const viewport = (image: Types.IImage, plane: Record<string, unknown>) => ({
  getCornerstoneImage: () => image,
  getImageData: () => ({
    dimensions: [image.columns, image.rows, 1],
    origin: plane.imagePositionPatient,
    direction: [...(plane.rowCosines as number[]), ...(plane.columnCosines as number[]), 0, 0, 1],
    spacing: [plane.columnPixelSpacing, plane.rowPixelSpacing, 1],
  }),
});

describe("an image larger than a texture", () => {
  it("is averaged down, its far edges from the pixels there are", () => {
    // 5 × 3 by 2: the last column and row average fewer.
    const pixels = Uint8Array.from([0, 10, 20, 30, 40, 0, 10, 20, 30, 40, 100, 100, 7, 7, 9]);
    expect([...reducedPixels(pixels, 5, 3, 1, 2)]).toEqual([5, 25, 40, 100, 7, 9]);
    // Colour samples stay apart; signed values keep their sign.
    expect([...reducedPixels(Uint8Array.from([0, 100, 200, 10, 110, 210]), 2, 1, 3, 2)]).toEqual([
      5, 105, 205,
    ]);
    expect([...reducedPixels(Int16Array.from([-1000, -2000]), 2, 1, 1, 2)]).toEqual([-1500]);
  });

  it("is left alone when a texture holds it", () => {
    const image = grey(64, 32, () => 1);
    expect(drawable(image, 64)).toEqual({ image });
  });

  it("covers the same world, and its pixels are the stored ones", () => {
    const plane = {
      rows: 40,
      columns: 100,
      imagePositionPatient: [5, -7, 3],
      rowCosines: [0, 1, 0],
      columnCosines: [0, 0, 1],
      imageOrientationPatient: [0, 1, 0, 0, 0, 1],
      columnPixelSpacing: 0.5,
      rowPixelSpacing: 0.25,
    };
    const provider = (type: string) => (type === "imagePlaneModule" ? plane : undefined);
    metaData.addProvider(provider, 100_000);
    try {
      const image = grey(100, 40, (x, y) => x + 1000 * y);
      const { image: copy, plane: reduced } = drawable(image, 30);
      if (!reduced) throw new Error("not reduced");
      expect([copy.columns, copy.rows]).toEqual([25, 10]);
      expect(reduced.usingDefaultValues).toBeUndefined();
      const shown = shownImage(viewport(copy, reduced));
      expect(shown?.size).toEqual([100, 40]);
      expect(shown?.image).toBe(image);
      const whole = shownImage(viewport(image, plane));
      for (const pixel of [
        [0, 0],
        [99, 39],
        [41.5, 7],
      ] as const) {
        const world = whole?.pixels.toWorld(pixel) ?? [];
        shown?.pixels.toWorld(pixel).forEach((at, axis) => {
          expect(at).toBeCloseTo(world[axis] ?? Number.NaN, 9);
        });
      }
    } finally {
      metaData.removeProvider(provider);
    }
  });

  it("has no millimetres when it is a picture", () => {
    expect(
      drawable(
        grey(100, 40, () => 0),
        50,
      ).plane?.usingDefaultValues,
    ).toBe(true);
  });

  it("shows its stored pixels through the window, inverted or averaged by two", () => {
    const image = grey(10, 4, (x, y) => 100 * x + y);
    const box = { x0: 2, y0: 1, x1: 6, y1: 3 };
    const at = (step: number, invert: boolean) =>
      [...detailPixels(image, box, step, { lower: 0, upper: 1000, invert }).data].filter(
        (_, n) => n % 4 === 0,
      );
    expect(at(1, false)).toEqual(
      [201, 301, 401, 501, 202, 302, 402, 502].map((v) => Math.round((v * 255) / 1000)),
    );
    expect(at(1, true)[0]).toBe(Math.round(255 * (1 - 0.201)));
    expect(at(2, false)).toEqual([251.5, 451.5].map((v) => Math.round((v * 255) / 1000)));
  });
});

describe("an image no browser shows", () => {
  it("is refused by its pixels or its longest side, and said to be too large", () => {
    expect(() => checkImageSize(16384, 16384)).not.toThrow();
    expect(() => checkImageSize(16385, 16384)).toThrow(ImageTooLargeError);
    expect(() => checkImageSize(32768, 10)).toThrow(ImageTooLargeError);
    const error = new Error("ygg:x did not load", { cause: new ImageTooLargeError(40000, 9000) });
    expect(failureCause(error)).toBe("tooLarge");
    expect(failureCause(new RangeError("Array buffer allocation failed"))).toBe("tooLarge");
  });
});

describe("a large picture's mask", () => {
  const size = [900, 700] as const;
  const mask = () =>
    Labelmap.empty({
      dimensions: [...size, 1],
      spacing: [1, 1, 1],
      origin: [0, 0, 0],
      direction: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
    });

  it("draws zoomed out as when every pixel is read, upright or turned", () => {
    const labelmap = mask();
    for (const [x, y, w, h, value] of [
      [0, 0, 1, 1, 1],
      [899, 699, 1, 1, 2],
      [130, 64, 3, 200, 1],
      [400, 500, 300, 90, 2],
    ] as const) {
      for (let j = y; j < y + h; j++) labelmap.voxels.fill(value, x + 900 * j, x + w + 900 * j);
    }
    const segments = [
      { value: 1, color: "#E5484D", label: "a" },
      { value: 2, color: "#0091FF", label: "b" },
    ];
    const drawn = [
      {
        labelmap,
        segments,
        own: true,
        toIndex: (p: readonly [number, number, number]) => [...p] as [number, number, number],
      },
    ];
    for (const at of [
      (x: number, y: number) => [x * 9 - 0.5, y * 9 - 0.5, 0] as [number, number, number],
      (x: number, y: number) => [y * 9 - 0.5, 700 - x * 9, 0] as [number, number, number],
    ]) {
      const [image] = maskImages(100, 100, at, drawn, 1);
      expect(image?.width).toBe(100);
      const every = maskPixels(100, 100, at, drawn, 1);
      const differ = [...every.keys()].filter((n) => every[n] !== image?.pixels[n]);
      expect(differ).toEqual([]);
      expect(every.some((word) => word !== 0)).toBe(true);
    }
  });

  it("fills a lasso with the pixels whose centres it holds, on a turned view too", () => {
    const pixels = pixelFrame([0, 0, 0], [1, 0, 0, 0, 1, 0], [1, 1, 1]);
    const image = { assetId: "a", frame: 0, pixels, size };
    const points = Array.from({ length: 60 }, (_, n) => {
      const angle = (n / 60) * 2 * Math.PI;
      const r = 40 + 25 * Math.sin(5 * angle);
      return [70.3 + r * Math.cos(angle), 60.7 + r * Math.sin(angle)] as const;
    });
    const shape = fillShape("lasso", points);
    if (!shape) throw new Error("no shape");
    for (const [right, down] of [
      [
        [4, 0, 0],
        [0, 4, 0],
      ],
      [
        [0, 4.4, 0],
        [-4.4, 0, 0],
      ],
    ] as const) {
      const plane: ViewPlane = { origin: [200, 30, 0], right: [...right], down: [...down] };
      const [filled, tested] = [mask(), mask()];
      imageFill(image, new LabelmapEdit(filled), shape, plane, 1);
      const { polygon: _, ...slow } = shape;
      imageFill(image, new LabelmapEdit(tested), slow, plane, 1);
      expect(tested.isEmpty()).toBe(false);
      // Voxel by voxel here: `toEqual` takes seconds over so many.
      expect(filled.voxels.findIndex((value, n) => value !== tested.voxels[n])).toBe(-1);
    }
  });
});
