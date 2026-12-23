import type { Selector } from "@yggdrasil/specs";
import { describe, expect, it, vi } from "vitest";
import { AreaViews, outsideArea, strokeOutsideArea } from "../src/index.ts";

const pixel = (geometry: unknown, frame?: number) =>
  ({ space: "pixel", ...(frame !== undefined && { frame }), geometry }) as Selector;
const box = (min: number[], max: number[], frame?: number) =>
  pixel({ type: "Box", min, max }, frame);
const ring = (...points: [number, number][]) => [...points, points[0] as [number, number]];
const polygon = (...rings: [number, number][][]) =>
  pixel({ type: "Polygon", coordinates: rings.map((points) => ring(...points)) });

const AREA = polygon([
  [10, 10],
  [50, 10],
  [50, 50],
  [10, 50],
]);

describe("outsideArea", () => {
  it("counts only what has no part inside", () => {
    expect(outsideArea(box([20, 20], [30, 30]), [AREA])).toBe(false);
    expect(outsideArea(box([60, 60], [70, 70]), [AREA])).toBe(true);
    // Across the border: a corner inside, or none (a band across the area, a box around it).
    expect(outsideArea(box([45, 45], [70, 70]), [AREA])).toBe(false);
    expect(outsideArea(box([0, 20], [90, 30]), [AREA])).toBe(false);
    expect(outsideArea(box([0, 0], [90, 90]), [AREA])).toBe(false);
  });

  it("reads every 2D geometry", () => {
    expect(outsideArea(pixel({ type: "Point", coordinates: [5, 5] }), [AREA])).toBe(true);
    expect(outsideArea(pixel({ type: "Point", coordinates: [30, 30] }), [AREA])).toBe(false);
    const line = (a: number[], b: number[]) => pixel({ type: "LineString", coordinates: [a, b] });
    expect(outsideArea(line([0, 30], [60, 30]), [AREA])).toBe(false);
    expect(outsideArea(line([0, 0], [60, 0]), [AREA])).toBe(true);
    const ellipse = (center: number[]) =>
      pixel({
        type: "Ellipse",
        center,
        axes: [
          [6, 0],
          [0, 3],
        ],
      });
    expect(outsideArea(ellipse([5, 30]), [AREA])).toBe(false);
    expect(outsideArea(ellipse([2, 30]), [AREA])).toBe(true);
  });

  it("takes several shapes as one area, and a hole as outside", () => {
    const other = box([100, 100], [120, 120]);
    expect(outsideArea(box([105, 105], [110, 110]), [AREA, other])).toBe(false);
    const holed = polygon(
      [
        [0, 0],
        [90, 0],
        [90, 90],
        [0, 90],
      ],
      [
        [20, 20],
        [70, 20],
        [70, 70],
        [20, 70],
      ],
    );
    expect(outsideArea(box([40, 40], [45, 45]), [holed])).toBe(true);
  });

  it("says nothing without an area, nor for another frame's", () => {
    expect(outsideArea(box([60, 60], [70, 70]), [])).toBe(false);
    expect(outsideArea(box([60, 60], [70, 70], 1), [AREA])).toBe(false);
  });

  it("holds on every plane of a slide", () => {
    const slide = (selector: Selector, plane?: number) =>
      ({
        space: "slide",
        ...(plane !== undefined && { plane }),
        geometry: selector.geometry,
      }) as Selector;
    expect(outsideArea(slide(box([60, 60], [70, 70]), 3), [slide(AREA)])).toBe(true);
    expect(outsideArea(slide(box([20, 20], [30, 30]), 3), [slide(AREA)])).toBe(false);
  });
});

describe("strokeOutsideArea", () => {
  /** A stroke over columns `from` to `to` of row `row`, on an image 100 pixels wide. */
  const stroke = (row: number, from: number, to: number, value = 1) => {
    const indices = Uint32Array.from({ length: to - from }, (_, i) => row * 100 + from + i);
    return { indices, after: new Uint8Array(indices.length).fill(value) };
  };

  it("counts a stroke with no painted pixel inside", () => {
    expect(strokeOutsideArea(stroke(80, 0, 100), 100, [AREA])).toBe(true);
    expect(strokeOutsideArea(stroke(30, 0, 100), 100, [AREA])).toBe(false);
    expect(strokeOutsideArea(stroke(80, 0, 100), 100, [])).toBe(false);
  });

  it("leaves erasing alone", () => {
    expect(strokeOutsideArea(stroke(80, 0, 100, 0), 100, [AREA])).toBe(false);
  });
});

describe("AreaViews", () => {
  it("frames the area in every view that shows it", () => {
    const views = new AreaViews();
    expect(views.frame()).toBe(false);
    const [first, second] = [vi.fn(() => false), vi.fn(() => true)];
    const leave = views.join(first);
    views.join(second);
    expect(views.frame()).toBe(true);
    expect(first).toHaveBeenCalledOnce();
    leave();
    views.frame();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledTimes(2);
  });
});
