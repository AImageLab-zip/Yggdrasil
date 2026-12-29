/**
 * Images wider or taller than the texture Cornerstone draws them from. WebGL refuses a larger one
 * without an error the viewport tells: the image stays black. The loader gives Cornerstone a
 * reduced copy whose pixels are `factor` times as wide, placed so that it covers the same world:
 * the camera, shapes and masks stay in the stored image's own pixels. `DetailOverlay` draws the
 * part on screen from the stored pixels once the view is closer than the copy resolves.
 */
import { metaData, type Types, utilities } from "@cornerstonejs/core";
import { type PixelFrame, pixelFrame } from "./shapes.ts";

/** Decoded images Cornerstone keeps in memory across the open viewers. */
export const CACHE_BYTES = 512 * 1024 * 1024;

/**
 * The longest side drawn as one texture, whatever the graphics card takes: a 16384 one of an RGB
 * picture holds a gigabyte, and every reader sees the same.
 */
const MAX_DRAWN_SIDE = 8192;

let drawnSide: number | undefined;

/** The longest side of a texture here: the graphics card's limit, at most `MAX_DRAWN_SIDE`. */
export function textureSide(): number {
  if (drawnSide === undefined) {
    const gl = document.createElement("canvas").getContext("webgl2");
    const limit = gl ? Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) : 0;
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    drawnSide = Math.min(limit || MAX_DRAWN_SIDE, MAX_DRAWN_SIDE);
  }
  return drawnSide;
}

/** The stored image of a reduced copy, and how many of its pixels one of the copy's spans. */
export interface StoredImage {
  readonly image: Types.IImage;
  readonly factor: number;
}

const stored = new WeakMap<object, StoredImage>();

/** The stored image behind the one Cornerstone shows, when that is a reduced copy. */
export function storedImage(shown: Types.IImage | undefined): StoredImage | undefined {
  return shown && stored.get(shown);
}

/** The decoded image a stack viewport shows, whole: read for each pixel a tool looks at. */
export function decodedImage(viewport: {
  getCornerstoneImage(): Types.IImage | undefined;
}): Types.IImage | undefined {
  const drawn = viewport.getCornerstoneImage();
  return storedImage(drawn)?.image ?? drawn;
}

/** An image's samples per pixel. */
export const samplesOf = (image: Types.IImage): number =>
  image.numberOfComponents || (image.color ? 3 : 1);

/** `pixels` (`width` × `height`, `samples` each) with every `factor` × `factor` averaged to one. */
export function reducedPixels<T extends Types.PixelDataTypedArray>(
  pixels: T,
  width: number,
  height: number,
  samples: number,
  factor: number,
): T {
  const [columns, rows] = [Math.ceil(width / factor), Math.ceil(height / factor)];
  const out = new (pixels.constructor as new (n: number) => T)(columns * rows * samples);
  const whole = !(pixels instanceof Float32Array);
  const line = new Float64Array(columns * samples);
  for (let row = 0; row < rows; row++) {
    line.fill(0);
    const to = Math.min(height, (row + 1) * factor);
    for (let y = row * factor; y < to; y++) {
      let at = y * width * samples;
      for (let cell = 0; cell < line.length; cell += samples) {
        const end = Math.min(at + factor * samples, (y + 1) * width * samples);
        for (let c = 0; c < samples; c++) {
          let sum = line[cell + c] as number;
          for (let n = at + c; n < end; n += samples) sum += pixels[n] as number;
          line[cell + c] = sum;
        }
        at = end;
      }
    }
    const lines = to - row * factor;
    for (let column = 0; column < columns; column++) {
      const count = lines * (Math.min(width, (column + 1) * factor) - column * factor);
      for (let c = 0; c < samples; c++) {
        const mean = (line[column * samples + c] as number) / count;
        out[(row * columns + column) * samples + c] = whole ? Math.round(mean) : mean;
      }
    }
  }
  return out;
}

/** What an image plane states when Cornerstone takes its spacing for millimetres. */
const PLACED = [
  "columnPixelSpacing",
  "rowPixelSpacing",
  "columnCosines",
  "rowCosines",
  "imagePositionPatient",
  "imageOrientationPatient",
];

/** The IMAGE_PLANE metadata of a copy reduced by `factor`: the same place, larger pixels. */
export function reducedPlane(
  plane: Record<string, unknown>,
  factor: number,
  columns: number,
  rows: number,
): Record<string, unknown> {
  const numbers = (value: unknown, fallback: readonly number[]) =>
    value ? Array.from(value as ArrayLike<number>, Number) : [...fallback];
  const across = numbers(plane.rowCosines, [1, 0, 0]);
  const down = numbers(plane.columnCosines, [0, 1, 0]);
  const columnSpacing = Number(plane.columnPixelSpacing) || 1;
  const rowSpacing = Number(plane.rowPixelSpacing) || 1;
  // From the centre of the first pixel to the centre of the first `factor` × `factor`.
  const [dx, dy] = [((factor - 1) / 2) * columnSpacing, ((factor - 1) / 2) * rowSpacing];
  return {
    ...plane,
    imagePositionPatient: numbers(plane.imagePositionPatient, [0, 0, 0]).map(
      (p, n) => p + dx * (across[n] ?? 0) + dy * (down[n] ?? 0),
    ),
    rowCosines: across,
    columnCosines: down,
    imageOrientationPatient: [...across, ...down],
    pixelSpacing: [rowSpacing * factor, columnSpacing * factor],
    rowPixelSpacing: rowSpacing * factor,
    columnPixelSpacing: columnSpacing * factor,
    rows,
    columns,
    // Cornerstone fills these in for pictures, which have no millimetres: they still have none.
    ...(PLACED.some((key) => !plane[key]) && { usingDefaultValues: true }),
  };
}

/**
 * `image` as Cornerstone can draw it: itself, or a reduced copy when it is larger than a texture,
 * with the plane its metadata must then answer.
 */
export function drawable(
  image: Types.IImage,
  side = textureSide(),
): { readonly image: Types.IImage; readonly plane?: Record<string, unknown> } {
  const { columns: width, rows: height } = image;
  const factor = Math.ceil(Math.max(width, height) / side);
  if (factor <= 1) return { image };
  const samples = samplesOf(image);
  const pixels = reducedPixels(image.getPixelData(), width, height, samples, factor);
  const [columns, rows] = [Math.ceil(width / factor), Math.ceil(height / factor)];
  const plane = (metaData.get("imagePlaneModule", image.imageId) ?? {}) as Record<string, unknown>;
  const copy = {
    ...image,
    columns,
    rows,
    width: columns,
    height: rows,
    columnPixelSpacing: (image.columnPixelSpacing || 1) * factor,
    rowPixelSpacing: (image.rowPixelSpacing || 1) * factor,
    // Both are in memory while the copy is in Cornerstone's cache, which refuses an image larger
    // than itself: the largest count as most of it, so no two are kept.
    sizeInBytes: Math.min(pixels.byteLength + image.getPixelData().byteLength, 0.75 * CACHE_BYTES),
    getPixelData: () => pixels,
    voxelManager: utilities.VoxelManager.createImageVoxelManager({
      scalarData: pixels,
      width: columns,
      height: rows,
      numberOfComponents: samples,
    }),
  } as unknown as Types.IImage;
  stored.set(copy, { image, factor });
  return { image: copy, plane: reducedPlane(plane, factor, columns, rows) };
}

/** Draws the reduced copy of an image again, whose own pixels changed (a part covered). */
export function redrawReduced(copy: Types.IImage): void {
  const full = stored.get(copy);
  if (!full) return;
  const { image, factor } = full;
  const pixels = reducedPixels(
    image.getPixelData(),
    image.columns,
    image.rows,
    samplesOf(image),
    factor,
  );
  (copy.getPixelData() as Uint8Array).set(pixels as Uint8Array);
}

/** The image a stack viewport shows, in its stored pixels: its size, and where they lie. */
export interface ShownImage {
  readonly size: readonly [columns: number, rows: number];
  readonly pixels: PixelFrame;
  readonly direction: readonly number[];
  /** The decoded image, whole. */
  readonly image: Types.IImage | undefined;
  /** The copy Cornerstone draws, when it is reduced: its size and pixels. */
  readonly copy?: { readonly factor: number; readonly pixels: PixelFrame };
}

export function shownImage(viewport: {
  getImageData(): unknown;
  getCornerstoneImage(): Types.IImage | undefined;
}): ShownImage | null {
  const data = viewport.getImageData() as
    | { dimensions: number[]; origin: number[]; direction: ArrayLike<number>; spacing: number[] }
    | undefined;
  if (!data) return null;
  const { dimensions, origin, spacing } = data;
  const direction = Array.from(data.direction);
  const pixels = pixelFrame(origin, direction, spacing);
  const drawn = viewport.getCornerstoneImage();
  const full = storedImage(drawn);
  if (!full) {
    return { size: [dimensions[0] ?? 0, dimensions[1] ?? 0], pixels, direction, image: drawn };
  }
  const { image, factor } = full;
  // The centre of the stored image's first pixel, in the copy's pixels.
  const first = pixels.toWorld([(1 / factor - 1) / 2, (1 / factor - 1) / 2]);
  return {
    size: [image.columns, image.rows],
    pixels: pixelFrame(
      first,
      direction,
      spacing.map((s, axis) => (axis < 2 ? s / factor : s)),
    ),
    direction,
    image,
    copy: { factor, pixels },
  };
}

/** How values show as grey or colour levels: the window, and whether they are inverted. */
export interface Shading {
  readonly lower: number;
  readonly upper: number;
  readonly invert: boolean;
  /** The sigmoid VOI function (PS3.3 C.11.2.1.3.1); linear otherwise. */
  readonly sigmoid?: boolean;
}

/** A rectangle of an image's pixels, `x1` and `y1` not included. */
export interface PixelBox {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/**
 * The pixels of `box` as RGBA, `step` × `step` of them to a cell (the mean of up to four), shown
 * through `shading`.
 */
export function detailPixels(
  image: Types.IImage,
  { x0, y0, x1, y1 }: PixelBox,
  step: number,
  { lower, upper, invert, sigmoid }: Shading,
): ImageData {
  const pixels = image.getPixelData();
  const samples = samplesOf(image);
  const { columns, rows } = image;
  const [w, h] = [Math.ceil((x1 - x0) / step), Math.ceil((y1 - y0) / step)];
  const out = new ImageData(w, h);
  const words = out.data;
  const slope = image.preScale?.scaled ? 1 : (image.slope ?? 1);
  const intercept = image.preScale?.scaled ? 0 : (image.intercept ?? 0);
  const span = upper - lower || 1;
  const level = (value: number) => {
    const at = (value * slope + intercept - lower) / span;
    const share = sigmoid ? 1 / (1 + Math.exp(-4 * (at - 0.5))) : at;
    return 255 * (invert ? 1 - share : share);
  };
  const other = step > 1 ? step >> 1 : 0;
  const colour = samples >= 3;
  for (let v = 0, to = 0; v < h; v++) {
    const top = y0 + v * step;
    const bottom = Math.min(rows - 1, top + other);
    for (let u = 0; u < w; u++, to += 4) {
      const left = x0 + u * step;
      const right = Math.min(columns - 1, left + other);
      for (let c = 0; c < (colour ? 3 : 1); c++) {
        const at = (x: number, y: number) => pixels[(y * columns + x) * samples + c] as number;
        const value = other
          ? (at(left, top) + at(right, top) + at(left, bottom) + at(right, bottom)) / 4
          : at(left, top);
        // `ImageData` clamps and rounds.
        words[to + c] = level(value);
      }
      if (!colour) {
        words[to + 1] = words[to] as number;
        words[to + 2] = words[to] as number;
      }
      words[to + 3] = 255;
    }
  }
  return out;
}
