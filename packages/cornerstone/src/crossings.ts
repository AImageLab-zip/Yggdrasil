/**
 * Outlines that cross themselves (spec §12): finding a crossing, and taking off the small loops a
 * hand trace leaves where it passes over itself. Pure 2D geometry over open rings (without the
 * closing position). Pairs of edges are looked for by sweeping along x, so an outline of a
 * thousand points is checked at every step of a drag.
 */
import type { Vec2 } from "./shapes.ts";

/** Loops of together less than this part of the main loop's area are a trace's slips. */
const SMALL_LOOPS = 0.05;

const orient = (a: Vec2, b: Vec2, c: Vec2) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

/** Whether `r`, on the line through `p` and `q`, lies between them. */
const between = (p: Vec2, q: Vec2, r: Vec2) =>
  Math.min(p[0], q[0]) <= r[0] &&
  r[0] <= Math.max(p[0], q[0]) &&
  Math.min(p[1], q[1]) <= r[1] &&
  r[1] <= Math.max(p[1], q[1]);

/** Whether `r` lies on segment `pq`. */
const on = (p: Vec2, q: Vec2, r: Vec2) => orient(p, q, r) === 0 && between(p, q, r);

/** Whether segments `ab` and `cd` cross inside both. */
function segmentsCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const [d1, d2, d3, d4] = [orient(c, d, a), orient(c, d, b), orient(a, b, c), orient(a, b, d)];
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** Whether segments `ab` and `cd` cross or touch. */
export const segmentsMeet = (a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean =>
  segmentsCross(a, b, c, d) || on(c, d, a) || on(c, d, b) || on(a, b, c) || on(a, b, d);

/** Twice the signed area of a 2D ring (positive when counterclockwise). */
export function area2(ring: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i] as Vec2;
    const b = ring[(i + 1) % ring.length] as Vec2;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum;
}

/** An edge of a ring: its ends, and its place in the ring. */
interface Edge {
  readonly a: Vec2;
  readonly b: Vec2;
  readonly ring: number;
  readonly index: number;
  /** How many edges its ring has. */
  readonly count: number;
}

const edgesOf = (rings: readonly (readonly Vec2[])[]): Edge[] =>
  rings.flatMap((points, ring) =>
    points.map((a, index) => ({
      a,
      b: points[(index + 1) % points.length] as Vec2,
      ring,
      index,
      count: points.length,
    })),
  );

/** Whether two edges follow each other on the same ring (they share a point by nature). */
function neighbours(p: Edge, q: Edge): boolean {
  const apart = Math.abs(p.index - q.index);
  return p.ring === q.ring && (apart === 1 || apart === p.count - 1);
}

/**
 * Whether `found` holds for a pair of edges whose bounding boxes meet: each pair is asked once,
 * until one says yes.
 */
function somePair(edges: readonly Edge[], found: (p: Edge, q: Edge) => boolean): boolean {
  const boxes = edges
    .map((edge) => ({
      edge,
      left: Math.min(edge.a[0], edge.b[0]),
      right: Math.max(edge.a[0], edge.b[0]),
      low: Math.min(edge.a[1], edge.b[1]),
      high: Math.max(edge.a[1], edge.b[1]),
    }))
    .sort((p, q) => p.left - q.left);
  for (const [i, p] of boxes.entries()) {
    for (let j = i + 1; j < boxes.length; j++) {
      const q = boxes[j] as (typeof boxes)[number];
      if (q.left > p.right) break;
      if (q.low <= p.high && p.low <= q.high && found(p.edge, q.edge)) return true;
    }
  }
  return false;
}

/**
 * Whether a polygon's open 2D rings cross: a ring crossing itself (edges that are not neighbours
 * meet), or two rings' edges meeting (a hole touching the outer ring or another hole).
 */
export function ringsCross(rings: readonly (readonly Vec2[])[]): boolean {
  return somePair(edgesOf(rings), (p, q) => !neighbours(p, q) && segmentsMeet(p.a, p.b, q.a, q.b));
}

/**
 * `ring` without the small loops it makes by crossing itself: as it is when it does not cross,
 * its main loop when the others have together less than `SMALL_LOOPS` of that loop's area, and
 * undefined when they have more (the outline crosses itself for real). `flat` gives a point's
 * place on the ring's plane; where the ring crosses itself, the main loop turns at the crossing.
 */
export function withoutSmallLoops<T extends readonly number[]>(
  ring: readonly T[],
  flat: (point: T) => Vec2,
): T[] | undefined {
  const points = ring.map(flat);
  if (!ringsCross([points])) return [...ring];
  // The ring as a walk over places: its vertices (one place where two coincide) and, on the way
  // from one to the next, the places where another edge crosses or touches.
  const places: { readonly at: Vec2; readonly point: T }[] = [];
  const known = new Map<string, number>();
  const vertex = points.map((at, i) => {
    const name = at.join();
    const place = known.get(name) ?? places.push({ at, point: ring[i] as T }) - 1;
    known.set(name, place);
    return place;
  });
  const stops = points.map((): { readonly t: number; readonly place: number }[] => []);
  /** How far along edge `p` place `at` is, from 0 to 1. */
  const along = ({ a, b }: Edge, at: Vec2) => {
    const axis = Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]) ? 0 : 1;
    return (at[axis] - a[axis]) / (b[axis] - a[axis]);
  };
  const touch = (p: Edge, at: Vec2, place: number) => {
    const ends = [vertex[p.index], vertex[(p.index + 1) % p.count]];
    if (!ends.includes(place) && on(p.a, p.b, at)) {
      stops[p.index]?.push({ t: along(p, at), place });
    }
  };
  somePair(edgesOf([points]), (p, q) => {
    if (segmentsCross(p.a, p.b, q.a, q.b)) {
      const [from, to] = [orient(q.a, q.b, p.a), orient(q.a, q.b, p.b)];
      const t = from / (from - to);
      const mix = <V extends readonly number[]>(a: V, b: V) =>
        a.map((v, i) => v + t * ((b[i] ?? 0) - v)) as unknown as V;
      const at = mix(p.a, p.b);
      const next = ring[(p.index + 1) % ring.length] as T;
      const place = places.push({ at, point: mix(ring[p.index] as T, next) }) - 1;
      stops[p.index]?.push({ t, place });
      stops[q.index]?.push({ t: along(q, at), place });
      return false;
    }
    touch(p, q.a, vertex[q.index] as number);
    touch(p, q.b, vertex[(q.index + 1) % q.count] as number);
    touch(q, p.a, vertex[p.index] as number);
    touch(q, p.b, vertex[(p.index + 1) % p.count] as number);
    return false;
  });
  const walk = vertex.flatMap((place, i) => [
    place,
    ...(stops[i] ?? []).sort((p, q) => p.t - q.t).map((stop) => stop.place),
  ]);
  // Coming back to a place closes the loop walked since: taken off, the walk goes on from there.
  const loops: number[][] = [];
  const path: number[] = [];
  const at = new Map<number, number>();
  for (const place of walk) {
    const since = at.get(place);
    if (since === undefined) {
      at.set(place, path.push(place) - 1);
      continue;
    }
    const loop = path.splice(since + 1);
    for (const left of loop) at.delete(left);
    loops.push([place, ...loop]);
  }
  loops.push(path);
  const area = (loop: readonly number[]) =>
    Math.abs(area2(loop.map((place) => places[place]?.at ?? [0, 0])));
  const areas = loops.map(area);
  const most = Math.max(...areas);
  const rest = areas.reduce((sum, one) => sum + one, 0) - most;
  if (rest >= SMALL_LOOPS * most) return undefined;
  const main = (loops[areas.indexOf(most)] ?? []).map((place) => places[place]?.point as T);
  // A crossing right beside a vertex would leave two points in one place.
  const size = Math.sqrt(most);
  const kept = main.filter((point, i) => {
    const [x, y] = flat(point);
    const [px, py] = flat(main[(i + main.length - 1) % main.length] as T);
    return Math.hypot(x - px, y - py) > 1e-9 * size;
  });
  return kept.length < 3 || ringsCross([kept.map(flat)]) ? undefined : kept;
}
