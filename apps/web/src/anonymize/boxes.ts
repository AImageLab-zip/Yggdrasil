/**
 * Covers as the workspace works with them (`specs/annotation/covers-v1.md`): from a payload to the
 * box the viewers black out, from what a reader drew to a payload, and the slices or frames a box
 * holds for. Pure.
 */
import type { CoverBox } from "@yggdrasil/cornerstone/covers";
import { worldToIndex } from "@yggdrasil/cornerstone/geometry";
import type { AnnotationPayload, Selector, Target, VolumeGeometry } from "@yggdrasil/specs";

/** The task ref and type of every cover. */
export const COVERS_REF = "ygg.covers@1";
export const COVERS_TASK = "ygg.covers";
export const COVERS_TYPE = "ygg.geometry.box@1";
/** The label members' boxes have; it means nothing. */
const LABEL = "cover";

type Box = { type: "Box"; min: number[]; max: number[] };

const boxIn = (selector: Selector | undefined): Box | undefined =>
  selector && "geometry" in selector && selector.geometry?.type === "Box"
    ? (selector.geometry as unknown as Box)
    : undefined;

/** The box of a cover's payload on `target`, or undefined when it is not one a viewer can place. */
export function boxOf(
  id: string,
  target: Pick<Target, "kind" | "id">,
  payload: AnnotationPayload,
): CoverBox | undefined {
  const { selector, frames } = payload;
  const box = boxIn(selector);
  if (!selector || !box) return undefined;
  const { min, max } = box;
  if (selector.space === "voxel") {
    return target.kind === "series" && min.length === 3
      ? { id, asset: null, min, max, first: 0, last: 0 }
      : undefined;
  }
  if (selector.space === "pixel" && target.kind === "asset") {
    const frame = selector.frame ?? 0;
    return {
      id,
      asset: target.id,
      min,
      max,
      first: frames?.first ?? frame,
      last: frames ? (frames.last ?? null) : frame,
    };
  }
  if (selector.space === "slide") {
    const plane = selector.plane ?? 0;
    return { id, asset: target.id, min, max, first: plane, last: plane };
  }
  return undefined;
}

/** Where a box holds: one slice or frame, some, or all. */
export type Scope = "one" | "range" | "all";

/** The slices or frames of a box, numbered from 0, of `count`. */
export interface Reach {
  readonly first: number;
  readonly last: number;
  readonly count: number;
}

export function scopeOf({ first, last, count }: Reach): Scope {
  if (first <= 0 && last >= count - 1) return "all";
  return first === last ? "one" : "range";
}

/**
 * The axis of a volume a box is flat along, the one its slices are counted on: the axis it spans one
 * voxel of, else the one it spans whole, else the thinnest in proportion.
 */
export function sliceAxis(
  box: Pick<CoverBox, "min" | "max">,
  dimensions: readonly number[],
): number {
  const spans = [0, 1, 2].map((a) => (box.max[a] ?? 0) - (box.min[a] ?? 0));
  const flat = spans.findLastIndex((span) => span < 0.5);
  if (flat >= 0) return flat;
  const whole = spans.findLastIndex((span, a) => span >= (dimensions[a] ?? 1) - 1);
  if (whole >= 0) return whole;
  const shares = spans.map((span, a) => span / (dimensions[a] ?? 1));
  return shares.indexOf(Math.min(...shares));
}

/** What a box holds for: slices of a volume, or frames of its file (`frames` of them). */
export function reachOf(
  box: CoverBox,
  volume: VolumeGeometry | undefined,
  frames: number,
): Reach | undefined {
  if (box.asset === null) {
    if (!volume) return undefined;
    const axis = sliceAxis(box, volume.dimensions);
    const count = volume.dimensions[axis] ?? 1;
    const first = Math.max(0, Math.round(box.min[axis] ?? 0));
    return { first, last: Math.min(count - 1, Math.round(box.max[axis] ?? 0)), count };
  }
  if (frames <= 1) return undefined;
  return { first: box.first, last: Math.min(box.last ?? frames - 1, frames - 1), count: frames };
}

/** `box` held for `first` to `last` instead (slices of a volume, frames of a file). */
export function withReach(
  box: CoverBox,
  { first, last, count }: Reach,
  volume: VolumeGeometry | undefined,
): CoverBox {
  const [from, to] = [
    Math.max(0, Math.min(first, last)),
    Math.min(count - 1, Math.max(first, last)),
  ];
  if (box.asset !== null) return { ...box, first: from, last: to >= count - 1 ? null : to };
  if (!volume) return box;
  const axis = sliceAxis(box, volume.dimensions);
  const at = (values: readonly number[], value: number) =>
    values.map((v, a) => (a === axis ? value : v));
  return { ...box, min: at(box.min, from), max: at(box.max, to) };
}

/** The payload of `box`, on a slide or not. */
export function payloadOf(box: CoverBox, slide = false): AnnotationPayload {
  const geometry = { type: "Box", min: [...box.min], max: [...box.max] };
  const body = { label: LABEL };
  if (box.asset === null) {
    return {
      body,
      selector: { space: "voxel", frameOfReference: "series", geometry },
    } as unknown as AnnotationPayload;
  }
  if (slide) {
    return {
      body,
      selector: { space: "slide", plane: box.first, geometry },
    } as unknown as AnnotationPayload;
  }
  const one = box.last === box.first;
  return {
    body,
    selector: { space: "pixel", ...(box.first > 0 && { frame: box.first }), geometry },
    ...(!one && { frames: { first: box.first, ...(box.last !== null && { last: box.last }) } }),
  } as unknown as AnnotationPayload;
}

/** Less than this many voxels thick, a box drawn on a slice is that slice's. */
const FLAT = 0.75;

/**
 * The box a reader drew or moved, from the viewer's selector: on a volume in voxels, whatever plane
 * it was drawn on (all of what was drawn is covered, and a little more where the plane is tilted).
 * `before` is the box moved, whose frames it keeps.
 */
export function drawnBox(
  id: string,
  target: Pick<Target, "kind" | "id">,
  selector: Selector,
  volume: VolumeGeometry | undefined,
  before?: CoverBox,
): CoverBox | undefined {
  const box = boxIn(selector);
  if (!box) return undefined;
  if (selector.space === "patient-LPS") {
    if (!volume) return undefined;
    const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((n) =>
      worldToIndex(volume, [
        ((n & 1 ? box.max : box.min)[0] ?? 0) as number,
        ((n & 2 ? box.max : box.min)[1] ?? 0) as number,
        ((n & 4 ? box.max : box.min)[2] ?? 0) as number,
      ]),
    );
    const min = [0, 1, 2].map((a) => Math.min(...corners.map((c) => c[a] ?? 0)));
    const max = [0, 1, 2].map((a) => Math.max(...corners.map((c) => c[a] ?? 0)));
    for (const a of [0, 1, 2]) {
      const [low, high] = [min[a] ?? 0, max[a] ?? 0];
      if (high - low >= FLAT) continue;
      min[a] = Math.round((low + high) / 2);
      max[a] = min[a] ?? 0;
    }
    return { id, asset: null, min, max, first: 0, last: 0 };
  }
  if (selector.space === "voxel") {
    return { id, asset: null, min: box.min, max: box.max, first: 0, last: 0 };
  }
  if (target.kind !== "asset") return undefined;
  const at = selector.space === "pixel" ? (selector.frame ?? 0) : slidePlane(selector);
  return {
    id,
    asset: target.id,
    min: box.min,
    max: box.max,
    first: before?.first ?? at,
    last: before ? before.last : at,
  };
}

const slidePlane = (selector: Selector) => (selector.space === "slide" ? (selector.plane ?? 0) : 0);

/** The selector viewers draw `box` with on the frame on screen; undefined where it is not on it. */
export function shapeSelector(box: CoverBox, slide: boolean, frame: number): Selector | undefined {
  const geometry = { type: "Box", min: [...box.min], max: [...box.max] };
  if (box.asset === null) {
    return { space: "voxel", frameOfReference: "series", geometry } as unknown as Selector;
  }
  if (slide) return { space: "slide", plane: box.first, geometry } as unknown as Selector;
  if (frame < box.first || (box.last !== null && frame > box.last)) return undefined;
  return { space: "pixel", frame, geometry } as unknown as Selector;
}
