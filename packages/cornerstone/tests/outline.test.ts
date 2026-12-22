import { tracedWithin } from "@yggdrasil/viewer-shell";
import { describe, expect, it } from "vitest";
import { stepBack, withCorner, withStretch } from "../src/outline.ts";

describe("an outline in progress, corners and traced stretches", () => {
  const empty = { vertices: [] as number[], traced: [] };

  it("records each trace as one stretch after the corners", () => {
    const corners = withCorner(withCorner(empty, 1), 2);
    const traced = withStretch(corners, [3, 4, 5]);
    expect(traced).toEqual({ vertices: [1, 2, 3, 4, 5], traced: [[2, 5]] });
    const more = withStretch(withCorner(traced, 6), [7, 8]);
    expect(more.traced).toEqual([
      [2, 5],
      [6, 8],
    ]);
    // A trace that added nothing records nothing.
    expect(withStretch(more, [])).toBe(more);
  });

  it("steps back a whole stretch when it ends the outline, else one corner", () => {
    const outline = withCorner(withStretch(withCorner(empty, 1), [2, 3, 4]), 5);
    const corner = stepBack(outline);
    expect(corner).toEqual({ vertices: [1, 2, 3, 4], traced: [[1, 4]] });
    const stretch = stepBack(corner);
    expect(stretch).toEqual({ vertices: [1], traced: [] });
    expect(stepBack(stepBack(stretch))).toEqual(empty);
  });

  it("keeps of a kept draft's stretches only those that fit its points, in order", () => {
    expect(tracedWithin(undefined, 5)).toEqual([]);
    expect(
      tracedWithin(
        [
          [1, 3],
          [2, 4],
          [3, 9],
          [3, 5],
          ["a", 6],
          [6, 6],
        ],
        5,
      ),
    ).toEqual([
      [1, 3],
      [3, 5],
    ]);
  });
});
