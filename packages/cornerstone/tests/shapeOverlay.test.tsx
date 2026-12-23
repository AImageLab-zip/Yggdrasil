// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import type { ViewerAsset } from "@yggdrasil/plugin-api";
import type { Selector } from "@yggdrasil/specs";
import {
  AreaViews,
  type ShapeLayer,
  ShapeLayerContext,
  type ShapeSketch,
  ShellContext,
  type ShellContextValue,
} from "@yggdrasil/viewer-shell";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Drafts, ShapeOverlay, type ShapeView } from "../src/ShapeOverlay.tsx";

vi.mock("@cornerstonejs/core", () => ({
  Enums: { Events: { CAMERA_MODIFIED: "camera-modified", IMAGE_RENDERED: "image-rendered" } },
}));

afterEach(cleanup);

/** A view whose canvas pixel (x, y) is world (x, y, 0) mm. */
function view(element: HTMLDivElement): ShapeView {
  return {
    name: "axial",
    viewport: {
      element,
      canvasToWorld: ([x, y]: [number, number]) => [x, y, 0],
      worldToCanvas: ([x, y]: [number, number, number]) => [x, y],
      getCamera: () => ({ focalPoint: [0, 0, 0], viewPlaneNormal: [0, 0, 1] }),
    },
    image: () => null,
    half: () => 0.5,
    patient: true,
  } as unknown as ShapeView;
}

function pointer(type: string, x: number, y: number, button = 0, pointerType = "mouse"): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button,
  });
  Object.defineProperty(event, "pointerId", { value: 1 });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  return event;
}

/** A press and its release at one place. */
function click(element: HTMLElement, x: number, y: number, pointerType = "mouse") {
  act(() => element.dispatchEvent(pointer("pointerdown", x, y, 0, pointerType)));
  act(() => element.dispatchEvent(pointer("pointerup", x, y, 0, pointerType)));
}

const series = { kind: "series" as const, id: "s" };

function layerWith(change: Partial<ShapeLayer>): ShapeLayer {
  return {
    shapes: [],
    tool: null,
    series: "s",
    selected: null,
    select: () => {},
    sketches: [],
    sketch: () => {},
    add: () => {},
    change: () => {},
    cut: () => {},
    remove: () => {},
    disarm: () => {},
    ...change,
  };
}

function mount(layer: ShapeLayer) {
  const element = document.createElement("div");
  document.body.append(element);
  const result = render(
    <IntlProvider locale="en">
      <ShapeLayerContext.Provider value={layer}>
        <ShapeOverlay view={view(element)} seriesId="s" assets={[]} drafts={new Drafts()} />
      </ShapeLayerContext.Provider>
    </IntlProvider>,
  );
  return { element, ...result };
}

const polygonTool = {
  taskId: "outline",
  geometry: "Polygon" as const,
  kind: "polygon" as const,
  level: "series" as const,
  labelId: "lesion",
  color: "#0091FF",
  label: "Lesion",
};

describe("ShapeOverlay, shapes in progress", () => {
  it("hands each polygon vertex to the workspace as the shape in progress", () => {
    const sketch = vi.fn();
    const { element } = mount(layerWith({ tool: polygonTool, sketch }));
    // A press may become a trace: the corner goes down when it lifts where it went down.
    act(() => element.dispatchEvent(pointer("pointerdown", 2, 3)));
    expect(sketch).not.toHaveBeenCalled();
    act(() => element.dispatchEvent(pointer("pointerup", 3, 4)));
    expect(sketch).toHaveBeenLastCalledWith(series, "Polygon", [[2, 3, 0]], []);
  });

  it("draws a shape in progress the workspace holds, and continues it once its tool is armed", () => {
    const sketch = vi.fn();
    const kept: ShapeSketch = {
      key: "k",
      taskId: "outline",
      target: series,
      geometry: "Polygon",
      points: [
        [1, 1, 0],
        [9, 1, 0],
      ],
      color: "#0091FF",
      label: "Lesion",
    };
    const { element, container, rerender } = mount(layerWith({ sketches: [kept], sketch }));
    const drawn = container.querySelector('[data-guide="shape-sketch"]');
    expect(drawn?.getAttribute("data-task")).toBe("outline");
    expect(drawn?.getAttribute("data-points")).toBe("1,1 9,1");
    rerender(
      <IntlProvider locale="en">
        <ShapeLayerContext.Provider
          value={layerWith({ sketches: [kept], sketch, tool: polygonTool })}
        >
          <ShapeOverlay view={view(element)} seriesId="s" assets={[]} drafts={new Drafts()} />
        </ShapeLayerContext.Provider>
      </IntlProvider>,
    );
    click(element, 5, 8);
    expect(sketch).toHaveBeenLastCalledWith(
      series,
      "Polygon",
      [
        [1, 1, 0],
        [9, 1, 0],
        [5, 8, 0],
      ],
      [],
    );
  });
});

describe("ShapeOverlay, the outline tool: corners and traces", () => {
  function mountOutline(layer: ShapeLayer) {
    const element = document.createElement("div");
    document.body.append(element);
    const drafts = new Drafts();
    const result = render(
      <IntlProvider locale="en">
        <ShapeLayerContext.Provider value={layer}>
          <ShapeOverlay view={view(element)} seriesId="s" assets={[]} drafts={drafts} />
        </ShapeLayerContext.Provider>
      </IntlProvider>,
    );
    return { element, drafts, ...result };
  }
  /** A press, moves through `points`, and the release at the last. */
  const drag = (element: HTMLElement, points: [number, number][], pointerType = "mouse") => {
    const [first = [0, 0], ...rest] = points;
    act(() => element.dispatchEvent(pointer("pointerdown", ...first, 0, pointerType)));
    for (const point of rest) {
      act(() => element.dispatchEvent(pointer("pointermove", ...point, 0, pointerType)));
    }
    const last = rest.at(-1) ?? first;
    act(() => element.dispatchEvent(pointer("pointerup", ...last, 0, pointerType)));
  };
  /** Every canvas pixel along the segments through `points`, as a hand's pointer reports. */
  const along = (...points: [number, number][]): [number, number][] => {
    const out: [number, number][] = [];
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1] as [number, number];
      const [bx, by] = points[i] as [number, number];
      const steps = Math.max(Math.abs(bx - ax), Math.abs(by - ay));
      for (let k = i === 1 ? 0 : 1; k <= steps; k++) {
        out.push([ax + ((bx - ax) * k) / steps, ay + ((by - ay) * k) / steps]);
      }
    }
    return out;
  };
  const kept = (
    points: [number, number, number][],
    traced?: readonly (readonly [number, number])[],
  ): ShapeSketch => ({
    key: "k",
    taskId: "outline",
    target: series,
    geometry: "Polygon",
    points,
    ...(traced && { traced }),
    color: "#0091FF",
    label: "Lesion",
  });

  it("traces a drag after the corners, simplified, and keeps the outline open", () => {
    const sketch = vi.fn();
    const add = vi.fn();
    const { element } = mountOutline(
      layerWith({
        tool: polygonTool,
        sketch,
        add,
        sketches: [
          kept([
            [0, 0, 0],
            [40, 0, 0],
          ]),
        ],
      }),
    );
    // From the last corner down the right side and along the base, ending far from the first.
    drag(element, along([40, 0], [40, 40], [10, 40]));
    expect(add).not.toHaveBeenCalled();
    const [, geometry, points, traced] = sketch.mock.lastCall ?? [];
    expect(geometry).toBe("Polygon");
    // Two straight runs keep their ends: the press on the last corner does not double it.
    expect(points).toEqual([
      [0, 0, 0],
      [40, 0, 0],
      [40, 40, 0],
      [10, 40, 0],
    ]);
    expect(traced).toEqual([[2, 4]]);
  });

  it("closes the outline when a trace ends on its first point", () => {
    const add = vi.fn();
    const sketch = vi.fn();
    const { element } = mountOutline(layerWith({ tool: polygonTool, add, sketch }));
    drag(element, along([0, 0], [30, 0], [30, 30], [0, 30], [0, 2]));
    expect(add).toHaveBeenCalledOnce();
    const selector = add.mock.lastCall?.[1] as Selector;
    // The end, on the first point, closes the ring rather than being kept.
    expect(selector.geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [0, 0, 0],
          [30, 0, 0],
          [30, 30, 0],
          [0, 30, 0],
          [0, 0, 0],
        ],
      ],
    });
  });

  it("closes a hand trace without the small loop it makes", () => {
    const add = vi.fn();
    const { element } = mount(layerWith({ tool: polygonTool, add }));
    drag(element, [
      [10, 10],
      [110, 10],
      [110, 60],
      [116, 60],
      [116, 54],
      [104, 54],
      [104, 110],
      [10, 110],
      [12, 12],
    ]);
    expect(add).toHaveBeenCalledTimes(1);
    const selector = add.mock.lastCall?.[1] as Selector | undefined;
    const geometry = selector?.geometry as { coordinates: number[][][] } | undefined;
    const ring = geometry?.coordinates[0] ?? [];
    expect(ring.some(([x = 0]) => x > 110.5)).toBe(false);
    expect(ring).toContainEqual([110, 54, 0]);
  });

  it("keeps an outline that crosses itself open, and says so until it changes", () => {
    const add = vi.fn();
    const sketch = vi.fn();
    const eight: [number, number, number][] = [
      [0, 0, 0],
      [100, 100, 0],
      [100, 0, 0],
      [0, 100, 0],
    ];
    const layer = (points: typeof eight) =>
      layerWith({ tool: polygonTool, sketches: [kept(points)], add, sketch });
    const drafts = new Drafts();
    const element = document.createElement("div");
    document.body.append(element);
    const shown = (points: typeof eight) => (
      <IntlProvider locale="en">
        <ShapeLayerContext.Provider value={layer(points)}>
          <ShapeOverlay view={view(element)} seriesId="s" assets={[]} drafts={drafts} />
        </ShapeLayerContext.Provider>
      </IntlProvider>
    );
    const { container, rerender } = render(shown(eight));
    const note = () => container.querySelector('[data-guide="shape-close-refused"]');
    expect(note()).toBeNull();
    // Enter, then a click on the first point: neither closes it, and no point is lost.
    act(() => drafts.active()?.finish());
    click(element, 0, 0);
    expect(add).not.toHaveBeenCalled();
    expect(sketch).not.toHaveBeenCalled();
    expect(note()?.getAttribute("role")).toBe("status");
    expect(note()?.textContent).toContain("Backspace");
    // Its last corner taken back, the note goes and the rest closes.
    rerender(shown(eight.slice(0, 3)));
    expect(note()).toBeNull();
    act(() => drafts.active()?.finish());
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("keeps a short scribble open, and a wobble shorter than the threshold a corner", () => {
    const add = vi.fn();
    const sketch = vi.fn();
    const { element } = mountOutline(layerWith({ tool: polygonTool, add, sketch }));
    // Out and back by a few pixels: no area to close.
    drag(element, along([0, 0], [6, 0], [0, 1]));
    expect(add).not.toHaveBeenCalled();
    // A 2-pixel wobble with a mouse is a click: one corner where it went down.
    const second = mountOutline(layerWith({ tool: polygonTool, add, sketch }));
    drag(second.element, [
      [50, 50],
      [51, 51],
      [52, 50],
    ]);
    expect(sketch).toHaveBeenLastCalledWith(series, "Polygon", [[50, 50, 0]], []);
  });

  it("gives a pen the finger's margin: a 6-pixel slide is a tap, 12 pixels a trace", () => {
    const sketch = vi.fn();
    const { element } = mountOutline(layerWith({ tool: polygonTool, sketch }));
    drag(element, along([50, 50], [56, 50]), "pen");
    expect(sketch).toHaveBeenLastCalledWith(series, "Polygon", [[50, 50, 0]], []);
    const other = mountOutline(layerWith({ tool: polygonTool, sketch }));
    drag(other.element, along([50, 50], [62, 50]), "pen");
    expect(sketch.mock.lastCall?.[3]).toEqual([[0, 2]]);
  });

  it("takes back a whole traced stretch with Backspace, and a corner at a time otherwise", () => {
    const sketch = vi.fn();
    const outline = kept(
      [
        [0, 0, 0],
        [40, 0, 0],
        [40, 20, 0],
        [40, 40, 0],
        [10, 40, 0],
      ],
      [[2, 5]],
    );
    const { drafts } = mountOutline(layerWith({ tool: polygonTool, sketch, sketches: [outline] }));
    act(() => drafts.active()?.back());
    expect(sketch).toHaveBeenLastCalledWith(
      series,
      "Polygon",
      [
        [0, 0, 0],
        [40, 0, 0],
      ],
      [],
    );
    // A corner clicked after the trace goes alone.
    const after = kept([...outline.points, [5, 30, 0]] as [number, number, number][], [[2, 5]]);
    const next = mountOutline(layerWith({ tool: polygonTool, sketch, sketches: [after] }));
    act(() => next.drafts.active()?.back());
    expect(sketch).toHaveBeenLastCalledWith(series, "Polygon", outline.points, [[2, 5]]);
  });

  it("draws a trace as it goes, and Escape drops the trace but keeps the outline", () => {
    const sketch = vi.fn();
    const outline = kept([
      [0, 0, 0],
      [40, 0, 0],
    ]);
    const { element, container, drafts } = mountOutline(
      layerWith({ tool: polygonTool, sketch, sketches: [outline] }),
    );
    act(() => element.dispatchEvent(pointer("pointerdown", 40, 0)));
    for (const point of along([40, 0], [40, 20])) {
      act(() => element.dispatchEvent(pointer("pointermove", ...point)));
    }
    const drawn = container.querySelector('[data-guide="shape-sketch"] polyline');
    expect(drawn?.getAttribute("points")?.split(" ").length).toBeGreaterThan(10);
    act(() => drafts.active()?.cancel());
    act(() => element.dispatchEvent(pointer("pointerup", 40, 20)));
    expect(sketch).not.toHaveBeenCalled();
    expect(drafts.active()?.drafting()).toBe(true);
  });
});

describe("ShapeOverlay, edits in progress", () => {
  const point: Selector = {
    space: "patient-LPS",
    frameOfReference: "series",
    geometry: { type: "Point", coordinates: [2, 3, 0] },
  } as Selector;
  const shape = {
    key: "p",
    taskId: "landmarks",
    target: series,
    selector: point,
    color: "#E5484D",
    label: "Spine",
    editable: true,
    own: true,
  };

  const drag = (container: HTMLElement) => {
    const circle = container.querySelector('[data-guide="shape"] circle') as Element;
    const svg = container.querySelector('[data-guide="shape-overlay"]') as Element;
    act(() => circle.dispatchEvent(pointer("pointerdown", 2, 3)));
    act(() => svg.dispatchEvent(pointer("pointermove", 12, 3)));
    return svg;
  };

  it("keeps a move whose pointer is cancelled", () => {
    const change = vi.fn();
    const { container } = mount(layerWith({ shapes: [shape], change }));
    const svg = drag(container);
    act(() => svg.dispatchEvent(pointer("pointercancel", 12, 3, -1)));
    expect(change).toHaveBeenCalledTimes(1);
    const [key, selector] = change.mock.calls[0] ?? [];
    expect(key).toBe("p");
    const moved = (selector as Selector).geometry as { coordinates?: number[] } | undefined;
    expect(moved?.coordinates).toEqual([12, 3, 0]);
  });

  it("keeps a move in progress when the page is hidden", () => {
    const change = vi.fn();
    const { container } = mount(layerWith({ shapes: [shape], change }));
    drag(container);
    act(() => window.dispatchEvent(new Event("pagehide")));
    expect(change).toHaveBeenCalledTimes(1);
  });

  it("hands a wheel over a shape to the viewport's element, which may cancel it", () => {
    const { element, container } = mount(layerWith({ shapes: [shape] }));
    const heard: WheelEvent[] = [];
    element.addEventListener("wheel", (event) => {
      heard.push(event);
      event.preventDefault();
    });
    const circle = container.querySelector('[data-guide="shape"] circle') as Element;
    const wheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 100,
      clientX: 2,
      clientY: 3,
      ctrlKey: true,
    });
    act(() => circle.dispatchEvent(wheel));
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ deltaY: 100, clientX: 2, clientY: 3, ctrlKey: true });
    expect(wheel.defaultPrevented).toBe(true);
  });
});

describe("ShapeOverlay, edits without dragging", () => {
  const box: Selector = {
    space: "patient-LPS",
    frameOfReference: "series",
    geometry: { type: "Box", min: [10, 10, 0], max: [20, 30, 0] },
  } as Selector;
  const square: Selector = {
    space: "patient-LPS",
    frameOfReference: "series",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [0, 0, 0],
          [40, 0, 0],
          [40, 40, 0],
          [0, 40, 0],
          [0, 0, 0],
        ],
      ],
    },
  } as Selector;
  const shapeOf = (key: string, selector: Selector) => ({
    key,
    taskId: "t",
    target: series,
    selector,
    color: "#0091FF",
    label: "Lesion",
    editable: true,
    own: true,
  });
  const click = (target: Element, x: number, y: number) => {
    act(() => target.dispatchEvent(pointer("pointerdown", x, y)));
    const svg = target.closest('[data-guide="shape-overlay"]') ?? target;
    act(() => svg.dispatchEvent(pointer("pointerup", x, y)));
  };
  const geometryOf = (call: unknown[] | undefined) => (call?.[1] as Selector | undefined)?.geometry;

  function mountWith(layer: ShapeLayer, drafts = new Drafts()) {
    const element = document.createElement("div");
    document.body.append(element);
    const result = render(
      <IntlProvider locale="en">
        <ShapeLayerContext.Provider value={layer}>
          <ShapeOverlay view={view(element)} seriesId="s" assets={[]} drafts={drafts} />
        </ShapeLayerContext.Provider>
      </IntlProvider>,
    );
    return { element, drafts, ...result };
  }

  it("moves a box by its centre handle: a click picks it, the next click puts it", () => {
    const change = vi.fn();
    const { element, container } = mountWith(
      layerWith({ shapes: [shapeOf("b", box)], selected: "b", change }),
    );
    const centre = container.querySelector('[data-guide="shape-centre"]') as Element;
    click(centre, 15, 20);
    expect(container.querySelector('[data-guide="shape"]')?.getAttribute("data-picked")).toBe(
      "centre",
    );
    expect(change).not.toHaveBeenCalled();
    act(() => element.dispatchEvent(pointer("pointerdown", 50, 60)));
    expect(change).toHaveBeenCalledTimes(1);
    expect(geometryOf(change.mock.calls[0])).toEqual({
      type: "Box",
      min: [45, 50, 0],
      max: [55, 70, 0],
    });
  });

  it("moves one corner by two clicks, and a second click on the handle drops it", () => {
    const change = vi.fn();
    const { element, container } = mountWith(
      layerWith({ shapes: [shapeOf("b", box)], selected: "b", change }),
    );
    const corner = () => container.querySelectorAll('[data-guide="shape-handle"]')[2] as Element;
    click(corner(), 20, 30);
    click(corner(), 20, 30);
    expect(container.querySelector('[data-picked="true"]')).toBeNull();
    click(corner(), 20, 30);
    act(() => element.dispatchEvent(pointer("pointerdown", 25, 35)));
    expect(geometryOf(change.mock.calls[0])).toEqual({
      type: "Box",
      min: [10, 10, 0],
      max: [25, 35, 0],
    });
  });

  it("makes the selected shape's handles focusable buttons, and the focus follows the pick", () => {
    const change = vi.fn();
    const { container, drafts } = mountWith(
      layerWith({ shapes: [shapeOf("b", box)], selected: "b", change }),
    );
    const svg = container.querySelector('[data-guide="shape-overlay"]') as SVGSVGElement;
    expect(svg.getAttribute("aria-hidden")).toBeNull();
    expect(container.querySelector('[data-guide="shapes-on-view"]')?.textContent).toBe(
      "1 shape: Lesion",
    );
    const handles = [...container.querySelectorAll<SVGElement>('[role="button"]')];
    expect(handles.map((handle) => handle.getAttribute("aria-label"))).toEqual([
      "Point 1 of Lesion",
      "Point 2 of Lesion",
      "Point 3 of Lesion",
      "Point 4 of Lesion",
      "Centre of Lesion",
    ]);
    expect(handles.every((handle) => handle.getAttribute("tabindex") === "0")).toBe(true);
    // Reaching a corner from the keyboard picks it; the arrows then move it alone.
    act(() => handles[1]?.focus());
    expect(handles[1]?.getAttribute("aria-pressed")).toBe("true");
    act(() => drafts.editor()?.nudge(1, 0));
    expect(geometryOf(change.mock.calls[0])).toEqual({
      type: "Box",
      min: [10, 10, 0],
      max: [21, 30, 0],
    });
    // `.` picks the next handle, which takes the focus.
    act(() => drafts.editor()?.cycle(1));
    const third = container.querySelector('[data-handle="2"]');
    expect(document.activeElement).toBe(third);
  });

  it("hides shapes that are not selected from screen readers, but says they are there", () => {
    const { container } = mountWith(layerWith({ shapes: [shapeOf("b", box)], selected: null }));
    const svg = container.querySelector('[data-guide="shape-overlay"]') as SVGSVGElement;
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector('[role="button"]')).toBeNull();
    expect(container.querySelector('[data-guide="shapes-on-view"]')).not.toBeNull();
  });

  it("nudges the selected shape with the keys, and reports that it can", () => {
    const change = vi.fn();
    const { drafts } = mountWith(layerWith({ shapes: [shapeOf("b", box)], selected: "b", change }));
    expect(drafts.isEditing()).toBe(true);
    act(() => drafts.editor()?.nudge(0, -10));
    expect(geometryOf(change.mock.calls[0])).toEqual({
      type: "Box",
      min: [10, 0, 0],
      max: [20, 20, 0],
    });
    // Picking a corner with the keys nudges it alone.
    act(() => drafts.editor()?.cycle(1));
    act(() => drafts.editor()?.nudge(1, 0));
    expect(geometryOf(change.mock.calls[1])).toEqual({
      type: "Box",
      min: [11, 10, 0],
      max: [20, 30, 0],
    });
  });

  it("lets a stroke of another tool (a brush) pass over shapes", () => {
    const layer = layerWith({ shapes: [shapeOf("b", box)], selected: "b" });
    const element = document.createElement("div");
    document.body.append(element);
    const shell = { annotationTool: { disarm: () => {} } } as unknown as ShellContextValue;
    const { container } = render(
      <IntlProvider locale="en">
        <ShellContext.Provider value={shell}>
          <ShapeLayerContext.Provider value={layer}>
            <ShapeOverlay view={view(element)} seriesId="s" assets={[]} drafts={new Drafts()} />
          </ShapeLayerContext.Provider>
        </ShellContext.Provider>
      </IntlProvider>,
    );
    const shape = container.querySelector('[data-guide="shape"]');
    expect(shape).not.toBeNull();
    const parts = [...(shape?.querySelectorAll<SVGElement>("[style]") ?? [])];
    expect(parts.length).toBeGreaterThan(0);
    expect(parts.every((part) => part.style.pointerEvents === "none")).toBe(true);
  });

  it("does not edit with a tool armed: the arrows stay the viewer's", () => {
    const { drafts } = mountWith(
      layerWith({ shapes: [shapeOf("b", box)], selected: "b", tool: polygonTool }),
    );
    expect(drafts.isEditing()).toBe(false);
  });

  it("removes a picked polygon vertex, never below three", () => {
    const change = vi.fn();
    const triangle: Selector = {
      ...square,
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0, 0],
            [40, 0, 0],
            [0, 40, 0],
            [0, 0, 0],
          ],
        ],
      },
    } as Selector;
    const { drafts } = mountWith(
      layerWith({ shapes: [shapeOf("q", square), shapeOf("t", triangle)], selected: "q", change }),
    );
    act(() => drafts.editor()?.cycle(1));
    act(() => drafts.editor()?.cycle(1));
    expect(drafts.picker()?.removePicked()).toBe(true);
    expect(geometryOf(change.mock.calls[0])).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [0, 0, 0],
          [40, 40, 0],
          [0, 40, 0],
          [0, 0, 0],
        ],
      ],
    });
  });

  it("leaves an outline as it was when a corner's move or removal would make it cross itself", () => {
    const change = vi.fn();
    const refused = (container: HTMLElement) =>
      container.querySelector('[data-guide="shape-edit-refused"]')?.getAttribute("data-reason");
    const dart: Selector = {
      ...square,
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0, 0],
            [100, 0, 0],
            [100, 100, 0],
            [50, 40, 0],
            [40, 10, 0],
            [0, 100, 0],
            [0, 0, 0],
          ],
        ],
      },
    } as Selector;
    const { container, drafts } = mountWith(
      layerWith({ shapes: [shapeOf("d", dart)], selected: "d", change }),
    );
    const svg = container.querySelector('[data-guide="shape-overlay"]') as Element;
    const corner = container.querySelector('[data-guide="shape-handle"]') as Element;
    // Dragged over the opposite side.
    act(() => corner.dispatchEvent(pointer("pointerdown", 0, 0)));
    act(() => svg.dispatchEvent(pointer("pointermove", 60, 80)));
    act(() => svg.dispatchEvent(pointer("pointerup", 60, 80)));
    expect(change).not.toHaveBeenCalled();
    expect(refused(container)).toBe("editCrossing");
    expect(container.querySelector("[data-picked]")).toBeNull();
    // A move that keeps it simple is applied, and the note goes.
    act(() => corner.dispatchEvent(pointer("pointerdown", 0, 0)));
    act(() => svg.dispatchEvent(pointer("pointermove", 10, 0)));
    act(() => svg.dispatchEvent(pointer("pointerup", 10, 0)));
    expect(change).toHaveBeenCalledTimes(1);
    expect(refused(container)).toBeUndefined();
    // Without its first corner, the side between its neighbours would run over the notch.
    act(() => drafts.editor()?.cycle(1));
    act(() => {
      expect(drafts.picker()?.removePicked()).toBe(true);
    });
    expect(change).toHaveBeenCalledTimes(1);
    expect(refused(container)).toBe("editCrossing");
    // Still picked: Delete again does not remove the shape.
    expect(drafts.picker()).toBeDefined();
  });

  it("writes the selected shape's name clear of its move handle, whatever its size", () => {
    const boxOf = (size: number) =>
      ({
        ...box,
        geometry: { type: "Box", min: [100, 100, 0], max: [100 + size, 100 + size, 0] },
      }) as Selector;
    for (const size of [8, 30, 60, 200]) {
      const shape = { ...shapeOf("b", boxOf(size)), caption: "Lesion" };
      const at = (selected: string | null) => {
        const { container, unmount } = mountWith(layerWith({ shapes: [shape], selected }));
        const label = container.querySelector('[data-guide="shape-label"]') as Element;
        const y = Number(label.getAttribute("y"));
        const height = Number(label.getAttribute("font-size"));
        unmount();
        return { top: y - height / 2, bottom: y + height / 2, middle: y };
      };
      const centre = 100 + size / 2;
      // Not selected, no handle: at the centre.
      expect(at(null).middle).toBe(centre);
      // The handle reaches about 7 px from the centre, the corners' 5 from the bottom side.
      const { top, bottom } = at("b");
      expect(top, `${size} px`).toBeGreaterThan(centre + 7);
      const side = 100 + size;
      expect(bottom < side - 5 || top > side + 5, `${size} px`).toBe(true);
    }
  });

  it("cuts a hole with the hole tool, and refuses one outside the polygon", () => {
    const cut = vi.fn();
    const sketch = vi.fn();
    const holeTool = { ...polygonTool, taskId: "t", hole: "q" };
    const kept = (points: [number, number, number][]): ShapeSketch => ({
      key: "h",
      taskId: "t",
      target: series,
      geometry: "Polygon",
      points,
      color: "#0091FF",
      label: "Lesion",
      hole: "q",
    });
    const layer = (points: [number, number, number][]) =>
      layerWith({
        shapes: [shapeOf("q", square)],
        selected: "q",
        tool: holeTool,
        sketches: [kept(points)],
        sketch,
        cut,
      });
    const { element, drafts, container, rerender } = mountWith(
      layer([
        [50, 50, 0],
        [60, 50, 0],
        [55, 60, 0],
      ]),
    );
    act(() => drafts.active()?.finish());
    expect(cut).not.toHaveBeenCalled();
    expect(container.querySelector('[data-guide="shape-close-refused"]')).not.toBeNull();
    rerender(
      <IntlProvider locale="en">
        <ShapeLayerContext.Provider
          value={layer([
            [10, 10, 0],
            [20, 10, 0],
            [15, 20, 0],
          ])}
        >
          <ShapeOverlay view={view(element)} seriesId="s" assets={[]} drafts={drafts} />
        </ShapeLayerContext.Provider>
      </IntlProvider>,
    );
    act(() => drafts.active()?.finish());
    expect(cut).toHaveBeenCalledTimes(1);
    const rings = (geometryOf(cut.mock.calls[0]) as { coordinates: unknown[] }).coordinates;
    expect(rings).toHaveLength(2);
  });

  it("places the armed shape at the centre of the view", () => {
    const add = vi.fn();
    const disarm = vi.fn();
    const pointTool = { ...polygonTool, geometry: "Point" as const, kind: "point" as const };
    const element = document.createElement("div");
    Object.defineProperty(element, "clientWidth", { value: 200 });
    Object.defineProperty(element, "clientHeight", { value: 100 });
    document.body.append(element);
    const drafts = new Drafts();
    render(
      <IntlProvider locale="en">
        <ShapeLayerContext.Provider value={layerWith({ tool: pointTool, add, disarm })}>
          <ShapeOverlay view={view(element)} seriesId="s" assets={[]} drafts={drafts} />
        </ShapeLayerContext.Provider>
      </IntlProvider>,
    );
    act(() => {
      expect(drafts.place()).toBe(true);
    });
    expect(add).toHaveBeenCalledWith(
      series,
      {
        space: "patient-LPS",
        frameOfReference: "series",
        geometry: { type: "Point", coordinates: [100, 50, 0] },
      },
      undefined,
    );
    expect(disarm).toHaveBeenCalled();
  });
});

describe("ShapeOverlay, redrawing a stretch of the selected polygon", () => {
  const square: Selector = {
    space: "patient-LPS",
    frameOfReference: "series",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [0, 0, 0],
          [40, 0, 0],
          [40, 40, 0],
          [0, 40, 0],
          [0, 0, 0],
        ],
      ],
    },
  } as Selector;
  const outline = {
    key: "q",
    taskId: "outline",
    target: series,
    selector: square,
    color: "#0091FF",
    label: "Lesion",
    editable: true,
    own: true,
  };
  const geometryOf = (call: unknown[] | undefined) => (call?.[1] as Selector | undefined)?.geometry;

  function mountWith(
    layer: ShapeLayer,
    shapeView?: (element: HTMLDivElement) => ShapeView,
    assets: readonly ViewerAsset[] = [],
  ) {
    const element = document.createElement("div");
    document.body.append(element);
    const drafts = new Drafts();
    const result = render(
      <IntlProvider locale="en">
        <ShapeLayerContext.Provider value={layer}>
          <ShapeOverlay
            view={(shapeView ?? view)(element)}
            seriesId="s"
            assets={assets}
            drafts={drafts}
          />
        </ShapeLayerContext.Provider>
      </IntlProvider>,
    );
    return { element, drafts, ...result };
  }
  const stroke = (element: HTMLElement, points: [number, number][]) => {
    const [first = [0, 0], ...rest] = points;
    act(() => element.dispatchEvent(pointer("pointerdown", ...first)));
    for (const point of rest) act(() => element.dispatchEvent(pointer("pointermove", ...point)));
    const last = rest.at(-1) ?? first;
    act(() => element.dispatchEvent(pointer("pointerup", ...last)));
  };

  it("replaces the shorter stretch between a stroke's ends on the outline, simplified", () => {
    const change = vi.fn();
    const sketch = vi.fn();
    const { element } = mountWith(
      layerWith({
        shapes: [outline],
        selected: "q",
        tool: polygonTool,
        change,
        sketch,
        magnetic: false,
      }),
    );
    // From the top edge (a few pixels off it) to the right one, cutting the corner.
    stroke(element, [
      [20, 3],
      [23, 3],
      [26, 6],
      [30, 10],
      [34, 14],
      [38, 18],
      [41, 21],
    ]);
    expect(sketch).not.toHaveBeenCalled();
    expect(change).toHaveBeenCalledTimes(1);
    expect(change.mock.calls[0]?.[0]).toBe("q");
    expect(geometryOf(change.mock.calls[0])).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [20, 0, 0],
          [40, 21, 0],
          [40, 40, 0],
          [0, 40, 0],
          [0, 0, 0],
          [20, 0, 0],
        ],
      ],
    });
  });

  it("drops a stroke that does not end on the outline, and says so", () => {
    const change = vi.fn();
    const { element, container } = mountWith(
      layerWith({ shapes: [outline], selected: "q", tool: polygonTool, change, magnetic: false }),
    );
    stroke(element, [
      [20, 0],
      [20, 10],
      [20, 20],
    ]);
    expect(change).not.toHaveBeenCalled();
    const notice = container.querySelector('[data-guide="shape-edit-refused"]');
    expect(notice?.getAttribute("role")).toBe("status");
    expect(notice?.getAttribute("data-reason")).toBe("redrawMissed");
  });

  it("refuses a stroke that would make the outline cross itself", () => {
    const change = vi.fn();
    const { element, container } = mountWith(
      layerWith({ shapes: [outline], selected: "q", tool: polygonTool, change, magnetic: false }),
    );
    // From the top edge down through the shape, out across the bottom edge and back to the top.
    stroke(element, [
      [5, 0],
      [5, 25],
      [5, 50],
      [35, 50],
      [35, 25],
      [35, 0],
    ]);
    expect(change).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-guide="shape-edit-refused"]')?.getAttribute("data-reason"),
    ).toBe("redrawCrossing");
  });

  it("keeps a click on the outline a vertex of a new polygon, and other strokes as they were", () => {
    const change = vi.fn();
    const sketch = vi.fn();
    const { element } = mountWith(
      layerWith({ shapes: [outline], selected: "q", tool: polygonTool, change, sketch }),
    );
    stroke(element, [[20, 1]]);
    expect(sketch).toHaveBeenLastCalledWith(series, "Polygon", [[20, 1, 0]], []);
    // Far from the outline: the start of a new outline too (a trace).
    stroke(element, [
      [20, 20],
      [25, 25],
    ]);
    expect(sketch).toHaveBeenCalledTimes(2);
    expect(change).not.toHaveBeenCalled();
  });

  it("does not redraw a polygon that is not selected, or with another tool", () => {
    const change = vi.fn();
    const path: [number, number][] = [
      [20, 0],
      [30, 10],
      [40, 20],
    ];
    const a = mountWith(layerWith({ shapes: [outline], tool: polygonTool, change }));
    stroke(a.element, path);
    const box = { ...polygonTool, geometry: "Box" as const, kind: "box" as const };
    const b = mountWith(layerWith({ shapes: [outline], selected: "q", tool: box, change }));
    stroke(b.element, path);
    expect(change).not.toHaveBeenCalled();
  });

  it("shows the stroke while it is drawn, and Escape drops it", () => {
    const change = vi.fn();
    const { element, container, drafts } = mountWith(
      layerWith({ shapes: [outline], selected: "q", tool: polygonTool, change, magnetic: false }),
    );
    act(() => element.dispatchEvent(pointer("pointerdown", 20, 0)));
    act(() => element.dispatchEvent(pointer("pointermove", 30, 10)));
    const drawn = container.querySelector('[data-guide="shape-redraw"]');
    expect(drawn?.getAttribute("data-points")).toBe("20,0 30,10");
    expect(drafts.active()).toBeDefined();
    act(() => drafts.active()?.cancel());
    expect(container.querySelector('[data-guide="shape-redraw"]')).toBeNull();
    act(() => element.dispatchEvent(pointer("pointermove", 40, 20)));
    act(() => element.dispatchEvent(pointer("pointerup", 40, 20)));
    expect(change).not.toHaveBeenCalled();
  });

  it("magnetic: the stroke follows the image's edge, on a picture", () => {
    // A 60 × 60 colour picture: a bright square from pixel 20 to 39 on a dark ground. The
    // outline's right side is off, at 45; the reader's stroke wobbles between 41 and 43.
    const size = 60;
    const rgb = new Uint8Array(size * size * 3);
    for (let y = 20; y < 40; y++) {
      for (let x = 20; x < 40; x++) rgb.fill(220, (y * size + x) * 3, (y * size + x) * 3 + 3);
    }
    const identity = {
      toWorld: ([x, y]: readonly [number, number]) => [x, y, 0] as [number, number, number],
      fromWorld: ([x, y]: readonly number[]) => [x ?? 0, y ?? 0] as [number, number],
    };
    const picture = (element: HTMLDivElement): ShapeView =>
      ({
        ...view(element),
        name: "stack",
        patient: false,
        viewport: {
          ...view(element).viewport,
          getCornerstoneImage: () => ({
            columns: size,
            rows: size,
            color: true,
            getPixelData: () => rgb,
          }),
          getProperties: () => ({}),
        },
        image: () => ({ assetId: "a", frame: 0, pixels: identity, size: [size, size] }),
      }) as unknown as ShapeView;
    const selector = {
      space: "pixel",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [20, 20],
            [45, 20],
            [45, 39],
            [20, 39],
            [20, 20],
          ],
        ],
      },
    } as Selector;
    const change = vi.fn();
    const { element } = mountWith(
      layerWith({
        shapes: [{ ...outline, target: { kind: "asset", id: "a" }, selector }],
        selected: "q",
        tool: { ...polygonTool, level: "asset" },
        change,
      }),
      picture,
      [{ id: "a" } as ViewerAsset],
    );
    act(() => element.dispatchEvent(pointer("pointerdown", 33, 20)));
    for (const point of [
      [37, 22],
      [41, 25],
      [43, 30],
      [41, 35],
      [37, 38],
      [33, 39],
    ] as [number, number][]) {
      act(() => element.dispatchEvent(pointer("pointermove", point[0], point[1])));
    }
    act(() => element.dispatchEvent(pointer("pointerup", 33, 39)));
    expect(change).toHaveBeenCalledTimes(1);
    const ring = (geometryOf(change.mock.calls[0]) as { coordinates: number[][][] })
      .coordinates[0] as number[][];
    // The right side now runs on the square's edge (pixels 39 and 40), with few points.
    expect(ring.length).toBeLessThan(12);
    expect(Math.max(...ring.map(([x = 0]) => x))).toBeLessThanOrEqual(40.5);
    expect(ring).toContainEqual([39, 21]);
    expect(ring).toContainEqual([39, 38]);
  });
});

describe("ShapeOverlay, the area to annotate", () => {
  const image = {
    assetId: "a",
    frame: 0,
    pixels: {
      toWorld: ([x, y]: readonly [number, number]) => [x, y, 0] as const,
      fromWorld: ([x, y]: readonly number[]) => [x ?? 0, y ?? 0] as const,
    },
  };
  const areaBox = (key: string, asset: string, min: number[], max: number[]) => ({
    key,
    target: { kind: "asset" as const, id: asset },
    selector: { space: "pixel", geometry: { type: "Box", min, max } } as Selector,
  });

  function mountPicture(layer: ShapeLayer, change: Partial<ShapeView> = {}) {
    const element = document.createElement("div");
    Object.defineProperty(element, "clientWidth", { value: 200 });
    Object.defineProperty(element, "clientHeight", { value: 100 });
    const picture = { ...view(element), image: () => image, patient: false, ...change };
    return render(
      <IntlProvider locale="en">
        <ShapeLayerContext.Provider value={layer}>
          <ShapeOverlay
            view={picture as ShapeView}
            seriesId="s"
            assets={[{ id: "a" }, { id: "b" }] as unknown as ViewerAsset[]}
            drafts={new Drafts()}
          />
        </ShapeLayerContext.Provider>
      </IntlProvider>,
    );
  }

  it("dims what is outside it on the image shown, and frames it", () => {
    const views = new AreaViews();
    const centreOn = vi.fn();
    const area = {
      shapes: [
        areaBox("one", "a", [10, 20], [50, 40]),
        areaBox("two", "a", [60, 20], [70, 60]),
        areaBox("other image", "b", [0, 0], [5, 5]),
      ],
      shown: true,
      views,
    };
    const { container } = mountPicture(layerWith({ area }), { centreOn });
    const shade = container.querySelector('[data-guide="area-shade"]');
    expect(shade?.getAttribute("data-shapes")).toBe("2");
    // Everything it draws goes through a mask that cuts the area out.
    const mask = shade?.querySelector("mask");
    expect(mask?.querySelectorAll('path[fill="black"]')).toHaveLength(2);
    expect(shade?.querySelector("g")?.getAttribute("mask")).toBe(`url(#${mask?.id})`);
    // It takes no press: nothing in it is a shape.
    expect(container.querySelector('[data-guide="shape"]')).toBeNull();
    // Both boxes together, 60 by 40, in a view of 200 by 100.
    expect(views.frame()).toBe(true);
    const [centre, factor] = centreOn.mock.calls[0] ?? [];
    expect(centre).toEqual([40, 40]);
    expect(factor).toBeCloseTo(2.3);
  });

  it("draws nothing while hidden, nor on an image without one", () => {
    const views = new AreaViews();
    const shapes = [areaBox("one", "a", [10, 20], [50, 40])];
    const hidden = mountPicture(layerWith({ area: { shapes, shown: false, views } }));
    expect(hidden.container.querySelector('[data-guide="area-shade"]')).toBeNull();
    hidden.unmount();
    const elsewhere = [areaBox("one", "b", [10, 20], [50, 40])];
    const { container } = mountPicture(
      layerWith({ area: { shapes: elsewhere, shown: true, views } }),
      { centreOn: vi.fn() },
    );
    expect(container.querySelector('[data-guide="area-shade"]')).toBeNull();
    expect(views.frame()).toBe(false);
  });

  it("holds on every plane of a slide, and on no other slide", () => {
    const area = {
      shapes: [
        areaBox("one", "a", [10, 20], [50, 40]),
        areaBox("another slide's", "elsewhere", [10, 20], [50, 40]),
      ],
      shown: true,
      views: new AreaViews(),
    };
    const { container } = mountPicture(layerWith({ area }), {
      seriesImage: true,
      image: () => ({ ...image, frame: 3 }) as never,
    });
    const shade = container.querySelector('[data-guide="area-shade"]');
    expect(shade?.getAttribute("data-shapes")).toBe("1");
  });
});
