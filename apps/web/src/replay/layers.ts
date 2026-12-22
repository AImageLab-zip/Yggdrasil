/**
 * A replay's step as the viewers show it: its objects' masks as one labelmap (each object its own
 * value and colour), its prompts as read-only shapes, and the view to follow. Volumes lie on the
 * series' canonical grid (`a0 = k`, `a1 = j`, `a2 = i`: voxel `[i, j, k] = [a2, a1, a0]`); a
 * video's masks and prompts on the pixel grid of one frame (`a0` the frame, `a1` the row, `a2` the
 * column).
 */
import type { Selector, Target, VolumeGeometry } from "@yggdrasil/specs";
import { LABEL_PALETTE } from "@yggdrasil/ui";
import {
  type FollowedView,
  Labelmap,
  type LabelmapSegment,
  type Shape,
} from "@yggdrasil/viewer-shell";
import {
  maskBits,
  type ReplayDocument,
  type ReplayMask,
  type ReplayPoint,
  type ReplayStep,
} from "./document.ts";
import type { ShownObject } from "./state.ts";

/** An object's colour, by its instance (order of creation). */
export function objectColor(instance: number): string {
  return LABEL_PALETTE[instance % LABEL_PALETTE.length] as string;
}

/** Prompts inside the object (positive) and outside it. */
export const POSITIVE_COLOR = "#30A46C";
export const NEGATIVE_COLOR = "#E5484D";

/** The labelmap's segments: object `n` (instance) is value `n + 1`. */
export function segmentsOf(names: readonly string[]): LabelmapSegment[] {
  return names.map((name, n) => ({ value: n + 1, color: objectColor(n), label: name }));
}

/** Whether a volume replay's grid is the series' canonical grid. */
export function fitsGeometry(shape: ReplayPoint, geometry: VolumeGeometry): boolean {
  const [i, j, k] = geometry.dimensions;
  return shape[2] === i && shape[1] === j && shape[0] === k;
}

/**
 * Writes `value` where `mask` is set into `voxels` (index `a2 + I·(a1 + J·(a0 − first))`), for
 * `a0` in `[from, to)`.
 */
function writeMask(
  voxels: Uint8Array | Uint16Array,
  I: number,
  J: number,
  mask: ReplayMask,
  value: number,
  from: number,
  to: number,
  first: number,
): void {
  const box = mask.bbox;
  if (!box) return;
  const [[l0, h0], [l1, h1], [l2, h2]] = box;
  const n1 = h1 - l1;
  const n2 = h2 - l2;
  const bits = maskBits(mask);
  for (let a0 = Math.max(l0, from); a0 < Math.min(h0, to); a0++) {
    for (let a1 = l1; a1 < h1; a1++) {
      let c = ((a0 - l0) * n1 + (a1 - l1)) * n2;
      let at = l2 + I * (a1 + J * (a0 - first));
      for (let a2 = 0; a2 < n2; a2++, c++, at++) {
        if (((bits[c >> 3] ?? 0) >> (7 - (c & 7))) & 1) voxels[at] = value;
      }
    }
  }
}

/** Clears a mask's box from `voxels`, laid out as in `writeMask`. */
function clearBox(voxels: Uint8Array | Uint16Array, I: number, J: number, mask: ReplayMask) {
  const box = mask.bbox;
  if (!box) return;
  const [[l0, h0], [l1, h1], [l2, h2]] = box;
  for (let a0 = l0; a0 < h0; a0++) {
    for (let a1 = l1; a1 < h1; a1++) {
      const at = l2 + I * (a1 + J * a0);
      voxels.fill(0, at, at + (h2 - l2));
    }
  }
}

/**
 * The masks of a volume replay on the series' geometry, redrawn for each step: only the boxes of
 * the masks shown before and after change, so stepping through a large volume stays quick, and a
 * step that changes no mask (the same `objects`) draws nothing.
 */
export class VolumeMasks {
  readonly labelmap: Labelmap;
  private shown: readonly ShownObject[] = [];

  constructor(geometry: VolumeGeometry, objects: number) {
    this.labelmap = Labelmap.empty(geometry, Math.max(1, objects));
  }

  show(objects: readonly ShownObject[]): void {
    if (objects === this.shown) return;
    const { voxels, geometry } = this.labelmap;
    const [I, J] = geometry.dimensions;
    for (const object of this.shown) clearBox(voxels, I, J, object.mask);
    for (const object of objects) {
      writeMask(voxels, I, J, object.mask, object.instance + 1, 0, Number.MAX_SAFE_INTEGER, 0);
    }
    this.shown = objects;
    this.labelmap.changed();
  }
}

/**
 * The masks of a video replay on frame `frame` (a `width` × `height` pixel grid, voxel
 * `[x, y, 0]`), or null when none covers it. Kept per step's objects and frame.
 */
export class FrameMasks {
  private readonly made = new WeakMap<readonly ShownObject[], Map<number, Labelmap | null>>();

  constructor(
    private readonly geometry: VolumeGeometry,
    private readonly objects: number,
  ) {}

  at(objects: readonly ShownObject[], frame: number): Labelmap | null {
    let frames = this.made.get(objects);
    if (!frames) {
      frames = new Map();
      this.made.set(objects, frames);
    }
    const kept = frames.get(frame);
    if (kept !== undefined) return kept;
    const covering = objects.filter(({ mask }) => {
      const box = mask.bbox;
      return box !== null && box[0][0] <= frame && frame < box[0][1];
    });
    let labelmap: Labelmap | null = null;
    if (covering.length > 0) {
      labelmap = Labelmap.empty(this.geometry, Math.max(1, this.objects));
      const [I, J] = this.geometry.dimensions;
      for (const object of covering) {
        writeMask(labelmap.voxels, I, J, object.mask, object.instance + 1, frame, frame + 1, frame);
      }
    }
    frames.set(frame, labelmap);
    return labelmap;
  }
}

/** The index axes `[i, j, k]` of the array axes `a2, a1, a0`. */
const voxelOf = (p: ReplayPoint): [number, number, number] => [p[2], p[1], p[0]];

/** The array axis all of `points` share a coordinate along (the slice they lie on), if any. */
export function sharedAxis(points: readonly ReplayPoint[]): 0 | 1 | 2 | null {
  const first = points[0];
  if (!first || points.length < 2) return null;
  for (const axis of [0, 1, 2] as const) {
    if (points.every((p) => Math.round(p[axis]) === Math.round(first[axis]))) return axis;
  }
  return null;
}

type PromptStep = Extract<ReplayStep, { kind: "prompt" }>;

/** A prompt's geometry: one point, a box's two corners, else a line through its points. */
function promptGeometry(
  step: PromptStep,
  position: (p: ReplayPoint) => number[],
): { geometry: Record<string, unknown>; kind: Shape["kind"] } | null {
  const points = step.points.map(position);
  const [first, second] = points;
  if (!first) return null;
  if (points.length === 1)
    return { geometry: { type: "Point", coordinates: first }, kind: "point" };
  if (step.tool === "box" && second && points.length === 2) {
    const min = first.map((v, a) => Math.min(v, second[a] ?? v));
    const max = first.map((v, a) => Math.max(v, second[a] ?? v));
    return { geometry: { type: "Box", min, max }, kind: "box" };
  }
  const line = step.tool === "lasso" ? [...points, first] : points;
  return { geometry: { type: "LineString", coordinates: line }, kind: "polyline" };
}

/**
 * The prompts of steps `prompts` (the latest last) as read-only markers on the series (a volume: voxel selectors on
 * its canonical grid; a video: pixel selectors on the frame each lies on).
 */
export function promptShapes(
  doc: ReplayDocument,
  prompts: readonly number[],
  seriesId: string,
  /** The video's asset, if the series holds one video. */
  videoAsset?: string,
): Shape[] {
  const video = doc.grid.kind === "video";
  const target: Target =
    video && videoAsset ? { kind: "asset", id: videoAsset } : { kind: "series", id: seriesId };
  return prompts.flatMap((n) => {
    const step = doc.steps[n];
    if (step?.kind !== "prompt") return [];
    const made = promptGeometry(step, video ? (p) => [p[2], p[1]] : voxelOf);
    if (!made) return [];
    const frame = Math.round(step.points[0]?.[0] ?? 0);
    const selector = (video
      ? { space: "pixel", ...(frame > 0 && { frame }), geometry: made.geometry }
      : {
          space: "voxel",
          frameOfReference: "series",
          geometry: made.geometry,
        }) as unknown as Selector;
    const name = doc.objects[step.object]?.name;
    const shape: Shape = {
      key: `replay|${n}`,
      taskId: "replay",
      target,
      selector,
      color: step.positive ? POSITIVE_COLOR : NEGATIVE_COLOR,
      label: name ?? "",
      editable: false,
      own: false,
      ...(made.kind && { kind: made.kind }),
      // The latest prompt stands out; the ones before it are dimmed.
      marker: n === prompts.at(-1) ? "current" : "recent",
    };
    return [shape];
  });
}

const clamp = (value: number, size: number) => Math.min(size - 1, Math.max(0, Math.round(value)));

/**
 * Where the viewer goes for step `focus` (a view, or a prompt: the slice its points lie on), with
 * the window and the zoom of `view` (the latest view step) or the document's window.
 */
export function followOf(
  doc: ReplayDocument,
  focus: number | null,
  view: number | null,
  seriesId: string,
): FollowedView | null {
  const step = focus === null ? undefined : doc.steps[focus];
  const looked = view === null ? undefined : doc.steps[view];
  const lastView = looked?.kind === "view" ? looked : undefined;
  let center: ReplayPoint;
  let held: number | null;
  if (step?.kind === "view") {
    center = step.center;
    held = step.axes?.[0] ?? null;
  } else if (step?.kind === "prompt" && step.points.length > 0) {
    const count = step.points.length;
    const sum = step.points.reduce((s, p) => [s[0] + p[0], s[1] + p[1], s[2] + p[2]] as const, [
      0, 0, 0,
    ] as const);
    center = [sum[0] / count, sum[1] / count, sum[2] / count];
    held = sharedAxis(step.points) ?? lastView?.axes?.[0] ?? null;
  } else {
    return null;
  }
  const { shape } = doc.grid;
  const window = (step.kind === "view" ? step.window : null) ?? lastView?.window ?? doc.window;
  const sized = lastView?.size ?? null;
  const size =
    sized === null
      ? null
      : typeof sized === "number"
        ? sized
        : Math.max(...sized.filter((_, a) => a !== held));
  return {
    seriesId,
    nonce: focus ?? -1,
    center: voxelOf([
      clamp(center[0], shape[0]),
      clamp(center[1], shape[1]),
      clamp(center[2], shape[2]),
    ]),
    axis: held === null ? null : ((2 - held) as 0 | 1 | 2),
    window: window ? { lower: window[0], upper: window[1] } : null,
    size: size !== null && Number.isFinite(size) && size > 0 ? size : null,
  };
}

/** The video frame step `focus` looks at or prompts on, if it names one. */
export function frameOf(doc: ReplayDocument, focus: number | null): number | null {
  const step = focus === null ? undefined : doc.steps[focus];
  const at =
    step?.kind === "view" ? step.center[0] : step?.kind === "prompt" ? step.points[0]?.[0] : null;
  return at === null || at === undefined ? null : clamp(at, doc.grid.shape[0]);
}
