import { describe, expect, it } from "vitest";
import { cellFillClass, cellFillStyle } from "../src/components/Meter.tsx";

describe("a cell track's fill", () => {
  it("is exactly empty at 0 and exactly full at 1, without the whole-cell rounding", () => {
    expect(cellFillStyle(0)).toEqual({ width: 0 });
    expect(cellFillClass(0)).toBeUndefined();
    expect(cellFillStyle(1)).toEqual({ width: "100%" });
    expect(cellFillClass(1)).toBeUndefined();
    expect(cellFillStyle(1.3)).toEqual({ width: "100%" });
  });

  it("rounds anything between to whole cells in CSS", () => {
    expect(cellFillStyle(0.42)).toEqual({ "--cell-share": 0.42 });
    expect(cellFillClass(0.42)).toBe("cell-fill");
  });
});
