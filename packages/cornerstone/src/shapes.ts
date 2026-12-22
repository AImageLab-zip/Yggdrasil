/**
 * Shapes between selectors and the screen (spec §6, `specs/annotation/selectors-v1`): which
 * shapes a view shows, where their outlines and handles lie in world space, and the selectors that
 * drawing and editing produce. Pure, so the round trips are unit-tested; `ShapeOverlay.tsx` does
 * the screen side through the viewport.
 *
 * Three spaces: `pixel` (a stored image's column and row, `[0, 0]` the centre of the top-left
 * pixel) through the image's {@link PixelFrame}, `patient-LPS` (millimetres), which is the
 * viewports' world space, and `voxel` (a series' indices, through its canonical geometry).
 */
import type { GeometryType, ShapeKind, ViewerAsset } from "@yggdrasil/plugin-api";
import type {
  Geometry3D,
  PatientLpsSelector,
  PixelSelector,
  Polygon2D,
  Polygon3D,
  Selector,
  VolumeGeometry,
} from "@yggdrasil/specs";
import { area2, ringsCross, segmentsMeet, withoutSmallLoops } from "./crossings.ts";
import {
  add,
  cross,
  dot,
  indexToWorld,
  norm,
  scaled,
  sub,
  type Vec3,
  worldToIndex,
} from "./geometry.ts";
import { isKindGeometry, kindShape, lpsCoords, pixelCoords, voxelCoords } from "./shapeKinds.ts";

export type Vec2 = readonly [number, number];

/** A stored image's pixel coordinates and the world, both ways (the image on screen). */
export interface PixelFrame {
  toWorld(pixel: Vec2): Vec3;
  fromWorld(world: Vec3): Vec2;
}

/** What a view shows: its plane, the screen axes on it, and half the slice spacing along it. */
export interface ViewPlane {
  /** A point on the plane (the focal point). */
  readonly origin: Vec3;
  readonly normal: Vec3;
  /** World directions of the screen's right and up. */
  readonly right: Vec3;
  readonly up: Vec3;
  /** Shapes this far from the plane (mm) are on the slice shown. */
  readonly half: number;
}

/** Selector-space coordinates: 2 for pixel selectors, 3 for patient-LPS ones. */
export type SpacePoint = readonly number[];

/** Directions closer than this to an axis count as along it. */
const ALIGNED = 1 - 1e-3;

/** A shape as one view shows it. */
export interface ViewShape {
  readonly geometry: GeometryType;
  /** Outline rings in world space, without the closing position (one point for a point). */
  readonly rings: readonly (readonly Vec3[])[];
  /** Points the reader can drag, in world space: a point, a box's corners, a polygon's vertices. */
  readonly handles: readonly Vec3[];
  /**
   * The selector after handle `index` moved to world position `world` (on the view's plane), or
   * undefined when the move would make a polygon that did not cross itself do so.
   */
  moveHandle(index: number, world: Vec3): Selector | undefined;
  /** The selector after the whole shape moved by the world offset from `from` to `to`. */
  translate(from: Vec3, to: Vec3): Selector;
  /** The centre handle, in world space: moving it moves the whole shape (a point is its own). */
  readonly centre: Vec3;
  /**
   * The selector without polygon vertex `index` (counted over every ring), or undefined when that
   * is not valid: not a polygon, the ring would keep fewer than three vertices, or rings that did
   * not cross would.
   */
  removeVertex(index: number): Selector | undefined;
  /**
   * The polygon with one more hole through `ring` (world positions on the view's plane), or
   * undefined when the hole is not valid: not a polygon, fewer than three vertices, no area, a ring
   * crossing itself, or not inside the outer ring and apart from the other holes.
   */
  withHole(ring: readonly Vec3[]): Selector | undefined;
  /**
   * Polygons only: the polygon with ring `index` (0 the outer ring, then its holes) replaced by
   * `ring` (world positions on the view's plane, not closed; the small loops of a hand trace taken
   * off), or undefined when that is not valid: fewer than three vertices, or rings that did not
   * cross made to cross.
   */
  withRing?(index: number, ring: readonly Vec3[]): Selector | undefined;
  /** Shown but not edited in this view: an oblique cross-section of a box (no handles). */
  readonly fixed?: boolean;
  /** The rings are open lines (lines, polylines, angles), drawn without closing them. */
  readonly open?: boolean;
}

/** A handle of a shape: a vertex or corner (its index), or the centre (the whole shape). */
export type HandleRef = number | "centre";

/** The selector after handle `handle` of `shape` was moved to world position `to` (a click). */
export function moveTo(shape: ViewShape, handle: HandleRef, to: Vec3): Selector | undefined {
  if (handle === "centre" || shape.geometry === "Point") return shape.translate(shape.centre, to);
  return shape.moveHandle(handle, to);
}

/** The selector after handle `handle` of `shape` moved by the world offset `by` (a key press). */
export function nudge(shape: ViewShape, handle: HandleRef, by: Vec3): Selector | undefined {
  const from = handle === "centre" ? shape.centre : (shape.handles[handle] ?? shape.centre);
  return moveTo(shape, handle, [from[0] + by[0], from[1] + by[1], from[2] + by[2]]);
}

/**
 * Where a 3D shape lies in world space (views move there to show it): the mean of its
 * positions (a box's centre). Patient-LPS selectors are world space already; voxel selectors go
 * through the series' canonical geometry `volume`. Undefined for pixel selectors (their image is
 * the host's to show) and without a geometry.
 */
export function selectorCentre(
  selector: Selector,
  volume: VolumeGeometry | null,
): Vec3 | undefined {
  if (selector.space !== "patient-LPS" && selector.space !== "voxel") return undefined;
  const geometry = selector.geometry as
    | { type?: string; min?: number[]; max?: number[] }
    | undefined;
  if (!geometry) return undefined;
  const points: Vec3[] = [];
  const walk = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    if (value.length === 3 && value.every((n) => typeof n === "number")) {
      points.push(vec3(value as number[]));
      return;
    }
    for (const item of value) walk(item);
  };
  if (geometry.type === "Box" && geometry.min && geometry.max) walk([geometry.min, geometry.max]);
  else walk((geometry as { coordinates?: unknown }).coordinates);
  if (points.length === 0) return undefined;
  const centre = mean(points);
  if (selector.space === "patient-LPS") return centre;
  return volume ? indexToWorld(volume, centre) : undefined;
}

/** The axis (0, 1, 2) a unit direction lies along, if any. */
export function axisOf(direction: Vec3): 0 | 1 | 2 | undefined {
  const index = direction.findIndex((c) => Math.abs(c) >= ALIGNED);
  return index < 0 ? undefined : (index as 0 | 1 | 2);
}

/**
 * The unit normal of the plane a ring lies in, from its two most apart directions: one crossing
 * itself has it too, though its signed area may be zero. Undefined for points on one line.
 */
function ringNormal(ring: readonly Vec3[]): Vec3 | undefined {
  const [first, ...rest] = ring;
  if (!first) return undefined;
  const longest = (vectors: readonly Vec3[]) =>
    vectors.reduce<Vec3>((best, v) => (norm(v) > norm(best) ? v : best), [0, 0, 0]);
  const offsets = rest.map((p) => sub(p, first));
  const side = longest(offsets);
  const normal = longest(offsets.map((p) => cross(side, p)));
  const length = norm(normal);
  return length > 1e-9 * norm(side) ** 2 ? scaled(normal, 1 / length) : undefined;
}

/** Whether `p` lies inside a 2D ring (even-odd rule). */
function inside(p: Vec2, ring: readonly Vec2[]): boolean {
  let within = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i] as Vec2;
    const [xj, yj] = ring[j] as Vec2;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) {
      within = !within;
    }
  }
  return within;
}

const edges = (ring: readonly Vec2[]): [Vec2, Vec2][] =>
  ring.map((p, i) => [p, ring[(i + 1) % ring.length] as Vec2]);

/** Rings longer than this are not checked for crossing themselves when placing a label. */
const LABEL_CROSSING_LIMIT = 400;

/**
 * Where a closed shape's label goes, in the same 2D space as `ring` (its outer ring, open or
 * closed): the polygon's centroid (area-weighted), or the centre of its bounding box when the
 * ring is degenerate (fewer than three distinct points, no area) or crosses itself (checked up to
 * `LABEL_CROSSING_LIMIT` vertices), where a centroid means nothing.
 */
export function labelPoint(ring: readonly Vec2[]): Vec2 {
  const first = ring[0];
  const last = ring[ring.length - 1];
  const points =
    ring.length > 1 && first && last && first[0] === last[0] && first[1] === last[1]
      ? ring.slice(0, -1)
      : ring;
  if (points.length === 0) return [0, 0];
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const box: Vec2 = [
    (Math.min(...xs) + Math.max(...xs)) / 2,
    (Math.min(...ys) + Math.max(...ys)) / 2,
  ];
  if (points.length < 3) return box;
  const doubled = area2(points);
  const extent = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
  if (!Number.isFinite(doubled) || Math.abs(doubled) <= 1e-9 * Math.max(extent, 1)) return box;
  if (points.length <= LABEL_CROSSING_LIMIT && ringsCross([points])) return box;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i] as Vec2;
    const b = points[(i + 1) % points.length] as Vec2;
    const cross = a[0] * b[1] - b[0] * a[1];
    cx += (a[0] + b[0]) * cross;
    cy += (a[1] + b[1]) * cross;
  }
  return [cx / (3 * doubled), cy / (3 * doubled)];
}

/** Points of a polygon's rings on the plane they lie in. */
type Flat<T> = (point: T) => Vec2;

/**
 * Polygon rings (open) after an edit, or undefined when it made rings that did not cross cross (a
 * vertex dragged over an edge): the shape then stays as it was. One that crossed already takes
 * any edit.
 */
function keepSimple<T>(
  before: readonly (readonly T[])[],
  after: readonly (readonly T[])[] | undefined,
  flat: Flat<T>,
): readonly (readonly T[])[] | undefined {
  const crosses = (rings: readonly (readonly T[])[]) =>
    ringsCross(rings.map((ring) => ring.map(flat)));
  return after && crosses(after) && !crosses(before) ? undefined : after;
}

/**
 * `rings` with ring `index` replaced by `ring`, without the small loops it makes by crossing
 * itself; undefined when there is no such ring, or the new one is not valid (`keepSimple`).
 */
function withRing<T extends readonly number[]>(
  rings: readonly (readonly T[])[],
  index: number,
  ring: readonly T[],
  flat: Flat<T>,
): readonly (readonly T[])[] | undefined {
  if (index < 0 || index >= rings.length || ring.length < 3) return undefined;
  const drawn = withoutSmallLoops(ring, flat) ?? ring;
  return keepSimple(
    rings,
    rings.map((r, i) => (i === index ? drawn : r)),
    flat,
  );
}

/**
 * Whether `hole` (2D, open) may be cut into the polygon of open rings `rings` (the outer ring
 * first): at least three vertices and some area, not crossing itself, strictly inside the outer
 * ring, and apart from the other holes (no edges meeting, neither inside the other).
 */
export function holeFits(rings: readonly (readonly Vec2[])[], hole: readonly Vec2[]): boolean {
  const [outer, ...holes] = rings;
  if (!outer || outer.length < 3 || hole.length < 3) return false;
  if (Math.abs(area2(hole)) < 1e-9 || ringsCross([hole])) return false;
  if (!hole.every((p) => inside(p, outer))) return false;
  for (const ring of rings) {
    for (const [a, b] of edges(ring)) {
      if (edges(hole).some(([c, d]) => segmentsMeet(a, b, c, d))) return false;
    }
  }
  return !holes.some(
    (other) => other.some((p) => inside(p, hole)) || hole.some((p) => inside(p, other)),
  );
}

/** `hole` wound against `outer` (GeoJSON: holes turn the other way). */
function wound<T>(hole: readonly T[], flat: readonly Vec2[], outer: readonly Vec2[]): T[] {
  return Math.sign(area2(flat)) === Math.sign(area2(outer)) ? [...hole].reverse() : [...hole];
}

/** Open rings without vertex `index` (counted over every ring); undefined below three. */
function withoutVertex<T>(
  rings: readonly (readonly T[])[],
  index: number,
): readonly (readonly T[])[] | undefined {
  let start = 0;
  for (const [n, ring] of rings.entries()) {
    const local = index - start;
    if (local >= 0 && local < ring.length) {
      if (ring.length - 1 < 3) return undefined;
      return rings.map((r, i) => (i === n ? r.filter((_, k) => k !== local) : r));
    }
    start += ring.length;
  }
  return undefined;
}

/** The mean of some points (a polygon's centre handle). */
function mean(points: readonly Vec3[]): Vec3 {
  const sum = points.reduce<Vec3>((a, p) => [a[0] + p[0], a[1] + p[1], a[2] + p[2]], [0, 0, 0]);
  return points.length > 0 ? scaled(sum, 1 / points.length) : [0, 0, 0];
}

/** A ring without its closing position. */
const open = <T>(ring: readonly T[]): T[] => ring.slice(0, -1);
/** A ring closed again. */
const closed = <T>(ring: readonly T[]): T[] => (ring.length > 0 ? [...ring, ring[0] as T] : []);
/** Where a world position lies along a view's screen axes. */
const onScreen =
  (plane: ViewPlane) =>
  (p: Vec3): Vec2 => [dot(p, plane.right), dot(p, plane.up)];
const distance = (point: Vec3, plane: ViewPlane) =>
  Math.abs(dot(sub(point, plane.origin), plane.normal));

function pixelSelector(frame: number, geometry: PixelSelector["geometry"]): PixelSelector {
  return { space: "pixel", ...(frame > 0 && { frame }), geometry };
}

function lpsSelector(frameOfReference: string, geometry: PatientLpsSelector["geometry"]): Selector {
  return { space: "patient-LPS", frameOfReference, geometry };
}

/**
 * How a view shows `selector`, or undefined when it does not: a pixel selector needs the frame of
 * the image it lies on (the caller checks it is the image on screen); a patient-LPS or voxel shape
 * (the latter through the series' canonical geometry `volume`) shows on the slice it lies in: a
 * point within `half` of the plane, a box on every slice it spans (a cross-section, `fixed`, where
 * the plane is oblique to it), a polygon when it lies in the plane.
 */
export function viewShape(
  selector: Selector,
  plane: ViewPlane,
  pixels: PixelFrame | null,
  volume: VolumeGeometry | null = null,
  kind?: ShapeKind,
): ViewShape | undefined {
  const geometry = selector.geometry;
  // Slide selectors reach views as pixel selectors (`slideLayer` in SlideViewer.tsx); mesh
  // selectors only the mesh viewer, which draws them itself.
  if (selector.space === "slide" || selector.space === "mesh") return undefined;
  if (geometry && isKindGeometry(geometry)) {
    if (selector.space === "pixel") {
      return pixels
        ? kindShape(geometry, kind, plane, pixelCoords(selector.frame ?? 0, pixels))
        : undefined;
    }
    if (selector.space === "voxel") {
      return volume ? kindShape(geometry, kind, plane, voxelCoords(volume)) : undefined;
    }
    return kindShape(geometry, kind, plane, lpsCoords(selector.frameOfReference));
  }
  if (selector.space === "pixel") {
    return pixels && selector.geometry
      ? pixelShape(selector.geometry as PlainGeometry2D, selector.frame ?? 0, pixels)
      : undefined;
  }
  if (!selector.geometry) return undefined;
  if (selector.space === "voxel") {
    return volume
      ? spaceShape(selector.geometry as PlainGeometry3D, plane, voxelSpace(volume))
      : undefined;
  }
  return spaceShape(
    selector.geometry as PlainGeometry3D,
    plane,
    lpsSpace(selector.frameOfReference),
  );
}

/** The first geometries (points, boxes, polygons), which this module draws itself. */
type PlainGeometry2D = Extract<
  NonNullable<PixelSelector["geometry"]>,
  { type: "Point" | "Box" | "Polygon" }
>;
type PlainGeometry3D = Extract<Geometry3D, { type: "Point" | "Box" | "Polygon" }>;

function pixelShape(geometry: PlainGeometry2D, frame: number, pixels: PixelFrame): ViewShape {
  const world = (p: Vec2) => pixels.toWorld(p);
  const local = (w: Vec3): Vec2 => pixels.fromWorld(w);
  const shift = (from: Vec3, to: Vec3) => {
    const [a, b] = [local(from), local(to)];
    return (p: Vec2): Vec2 => [p[0] + b[0] - a[0], p[1] + b[1] - a[1]];
  };
  if (geometry.type === "Point") {
    const point = geometry.coordinates;
    return {
      geometry: "Point",
      rings: [[world(point)]],
      handles: [world(point)],
      moveHandle: (_, to) => pixelSelector(frame, { type: "Point", coordinates: [...local(to)] }),
      translate: (from, to) =>
        pixelSelector(frame, { type: "Point", coordinates: [...shift(from, to)(point)] }),
      centre: world(point),
      removeVertex: () => undefined,
      withHole: () => undefined,
    };
  }
  if (geometry.type === "Box") {
    const corners = boxCorners2d(geometry.min, geometry.max);
    return {
      geometry: "Box",
      rings: [corners.map(world)],
      handles: corners.map(world),
      moveHandle: (index, to) => {
        const opposite = corners[(index + 2) % 4] as Vec2;
        return pixelSelector(frame, { type: "Box", ...bounds2d(local(to), opposite) });
      },
      translate: (from, to) => {
        const move = shift(from, to);
        return pixelSelector(frame, {
          type: "Box",
          min: [...move(geometry.min)],
          max: [...move(geometry.max)],
        });
      },
      centre: world([
        (geometry.min[0] + geometry.max[0]) / 2,
        (geometry.min[1] + geometry.max[1]) / 2,
      ]),
      removeVertex: () => undefined,
      withHole: () => undefined,
    };
  }
  const rings = geometry.coordinates.map((ring) =>
    open(ring).map((p): Vec2 => [p[0] ?? 0, p[1] ?? 0]),
  );
  const outer = rings[0] ?? [];
  const flat = (p: Vec2) => p;
  /** A selector of open rings, if any. */
  const polygon = (after: readonly (readonly Vec2[])[]) => pixelSelector(frame, polygon2d(after));
  const edited = (after: readonly (readonly Vec2[])[] | undefined) => after && polygon(after);
  return {
    geometry: "Polygon",
    rings: rings.map((ring) => ring.map(world)),
    handles: rings.flat().map(world),
    moveHandle: (index, to) => edited(keepSimple(rings, moveVertex(rings, index, local(to)), flat)),
    translate: (from, to) => {
      const move = shift(from, to);
      return polygon(rings.map((ring) => ring.map(move)));
    },
    centre: world([
      outer.reduce((a, p) => a + p[0], 0) / Math.max(outer.length, 1),
      outer.reduce((a, p) => a + p[1], 0) / Math.max(outer.length, 1),
    ]),
    removeVertex: (index) => edited(keepSimple(rings, withoutVertex(rings, index), flat)),
    withRing: (index, ring) => edited(withRing(rings, index, ring.map(local), flat)),
    withHole: (ring) => {
      const hole = ring.map(local);
      return holeFits(rings, hole) ? polygon([...rings, wound(hole, hole, outer)]) : undefined;
    },
  };
}

/** A polygon geometry from open rings, closed (the schema's tuple types need the cast). */
const polygon2d = (rings: readonly (readonly Vec2[])[]) =>
  ({
    type: "Polygon",
    coordinates: rings.map((ring) => closed(ring.map((p) => [...p]))),
  }) as unknown as Polygon2D;
const polygon3d = (rings: readonly (readonly Vec3[])[]) =>
  ({
    type: "Polygon",
    coordinates: rings.map((ring) => closed(ring.map((p) => [...p]))),
  }) as unknown as Polygon3D;

/** Open rings with vertex `index` (counted over every ring) moved to `point`. */
function moveVertex<T>(rings: readonly (readonly T[])[], index: number, point: T): T[][] {
  let start = 0;
  return rings.map((ring) => {
    const moved = ring.map((p, i) => (start + i === index ? point : p));
    start += ring.length;
    return moved;
  });
}

function boxCorners2d(min: readonly number[], max: readonly number[]): Vec2[] {
  const [x0 = 0, y0 = 0] = min;
  const [x1 = 0, y1 = 0] = max;
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ];
}

function bounds2d(a: Vec2, b: Vec2): { min: [number, number]; max: [number, number] } {
  return {
    min: [Math.min(a[0], b[0]), Math.min(a[1], b[1])],
    max: [Math.max(a[0], b[0]), Math.max(a[1], b[1])],
  };
}

/**
 * A 3D selector space and the world: patient-LPS (the identity) or a series' voxel indices
 * (`specs/geometry/volume-v1.md`). Both are affine, so offsets map through `fromWorld` too.
 */
interface Space3 {
  toWorld(point: Vec3): Vec3;
  fromWorld(world: Vec3): Vec3;
  /** The world offset of one unit along each axis of the space. */
  readonly axes: readonly [Vec3, Vec3, Vec3];
  make(geometry: PlainGeometry3D): Selector;
}

const IDENTITY: readonly [Vec3, Vec3, Vec3] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

function lpsSpace(frameOfReference: string): Space3 {
  return {
    toWorld: (p) => p,
    fromWorld: (w) => w,
    axes: IDENTITY,
    make: (geometry) => lpsSelector(frameOfReference, geometry),
  };
}

/** The voxel space of a series' canonical geometry. */
function voxelSpace(volume: VolumeGeometry): Space3 {
  const direction = volume.direction as unknown as readonly [Vec3, Vec3, Vec3];
  const axes = direction.map((d, i) => scaled(d, volume.spacing[i] ?? 1)) as [Vec3, Vec3, Vec3];
  return {
    toWorld: (p) => indexToWorld(volume, p),
    fromWorld: (w) => worldToIndex(volume, w),
    axes,
    make: (geometry) => ({ space: "voxel", frameOfReference: "series", geometry }),
  };
}

const vec3 = (p: readonly number[]): Vec3 => [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];
const position = (p: Vec3): [number, number, number] => [p[0], p[1], p[2]];

/**
 * How a view shows a 3D shape (patient-LPS or voxel): a point within `half` of the plane; a box
 * on every slice it spans, as a rectangle where the plane is perpendicular to one of its axes and
 * otherwise as its cross-section (shown, not edited: `fixed`); a polygon in its own plane.
 */
function spaceShape(
  geometry: PlainGeometry3D,
  plane: ViewPlane,
  space: Space3,
): ViewShape | undefined {
  const { make, toWorld, fromWorld } = space;
  /** The offset from `from` to `to` (world) in the space's coordinates. */
  const offset = (from: Vec3, to: Vec3) => sub(fromWorld(to), fromWorld(from));
  const moved = (p: readonly number[], d: Vec3): Vec3 => [
    (p[0] ?? 0) + d[0],
    (p[1] ?? 0) + d[1],
    (p[2] ?? 0) + d[2],
  ];
  if (geometry.type === "Point") {
    const point = vec3(geometry.coordinates);
    const world = toWorld(point);
    if (distance(world, plane) > plane.half) return undefined;
    return {
      geometry: "Point",
      rings: [[world]],
      handles: [world],
      moveHandle: (_, to) => make({ type: "Point", coordinates: position(fromWorld(to)) }),
      translate: (from, to) =>
        make({ type: "Point", coordinates: position(moved(point, offset(from, to))) }),
      centre: world,
      removeVertex: () => undefined,
      withHole: () => undefined,
    };
  }
  if (geometry.type === "Box")
    return boxShape(vec3(geometry.min), vec3(geometry.max), plane, space);
  const rings = geometry.coordinates.map((ring) => open(ring.map((p) => toWorld(vec3(p)))));
  const outer = rings[0] ?? [];
  // Points on one line have no plane of their own: they show in any view they lie in.
  const normal = ringNormal(outer) ?? plane.normal;
  if (Math.abs(dot(normal, plane.normal)) < ALIGNED) return undefined;
  if (rings.some((ring) => ring.some((p) => distance(p, plane) > plane.half))) return undefined;
  /** A polygon from open world rings. */
  const polygon = (after: readonly (readonly Vec3[])[]) =>
    make(polygon3d(after.map((ring) => ring.map(fromWorld))));
  const edited = (after: readonly (readonly Vec3[])[] | undefined) => after && polygon(after);
  /** A world position on the polygon's own plane, and its place on the view's screen axes. */
  const onPlane = (p: Vec3) => sub(p, scaled(normal, dot(sub(p, outer[0] as Vec3), normal)));
  const flat = onScreen(plane);
  return {
    geometry: "Polygon",
    rings,
    handles: rings.flat(),
    moveHandle: (index, to) => edited(keepSimple(rings, moveVertex(rings, index, to), flat)),
    translate: (from, to) => {
      const d = sub(to, from);
      return polygon(rings.map((ring) => ring.map((p) => moved(p, d))));
    },
    centre: mean(outer),
    removeVertex: (index) => edited(keepSimple(rings, withoutVertex(rings, index), flat)),
    withRing: (index, ring) => edited(withRing(rings, index, ring.map(onPlane), flat)),
    withHole: (ring) => {
      const cut = ring.map(onPlane);
      const hole = cut.map(flat);
      return holeFits(
        rings.map((r) => r.map(flat)),
        hole,
      )
        ? polygon([...rings, wound(cut, hole, outer.map(flat))])
        : undefined;
    },
  };
}

function boxShape(min: Vec3, max: Vec3, plane: ViewPlane, space: Space3): ViewShape | undefined {
  const { make, toWorld, fromWorld } = space;
  const box = (lo: Vec3, hi: Vec3) => {
    const a = position(lo);
    const b = position(hi);
    for (const axis of [0, 1, 2] as const) {
      [a[axis], b[axis]] = [Math.min(a[axis], b[axis]), Math.max(a[axis], b[axis])];
    }
    return make({ type: "Box", min: a, max: b });
  };
  const translate = (from: Vec3, to: Vec3) => {
    const d = sub(fromWorld(to), fromWorld(from));
    return box(add(min, d), add(max, d));
  };
  // The box's axis along the plane's normal, if any: the slice then cuts a rectangle.
  const k = ([0, 1, 2] as const).find((axis) => {
    const along = space.axes[axis];
    return Math.abs(dot(along, plane.normal)) / norm(along) >= ALIGNED;
  });
  if (k === undefined) return boxSection(min, max, plane, space, translate);
  const at = fromWorld(plane.origin)[k];
  const half = plane.half / norm(space.axes[k]);
  if (at < min[k] - half || at > max[k] + half) return undefined;
  const [a, b] = ([0, 1, 2] as const).filter((axis) => axis !== k) as [0 | 1 | 2, 0 | 1 | 2];
  const level = Math.min(Math.max(at, min[k]), max[k]);
  const corner = (u: number, v: number): Vec3 => {
    const p: [number, number, number] = [0, 0, 0];
    p[a] = u;
    p[b] = v;
    p[k] = level;
    return p;
  };
  const corners = [
    corner(min[a], min[b]),
    corner(max[a], min[b]),
    corner(max[a], max[b]),
    corner(min[a], max[b]),
  ];
  const world = corners.map(toWorld);
  return {
    geometry: "Box",
    rings: [world],
    handles: world,
    moveHandle: (index, to) => {
      const opposite = corners[(index + 2) % 4] as Vec3;
      const target = fromWorld(to);
      const lo = position(min);
      const hi = position(max);
      for (const axis of [a, b]) {
        lo[axis] = Math.min(target[axis], opposite[axis]);
        hi[axis] = Math.max(target[axis], opposite[axis]);
      }
      return box(lo, hi);
    },
    translate,
    centre: scaled(add(world[0] as Vec3, world[2] as Vec3), 0.5),
    removeVertex: () => undefined,
    withHole: () => undefined,
  };
}

/**
 * A box cut by a plane none of its axes is perpendicular to: the convex polygon where the plane
 * (moved into the box when it lies within `half` of it) crosses the box's edges, shown but not
 * edited in this view.
 */
function boxSection(
  min: Vec3,
  max: Vec3,
  plane: ViewPlane,
  space: Space3,
  translate: (from: Vec3, to: Vec3) => Selector,
): ViewShape | undefined {
  const corners: Vec3[] = [];
  for (let bits = 0; bits < 8; bits++) {
    corners.push(
      space.toWorld([
        bits & 1 ? max[0] : min[0],
        bits & 2 ? max[1] : min[1],
        bits & 4 ? max[2] : min[2],
      ]),
    );
  }
  const along = corners.map((p) => dot(sub(p, plane.origin), plane.normal));
  const lo = Math.min(...along);
  const hi = Math.max(...along);
  if (lo > plane.half || hi < -plane.half) return undefined;
  const level = Math.min(Math.max(0, lo), hi);
  const found: Vec3[] = [];
  const keep = (p: Vec3) => {
    if (!found.some((q) => norm(sub(p, q)) < 1e-9)) found.push(p);
  };
  for (let from = 0; from < 8; from++) {
    for (const bit of [1, 2, 4]) {
      const to = from | bit;
      if (to === from) continue;
      const [p, q] = [corners[from] as Vec3, corners[to] as Vec3];
      const [dp, dq] = [(along[from] ?? 0) - level, (along[to] ?? 0) - level];
      if (dp === 0) keep(p);
      if (dq === 0) keep(q);
      if (dp * dq < 0) keep(add(p, scaled(sub(q, p), dp / (dp - dq))));
    }
  }
  if (found.length === 0) return undefined;
  const centre = mean(found);
  const angle = (p: Vec3) => {
    const d = sub(p, centre);
    return Math.atan2(dot(d, plane.up), dot(d, plane.right));
  };
  const ring = [...found].sort((p, q) => angle(p) - angle(q));
  return {
    geometry: "Box",
    rings: [ring],
    handles: [],
    moveHandle: () => translate(centre, centre),
    translate,
    centre,
    removeVertex: () => undefined,
    withHole: () => undefined,
    fixed: true,
  };
}

/** Where new shapes go in a view: the space of their selectors. */
export type DrawSpace =
  | { readonly space: "pixel"; readonly frame: number; readonly pixels: PixelFrame }
  | { readonly space: "patient-LPS"; readonly frameOfReference: string };

/** Whether a view can draw boxes in `space`: its screen axes run along the space's axes. */
export function boxesAligned(draw: DrawSpace, plane: ViewPlane): boolean {
  if (draw.space === "patient-LPS") {
    return axisOf(plane.right) !== undefined && axisOf(plane.up) !== undefined;
  }
  const origin = draw.pixels.toWorld([0, 0]);
  const column = sub(draw.pixels.toWorld([1, 0]), origin);
  const length = norm(column);
  if (length === 0) return false;
  const along = Math.max(Math.abs(dot(column, plane.right)), Math.abs(dot(column, plane.up)));
  return along / length >= ALIGNED;
}

/** A point drawn at `world`. */
export function drawPoint(draw: DrawSpace, world: Vec3): Selector {
  if (draw.space === "pixel") {
    return pixelSelector(draw.frame, {
      type: "Point",
      coordinates: [...draw.pixels.fromWorld(world)],
    });
  }
  return lpsSelector(draw.frameOfReference, { type: "Point", coordinates: [...world] });
}

/**
 * A box dragged from `from` to `to` (both on the plane). In patient-LPS space, the plane's axis
 * gets one value, so the box is flat on its slice.
 */
export function drawBox(draw: DrawSpace, plane: ViewPlane, from: Vec3, to: Vec3): Selector {
  if (draw.space === "pixel") {
    return pixelSelector(draw.frame, {
      type: "Box",
      ...bounds2d(draw.pixels.fromWorld(from), draw.pixels.fromWorld(to)),
    });
  }
  const min: [number, number, number] = [0, 0, 0];
  const max: [number, number, number] = [0, 0, 0];
  for (const axis of [0, 1, 2] as const) {
    min[axis] = Math.min(from[axis], to[axis]);
    max[axis] = Math.max(from[axis], to[axis]);
  }
  const k = axisOf(plane.normal);
  if (k !== undefined) {
    const level = (from[k] + to[k]) / 2;
    min[k] = level;
    max[k] = level;
  }
  return lpsSelector(draw.frameOfReference, { type: "Box", min, max });
}

/**
 * The ring a reader closes through `vertices` (on the view's plane): without the small loops of a
 * hand trace, or undefined when it crosses itself for real, so that no outline is saved crossing
 * itself.
 */
export function closedOutline(
  plane: ViewPlane,
  vertices: readonly Vec3[],
): readonly Vec3[] | undefined {
  return withoutSmallLoops(vertices, onScreen(plane));
}

/** A polygon through `vertices` (at least three), closed. */
export function drawPolygon(draw: DrawSpace, vertices: readonly Vec3[]): Selector {
  return draw.space === "pixel"
    ? pixelSelector(draw.frame, polygon2d([vertices.map((v) => draw.pixels.fromWorld(v))]))
    : lpsSelector(draw.frameOfReference, polygon3d([vertices]));
}

/** The pixel frame of an image laid out as Cornerstone's image data (index → world). */
export function pixelFrame(
  origin: readonly number[],
  direction: ArrayLike<number>,
  spacing: readonly number[],
): PixelFrame {
  const o: Vec3 = [origin[0] ?? 0, origin[1] ?? 0, origin[2] ?? 0];
  const column: Vec3 = [direction[0] ?? 1, direction[1] ?? 0, direction[2] ?? 0];
  const row: Vec3 = [direction[3] ?? 0, direction[4] ?? 1, direction[5] ?? 0];
  const [sx = 1, sy = 1] = spacing;
  return {
    toWorld: ([x, y]) => [
      o[0] + x * sx * column[0] + y * sy * row[0],
      o[1] + x * sx * column[1] + y * sy * row[1],
      o[2] + x * sx * column[2] + y * sy * row[2],
    ],
    fromWorld: (world) => {
      const d = sub(world, o);
      return [dot(d, column) / sx, dot(d, row) / sy];
    },
  };
}

/**
 * Half the spacing between a DICOM stack's slices along their normal: patient-LPS shapes within
 * it of an image lie on that image. Unbounded for one image or images without positions.
 */
export function stackHalfSpacing(assets: readonly ViewerAsset[]): number {
  const placed = assets.flatMap(({ meta }) => {
    const { imagePositionPatient: p, imageOrientationPatient: o } = meta.dicom ?? {};
    return p && o && p.length === 3 && o.length === 6 ? [{ p: p as Vec3, o }] : [];
  });
  const first = placed[0];
  if (!first || placed.length < 2) return Number.POSITIVE_INFINITY;
  const [a, b, c, d, e, f] = first.o as [number, number, number, number, number, number];
  const normal: Vec3 = [b * f - c * e, c * d - a * f, a * e - b * d];
  const along = placed.map(({ p }) => dot(p, normal)).sort((x, y) => x - y);
  const gaps = along
    .slice(1)
    .map((value, i) => value - (along[i] ?? value))
    .filter((g) => g > 1e-6);
  return gaps.length > 0 ? Math.min(...gaps) / 2 : Number.POSITIVE_INFINITY;
}
