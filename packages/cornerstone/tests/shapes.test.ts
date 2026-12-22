import { geometryProblems } from "@yggdrasil/plugin-api";
import { type Selector, type VolumeGeometry, validate } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import { add, scaled, type Vec3 } from "../src/geometry.ts";
import {
  boxesAligned,
  type DrawSpace,
  drawBox,
  drawPoint,
  drawPolygon,
  holeFits,
  moveTo,
  nudge,
  type PixelFrame,
  selectorCentre,
  type Vec2,
  type ViewPlane,
  viewShape,
} from "../src/shapes.ts";

/** A DICOM-like image: columns along `right`, rows along `down`, with their spacings. */
function frame(origin: Vec3, right: Vec3, down: Vec3, [sx, sy]: Vec2): PixelFrame {
  return {
    toWorld: ([x, y]) => add(add(origin, scaled(right, x * sx)), scaled(down, y * sy)),
    fromWorld: (w) => {
      const d: Vec3 = [w[0] - origin[0], w[1] - origin[1], w[2] - origin[2]];
      const along = (a: Vec3) => a[0] * d[0] + a[1] * d[1] + a[2] * d[2];
      return [along(right) / sx, along(down) / sy];
    },
  };
}

const plane = (origin: Vec3, normal: Vec3, right: Vec3, up: Vec3, half = 0.5): ViewPlane => ({
  origin,
  normal,
  right,
  up,
  half,
});

/** Schema and geometry problems of a selector (payload rules 2–3). */
const valid = (selector: Selector) => {
  const result = validate("urn:ygg:schema:annotation:selectors:1", selector);
  if (!result.ok) return ["schema"];
  return selector.geometry ? geometryProblems(selector.geometry) : ["no geometry"];
};
/** What a save and a reload do to a selector: JSON there and back. */
const reload = (selector: Selector): Selector => JSON.parse(JSON.stringify(selector)) as Selector;
const close = (a: readonly number[], b: readonly number[]) => {
  expect(a).toHaveLength(b.length);
  a.forEach((value, i) => {
    expect(value).toBeCloseTo(b[i] ?? Number.NaN, 9);
  });
};

describe("pixel selectors", () => {
  // An axial image 0.5 × 0.75 mm per pixel, seen face on.
  const pixels = frame([10, 20, 30], [1, 0, 0], [0, 1, 0], [0.5, 0.75]);
  const view = plane([10, 20, 30], [0, 0, -1], [1, 0, 0], [0, -1, 0]);
  const draw: DrawSpace = { space: "pixel", frame: 0, pixels };
  const at = (p: Vec2) => pixels.toWorld(p);

  it("round-trips a point: drawn, saved, reloaded and shown where it was drawn", () => {
    const selector = drawPoint(draw, at([12.25, 40.5]));
    expect(selector).toEqual({
      space: "pixel",
      geometry: { type: "Point", coordinates: [12.25, 40.5] },
    });
    expect(valid(selector)).toEqual([]);
    const shown = viewShape(reload(selector), view, pixels);
    close(shown?.handles[0] ?? [], at([12.25, 40.5]));
  });

  it("keeps a frame index for multi-frame images", () => {
    const selector = drawPoint({ ...draw, frame: 3 }, at([1, 2]));
    expect(selector).toMatchObject({ space: "pixel", frame: 3 });
  });

  it("round-trips a box, whichever corner the drag started at, and edits it", () => {
    const selector = drawBox(draw, view, at([30, 8]), at([10.5, 22]));
    expect(selector).toEqual({
      space: "pixel",
      geometry: { type: "Box", min: [10.5, 8], max: [30, 22] },
    });
    expect(valid(selector)).toEqual([]);
    const shown = viewShape(reload(selector), view, pixels);
    expect(shown?.handles).toHaveLength(4);
    close(shown?.handles[2] ?? [], at([30, 22]));
    // Dragging the min corner past the max one flips the box, which stays valid.
    const flipped = shown?.moveHandle(0, at([40, 30])) as Selector;
    expect(flipped.geometry).toEqual({ type: "Box", min: [30, 22], max: [40, 30] });
    const moved = shown?.translate(at([0, 0]), at([1, -2])) as Selector;
    expect(moved.geometry).toMatchObject({ min: [11.5, 6], max: [31, 20] });
  });

  it("round-trips a closed polygon and edits its vertices", () => {
    const vertices: Vec2[] = [
      [1, 1],
      [9, 2],
      [5, 8],
    ];
    const selector = drawPolygon(draw, vertices.map(at));
    expect(selector.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [1, 1],
          [9, 2],
          [5, 8],
          [1, 1],
        ],
      ],
    });
    expect(valid(selector)).toEqual([]);
    const shown = viewShape(reload(selector), view, pixels);
    expect(shown?.handles).toHaveLength(3);
    const edited = shown?.moveHandle(0, at([0, 0])) as Selector;
    // Moving the first vertex moves the closing position too.
    expect(edited.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [9, 2],
          [5, 8],
          [0, 0],
        ],
      ],
    });
    expect(valid(edited)).toEqual([]);
  });

  it("needs the image's frame to be shown", () => {
    expect(viewShape(drawPoint(draw, at([1, 1])), view, null)).toBeUndefined();
  });

  it("draws boxes only when the image axes run along the screen's", () => {
    expect(boxesAligned(draw, view)).toBe(true);
    // EXIF orientations turn the camera by quarter turns: still aligned.
    expect(boxesAligned(draw, plane([0, 0, 0], [0, 0, -1], [0, 1, 0], [1, 0, 0]))).toBe(true);
    const c = Math.cos(Math.PI / 6);
    const s = Math.sin(Math.PI / 6);
    expect(boxesAligned(draw, plane([0, 0, 0], [0, 0, -1], [c, s, 0], [s, -c, 0]))).toBe(false);
  });
});

describe("patient-LPS selectors", () => {
  const draw: DrawSpace = { space: "patient-LPS", frameOfReference: "series" };
  // Cornerstone's MPR cameras: axial looks along -z, sagittal along +x, coronal along +y.
  const axial = (z: number) => plane([0, 0, z], [0, 0, -1], [1, 0, 0], [0, -1, 0]);
  const sagittal = (x: number) => plane([x, 0, 0], [1, 0, 0], [0, -1, 0], [0, 0, 1]);
  const coronal = (y: number) => plane([0, y, 0], [0, 1, 0], [1, 0, 0], [0, 0, 1]);

  it("round-trips a point and shows it on the slices within half a spacing", () => {
    const selector = drawPoint(draw, [-35, 12.25, 7]);
    expect(selector).toEqual({
      space: "patient-LPS",
      frameOfReference: "series",
      geometry: { type: "Point", coordinates: [-35, 12.25, 7] },
    });
    expect(valid(selector)).toEqual([]);
    const saved = reload(selector);
    close(viewShape(saved, axial(7.4), null)?.handles[0] ?? [], [-35, 12.25, 7]);
    expect(viewShape(saved, axial(7.6), null)).toBeUndefined();
    // A landmark placed in one view shows in the others through it.
    expect(viewShape(saved, sagittal(-35), null)).toBeDefined();
    expect(viewShape(saved, coronal(12.25), null)).toBeDefined();
  });

  it("round-trips a box flat on its slice and shows its cross-sections", () => {
    const view = axial(12.5);
    expect(boxesAligned(draw, view)).toBe(true);
    const selector = drawBox(draw, view, [1, 5, 12.5], [-3, 2, 12.5]);
    expect(selector.geometry).toEqual({ type: "Box", min: [-3, 2, 12.5], max: [1, 5, 12.5] });
    expect(valid(selector)).toEqual([]);
    const saved = reload(selector);
    const shown = viewShape(saved, view, null);
    close(shown?.handles[0] ?? [], [-3, 2, 12.5]);
    close(shown?.handles[2] ?? [], [1, 5, 12.5]);
    // Off its slice, or across it in a plane that misses it, it is not shown.
    expect(viewShape(saved, axial(13.5), null)).toBeUndefined();
    expect(viewShape(saved, sagittal(10), null)).toBeUndefined();
    // A sagittal plane through it shows its edge; dragging there moves y and z only.
    const edge = viewShape(saved, sagittal(0), null);
    expect(edge?.handles).toHaveLength(4);
    const grown = edge?.moveHandle(2, [0, 9, 20]) as Selector;
    expect(grown.geometry).toEqual({ type: "Box", min: [-3, 2, 12.5], max: [1, 9, 20] });
  });

  it("refuses boxes in views turned off the patient axes", () => {
    const c = Math.SQRT1_2;
    expect(boxesAligned(draw, plane([0, 0, 0], [0, 0, -1], [c, c, 0], [c, -c, 0]))).toBe(false);
  });

  it("round-trips a planar polygon, shown only in its own plane", () => {
    const selector = drawPolygon(draw, [
      [0, 40, 0],
      [10, 40, 0],
      [10, 40, 10],
      [0, 40, 12],
    ]);
    expect(valid(selector)).toEqual([]);
    const saved = reload(selector);
    const shown = viewShape(saved, coronal(40.2), null);
    expect(shown?.handles).toHaveLength(4);
    expect(viewShape(saved, coronal(41), null)).toBeUndefined();
    expect(viewShape(saved, axial(0), null)).toBeUndefined();
    const moved = shown?.translate([0, 40, 0], [5, 40, -1]) as Selector;
    expect(moved.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [5, 40, -1],
          [15, 40, -1],
          [15, 40, 9],
          [5, 40, 11],
          [5, 40, -1],
        ],
      ],
    });
    expect(valid(moved)).toEqual([]);
  });
});

describe("edits without dragging", () => {
  const pixels = frame([0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1]);
  const view = plane([0, 0, 0], [0, 0, -1], [1, 0, 0], [0, -1, 0]);
  const draw: DrawSpace = { space: "pixel", frame: 0, pixels };
  const at = (p: Vec2) => pixels.toWorld(p);
  const square = (x0: number, y0: number, side: number): Vec2[] => [
    [x0, y0],
    [x0 + side, y0],
    [x0 + side, y0 + side],
    [x0, y0 + side],
  ];
  const shown = (selector: Selector) => {
    const result = viewShape(reload(selector), view, pixels);
    if (!result) throw new Error("not shown");
    return result;
  };

  it("moves a box by its centre handle, then a corner, by two clicks", () => {
    const box = shown(drawBox(draw, view, at([10, 10]), at([20, 30])));
    close(box.centre, at([15, 20]));
    const moved = moveTo(box, "centre", at([50, 50])) as Selector;
    expect(moved.geometry).toEqual({ type: "Box", min: [45, 40], max: [55, 60] });
    const corner = moveTo(shown(moved), 2, at([70, 65])) as Selector;
    expect(corner.geometry).toEqual({ type: "Box", min: [45, 40], max: [70, 65] });
    expect(valid(corner)).toEqual([]);
  });

  it("moves a point to the clicked position, whichever handle", () => {
    const point = shown(drawPoint(draw, at([3, 4])));
    expect(moveTo(point, "centre", at([8, 9]))?.geometry).toEqual({
      type: "Point",
      coordinates: [8, 9],
    });
    expect(moveTo(point, 0, at([1, 2]))?.geometry).toEqual({ type: "Point", coordinates: [1, 2] });
  });

  it("nudges a whole shape or one vertex by an offset", () => {
    const triangle = shown(drawPolygon(draw, [at([0, 0]), at([10, 0]), at([5, 8])]));
    const whole = nudge(triangle, "centre", [1, -2, 0]);
    expect(whole?.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [1, -2],
          [11, -2],
          [6, 6],
          [1, -2],
        ],
      ],
    });
    const vertex = nudge(triangle, 2, [0, 10, 0]);
    expect(vertex?.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [10, 0],
          [5, 18],
          [0, 0],
        ],
      ],
    });
    // In patient space the offset is millimetres along the screen axes.
    const lps = viewShape(
      drawPoint({ space: "patient-LPS", frameOfReference: "series" }, [1, 2, 3]),
      plane([0, 0, 3], [0, 0, -1], [1, 0, 0], [0, -1, 0]),
      null,
    );
    expect(lps && nudge(lps, "centre", [0, -1, 0])?.geometry).toEqual({
      type: "Point",
      coordinates: [1, 1, 3],
    });
  });

  it("refuses a vertex move that makes a polygon cross itself", () => {
    const quad = shown(drawPolygon(draw, square(0, 0, 10).map(at)));
    // Dragging a corner over the opposite edge would make a bow tie: the shape stays.
    expect(quad.moveHandle(0, at([15, 5]))).toBeUndefined();
    expect(moveTo(quad, 0, at([15, 5]))).toBeUndefined();
    expect(nudge(quad, 0, [15, 5, 0])).toBeUndefined();
    // A move that keeps it simple goes through.
    expect(quad.moveHandle(0, at([-3, -3]))?.geometry).toMatchObject({ type: "Polygon" });
    // A hole's vertex may not cross the outer ring.
    const holed = shown(quad.withHole(square(3, 3, 4).map(at)) as Selector);
    expect(holed.moveHandle(4, at([-2, 4]))).toBeUndefined();
    expect(holed.moveHandle(4, at([2, 8]))).toBeDefined();
    // In patient space, on the view's plane.
    const lpsPlane = plane([0, 0, 3], [0, 0, -1], [1, 0, 0], [0, -1, 0]);
    const lpsDraw = { space: "patient-LPS", frameOfReference: "series" } as const;
    const lps = viewShape(
      drawPolygon(lpsDraw, [
        [0, 0, 3],
        [10, 0, 3],
        [10, 10, 3],
        [0, 10, 3],
      ]),
      lpsPlane,
      null,
    );
    expect(lps?.moveHandle(0, [15, 5, 3])).toBeUndefined();
    expect(lps?.moveHandle(0, [-1, -1, 3])).toBeDefined();
    // A polygon that already crosses itself (drawn elsewhere) can still be edited.
    const bow = shown(drawPolygon(draw, [at([0, 0]), at([10, 10]), at([10, 0]), at([0, 10])]));
    expect(bow.moveHandle(0, at([1, 0]))).toBeDefined();
  });

  it("draws a figure of eight like any other outline, in its own plane only", () => {
    // Its two loops turn opposite ways: its signed area is zero.
    const lpsDraw = { space: "patient-LPS", frameOfReference: "series" } as const;
    const eight = reload(
      drawPolygon(lpsDraw, [
        [0, 0, 3],
        [10, 10, 3],
        [10, 0, 3],
        [0, 10, 3],
      ]),
    );
    const axial = plane([0, 0, 3], [0, 0, -1], [1, 0, 0], [0, -1, 0]);
    const drawn = viewShape(eight, axial, null);
    expect(drawn?.rings[0]).toHaveLength(4);
    // It crossed itself before the edit: it is not held to more than it was.
    expect(drawn?.moveHandle(0, [1, 0, 3])).toBeDefined();
    const sagittal = plane([5, 0, 0], [1, 0, 0], [0, -1, 0], [0, 0, 1], 20);
    expect(viewShape(eight, sagittal, null)).toBeUndefined();
    // Nearly zero: what is left of the area is rounding, not a direction.
    const uneven = drawPolygon(lpsDraw, [
      [0, 0, 3],
      [10, 10, 3],
      [10, 0, 3 + 1e-9],
      [0, 10 + 1e-9, 3],
    ]);
    expect(viewShape(uneven, axial, null)).toBeDefined();
  });

  it("takes the small loops off a redrawn outline", () => {
    const quad = shown(drawPolygon(draw, square(0, 0, 10).map(at)));
    // The stroke down the right side turns once round itself at (10, 5).
    const looped = quad.withRing?.(0, [
      at([0, 0]),
      at([10, 0]),
      at([10, 5.4]),
      at([10.4, 5.4]),
      at([10.4, 5]),
      at([9.8, 5]),
      at([10, 10]),
      at([0, 10]),
    ]);
    const [ring = []] =
      (looped?.geometry as { coordinates: number[][][] } | undefined)?.coordinates ?? [];
    expect(ring).toHaveLength(7);
    expect(ring.some(([x = 0]) => x > 10.1)).toBe(false);
  });

  it("replaces one ring of a polygon (a redrawn outline), refusing one that crosses", () => {
    const quad = shown(drawPolygon(draw, square(0, 0, 10).map(at)));
    const redrawn = quad.withRing?.(0, [
      at([0, 0]),
      at([10, 0]),
      at([12, 5]),
      at([10, 10]),
      at([0, 10]),
    ]);
    expect(redrawn && valid(redrawn)).toEqual([]);
    expect(
      (redrawn?.geometry as { coordinates: number[][][] } | undefined)?.coordinates[0],
    ).toEqual([
      [0, 0],
      [10, 0],
      [12, 5],
      [10, 10],
      [0, 10],
      [0, 0],
    ]);
    // A bow tie, too few vertices or a ring it does not have: nothing.
    expect(
      quad.withRing?.(0, [at([0, 0]), at([10, 10]), at([10, 0]), at([0, 10])]),
    ).toBeUndefined();
    expect(quad.withRing?.(0, [at([0, 0]), at([10, 10])])).toBeUndefined();
    expect(quad.withRing?.(1, square(2, 2, 2).map(at))).toBeUndefined();
    // A hole redrawn over the outer ring crosses it.
    const holed = shown(quad.withHole(square(3, 3, 4).map(at)) as Selector);
    expect(holed.withRing?.(1, square(-2, 3, 4).map(at))).toBeUndefined();
    expect(holed.withRing?.(1, square(2, 2, 5).map(at))).toBeDefined();
    // In patient space, on the polygon's plane.
    const lpsPlane = plane([0, 0, 3], [0, 0, -1], [1, 0, 0], [0, -1, 0]);
    const lps = viewShape(
      drawPolygon({ space: "patient-LPS", frameOfReference: "series" }, [
        [0, 0, 3],
        [10, 0, 3],
        [10, 10, 3],
        [0, 10, 3],
      ]),
      lpsPlane,
      null,
    );
    expect(
      (
        lps?.withRing?.(0, [
          [0, 0, 3],
          [10, 0, 3],
          [5, 5, 3],
          [0, 10, 3],
        ])?.geometry as { coordinates: number[][][] } | undefined
      )?.coordinates[0],
    ).toEqual([
      [0, 0, 3],
      [10, 0, 3],
      [5, 5, 3],
      [0, 10, 3],
      [0, 0, 3],
    ]);
  });

  it("cuts a hole inside a polygon, wound against the outer ring", () => {
    const outer = shown(drawPolygon(draw, square(0, 0, 20).map(at)));
    const cut = outer.withHole(square(5, 5, 5).map(at)) as Selector;
    expect(valid(cut)).toEqual([]);
    const rings = (cut.geometry as { coordinates: number[][][] }).coordinates;
    expect(rings).toHaveLength(2);
    expect(rings[0]).toEqual([...square(0, 0, 20), [0, 0]]);
    // The outer square turns one way on the image, the hole the other.
    expect(rings[1]).toEqual([
      [5, 10],
      [10, 10],
      [10, 5],
      [5, 5],
      [5, 10],
    ]);
    // The holed polygon shows both rings and edits every vertex.
    const holed = shown(cut);
    expect(holed.rings).toHaveLength(2);
    expect(holed.handles).toHaveLength(8);
    // A second hole apart from the first is fine; one overlapping it is not.
    expect(holed.withHole(square(12, 12, 4).map(at))).toBeDefined();
    expect(holed.withHole(square(7, 7, 6).map(at))).toBeUndefined();
  });

  it("refuses holes that are not inside, too small or crossing themselves", () => {
    const outer = shown(drawPolygon(draw, square(0, 0, 20).map(at)));
    expect(outer.withHole(square(15, 15, 10).map(at))).toBeUndefined();
    expect(outer.withHole(square(30, 30, 2).map(at))).toBeUndefined();
    expect(outer.withHole([at([5, 5]), at([6, 6])])).toBeUndefined();
    expect(outer.withHole([at([5, 5]), at([6, 6]), at([7, 7])])).toBeUndefined();
    const bowtie: Vec2[] = [
      [5, 5],
      [10, 10],
      [10, 5],
      [5, 10],
    ];
    expect(outer.withHole(bowtie.map(at))).toBeUndefined();
    // A hole around the other hole is refused too.
    expect(holeFits([square(0, 0, 20), square(8, 8, 2)], square(5, 5, 10))).toBe(false);
    // Boxes and points take no holes.
    expect(
      shown(drawBox(draw, view, at([0, 0]), at([9, 9]))).withHole(square(2, 2, 2).map(at)),
    ).toBeUndefined();
  });

  it("cuts a hole into a patient-space polygon on its own plane", () => {
    const coronal = plane([0, 40, 0], [0, 1, 0], [1, 0, 0], [0, 0, 1]);
    const lps: DrawSpace = { space: "patient-LPS", frameOfReference: "series" };
    const selector = drawPolygon(lps, [
      [0, 40, 0],
      [20, 40, 0],
      [20, 40, 20],
      [0, 40, 20],
    ]);
    const outer = viewShape(selector, coronal, null);
    // Positions a hair off the plane are put back on it.
    const cut = outer?.withHole([
      [5, 40.1, 5],
      [10, 40.1, 5],
      [10, 39.9, 10],
    ]) as Selector;
    expect(valid(cut)).toEqual([]);
    const rings = (cut.geometry as { coordinates: number[][][] }).coordinates;
    expect(rings).toHaveLength(2);
    for (const p of rings[1] ?? []) expect(p[1]).toBeCloseTo(40, 9);
  });

  it("deletes a vertex, never below three on a ring", () => {
    const quad = shown(drawPolygon(draw, square(0, 0, 10).map(at)));
    const triangle = quad.removeVertex(1) as Selector;
    expect(triangle.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [10, 10],
          [0, 10],
          [0, 0],
        ],
      ],
    });
    expect(valid(triangle)).toEqual([]);
    // Removing the first vertex closes the ring on the next one.
    const fromFirst = quad.removeVertex(0) as Selector;
    expect((fromFirst.geometry as { coordinates: number[][][] }).coordinates[0]).toEqual([
      [10, 0],
      [10, 10],
      [0, 10],
      [10, 0],
    ]);
    // A triangle keeps its three vertices; out-of-range indices and boxes are refused.
    expect(shown(triangle).removeVertex(0)).toBeUndefined();
    expect(quad.removeVertex(4)).toBeUndefined();
    expect(shown(drawBox(draw, view, at([0, 0]), at([9, 9]))).removeVertex(0)).toBeUndefined();
    // A hole's vertex counts after the outer ring's; a triangular hole keeps its three.
    const holed = shown(quad.withHole([at([6, 2]), at([8, 2]), at([8, 4])]) as Selector);
    expect(holed.removeVertex(5)).toBeUndefined();
    expect(holed.removeVertex(3)).toBeDefined();
    // Without its first corner the outline would run through the hole; without this one's deepest
    // corner it would cross itself.
    expect(holed.removeVertex(0)).toBeUndefined();
    const notched = shown(
      drawPolygon(draw, [
        at([0, 0]),
        at([10, 0]),
        at([10, 10]),
        at([5, 4]),
        at([4, 1]),
        at([0, 10]),
      ]),
    );
    expect(notched.removeVertex(4)).toBeDefined();
    expect(notched.removeVertex(0)).toBeUndefined();
  });
});

describe("voxel selectors", () => {
  // 0.5 × 0.5 × 2 mm voxels on the patient axes: i = x, j = y, k = z.
  const volume: VolumeGeometry = {
    dimensions: [20, 20, 8],
    spacing: [0.5, 0.5, 2],
    origin: [-10, -20, 30],
    direction: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  };
  const axial = (z: number) => plane([0, 0, z], [0, 0, -1], [1, 0, 0], [0, -1, 0], 1);
  const sagittal = (x: number) => plane([x, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], 0.25);
  const coronal = (y: number) => plane([0, y, 0], [0, 1, 0], [1, 0, 0], [0, 0, 1], 0.25);
  const box: Selector = {
    space: "voxel",
    frameOfReference: "series",
    geometry: { type: "Box", min: [2, 4, 1], max: [10, 12, 5] },
  };
  // In the world: x −9…−5, y −18…−14, z 32…40.
  const outline = (shape: ReturnType<typeof viewShape>) =>
    shape?.rings[0]?.map((p) => p.map((c) => Math.round(c * 1e6) / 1e6));

  it("shows a 3D box on every axial, sagittal and coronal slice it spans", () => {
    expect(valid(box)).toEqual([]);
    for (const z of [32, 34, 36, 38, 40]) {
      expect(outline(viewShape(box, axial(z), null, volume))).toEqual([
        [-9, -18, z],
        [-5, -18, z],
        [-5, -14, z],
        [-9, -14, z],
      ]);
    }
    // Within half a slice of its last one: drawn on it; further away, not at all.
    expect(outline(viewShape(box, axial(40.8), null, volume))?.[0]).toEqual([-9, -18, 40]);
    expect(viewShape(box, axial(41.2), null, volume)).toBeUndefined();
    expect(viewShape(box, axial(30), null, volume)).toBeUndefined();
    expect(outline(viewShape(box, sagittal(-7), null, volume))).toEqual([
      [-7, -18, 32],
      [-7, -14, 32],
      [-7, -14, 40],
      [-7, -18, 40],
    ]);
    expect(outline(viewShape(box, coronal(-16), null, volume))).toEqual([
      [-9, -16, 32],
      [-5, -16, 32],
      [-5, -16, 40],
      [-9, -16, 40],
    ]);
    expect(viewShape(box, sagittal(-4), null, volume)).toBeUndefined();
    // Without the series' geometry, voxel shapes cannot be placed.
    expect(viewShape(box, axial(36), null, null)).toBeUndefined();
  });

  it("edits a voxel box in voxel space", () => {
    const shown = viewShape(box, axial(36), null, volume);
    if (!shown) throw new Error("not shown");
    expect(shown.fixed).toBeUndefined();
    // Corner 2 (max x, max y) to x = −4, y = −13: i = 12, j = 14; the slice extent is kept.
    const grown = reload(shown.moveHandle(2, [-4, -13, 36]) as Selector);
    expect(grown).toEqual({
      space: "voxel",
      frameOfReference: "series",
      geometry: { type: "Box", min: [2, 4, 1], max: [12, 14, 5] },
    });
    expect(valid(grown)).toEqual([]);
    // 1 mm right is two voxels along i.
    const moved = shown.translate([0, 0, 36], [1, 0, 36]);
    expect(moved.geometry).toEqual({ type: "Box", min: [4, 4, 1], max: [12, 12, 5] });
  });

  it("follows a volume whose axes are permuted (a sagittal acquisition)", () => {
    // i along y, j along −z, k along −x (right-handed), 1 mm voxels.
    const sagittalVolume: VolumeGeometry = {
      dimensions: [10, 10, 10],
      spacing: [1, 1, 1],
      origin: [0, 0, 0],
      direction: [
        [0, 1, 0],
        [0, 0, -1],
        [-1, 0, 0],
      ],
    };
    const cube: Selector = {
      space: "voxel",
      frameOfReference: "series",
      geometry: { type: "Box", min: [1, 2, 3], max: [4, 5, 6] },
    };
    // World: x −6…−3, y 1…4, z −5…−2.
    const section = viewShape(cube, axial(-3), null, sagittalVolume);
    expect(outline(section)?.toSorted()).toEqual(
      [
        [-6, 1, -3],
        [-6, 4, -3],
        [-3, 1, -3],
        [-3, 4, -3],
      ].toSorted(),
    );
    expect(outline(viewShape(cube, sagittal(-4), null, sagittalVolume))?.toSorted()).toEqual(
      [
        [-4, 1, -5],
        [-4, 1, -2],
        [-4, 4, -5],
        [-4, 4, -2],
      ].toSorted(),
    );
    // Dragging a corner keeps min ≤ max in voxel indices.
    const corner = section?.handles[0] as Vec3;
    const edited = section?.moveHandle(0, [corner[0] - 1, corner[1], corner[2]]);
    expect(valid(edited as Selector)).toEqual([]);
  });

  it("shows the cross-section of a box an oblique plane cuts, without editing it", () => {
    // Turned 30° about z: axial planes still cut rectangles, sagittal ones a cross-section.
    const [c, s] = [Math.cos(Math.PI / 6), Math.sin(Math.PI / 6)];
    const turned: VolumeGeometry = {
      dimensions: [20, 20, 20],
      spacing: [1, 1, 1],
      origin: [0, 0, 0],
      direction: [
        [c, s, 0],
        [-s, c, 0],
        [0, 0, 1],
      ],
    };
    const cube: Selector = {
      space: "voxel",
      frameOfReference: "series",
      geometry: { type: "Box", min: [0, 0, 0], max: [4, 4, 4] },
    };
    const flat = viewShape(cube, axial(2), null, turned);
    expect(flat?.fixed).toBeUndefined();
    expect(flat?.handles).toHaveLength(4);
    const cut = viewShape(cube, sagittal(1), null, turned);
    expect(cut?.fixed).toBe(true);
    expect(cut?.handles).toEqual([]);
    const ring = cut?.rings[0] ?? [];
    expect(ring).toHaveLength(4);
    for (const p of ring) expect(p[0]).toBeCloseTo(1, 9);
    // From z = 0 to z = 4, where x = 1 crosses the turned square.
    expect(Math.min(...ring.map((p) => p[2]))).toBeCloseTo(0, 9);
    expect(Math.max(...ring.map((p) => p[2]))).toBeCloseTo(4, 9);
    expect(viewShape(cube, sagittal(-3), null, turned)).toBeUndefined();
  });

  it("shows a voxel polygon in its own plane and edits it in voxel space", () => {
    const polygon: Selector = {
      space: "voxel",
      frameOfReference: "series",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [2, 4, 3],
            [10, 4, 3],
            [10, 12, 3],
            [2, 4, 3],
          ],
        ],
      },
    };
    expect(valid(polygon)).toEqual([]);
    const shown = viewShape(polygon, axial(36), null, volume);
    expect(outline(shown)).toEqual([
      [-9, -18, 36],
      [-5, -18, 36],
      [-5, -14, 36],
    ]);
    expect(viewShape(polygon, axial(38), null, volume)).toBeUndefined();
    expect(viewShape(polygon, sagittal(-7), null, volume)).toBeUndefined();
    expect(viewShape(polygon, coronal(-16), null, volume)).toBeUndefined();
    const moved = reload(shown?.translate([0, 0, 36], [0, 1, 36]) as Selector);
    expect(moved.space).toBe("voxel");
    expect((moved.geometry as { coordinates: number[][][] }).coordinates[0]).toEqual([
      [2, 6, 3],
      [10, 6, 3],
      [10, 14, 3],
      [2, 6, 3],
    ]);
    expect(valid(moved)).toEqual([]);
  });

  it("shows a voxel point on the slices within half a spacing", () => {
    const point: Selector = {
      space: "voxel",
      frameOfReference: "series",
      geometry: { type: "Point", coordinates: [4, 6, 2] },
    };
    expect(outline(viewShape(point, axial(34.5), null, volume))).toEqual([[-8, -17, 34]]);
    expect(viewShape(point, axial(35.5), null, volume)).toBeUndefined();
    expect(viewShape(point, sagittal(-8), null, volume)?.handles).toEqual([[-8, -17, 34]]);
  });
});

describe("selectorCentre", () => {
  it("is the mean of a patient-LPS shape's positions, a box's centre, a voxel shape's in world", () => {
    expect(
      selectorCentre(
        {
          space: "patient-LPS",
          frameOfReference: "series",
          geometry: { type: "Box", min: [0, 0, 0], max: [10, 20, 30] },
        },
        null,
      ),
    ).toEqual([5, 10, 15]);
    expect(
      selectorCentre(
        {
          space: "patient-LPS",
          frameOfReference: "series",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0, 6],
                [4, 0, 6],
                [4, 4, 6],
                [0, 0, 6],
              ],
            ],
          },
        },
        null,
      )?.[2],
    ).toBe(6);
    const volume = {
      dimensions: [10, 10, 10],
      spacing: [2, 2, 2],
      origin: [100, 0, 0],
      direction: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
    } as never;
    const voxel = {
      space: "voxel",
      geometry: { type: "Point", coordinates: [1, 2, 3] },
    } as never;
    expect(selectorCentre(voxel, volume)).toEqual([102, 4, 6]);
    expect(selectorCentre(voxel, null)).toBeUndefined();
    expect(
      selectorCentre({ space: "pixel", geometry: { type: "Point", coordinates: [1, 2] } }, null),
    ).toBeUndefined();
  });
});
