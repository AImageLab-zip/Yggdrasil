/**
 * The covered parts of pictures (`specs/annotation/covers-v1.md`), as every viewer shows them: black
 * in the decoded pixels themselves, so the planes of a volume, its 3D rendering, a stack, a clip
 * and a thumbnail drawn from them are covered without knowing of it. The host states a series'
 * boxes before it mounts a viewer ({@link setSeriesCovers}) and again when they change; the image
 * loader covers each image as it decodes it (`coverEngine.ts`).
 *
 * This module only places boxes on images, by the rules the export worker follows
 * (`yggdrasil_processor.export.covers`). It loads no rendering library.
 */
import type { AssetMeta, VolumeGeometry } from "@yggdrasil/specs";

/** One box, from a cover's verified payload. */
export interface CoverBox {
  readonly id: string;
  /** The picture's file; null for a box on the series' volume. */
  readonly asset: string | null;
  /** `[x, y]` in stored pixels (level 0 of a slide), or `[i, j, k]` in the volume's voxels. */
  readonly min: readonly number[];
  readonly max: readonly number[];
  /** The frames it holds for, both included; `last` null: to the end. A volume's box has none. */
  readonly first: number;
  readonly last: number | null;
}

/** A rectangle of one file: inclusive pixel ranges, on frames (or a volume file's slices) `z`. */
export interface PlacedBox {
  readonly x: readonly [number, number];
  readonly y: readonly [number, number];
  readonly z: readonly [number, number | null];
}

interface CoveredAsset {
  readonly boxes: readonly PlacedBox[];
  readonly meta: AssetMeta;
}

interface CoveredSeries {
  readonly assets: ReadonlyMap<string, CoveredAsset>;
  /** The covered parts show, while the reader holds "Show what is under". */
  readonly lifted: boolean;
}

const series = new Map<string, CoveredSeries>();
const listeners = new Set<(assetIds: ReadonlySet<string>) => void>();

/** How far, in voxels, a DICOM slice may lie from its place on the series' geometry. */
const POSITION = 0.25;

/** The indices any part of which lies in `low … high` (covers-v1 §2), both included. */
export function touched(low: number, high: number): [number, number] {
  const first = Math.floor(low + 0.5);
  return [first, Math.max(first, Math.ceil(high - 0.5))];
}

/**
 * Where `boxes` fall on a series' files. `unplaced` lists the boxes that cannot be drawn on them
 * (a volume without a geometry, an image turned otherwise): the host then shows no picture rather
 * than one with a part uncovered.
 */
export function placeCovers(
  assets: readonly { readonly id: string; readonly meta: AssetMeta }[],
  geometry: VolumeGeometry | undefined,
  boxes: readonly CoverBox[],
): { readonly placed: ReadonlyMap<string, readonly PlacedBox[]>; readonly unplaced: string[] } {
  const placed = new Map<string, PlacedBox[]>();
  const unplaced: string[] = [];
  const put = (asset: string, box: PlacedBox) => {
    const list = placed.get(asset);
    if (list) list.push(box);
    else placed.set(asset, [box]);
  };
  for (const { id, asset, min, max, first, last } of boxes) {
    const x = touched(min[0] ?? 0, max[0] ?? 0);
    const y = touched(min[1] ?? 0, max[1] ?? 0);
    if (asset !== null) {
      // One on a file that is not shown (deleted, unreadable) covers nothing here.
      if (assets.some((item) => item.id === asset)) put(asset, { x, y, z: [first, last] });
      continue;
    }
    const k = touched(min[2] ?? 0, max[2] ?? 0);
    let found = false;
    let lost = !geometry;
    for (const { id: assetId, meta } of geometry ? assets : []) {
      if (meta.format === "nifti" || meta.format === "nrrd") {
        put(assetId, { x, y, z: k });
        found = true;
        continue;
      }
      const slices = geometry && slicesOf(meta.dicom, geometry);
      if (!slices) {
        lost = true;
        break;
      }
      slices.forEach((at, frame) => {
        if (at < k[0] || at > k[1]) return;
        put(assetId, { x, y, z: [frame, frame] });
        found = true;
      });
    }
    if (lost || !found) unplaced.push(id);
  }
  return { placed, unplaced };
}

/** The slice of `geometry` each frame of a DICOM instance lies on; undefined when it does not say. */
function slicesOf(dicom: AssetMeta["dicom"], geometry: VolumeGeometry): number[] | undefined {
  const frames = dicom?.frames ?? 1;
  const positions: readonly (readonly number[] | undefined)[] = dicom?.framePositions ?? [
    dicom?.imagePositionPatient,
  ];
  const turned = dicom?.imageOrientationPatient;
  if (!turned || positions.includes(undefined)) {
    return frames === 1 && geometry.dimensions[2] === 1 ? [0] : undefined;
  }
  if (positions.length !== frames) return undefined;
  const axes = [...geometry.direction[0], ...geometry.direction[1]];
  if (axes.some((value, n) => Math.abs(value - (turned[n] ?? 0)) > 1e-3)) return undefined;
  const slices: number[] = [];
  for (const position of positions) {
    const [i = 0, j = 0, k = 0] = geometry.direction.map(
      (axis, a) =>
        axis.reduce(
          (sum, d, c) => sum + ((position?.[c] ?? 0) - (geometry.origin[c] ?? 0)) * d,
          0,
        ) / (geometry.spacing[a] ?? 1),
    );
    const at = Math.round(k);
    if (Math.max(Math.abs(i), Math.abs(j), Math.abs(k - at)) > POSITION) return undefined;
    slices.push(at);
  }
  return slices;
}

/**
 * States the boxes of a series, before its viewer mounts and whenever they change. Images already
 * decoded are covered (or shown again) in place. Returns the boxes that cannot be drawn.
 */
export function setSeriesCovers(
  seriesId: string,
  assets: readonly { readonly id: string; readonly meta: AssetMeta }[],
  geometry: VolumeGeometry | undefined,
  boxes: readonly CoverBox[],
  lifted = false,
): string[] {
  const { placed, unplaced } = placeCovers(assets, geometry, boxes);
  const before = series.get(seriesId);
  const metas = new Map(assets.map(({ id, meta }) => [id, meta]));
  const next = new Map<string, CoveredAsset>();
  for (const [id, placedBoxes] of placed) {
    const meta = metas.get(id);
    if (meta) next.set(id, { boxes: placedBoxes, meta });
  }
  if (next.size === 0) series.delete(seriesId);
  else series.set(seriesId, { assets: next, lifted });
  const changed = new Set<string>();
  for (const id of new Set([...(before?.assets.keys() ?? []), ...next.keys()])) {
    const [old, now] = [before?.assets.get(id)?.boxes, next.get(id)?.boxes];
    if (
      (before?.lifted ?? false) !== lifted ||
      JSON.stringify(old ?? []) !== JSON.stringify(now ?? [])
    ) {
      changed.add(id);
    }
  }
  if (changed.size > 0) for (const listener of listeners) listener(changed);
  return unplaced;
}

/** Forgets every series (the keys locked). */
export function forgetCovers(): void {
  series.clear();
}

/** The boxes black on asset `assetId` now, on frame (or slice) `at`, or on any without it. */
export function coversOn(assetId: string, at?: number): readonly PlacedBox[] {
  for (const { assets, lifted } of series.values()) {
    const found = assets.get(assetId);
    if (!found) continue;
    if (lifted) return [];
    return at === undefined
      ? found.boxes
      : found.boxes.filter(({ z: [first, last] }) => at >= first && (last === null || at <= last));
  }
  return [];
}

/** Calls `listener` with the assets whose black parts changed. */
export function onCovers(listener: (assetIds: ReadonlySet<string>) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

type Pixels = Uint8Array | Int8Array | Uint16Array | Int16Array | Float32Array | Uint8ClampedArray;

/** The stored value that shows black whatever the window: the lowest there is, or the highest. */
function black(pixels: Pixels, invert: boolean): number {
  if (pixels instanceof Int16Array) return invert ? 32_767 : -32_768;
  if (pixels instanceof Int8Array) return invert ? 127 : -128;
  if (pixels instanceof Float32Array) return invert ? 1e6 : -1e6;
  if (!invert) return 0;
  return pixels instanceof Uint16Array ? 65_535 : 255;
}

/** What was under a covered rectangle, row by row, to show it again. */
interface Patch {
  readonly x0: number;
  readonly y0: number;
  readonly columns: number;
  readonly rows: number;
  readonly under: Pixels;
}

/**
 * One decoded image whose boxes come and go: {@link paint} puts back what the last boxes covered
 * and blacks out the new ones.
 */
export class CoveredPixels {
  private patches: Patch[] = [];

  constructor(
    private readonly pixels: Pixels,
    private readonly width: number,
    private readonly height: number,
    private readonly samples: number,
    private readonly invert = false,
  ) {}

  /** Blacks out exactly `boxes`; true when a pixel may have changed. */
  paint(boxes: readonly PlacedBox[]): boolean {
    const { pixels, width, height, samples } = this;
    const changed = this.patches.length > 0 || boxes.length > 0;
    // Boxes may overlap: the last covered comes off first.
    for (const { x0, y0, columns, rows, under } of this.patches.reverse()) {
      const line = columns * samples;
      for (let row = 0; row < rows; row++) {
        pixels.set(
          under.subarray(row * line, (row + 1) * line),
          ((y0 + row) * width + x0) * samples,
        );
      }
    }
    this.patches = [];
    const value = samples === 1 ? black(pixels, this.invert) : 0;
    for (const { x, y } of boxes) {
      const [x0, x1] = [Math.max(x[0], 0), Math.min(x[1], width - 1)];
      const [y0, y1] = [Math.max(y[0], 0), Math.min(y[1], height - 1)];
      if (x0 > x1 || y0 > y1) continue;
      const [columns, rows] = [x1 - x0 + 1, y1 - y0 + 1];
      const line = columns * samples;
      const under = new (pixels.constructor as new (n: number) => Pixels)(rows * line);
      for (let row = 0; row < rows; row++) {
        const at = ((y0 + row) * width + x0) * samples;
        under.set(pixels.subarray(at, at + line), row * line);
        pixels.fill(value, at, at + line);
        // An opaque black, not a hole.
        if (samples === 4) for (let n = at + 3; n < at + line; n += 4) pixels[n] = 255;
      }
      this.patches.push({ x0, y0, columns, rows, under });
    }
    return changed;
  }
}
