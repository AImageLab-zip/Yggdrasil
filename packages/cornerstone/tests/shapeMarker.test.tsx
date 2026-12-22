// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ShapeMarker } from "../src/ShapeOverlay.tsx";

afterEach(cleanup);

const draw = (props: Parameters<typeof ShapeMarker>[0]) =>
  render(
    <svg>
      <title>marker</title>
      <ShapeMarker {...props} />
    </svg>,
  ).container.querySelector('[data-guide="shape-marker"]');

describe("ShapeMarker", () => {
  it("draws a point as a filled dot in a white ring and a dark one", () => {
    const marker = draw({
      geometry: "Point",
      rings: [[[10, 20]]],
      open: false,
      color: "#30A46C",
      current: true,
    });
    const [outer, inner] = [...(marker?.querySelectorAll("circle") ?? [])];
    expect(marker?.getAttribute("opacity")).toBe("1");
    expect(outer?.getAttribute("stroke")).toBe("#000000");
    expect(inner?.getAttribute("fill")).toBe("#30A46C");
    expect(inner?.getAttribute("stroke")).toBe("#ffffff");
    // A dot of 13 px across, its ring outside it.
    expect(Number(inner?.getAttribute("r")) * 2).toBe(13);
    expect(Number(outer?.getAttribute("r"))).toBeGreaterThan(Number(inner?.getAttribute("r")));
    expect(inner?.getAttribute("cx")).toBe("10");
  });

  it("draws a line 3 px wide in a dark outline, dimmed when it is not the current one", () => {
    const marker = draw({
      geometry: "LineString",
      rings: [
        [
          [0, 0],
          [5, 5],
          [9, 2],
        ],
      ],
      open: true,
      color: "#E5484D",
      current: false,
    });
    const [outline, line] = [...(marker?.querySelectorAll("path") ?? [])];
    expect(marker?.getAttribute("opacity")).toBe("0.45");
    expect(outline?.getAttribute("stroke")).toBe("#000000");
    expect(Number(outline?.getAttribute("stroke-width"))).toBeGreaterThan(3);
    expect(line?.getAttribute("stroke")).toBe("#E5484D");
    expect(line?.getAttribute("stroke-width")).toBe("3");
    expect(line?.getAttribute("d")).toBe("M0 0L5 5L9 2");
  });

  it("closes a box's outline", () => {
    const marker = draw({
      geometry: "Box",
      rings: [
        [
          [0, 0],
          [4, 0],
          [4, 4],
          [0, 4],
        ],
      ],
      open: false,
      color: "#30A46C",
      current: true,
    });
    expect(marker?.querySelector("path")?.getAttribute("d")).toBe("M0 0L4 0L4 4L0 4Z");
  });
});
