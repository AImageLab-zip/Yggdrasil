/**
 * One picture of a stored series, for a thumbnail made after the upload (spec §5): series the
 * upload could not preview (videos, volume files, compressed DICOM, files the command line sent)
 * get theirs from a member's browser later, from the stored files. The middle image of a stack
 * (DICOM instances in slice order, pictures, a video's frames) through the viewer's own loader, so
 * every codec the viewer reads works; for a NIfTI or NRRD file, the axial plane through its centre,
 * as radiologists look at it (the patient's right on the left, anterior at the top), whatever the
 * file's index order. Slides, meshes and signals have none.
 */
import { imageLoader, type Types } from "@cornerstonejs/core";
import type { ViewerAsset } from "@yggdrasil/plugin-api";
import type { VolumeGeometry } from "@yggdrasil/specs";
import { CoveredPixels, coversOn } from "./covers.ts";
import { startCornerstone } from "./engine.ts";
import { imageIdOf, registerSource, releaseAsset } from "./loader.ts";
import { stackImages } from "./stack.ts";
import { readVolumeFile, type Scalars, voxelRange } from "./volumeFile.ts";

/** An 8-bit RGBA picture. */
export interface SeriesPicture {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array<ArrayBuffer>;
}

/** Reads an asset's plaintext, or the bytes `start` to `end` of it. */
export type ReadAsset = (
  assetId: string,
  start?: number,
  end?: number,
) => Promise<Uint8Array<ArrayBuffer>>;

/** The longest side a volume's plane is sampled at: a thumbnail needs no more. */
const PLANE_SIDE = 256;
/** A CT's soft-tissue window, in Hounsfield units. */
const CT_WINDOW: [number, number] = [-160, 240];

/** The picture of a series of `assets`, or null when it has none (slides, meshes, signals). */
export async function seriesPicture(
  assets: readonly ViewerAsset[],
  read: ReadAsset,
): Promise<SeriesPicture | null> {
  const [first] = assets;
  if (!first || assets.some(({ meta }) => meta.slide || meta.mesh || meta.signal)) return null;
  if (assets.length === 1 && (first.meta.format === "nifti" || first.meta.format === "nrrd")) {
    const { geometry, scalars } = await readVolumeFile(await read(first.id), first.meta.format);
    coverScalars(first.id, geometry.dimensions, scalars);
    return axialPlane(geometry, scalars);
  }
  const images = stackImages(assets);
  const middle = images[Math.floor(images.length / 2)];
  const asset = middle && assets.find(({ id }) => id === middle.assetId);
  if (!middle || !asset) return null;
  await startCornerstone();
  const { mediaType, format } = asset.meta;
  registerSource(asset.id, {
    mediaType,
    read: () => read(asset.id),
    ...(asset.meta.dicom && { dicom: asset.meta.dicom }),
    ...(asset.meta.video && {
      video: {
        format: format === "webm" ? "webm" : "mp4",
        size: asset.size ?? 0,
        read: (start: number, end: number) => read(asset.id, start, end),
      },
    }),
  });
  const imageId = imageIdOf(middle);
  try {
    return pictureOf(await imageLoader.loadImage(imageId));
  } finally {
    releaseAsset(asset.id, [imageId]);
  }
}

/** Blacks out the covered voxels of a volume file. */
function coverScalars(assetId: string, [i, j, k]: readonly number[], scalars: Scalars): void {
  const [columns = 0, rows = 0, slices = 0] = [i, j, k];
  const size = columns * rows;
  for (let at = 0; at < slices && coversOn(assetId).length > 0; at++) {
    const boxes = coversOn(assetId, at);
    if (boxes.length === 0) continue;
    const slice = scalars.subarray(at * size, (at + 1) * size) as Uint8Array;
    new CoveredPixels(slice, columns, rows, 1).paint(boxes);
  }
}

/** A decoded image as 8-bit RGBA: colour as it is, grey through its window (or its range). */
function pictureOf(image: Types.IImage): SeriesPicture {
  const { columns: width, rows: height } = image;
  const pixels = image.getPixelData();
  const count = width * height;
  const rgba = new Uint8Array(count * 4);
  if (image.color) {
    const samples = Math.round(pixels.length / count);
    for (let i = 0; i < count; i++) {
      for (let c = 0; c < 3; c++) rgba[i * 4 + c] = Number(pixels[i * samples + c] ?? 0);
      rgba[i * 4 + 3] = 255;
    }
    return { width, height, rgba };
  }
  const slope = image.slope ?? 1;
  const intercept = image.intercept ?? 0;
  const values = { length: count, at: (i: number) => Number(pixels[i] ?? 0) * slope + intercept };
  const centre = firstOf(image.windowCenter);
  const span = firstOf(image.windowWidth);
  const [low, high] =
    centre !== undefined && span !== undefined && span > 0
      ? [centre - span / 2, centre + span / 2]
      : percentiles(values);
  grey(values, low, high, image.invert === true, rgba);
  return { width, height, rgba };
}

const firstOf = (value: number | number[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** The 1st and 99th percentiles of `values`, from a sample of at most 64k of them. */
function percentiles(values: { length: number; at: (i: number) => number }): [number, number] {
  const step = Math.max(1, Math.floor(values.length / 65_536));
  const sample: number[] = [];
  for (let i = 0; i < values.length; i += step) sample.push(values.at(i));
  sample.sort((a, b) => a - b);
  const low = sample[Math.floor(sample.length * 0.01)] ?? 0;
  const high = sample[Math.floor(sample.length * 0.99)] ?? low + 1;
  return high > low ? [low, high] : [low, low + 1];
}

/** `values` windowed to `low`–`high` as opaque grey into `rgba` (inverted: MONOCHROME1). */
function grey(
  values: { length: number; at: (i: number) => number },
  low: number,
  high: number,
  invert: boolean,
  rgba: Uint8Array,
): void {
  const scale = 255 / (high - low);
  for (let i = 0; i < values.length; i++) {
    let v = Math.round((values.at(i) - low) * scale);
    v = v < 0 ? 0 : v > 255 ? 255 : v;
    if (invert) v = 255 - v;
    rgba[i * 4] = v;
    rgba[i * 4 + 1] = v;
    rgba[i * 4 + 2] = v;
    rgba[i * 4 + 3] = 255;
  }
}

type Vec3 = readonly [number, number, number];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * The axial plane through the volume's centre, sampled at the nearest voxel: x towards the
 * patient's left, y towards posterior (LPS +x, +y), so the patient's right is on the left and
 * anterior at the top. A CT (values in Hounsfield units) gets a soft-tissue window, others their
 * 1st to 99th percentiles.
 */
export function axialPlane(geometry: VolumeGeometry, scalars: Scalars): SeriesPicture {
  const { dimensions, spacing, origin, direction } = geometry;
  const axes = direction as unknown as readonly Vec3[];
  const corner = (i: number, j: number, k: number): Vec3 => {
    const p = [origin[0], origin[1], origin[2]];
    for (let a = 0; a < 3; a++) {
      const steps = [i, j, k][a] ?? 0;
      const axis = axes[a] ?? [0, 0, 0];
      for (let c = 0; c < 3; c++) p[c] = (p[c] ?? 0) + steps * (spacing[a] ?? 1) * (axis[c] ?? 0);
    }
    return p as unknown as Vec3;
  };
  // The volume's extent in LPS, from its eight corners.
  const [di, dj, dk] = [dimensions[0] - 1, dimensions[1] - 1, dimensions[2] - 1];
  const corners = [0, di].flatMap((i) =>
    [0, dj].flatMap((j) => [0, dk].map((k) => corner(i, j, k))),
  );
  const min = [0, 1, 2].map((c) => Math.min(...corners.map((p) => p[c] ?? 0)));
  const max = [0, 1, 2].map((c) => Math.max(...corners.map((p) => p[c] ?? 0)));
  const extentX = Math.max((max[0] ?? 0) - (min[0] ?? 0), 1e-6);
  const extentY = Math.max((max[1] ?? 0) - (min[1] ?? 0), 1e-6);
  const mm = Math.max(extentX, extentY) / PLANE_SIDE;
  const width = Math.max(1, Math.round(extentX / mm));
  const height = Math.max(1, Math.round(extentY / mm));
  const z = ((min[2] ?? 0) + (max[2] ?? 0)) / 2;
  const values = new Float64Array(width * height);
  const inside = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p: Vec3 = [(min[0] ?? 0) + (x + 0.5) * mm, (min[1] ?? 0) + (y + 0.5) * mm, z];
      const d: Vec3 = [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]];
      const i = Math.round(dot(d, axes[0] ?? [1, 0, 0]) / (spacing[0] || 1));
      const j = Math.round(dot(d, axes[1] ?? [0, 1, 0]) / (spacing[1] || 1));
      const k = Math.round(dot(d, axes[2] ?? [0, 0, 1]) / (spacing[2] || 1));
      if (i < 0 || j < 0 || k < 0 || i > di || j > dj || k > dk) continue;
      values[y * width + x] = scalars[i + dimensions[0] * (j + dimensions[1] * k)] ?? 0;
      inside[y * width + x] = 1;
    }
  }
  const { hounsfield, window } = voxelRange(scalars);
  const [low, high] = hounsfield
    ? CT_WINDOW
    : window[1] > window[0]
      ? window
      : [window[0], window[0] + 1];
  const rgba = new Uint8Array(width * height * 4);
  grey(
    { length: values.length, at: (i) => (inside[i] ? (values[i] ?? 0) : low) },
    low,
    high,
    false,
    rgba,
  );
  return { width, height, rgba };
}
