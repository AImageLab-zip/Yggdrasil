/**
 * Labelmaps in viewers (spec §6, §12; `specs/geometry/volume-v1.md` §6): multi-label masks on the
 * canonical geometry of a volume, which viewers show over their planes and let the reader paint,
 * and 2D masks on the pixel grid of one image, which the stack viewer shows over that image.
 * The host (the workspace) owns the masks, their saving and undo; a viewer renders them, converts
 * the brush's strokes into voxel changes and reports the series' geometry. Pure code: no
 * rendering library, no API.
 */
import type { VolumeGeometry } from "@yggdrasil/specs";
import { createContext, useContext } from "react";

/** Voxel values of a mask, i fastest (index `i + I·(j + J·k)`); 0 is background. */
export type LabelmapVoxels = Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>;

let labelmaps = 0;

/** The side of a mask's square blocks, in voxels: what a tally counts by and an edit copies. */
export const BLOCK = 64;

/** What a mask holds, kept as it is painted: counting a large picture's again takes too long. */
interface Tally {
  /** Voxels of each value, by value. */
  readonly byValue: Float64Array;
  /** Painted voxels of each block of a slice, `ceil(I / BLOCK)` blocks a row. */
  readonly painted: Uint16Array;
}

/** A mask in memory, shared by the host and the viewers that show it. */
export class Labelmap {
  /** Unique in the page, so views can tell masks apart. */
  readonly id = ++labelmaps;
  /** Increases on every change, so views know to draw again. */
  version = 0;
  /**
   * The index axis each label was last painted across (the one closest to the view's normal), by
   * voxel value: slice interpolation follows it, so strokes on sagittal planes are interpolated
   * between sagittal slices. Labels not painted here (a mask read back) have none.
   */
  private readonly across = new Map<number, 0 | 1 | 2>();
  private readonly listeners = new Set<() => void>();
  private tally: Tally | undefined;

  constructor(
    readonly geometry: VolumeGeometry,
    readonly voxels: LabelmapVoxels,
  ) {
    const [i, j, k] = geometry.dimensions;
    if (voxels.length !== i * j * k) throw new RangeError("the voxels do not fill the geometry");
  }

  /** An empty mask of `geometry` for values up to `maxValue`. */
  static empty(geometry: VolumeGeometry, maxValue = 255): Labelmap {
    const [i, j, k] = geometry.dimensions;
    const count = i * j * k;
    return new Labelmap(
      geometry,
      maxValue <= 0xff ? new Uint8Array(count) : new Uint16Array(count),
    );
  }

  /** Records that label `value` was painted across index axis `axis`. */
  paintedAcross(value: number, axis: 0 | 1 | 2): void {
    if (value !== 0) this.across.set(value, axis);
  }

  /**
   * The index axis label `value` was last painted across; else the acquisition axis (k, the
   * slices of the series).
   */
  axisOf(value: number): 0 | 1 | 2 {
    return this.across.get(value) ?? 2;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The block of voxel `index`: `[column, row, slice]`'s, blocks by row, then by slice. */
  blockOf(index: number): number {
    const [I, J] = this.geometry.dimensions;
    const line = Math.floor(index / I);
    const k = Math.floor(line / J);
    const [across, down] = [Math.ceil(I / BLOCK), Math.ceil(J / BLOCK)];
    const [i, j] = [index - line * I, line - k * J];
    return (i >> 6) + across * ((j >> 6) + down * k);
  }

  private tallied(): Tally {
    if (this.tally) return this.tally;
    const { voxels } = this;
    const [I, J, K] = this.geometry.dimensions;
    const byValue = new Float64Array(voxels instanceof Uint8Array ? 0x100 : 0x10000);
    const across = Math.ceil(I / BLOCK);
    const down = Math.ceil(J / BLOCK);
    const painted = new Uint16Array(across * down * K);
    let n = 0;
    for (let k = 0; k < K; k++) {
      for (let j = 0; j < J; j++) {
        const row = across * ((j >> 6) + down * k);
        for (let i = 0; i < I; i++, n++) {
          const value = voxels[n] as number;
          if (value === 0) continue;
          byValue[value] = (byValue[value] as number) + 1;
          painted[row + (i >> 6)] = (painted[row + (i >> 6)] as number) + 1;
        }
      }
    }
    this.tally = { byValue, painted };
    return this.tally;
  }

  /** How many voxels of each block of `BLOCK` × `BLOCK` are painted (`blockOf`). */
  paintedBlocks(): Uint16Array {
    return this.tallied().painted;
  }

  /** Voxel `index`, of block `block`, went from `old` to `value`: the counts follow. */
  wrote(block: number, old: number, value: number): void {
    if (!this.tally) return;
    const { byValue, painted } = this.tally;
    if (old !== 0) byValue[old] = (byValue[old] as number) - 1;
    if (value !== 0) byValue[value] = (byValue[value] as number) + 1;
    if ((old === 0) !== (value === 0)) {
      painted[block] = (painted[block] as number) + (value === 0 ? -1 : 1);
    }
  }

  /**
   * Call after changing `voxels`. With `counted`, every voxel changed went through `wrote` (as a
   * `LabelmapEdit`'s do); otherwise the mask is counted again when next asked.
   */
  changed(counted = false): void {
    if (!counted) this.tally = undefined;
    this.version++;
    for (const listener of this.listeners) listener();
  }

  /** Whether every voxel is background. */
  isEmpty(): boolean {
    return !this.tallied().byValue.some((count) => count > 0);
  }

  /** The non-zero values present, ascending. */
  values(): number[] {
    return [...this.counts().keys()];
  }

  /** How many voxels hold each non-zero value present, by value ascending. */
  counts(): Map<number, number> {
    const seen = new Map<number, number>();
    this.tallied().byValue.forEach((count, value) => {
      if (count > 0) seen.set(value, count);
    });
    return seen;
  }

  /** A copy whose values go through `map` (values it leaves out become background). */
  mapped(map: ReadonlyMap<number, number>, maxValue = 255): Labelmap {
    const copy = Labelmap.empty(this.geometry, Math.max(maxValue, ...map.values()));
    const { voxels } = this;
    for (let n = 0; n < voxels.length; n++) {
      const value = voxels[n] ?? 0;
      if (value !== 0) copy.voxels[n] = map.get(value) ?? 0;
    }
    return copy;
  }
}

/** Voxels one edit changed: their indices, values before and after (an undo step). */
export interface LabelmapDiff {
  readonly indices: Uint32Array;
  readonly before: LabelmapVoxels;
  readonly after: LabelmapVoxels;
}

/**
 * The overlap rule of a write to a mask (spec §12, "Paint over other classes"): the current class
 * (`value`, the label being painted or erased) and whether the write replaces other classes.
 */
export interface WriteRule {
  readonly value: number;
  /** On: a write replaces whatever is there. Off: it changes only empty voxels and `value`'s. */
  readonly paintOver: boolean;
}

/**
 * Whether a write under `rule` may change a voxel now holding `old`: always when it paints over
 * other classes; otherwise only an empty voxel or one of the current class, so painting never
 * replaces, and erasing never removes, another class.
 */
export function writable(rule: WriteRule | undefined, old: number): boolean {
  return !rule || rule.paintOver || old === 0 || old === rule.value;
}

/** The write rule of an armed tool: its label, and whether it paints over other classes. */
export function ruleOf(tool: Pick<SegmentationTool, "value" | "paintOver">): WriteRule {
  return { value: tool.value, paintOver: tool.paintOver === true };
}

/**
 * Collects the voxels an edit changes: each block it writes on is copied first, so a fill of
 * millions of pixels costs their bytes, not an entry each. With a write rule, `set` leaves alone
 * the voxels the rule keeps (another class's, when it does not paint over them).
 */
export class LabelmapEdit {
  /** The blocks written on, as they were: their first voxel, and their voxels row by row. */
  private readonly before = new Map<number, { readonly first: number; voxels: LabelmapVoxels }>();
  private last = -1;

  constructor(
    readonly labelmap: Labelmap,
    readonly rule?: WriteRule,
  ) {}

  /** Sets voxel `index` to `value` unless the rule keeps it; returns whether it changed. */
  set(index: number, value: number): boolean {
    const { voxels } = this.labelmap;
    const old = voxels[index] ?? 0;
    if (old === value) return false;
    if (!writable(this.rule, old)) return false;
    const block = this.labelmap.blockOf(index);
    if (block !== this.last) {
      if (!this.before.has(block)) this.before.set(block, this.copied(index));
      this.last = block;
    }
    voxels[index] = value;
    this.labelmap.wrote(block, old, value);
    return true;
  }

  /** The block's width and height at `first`: less than `BLOCK` at the mask's far edges. */
  private size(first: number): [number, number] {
    const [I, J] = this.labelmap.geometry.dimensions;
    const line = Math.floor(first / I);
    return [Math.min(BLOCK, I - (first % I)), Math.min(BLOCK, J - (line % J))];
  }

  private copied(index: number): { first: number; voxels: LabelmapVoxels } {
    const { voxels, geometry } = this.labelmap;
    const [I, J] = geometry.dimensions;
    const line = Math.floor(index / I);
    const first = index - ((index % I) % BLOCK) - I * ((line % J) % BLOCK);
    const [w, h] = this.size(first);
    const copy = make(voxels, w * h);
    for (let y = 0; y < h; y++) {
      copy.set(voxels.subarray(first + I * y, first + I * y + w), w * y);
    }
    return { first, voxels: copy };
  }

  /** Sets voxels `from` to `to` (not included) of one line along the first axis, as `set` does. */
  setRun(from: number, to: number, value: number): void {
    const { labelmap, rule } = this;
    const { voxels } = labelmap;
    const start =
      Math.floor(from / labelmap.geometry.dimensions[0]) * labelmap.geometry.dimensions[0];
    for (let at = from; at < to; ) {
      // As far as the block goes.
      const end = Math.min(to, start + (Math.floor((at - start) / BLOCK) + 1) * BLOCK);
      const block = labelmap.blockOf(at);
      if (!this.before.has(block)) this.before.set(block, this.copied(at));
      for (; at < end; at++) {
        const old = voxels[at] as number;
        if (old === value || !writable(rule, old)) continue;
        voxels[at] = value;
        labelmap.wrote(block, old, value);
      }
    }
  }

  /** The edit's net changes, or null when it changed nothing. */
  finish(): LabelmapDiff | null {
    const { voxels, geometry } = this.labelmap;
    const [I] = geometry.dimensions;
    let most = 0;
    for (const { voxels: old } of this.before.values()) most += old.length;
    const [indices, before, after] = [
      new Uint32Array(most),
      make(voxels, most),
      make(voxels, most),
    ];
    let count = 0;
    for (const { first, voxels: old } of this.before.values()) {
      const [w, h] = this.size(first);
      for (let y = 0, n = 0; y < h; y++) {
        for (let index = first + I * y, end = index + w; index < end; index++, n++) {
          const was = old[n] as number;
          const now = voxels[index] as number;
          if (was === now) continue;
          indices[count] = index;
          before[count] = was;
          after[count++] = now;
        }
      }
    }
    if (count === 0) return null;
    return {
      indices: indices.slice(0, count),
      before: before.slice(0, count),
      after: after.slice(0, count),
    };
  }

  /** Puts back every voxel the edit changed (a gesture abandoned, such as a pinch's first touch). */
  cancel(): void {
    const diff = this.finish();
    if (diff) putBack(this.labelmap, diff.indices, diff.before);
    this.before.clear();
    this.last = -1;
  }
}

function putBack(labelmap: Labelmap, indices: Uint32Array, values: LabelmapVoxels): void {
  const { voxels } = labelmap;
  for (let n = 0; n < indices.length; n++) {
    const index = indices[n] as number;
    const value = values[n] as number;
    labelmap.wrote(labelmap.blockOf(index), voxels[index] as number, value);
    voxels[index] = value;
  }
}

/** `count` voxels of the type `like` has. */
const make = (like: LabelmapVoxels, count: number): LabelmapVoxels =>
  like instanceof Uint8Array ? new Uint8Array(count) : new Uint16Array(count);

// --- Region growing -----------------------------------------------------------------------------

/** An index box of a mask, both corners included. */
export interface IndexBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

/** The most voxels one region growing visits, so a click cannot freeze the page. */
export const GROW_LIMIT = 4_000_000;

/**
 * Region growing (spec §12): from voxel `seed`, sets to `value` the seed and every voxel connected
 * to it through faces (6-connected; 4-connected in a box one voxel thick) within `box` for which
 * `inside(i, j, k)` holds, typically "the image's value lies in the range". Nothing when the seed
 * is outside the box or not inside. The box is clipped to the mask and to `GROW_LIMIT` voxels
 * around the seed. Returns how many voxels the region holds; the edit makes it one undo step.
 */
export function regionGrow(
  edit: LabelmapEdit,
  seed: readonly [number, number, number],
  value: number,
  inside: (i: number, j: number, k: number) => boolean,
  box: IndexBox,
): number {
  const [I, J, K] = edit.labelmap.geometry.dimensions;
  const clip = (a: 0 | 1 | 2, extent: number): [number, number] => [
    Math.max(0, Math.ceil(box.min[a])),
    Math.min(extent - 1, Math.floor(box.max[a])),
  ];
  let [x0, x1] = clip(0, I);
  let [y0, y1] = clip(1, J);
  let [z0, z1] = clip(2, K);
  // A box too large for the limit shrinks around the seed; axes one voxel thick stay.
  const halve = (from: number, to: number, at: number): [number, number] =>
    to - from < 2 ? [from, to] : [Math.ceil((from + at) / 2), Math.floor((to + at) / 2)];
  const volume = () =>
    Math.max(0, x1 - x0 + 1) * Math.max(0, y1 - y0 + 1) * Math.max(0, z1 - z0 + 1);
  while (volume() > GROW_LIMIT) {
    [x0, x1] = halve(x0, x1, seed[0]);
    [y0, y1] = halve(y0, y1, seed[1]);
    [z0, z1] = halve(z0, z1, seed[2]);
  }
  const [si, sj, sk] = seed;
  if (si < x0 || sj < y0 || sk < z0 || si > x1 || sj > y1 || sk > z1) return 0;
  if (!inside(si, sj, sk)) return 0;
  const W = x1 - x0 + 1;
  const H = y1 - y0 + 1;
  const seen = new Uint8Array(volume());
  const local = (i: number, j: number, k: number) => i - x0 + W * (j - y0 + H * (k - z0));
  const queue = [si, sj, sk];
  seen[local(si, sj, sk)] = 1;
  let count = 0;
  const visit = (i: number, j: number, k: number) => {
    if (i < x0 || j < y0 || k < z0 || i > x1 || j > y1 || k > z1) return;
    const n = local(i, j, k);
    if (seen[n]) return;
    seen[n] = 1;
    if (inside(i, j, k)) queue.push(i, j, k);
  };
  for (let head = 0; head < queue.length; head += 3) {
    const i = queue[head] ?? 0;
    const j = queue[head + 1] ?? 0;
    const k = queue[head + 2] ?? 0;
    edit.set(i + I * (j + J * k), value);
    count++;
    visit(i - 1, j, k);
    visit(i + 1, j, k);
    visit(i, j - 1, k);
    visit(i, j + 1, k);
    visit(i, j, k - 1);
    visit(i, j, k + 1);
  }
  return count;
}

/** Puts a diff's `before` or `after` values back (undo, redo) and tells the views. */
export function applyDiff(labelmap: Labelmap, diff: LabelmapDiff, side: "before" | "after") {
  putBack(labelmap, diff.indices, diff[side]);
  labelmap.changed(true);
}

// --- Slice interpolation ------------------------------------------------------------------------

/**
 * Squared distances along one line (Felzenszwalb and Huttenlocher's lower envelope of parabolas):
 * `out[p] = min over q of (step·(p − q))² + f[q]`, with `f` 0 at features and Infinity elsewhere.
 */
function distance1d(f: Float64Array, n: number, step: number, out: Float64Array): void {
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  let k = -1;
  for (let q = 0; q < n; q++) {
    const fq = f[q] ?? Number.POSITIVE_INFINITY;
    if (fq === Number.POSITIVE_INFINITY) continue;
    const x = q * step;
    let s = Number.NEGATIVE_INFINITY;
    while (k >= 0) {
      const r = v[k] ?? 0;
      const xr = r * step;
      s = (fq + x * x - ((f[r] ?? 0) + xr * xr)) / (2 * (x - xr));
      if (s > (z[k] ?? 0)) break;
      k--;
    }
    k++;
    v[k] = q;
    z[k] = k === 0 ? Number.NEGATIVE_INFINITY : s;
    z[k + 1] = Number.POSITIVE_INFINITY;
  }
  if (k < 0) {
    out.fill(Number.POSITIVE_INFINITY, 0, n);
    return;
  }
  let j = 0;
  for (let p = 0; p < n; p++) {
    const x = p * step;
    while ((z[j + 1] ?? Number.POSITIVE_INFINITY) < x) j++;
    const r = v[j] ?? 0;
    const d = x - r * step;
    out[p] = d * d + (f[r] ?? 0);
  }
}

/** Euclidean distances (mm) from each pixel of a `w`×`h` slice to the nearest `feature` pixel. */
function distance2d(
  feature: (n: number) => boolean,
  w: number,
  h: number,
  [sx, sy]: readonly [number, number],
): Float64Array {
  const grid = new Float64Array(w * h);
  for (let n = 0; n < w * h; n++) grid[n] = feature(n) ? 0 : Number.POSITIVE_INFINITY;
  const line = new Float64Array(Math.max(w, h));
  const out = new Float64Array(Math.max(w, h));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) line[x] = grid[x + w * y] ?? 0;
    distance1d(line, w, sx, out);
    for (let x = 0; x < w; x++) grid[x + w * y] = out[x] ?? 0;
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) line[y] = grid[x + w * y] ?? 0;
    distance1d(line, h, sy, out);
    for (let y = 0; y < h; y++) grid[x + w * y] = Math.sqrt(out[y] ?? 0);
  }
  return grid;
}

/** Positive inside the region (distance to its outside), negative outside (to its inside). */
function signedDistance(
  inside: Uint8Array,
  w: number,
  h: number,
  steps: readonly [number, number],
): Float64Array {
  const toOutside = distance2d((n) => inside[n] === 0, w, h, steps);
  const toInside = distance2d((n) => inside[n] !== 0, w, h, steps);
  const out = new Float64Array(w * h);
  for (let n = 0; n < w * h; n++) {
    out[n] = inside[n] ? (toOutside[n] ?? 0) : -(toInside[n] ?? 0);
  }
  return out;
}

/** What slice interpolation did: the change, and which slices it filled. */
export interface SliceInterpolation {
  readonly diff: LabelmapDiff;
  /** How many slices it painted voxels on. */
  readonly filled: number;
  /** The painted slices (indices along the axis) around the first and the last slice filled. */
  readonly from: number;
  readonly to: number;
}

/**
 * Slice interpolation (spec §12): along index axis `axis`, fills the slices between two slices
 * that hold `value` with a shape blended from theirs (shape-based interpolation: the signed
 * distance maps of the two outlines, weighted by how near each slice is). Only background voxels
 * are filled and other labels are left alone, unless `paintOver` (the reader's "Paint over other
 * classes"): then the blended shape replaces them too. Returns the change, applied, or null when there was
 * nothing to fill (the label on fewer than two slices, or no empty slice between them).
 */
export function interpolateSlices(
  labelmap: Labelmap,
  value: number,
  axis: 0 | 1 | 2,
  paintOver = false,
): SliceInterpolation | null {
  const { dimensions, spacing } = labelmap.geometry;
  const [u, v] = ([0, 1, 2] as const).filter((a) => a !== axis) as [0 | 1 | 2, 0 | 1 | 2];
  const w = dimensions[u];
  const h = dimensions[v];
  const strides = [1, dimensions[0], dimensions[0] * dimensions[1]] as const;
  const at = (x: number, y: number, s: number) =>
    x * strides[u] + y * strides[v] + s * strides[axis];
  const { voxels } = labelmap;
  const sliceOf = (s: number) => {
    const inside = new Uint8Array(w * h);
    let any = false;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (voxels[at(x, y, s)] === value) {
          inside[x + w * y] = 1;
          any = true;
        }
      }
    }
    return any ? inside : null;
  };
  const labelled: { s: number; inside: Uint8Array }[] = [];
  for (let s = 0; s < dimensions[axis]; s++) {
    const inside = sliceOf(s);
    if (inside) labelled.push({ s, inside });
  }
  const edit = new LabelmapEdit(labelmap, { value, paintOver });
  const steps: [number, number] = [spacing[u], spacing[v]];
  let previous: { s: number; distance: Float64Array } | undefined;
  let filled = 0;
  let from = -1;
  let to = -1;
  for (const { s, inside } of labelled) {
    const distance = signedDistance(inside, w, h, steps);
    if (previous && s - previous.s > 1) {
      for (let t = previous.s + 1; t < s; t++) {
        const weight = (t - previous.s) / (s - previous.s);
        let any = false;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const n = x + w * y;
            const d = (1 - weight) * (previous.distance[n] ?? 0) + weight * (distance[n] ?? 0);
            const index = at(x, y, t);
            if (d > 0 && edit.set(index, value)) any = true;
          }
        }
        if (any) {
          filled++;
          if (from < 0) from = previous.s;
          to = s;
        }
      }
    }
    previous = { s, distance };
  }
  const diff = edit.finish();
  if (!diff) return null;
  labelmap.changed();
  return { diff, filled, from, to };
}

/**
 * Interpolation between two masks of one pixel grid (spec §12: a video's frames, each its own 2D
 * mask): fills each mask of `between` with the shape blended from where `a` (weight 0) and `b`
 * (weight 1) hold `value`, by the same signed distance maps as slice interpolation. Only
 * background pixels are filled and other labels are left alone, unless `paintOver`. Returns each
 * mask's change, applied, or null; null for all when `a` or `b` does not hold `value` or a mask
 * lies on another grid.
 */
export function interpolateMasks(
  a: Labelmap,
  b: Labelmap,
  value: number,
  between: readonly { readonly labelmap: Labelmap; readonly weight: number }[],
  paintOver = false,
): (LabelmapDiff | null)[] | null {
  const [w, h, d] = a.geometry.dimensions;
  const n = w * h * d;
  const same = (labelmap: Labelmap) =>
    labelmap.voxels.length === n &&
    labelmap.geometry.dimensions.every((size, axis) => size === a.geometry.dimensions[axis]);
  if (d !== 1 || !same(b) || !between.every(({ labelmap }) => same(labelmap))) return null;
  const inside = (labelmap: Labelmap) => {
    const out = new Uint8Array(n);
    let any = false;
    for (let index = 0; index < n; index++) {
      if (labelmap.voxels[index] === value) {
        out[index] = 1;
        any = true;
      }
    }
    return any ? out : null;
  };
  const insideA = inside(a);
  const insideB = inside(b);
  if (!insideA || !insideB) return null;
  const steps: [number, number] = [a.geometry.spacing[0], a.geometry.spacing[1]];
  const distanceA = signedDistance(insideA, w, h, steps);
  const distanceB = signedDistance(insideB, w, h, steps);
  return between.map(({ labelmap, weight }) => {
    const edit = new LabelmapEdit(labelmap, { value, paintOver });
    for (let index = 0; index < n; index++) {
      const blended = (1 - weight) * (distanceA[index] ?? 0) + weight * (distanceB[index] ?? 0);
      if (blended > 0) edit.set(index, value);
    }
    const diff = edit.finish();
    if (diff) labelmap.changed();
    return diff;
  });
}

// --- The workspace seam -------------------------------------------------------------------------

// --- Fill shapes --------------------------------------------------------------------------------

/** The brush modes that fill an outline drawn on the view rather than paint discs. */
export type FillMode = "lasso" | "rectangle" | "circle";

export const FILL_MODES: readonly FillMode[] = ["lasso", "rectangle", "circle"];

export function isFillMode(mode: BrushMode): mode is FillMode {
  return (FILL_MODES as readonly string[]).includes(mode);
}

/** A point of a view's canvas (CSS pixels). */
export type CanvasPoint = readonly [x: number, y: number];

/**
 * A closed outline drawn on a view, in its canvas coordinates: what a fill mode fills. The canvas
 * shows world millimetres at the same scale along both axes, so a circle on it is a circle on the
 * image.
 */
export interface FillShape {
  /** The box around it: `[x0, y0, x1, y1]`. */
  readonly bounds: readonly [number, number, number, number];
  /** Whether canvas point `(x, y)` lies inside it. */
  inside(x: number, y: number): boolean;
  /** Its outline as SVG path data, to show while it is drawn. */
  readonly path: string;
  /** The vertices of an outline of many: a picture is filled between its edges, row by row. */
  readonly polygon?: readonly CanvasPoint[];
}

/** Even–odd rule: whether `(x, y)` lies inside the polygon through `points`. */
function inPolygon(points: readonly CanvasPoint[], x: number, y: number): boolean {
  let inside = false;
  for (let a = 0, b = points.length - 1; a < points.length; b = a++) {
    const [xa, ya] = points[a] ?? [0, 0];
    const [xb, yb] = points[b] ?? [0, 0];
    if (ya > y !== yb > y && x < ((xb - xa) * (y - ya)) / (yb - ya) + xa) inside = !inside;
  }
  return inside;
}

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * The shape a fill mode draws through the pointer's positions `points` (the press first): the
 * lasso's polygon through all of them, the rectangle with the press and the last one as opposite
 * corners, the circle centred on the press through the last one. Null when it encloses nothing
 * (a click, a line).
 */
export function fillShape(mode: FillMode, points: readonly CanvasPoint[]): FillShape | null {
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return null;
  if (mode === "rectangle") {
    const [x0, x1] = [Math.min(first[0], last[0]), Math.max(first[0], last[0])];
    const [y0, y1] = [Math.min(first[1], last[1]), Math.max(first[1], last[1])];
    if (x1 - x0 <= 0 || y1 - y0 <= 0) return null;
    return {
      bounds: [x0, y0, x1, y1],
      inside: (x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1,
      path: `M${round(x0)} ${round(y0)}H${round(x1)}V${round(y1)}H${round(x0)}Z`,
    };
  }
  if (mode === "circle") {
    const [cx, cy] = first;
    const r = Math.hypot(last[0] - cx, last[1] - cy);
    if (r <= 0) return null;
    const [x, y, d] = [round(cx), round(cy), round(r)];
    return {
      bounds: [cx - r, cy - r, cx + r, cy + r],
      inside: (px, py) => (px - cx) ** 2 + (py - cy) ** 2 <= r * r,
      path: `M${round(x - d)} ${y}a${d} ${d} 0 1 0 ${round(2 * d)} 0a${d} ${d} 0 1 0 ${round(-2 * d)} 0Z`,
    };
  }
  if (points.length < 3) return null;
  let area = 0;
  for (let a = 0, b = points.length - 1; a < points.length; b = a++) {
    const [xa, ya] = points[a] ?? [0, 0];
    const [xb, yb] = points[b] ?? [0, 0];
    area += xb * ya - xa * yb;
  }
  if (area === 0) return null;
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return {
    bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
    inside: (x, y) => inPolygon(points, x, y),
    polygon: points,
    path: `M${points.map(([x, y]) => `${round(x)} ${round(y)}`).join("L")}Z`,
  };
}

/** A voxel value of a shown mask, and how it is drawn. */
export interface LabelmapSegment {
  readonly value: number;
  /** `#RRGGBB`. */
  readonly color: string;
  readonly label: string;
  /**
   * How opaque this label is drawn, a share of the layer's opacity (0 to 1; 0 hides it). Fully
   * when absent.
   */
  readonly opacity?: number;
}

/** A mask to show over a series. */
export interface ShownLabelmap {
  /** Stable while it is shown. */
  readonly key: string;
  readonly seriesId: string;
  /**
   * A 2D mask (an asset-level labelmap, `pixel` selector): the image of the series it lies on,
   * on that image's pixel grid (`volume-v1.md` §6, 2D targets). Undefined for a volume mask.
   */
  readonly assetId?: string;
  /** The frame of a multi-frame image a 2D mask covers (0 otherwise). */
  readonly frame?: number;
  /** Null while it is loading. */
  readonly labelmap: Labelmap | null;
  readonly segments: readonly LabelmapSegment[];
  /** The reader paints on it (their own, open, not accepted). */
  readonly editable: boolean;
  /** The reader's own, as opposed to another reader's or a processor's. */
  readonly own: boolean;
}

/**
 * What the brush does: paint the label (only where the image's value lies in a range, when the
 * tool has one), erase, grow the label from the clicked voxel over the connected voxels whose
 * value lies in the range (`growRange`), or fill an outline drawn on the view (`FillMode`: a
 * lasso, a rectangle, a circle) with the label, in the plane, image or frame shown.
 */
export type BrushMode = "brush" | "eraser" | "grow" | FillMode;

/** Image values from `lower` to `upper`, both included; either bound may be open. */
export interface ValueRange {
  readonly lower?: number | undefined;
  readonly upper?: number | undefined;
}

/** A bound of a value range, which the reader can pick from the image. */
export type RangeBound = "lower" | "upper";

/**
 * How far from the value pressed region growing reaches without a range, until set, on a CT (in
 * Hounsfield units) or an image whose value range is not known.
 */
export const DEFAULT_TOLERANCE = 100;

/** The same on other images, until set: this share of the image's value range (spec §12). */
export const DEFAULT_TOLERANCE_SHARE = 0.08;

/** What a viewer knows of the values of the image the brush is on. */
export interface ImageValues {
  /** The values are Hounsfield units (a CT). */
  readonly hounsfield: boolean;
  /** The image's value range, its highest value less its lowest; undefined: not known. */
  readonly span?: number | undefined;
}

/** The image's value range when it is one to scale by: known, finite and not empty. */
function spanOf(image: ImageValues | null | undefined): number | undefined {
  const span = image?.span;
  return span !== undefined && Number.isFinite(span) && span > 0 ? span : undefined;
}

/**
 * Whether region growing's tolerance follows the image's value range there (a share of it), as
 * opposed to a fixed number of Hounsfield units (a CT, or an image whose range is not known).
 */
export function scaledTolerance(image: ImageValues | null | undefined): image is ImageValues & {
  readonly span: number;
} {
  return !image?.hounsfield && spanOf(image) !== undefined;
}

/** The tolerance slider's step on an image of value range `span`: 1, or a hundredth of a small one. */
export function toleranceStep(span: number): number {
  return span >= 100 ? 1 : span / 100;
}

/**
 * How far from the value pressed region growing reaches on `image` (spec §12): the tool's
 * tolerance in Hounsfield units on a CT (or where the image's range is not known), otherwise its
 * share of the image's value range, to the slider's step.
 */
export function growTolerance(
  tool: Pick<SegmentationTool, "tolerance" | "toleranceShare">,
  image: ImageValues | null | undefined,
): number {
  if (!scaledTolerance(image)) return Math.max(0, tool.tolerance ?? DEFAULT_TOLERANCE);
  const step = toleranceStep(image.span);
  const share = Math.min(1, Math.max(0, tool.toleranceShare ?? DEFAULT_TOLERANCE_SHARE));
  return Math.round((share * image.span) / step) * step;
}

/**
 * What the viewers know of the values of the image the armed brush is on, for the task panel's
 * tolerance slider (a store outside React, as `PointerValue`). The last one reported stays.
 */
export class ShownValues {
  private current: ImageValues | null = null;
  private readonly listeners = new Set<() => void>();

  readonly get = (): ImageValues | null => this.current;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  set(next: ImageValues): void {
    const now = this.current;
    if (now && now.hounsfield === next.hounsfield && now.span === next.span) return;
    this.current = next;
    for (const listener of this.listeners) listener();
  }
}

/** Whether a range bounds anything (at least one bound set). */
export function bounded(range: ValueRange | null | undefined): range is ValueRange {
  if (!range) return false;
  return Number.isFinite(range.lower ?? Number.NaN) || Number.isFinite(range.upper ?? Number.NaN);
}

/**
 * The values region growing fills over from a voxel of value `seed` (spec §12): the tool's range
 * when it bounds anything, else the value pressed ± the tool's tolerance (a magic wand), so a
 * click never fills everything connected.
 */
export function growRange(
  tool: Pick<SegmentationTool, "range" | "tolerance">,
  seed: number,
): { readonly lower: number; readonly upper: number } {
  if (bounded(tool.range)) {
    return {
      lower: tool.range.lower ?? Number.NEGATIVE_INFINITY,
      upper: tool.range.upper ?? Number.POSITIVE_INFINITY,
    };
  }
  const tolerance = Math.max(0, tool.tolerance ?? DEFAULT_TOLERANCE);
  return { lower: seed - tolerance, upper: seed + tolerance };
}

/** The image value under the pointer, as a viewer reads it while a tool is armed. */
export interface PointedValue {
  readonly value: number;
  /** The image's values are Hounsfield units (a CT). */
  readonly hounsfield: boolean;
}

/**
 * The image value under the pointer while a segmentation tool is armed: the viewer the pointer is
 * over sets it, the task panel shows it (a store outside React, so moving the pointer re-renders
 * only what shows the value).
 */
export class PointerValue {
  private current: PointedValue | null = null;
  private readonly listeners = new Set<() => void>();

  readonly get = (): PointedValue | null => this.current;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  set(next: PointedValue | null): void {
    const now = this.current;
    const same =
      now === next ||
      (now !== null &&
        next !== null &&
        now.value === next.value &&
        now.hounsfield === next.hounsfield);
    if (same) return;
    this.current = next;
    for (const listener of this.listeners) listener();
  }
}

/** The segmentation tool the reader armed in the task panel. */
export interface SegmentationTool {
  /** The shown labelmap it paints on. */
  readonly key: string;
  /** The voxel value it paints (its label's). */
  readonly value: number;
  readonly color: string;
  readonly label: string;
  readonly mode: BrushMode;
  /** The brush's diameter in millimetres. */
  readonly size: number;
  /**
   * The image values painted: in `brush` mode only voxels whose value lies in it are painted; in
   * `grow` mode the region grows over them (`growRange`). Null or absent: the brush paints every
   * voxel, and growing takes the value pressed ± `tolerance`.
   */
  readonly range?: ValueRange | null;
  /**
   * In `grow` mode without a range, how far from the value pressed the region reaches: in
   * Hounsfield units on a CT; elsewhere `toleranceShare` of the image's value range
   * (`growTolerance`).
   */
  readonly tolerance?: number;
  /** The same as a share of the image's value range (0 to 1), on images that are not a CT. */
  readonly toleranceShare?: number;
  /**
   * In `grow` mode on a volume, the region grows in 3D, at most `reach` millimetres from the
   * clicked voxel along each axis; otherwise within the slice clicked (the whole slice).
   */
  readonly grow3d?: boolean;
  /** How far growing in 3D reaches from the voxel pressed, in millimetres. */
  readonly reach?: number;
  /**
   * A bound being picked from the image: the next press reads the image's value under the pointer
   * and hands it to the layer (`LabelmapLayer.pick`), painting nothing.
   */
  readonly picking?: RangeBound | null;
  /**
   * On a volume shown in several planes, each stroke moves the other planes through it (its
   * painted voxel nearest the stroke's centre), so they show what it painted.
   */
  readonly follow?: boolean;
  /**
   * "Paint over other classes" (spec §12): every write of the tool (brush, fills, grow) replaces
   * whatever the voxels hold. Off or absent, it changes only empty voxels and those of its label,
   * and the eraser erases only its label (`ruleOf`, `LabelmapEdit`).
   */
  readonly paintOver?: boolean;
}

export interface LabelmapLayer {
  /** The masks shown; viewers draw those of their series. */
  readonly labelmaps: readonly ShownLabelmap[];
  /**
   * How opaque the reader's own masks are drawn (0 to 1); others' masks a fifth less, so the
   * reader tells them apart.
   */
  readonly opacity: number;
  /** The armed tool; null when the primary button belongs to the viewer's own tools. */
  readonly tool: SegmentationTool | null;
  /** The viewer of `seriesId` laid out its volume (`null`: it cannot show one). */
  geometry(seriesId: string, geometry: VolumeGeometry | null): void;
  /** The reader finished a stroke on labelmap `key`; `diff` is already applied. */
  stroke(key: string, diff: LabelmapDiff): void;
  /** Gives the primary button back to the viewer's tools. */
  disarm(): void;
  /** The reader picked `bound` of the tool's range from the image: `value` lies under the press. */
  pick?(bound: RangeBound, value: number): void;
  /** Where viewers report the image value under the pointer while a tool is armed. */
  readonly pointer?: PointerValue;
  /** Where viewers report what they know of the values of the image the armed tool is on. */
  readonly values?: ShownValues;
}

export const LabelmapLayerContext = createContext<LabelmapLayer | null>(null);

/** The workspace's labelmaps, or null where nothing provides them. */
export function useLabelmapLayer(): LabelmapLayer | null {
  return useContext(LabelmapLayerContext);
}
