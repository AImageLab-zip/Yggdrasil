/**
 * The area to annotate (manifest `within`, spec §6): the shapes that say which part of a 2D image
 * or slide is to be annotated. The host gives them with the shapes layer; viewers draw the part
 * outside them slightly dimmed and never touch the pixels inside, and can move to frame them.
 * Pure code: whether something lies outside is decided here, in the image's own pixels.
 */
import type { Selector } from "@yggdrasil/specs";
import type { LabelmapDiff } from "./labelmaps.ts";
import type { Shape } from "./shapes.ts";

/** One shape of an area: a box or an outline on an image or a slide. */
export type AreaShape = Pick<Shape, "key" | "target" | "selector">;

/**
 * The views that can frame the area: each joins with a function that moves it to the area on the
 * image it shows, true when there is one.
 */
export class AreaViews {
  private readonly views = new Set<() => boolean>();

  join(frame: () => boolean): () => void {
    this.views.add(frame);
    return () => {
      this.views.delete(frame);
    };
  }

  /** Every view that shows an area frames it; false when none does. */
  frame(): boolean {
    let any = false;
    for (const view of this.views) any = view() || any;
    return any;
  }
}

/** The area of the task on screen, on every image that has one. */
export interface AnnotationArea {
  /** Its shapes; those on one image are its area together. */
  readonly shapes: readonly AreaShape[];
  /** False while the reader hides it for a moment. */
  readonly shown: boolean;
  readonly views: AreaViews;
}

type Point = readonly [number, number];
type Ring = readonly Point[];
type Geometry = NonNullable<Selector["geometry"]>;

const at = (p: readonly number[]): Point => [p[0] ?? 0, p[1] ?? 0];
/** An ellipse's outline as this many points: enough to say on which side of a line it lies. */
const ELLIPSE_POINTS = 24;

/** A 2D geometry's lines, and whether they close (a hole of a polygon is a ring of its own). */
function lines(geometry: Geometry): { rings: Ring[]; closed: boolean } {
  switch (geometry.type) {
    case "Point":
      return { rings: [[at(geometry.coordinates)]], closed: false };
    case "Box": {
      const [a, b] = [at(geometry.min), at(geometry.max)];
      return { rings: [[a, [b[0], a[1]], b, [a[0], b[1]]]], closed: true };
    }
    case "Polygon":
      return { rings: geometry.coordinates.map((ring) => ring.map(at)), closed: true };
    case "LineString":
      return { rings: [geometry.coordinates.map(at)], closed: false };
    case "MultiLineString":
      return { rings: geometry.coordinates.map((line) => line.map(at)), closed: false };
    case "Ellipse":
    case "OrientedBox": {
      const [c, u, v] = [at(geometry.center), at(geometry.axes[0]), at(geometry.axes[1])];
      const point = (s: number, t: number): Point => [
        c[0] + s * u[0] + t * v[0],
        c[1] + s * u[1] + t * v[1],
      ];
      const ring =
        geometry.type === "OrientedBox"
          ? [point(-1, -1), point(1, -1), point(1, 1), point(-1, 1)]
          : Array.from({ length: ELLIPSE_POINTS }, (_, i) => {
              const angle = (2 * Math.PI * i) / ELLIPSE_POINTS;
              return point(Math.cos(angle), Math.sin(angle));
            });
      return { rings: [ring], closed: true };
    }
    default:
      return { rings: [], closed: false };
  }
}

/** Whether `p` lies inside closed `rings` (even-odd: a hole is outside). */
function inside(p: Point, rings: readonly Ring[]): boolean {
  let within = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i] as Point;
      const [xj, yj] = ring[j] as Point;
      if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) {
        within = !within;
      }
    }
  }
  return within;
}

const side = (a: Point, b: Point, p: Point) =>
  Math.sign((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]));
const cross = (a: Point, b: Point, c: Point, d: Point) =>
  side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b);

const edges = (ring: Ring, closed: boolean): [Point, Point][] =>
  ring.flatMap((p, i) => {
    const next = ring[i + 1] ?? (closed ? ring[0] : undefined);
    return next ? [[p, next] as [Point, Point]] : [];
  });

/** Whether 2D geometry `shape` has no part inside `area` (a box or a polygon). */
function apart(shape: Geometry, area: Geometry): boolean {
  const [ours, theirs] = [lines(shape), lines(area)];
  if (ours.rings.some((ring) => ring.some((p) => inside(p, theirs.rings)))) return false;
  const corner = theirs.rings[0]?.[0];
  if (ours.closed && corner && inside(corner, ours.rings)) return false;
  const borders = theirs.rings.flatMap((ring) => edges(ring, true));
  return !ours.rings.some((ring) =>
    edges(ring, ours.closed).some(([a, b]) => borders.some(([c, d]) => cross(a, b, c, d))),
  );
}

/** Whether an area on `area`'s image counts for `selector`: a picture's area is one frame's. */
const sameImage = (selector: Selector, area: Selector): boolean =>
  selector.space === "slide" && area.space === "slide"
    ? // A slide's planes are one specimen at several depths: its area holds on each.
      true
    : selector.space === "pixel" &&
      area.space === "pixel" &&
      (selector.frame ?? 0) === (area.frame ?? 0);

/**
 * Whether a shape lies wholly outside the area of its image (`areas`, the area's shapes there): one
 * that crosses the border does not. False without an area.
 */
export function outsideArea(selector: Selector, areas: readonly Selector[]): boolean {
  const { geometry } = selector;
  const here = areas.filter((area) => area.geometry && sameImage(selector, area));
  return (
    geometry !== undefined &&
    here.length > 0 &&
    here.every((area) => apart(geometry, area.geometry as Geometry))
  );
}

/** A long stroke is checked at about this many of its pixels, spread over it. */
const STROKE_SAMPLES = 4000;

/**
 * Whether a stroke on a picture's mask, `columns` wide, painted wholly outside the picture's area:
 * one that reaches into it does not count, nor does one that only erases.
 */
export function strokeOutsideArea(
  { indices, after }: Pick<LabelmapDiff, "indices" | "after">,
  columns: number,
  areas: readonly Selector[],
): boolean {
  const rings = areas.flatMap(({ geometry }) => (geometry ? [lines(geometry).rings] : []));
  if (rings.length === 0) return false;
  const step = Math.max(1, Math.floor(indices.length / STROKE_SAMPLES));
  let painted = false;
  for (let n = 0; n < indices.length; n += step) {
    if (after[n] === 0) continue;
    painted = true;
    const index = indices[n] ?? 0;
    const pixel: Point = [index % columns, Math.floor(index / columns)];
    if (rings.some((area) => inside(pixel, area))) return false;
  }
  return painted;
}
