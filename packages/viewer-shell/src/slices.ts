/**
 * The slice the reader is looking at (spec §12), which the task panel's lists of labels painted
 * and shapes drawn can follow. Every view that draws shapes reports what it shows; the **current**
 * view is the one the reader last pressed, scrolled with the wheel or touched (in a multiplanar
 * layout, one of the three planes), else the first view that reported. Its report reaches the
 * panel at most once per animation frame, and only when it changed. Pure code: no rendering
 * library, no API.
 */
import type { VolumeGeometry } from "@yggdrasil/specs";
import { useSyncExternalStore } from "react";
import { useShapeLayer } from "./shapes.ts";

type Vec3 = readonly [number, number, number];

/** What one view shows. */
export interface ViewSlice {
  /** The series the view shows. */
  readonly seriesId: string;
  /** The view's name (`axial`, `stack`, …). */
  readonly view: string;
  /**
   * The view moves through slices: a volume's plane, or a stack of several images (not a video's
   * frames, nor one picture). Lists follow only such views.
   */
  readonly sliced: boolean;
  /** The view's plane in world coordinates; `patient`: world is LPS millimetres. */
  readonly plane?: {
    readonly origin: Vec3;
    readonly normal: Vec3;
    /** Half the slice spacing along the normal (mm). */
    readonly half: number;
    readonly patient: boolean;
  };
  /** The image a stack view shows. */
  readonly image?: { readonly assetId: string; readonly frame: number };
  /** The keys of the shapes drawn in this view (`ShapeLayer.shapes`). */
  readonly shapes: readonly string[];
}

const sameVec = (a: Vec3 | undefined, b: Vec3 | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.every((value, n) => value === b[n]));

/** Whether two reports show the same thing (the panel then does not render again). */
export function sameSlice(a: ViewSlice | null, b: ViewSlice | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.seriesId === b.seriesId &&
    a.view === b.view &&
    a.sliced === b.sliced &&
    a.image?.assetId === b.image?.assetId &&
    a.image?.frame === b.image?.frame &&
    a.plane?.half === b.plane?.half &&
    a.plane?.patient === b.plane?.patient &&
    sameVec(a.plane?.origin, b.plane?.origin) &&
    sameVec(a.plane?.normal, b.plane?.normal) &&
    a.shapes.length === b.shapes.length &&
    a.shapes.every((key, n) => key === b.shapes[n])
  );
}

const frame =
  typeof requestAnimationFrame === "function"
    ? (run: () => void) => requestAnimationFrame(run)
    : (run: () => void) => setTimeout(run, 16);

/** The views' reports and which one is current. Views identify themselves with any object. */
export class ViewSlices {
  private owner: object | null = null;
  private readonly reports = new Map<object, ViewSlice>();
  private shown: ViewSlice | null = null;
  private pending = false;
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** The current view's report, or null. */
  readonly getSnapshot = (): ViewSlice | null => this.shown;

  /** The reader pressed, scrolled or touched `view`: it is the current one. */
  claim(view: object): void {
    if (this.owner === view) return;
    this.owner = view;
    this.schedule();
  }

  /** What `view` shows now (after each of its renders). */
  report(view: object, slice: ViewSlice): void {
    this.reports.set(view, slice);
    if (this.owner === null || !this.reports.has(this.owner)) this.owner = view;
    if (this.owner === view) this.schedule();
  }

  /** `view` is gone: another one (the first left) becomes current. */
  leave(view: object): void {
    this.reports.delete(view);
    if (this.owner === view) this.owner = this.reports.keys().next().value ?? null;
    this.schedule();
  }

  private schedule(): void {
    if (this.pending) return;
    this.pending = true;
    frame(() => {
      this.pending = false;
      const next = (this.owner && this.reports.get(this.owner)) ?? null;
      if (sameSlice(next, this.shown)) return;
      this.shown = next;
      for (const listener of this.listeners) listener();
    });
  }
}

const none = () => () => {};
const nothing = () => null;

/** The current view's slice, where the workspace tracks it (`from`, else `ShapeLayer.slices`). */
export function useViewSlice(from?: ViewSlices): ViewSlice | null {
  const layer = useShapeLayer()?.slices;
  const slices = from ?? layer;
  return useSyncExternalStore(
    slices?.subscribe ?? none,
    slices?.getSnapshot ?? nothing,
    slices?.getSnapshot ?? nothing,
  );
}

/**
 * The slice of a volume mask on `geometry` that a view's plane shows: the index axis closest to
 * the plane's normal (an oblique plane takes the nearest one) and the slice index along it, or
 * null when the plane lies outside the volume.
 */
export function maskSlice(
  geometry: VolumeGeometry,
  plane: NonNullable<ViewSlice["plane"]>,
): { readonly axis: 0 | 1 | 2; readonly index: number } | null {
  const { origin, spacing, direction, dimensions } = geometry;
  let axis: 0 | 1 | 2 = 2;
  let best = -1;
  for (const candidate of [0, 1, 2] as const) {
    const d = direction[candidate];
    const along = Math.abs(
      d[0] * plane.normal[0] + d[1] * plane.normal[1] + d[2] * plane.normal[2],
    );
    if (along > best) {
      best = along;
      axis = candidate;
    }
  }
  const d = direction[axis];
  const offset = [0, 1, 2].map((n) => (plane.origin[n] ?? 0) - (origin[n] ?? 0));
  const index = Math.round(
    ((offset[0] ?? 0) * d[0] + (offset[1] ?? 0) * d[1] + (offset[2] ?? 0) * d[2]) / spacing[axis],
  );
  return index >= 0 && index < dimensions[axis] ? { axis, index } : null;
}

/**
 * How many voxels of each non-zero value one slice of a mask holds (index `i + I·(j + J·k)`):
 * one pass over the slice, a few hundred thousand voxels.
 */
export function sliceCounts(
  dimensions: readonly [number, number, number],
  voxels: ArrayLike<number>,
  axis: 0 | 1 | 2,
  index: number,
): Map<number, number> {
  const [I, J, K] = dimensions;
  const counts = new Map<number, number>();
  const add = (n: number) => {
    const value = voxels[n] ?? 0;
    if (value !== 0) counts.set(value, (counts.get(value) ?? 0) + 1);
  };
  if (axis === 2) {
    const start = I * J * index;
    for (let n = start; n < start + I * J; n++) add(n);
  } else if (axis === 1) {
    for (let k = 0; k < K; k++) {
      const start = I * (index + J * k);
      for (let i = 0; i < I; i++) add(start + i);
    }
  } else {
    for (let k = 0; k < K; k++) {
      for (let j = 0; j < J; j++) add(index + I * (j + J * k));
    }
  }
  return counts;
}

/**
 * The normals of the volume viewer's planes (axial, sagittal, coronal: Cornerstone's cameras, in
 * LPS): each plane's slice counter runs along its normal.
 */
const PLANE_NORMALS: readonly Vec3[] = [
  [0, 0, -1],
  [1, 0, 0],
  [0, -1, 0],
];

/**
 * The number the volume viewer's counter gives slice `index` of a volume along index axis `axis`,
 * from 1, in the plane closest to it: what text that names a slice says. The counter runs along
 * the plane's normal, so on many volumes it counts from the other end than the voxels. On an
 * oblique volume, whose slices cross the plane's, it is the number at the slice's centre.
 */
export function sliceNumber(geometry: VolumeGeometry, axis: 0 | 1 | 2, index: number): number {
  const { direction, spacing, dimensions } = geometry;
  const along = (a: 0 | 1 | 2, [x, y, z]: Vec3) =>
    direction[a][0] * x + direction[a][1] * y + direction[a][2] * z;
  const normal = PLANE_NORMALS.reduce((best, candidate) =>
    Math.abs(along(axis, candidate)) > Math.abs(along(axis, best)) ? candidate : best,
  );
  const steps = ([0, 1, 2] as const).map((a) => along(a, normal) * spacing[a]);
  const extents = steps.map((step, a) => Math.abs(step) * ((dimensions[a] ?? 1) - 1));
  const range = extents.reduce((sum, extent) => sum + extent, 0);
  if (range === 0) return 1;
  const count = Math.round(range / Math.hypot(...steps)) + 1;
  const from = (steps[axis] ?? 0) > 0 ? index : dimensions[axis] - 1 - index;
  const at = (range - (extents[axis] ?? 0)) / 2 + from * Math.abs(steps[axis] ?? 0);
  // As Cornerstone's `getSliceIndex` counts; the epsilon keeps a whole number whole.
  const n = Math.floor((at / range) * count + 1e-6);
  return Math.min(count - 1, Math.max(0, n)) + 1;
}
