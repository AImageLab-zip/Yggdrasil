// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import {
  Labelmap,
  type LabelmapDiff,
  type LabelmapLayer,
  LabelmapLayerContext,
  PointerValue,
  type SegmentationTool,
} from "@yggdrasil/viewer-shell";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Vec3, worldToIndex } from "../src/geometry.ts";
import {
  ImageLabelmapOverlay,
  imageMasks,
  LabelmapOverlay,
  maskAlpha,
  maskImages,
  maskPixels,
  type PixelSampler,
  type Sampler,
  strokeCentre,
} from "../src/LabelmapOverlay.tsx";
import type { ShapeView } from "../src/ShapeOverlay.tsx";
import { pixelFrame } from "../src/shapes.ts";
import { MIN_PRESSURE_SCALE, StrokePressure } from "../src/touch.ts";

// The overlay listens to two Cornerstone events; nothing else of Cornerstone runs here.
vi.mock("@cornerstonejs/core", () => ({
  Enums: { Events: { CAMERA_MODIFIED: "camera-modified", IMAGE_RENDERED: "image-rendered" } },
}));

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

afterEach(cleanup);

const geometry = {
  dimensions: [8, 8, 1] as [number, number, number],
  spacing: [1, 1, 1] as [number, number, number],
  origin: [0, 0, 0] as [number, number, number],
  direction: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ] as [[number, number, number], [number, number, number], [number, number, number]],
};

/** A view whose canvas pixel (x, y) is world (x, y, 0) mm. */
function view(element: HTMLDivElement): ShapeView {
  return {
    name: "axial",
    viewport: {
      element,
      canvasToWorld: ([x, y]: [number, number]) => [x, y, 0],
      worldToCanvas: ([x, y]: [number, number, number]) => [x, y],
      getCamera: () => ({ viewPlaneNormal: [0, 0, 1] }),
    },
    image: () => null,
    half: () => 0.5,
    patient: true,
  } as unknown as ShapeView;
}

function pointer(
  type: string,
  x: number,
  y: number,
  button: number,
  extra: { pointerId?: number; pointerType?: string; isPrimary?: boolean; pressure?: number } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button,
  });
  const { pointerId = 1, ...rest } = extra;
  Object.defineProperty(event, "pointerId", { value: pointerId });
  for (const [name, value] of Object.entries(rest)) Object.defineProperty(event, name, { value });
  return event;
}

/** A touch event of `fingers` touches, which bubbles. */
function touch(type: string, fingers: number): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: { length: fingers } });
  return event;
}

describe("LabelmapOverlay", () => {
  it("says why the brush paints nothing: the armed mask is one image's, not the volume's", () => {
    const mine = {
      key: "mine",
      seriesId: "s",
      labelmap: Labelmap.empty(geometry, 1),
      segments: [{ value: 1, color: "#E5484D", label: "Core" }],
      editable: true,
      own: true,
    };
    const tool = { key: "mine", value: 1, color: "#E5484D", label: "Core", mode: "brush", size: 1 };
    const note = (assetId?: string) => {
      const layer = {
        labelmaps: [{ ...mine, ...(assetId && { assetId }) }],
        tool: { ...tool, range: {} },
        opacity: 0.55,
        geometry: () => {},
        stroke: () => {},
        disarm: () => {},
      } as LabelmapLayer;
      const { container } = render(
        <IntlProvider locale="en" onError={() => {}}>
          <LabelmapLayerContext.Provider value={layer}>
            <LabelmapOverlay
              view={view(document.createElement("div"))}
              seriesId="s"
              sample={null}
            />
          </LabelmapLayerContext.Provider>
        </IntlProvider>,
      );
      return container.querySelector('[data-guide="labelmap-cannot-paint"]')?.textContent;
    };
    expect(note()).toBeUndefined();
    expect(note("slice-3")).toBe("Masks of single images: use the stack layout.");
  });

  it("commits a cancelled stroke: what it painted is kept and recorded", () => {
    const labelmap = Labelmap.empty(geometry, 1);
    const strokes: { key: string; diff: LabelmapDiff }[] = [];
    const layer: LabelmapLayer = {
      labelmaps: [
        {
          key: "mine",
          seriesId: "s",
          labelmap,
          segments: [{ value: 1, color: "#E5484D", label: "Core" }],
          editable: true,
          own: true,
        },
      ],
      tool: {
        key: "mine",
        value: 1,
        color: "#E5484D",
        label: "Core",
        mode: "brush",
        size: 1,
        range: {},
      },
      opacity: 0.55,
      geometry: () => {},
      stroke: (key, diff) => strokes.push({ key, diff }),
      disarm: () => {},
    };
    const element = document.createElement("div");
    document.body.append(element);
    render(
      <LabelmapLayerContext.Provider value={layer}>
        <LabelmapOverlay view={view(element)} seriesId="s" sample={null} />
      </LabelmapLayerContext.Provider>,
    );
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 2, 3, 0));
      element.dispatchEvent(pointer("pointermove", 4, 3, -1));
    });
    expect(labelmap.voxels[2 + 8 * 3]).toBe(1);
    // A touch the browser takes over, a pen leaving: `pointercancel`, whose button is -1.
    act(() => {
      element.dispatchEvent(pointer("pointercancel", 4, 3, -1));
    });
    expect(strokes).toHaveLength(1);
    expect(strokes[0]?.key).toBe("mine");
    expect(labelmap.voxels[4 + 8 * 3]).toBe(1);
  });
  /** An 8 × 8 mask (1 mm voxels) over a view of canvas pixel = 1 mm, with `tool` armed. */
  const armedVolume = (
    tool: Partial<SegmentationTool> = {},
    sample: Sampler | null = null,
    extra: Partial<LabelmapLayer> = {},
  ) => {
    const labelmap = Labelmap.empty(geometry, 2);
    const strokes: LabelmapDiff[] = [];
    const layer: LabelmapLayer = {
      labelmaps: [
        { key: "mine", seriesId: "s", labelmap, segments: [], editable: true, own: true },
      ],
      tool: {
        key: "mine",
        value: 1,
        color: "#E5484D",
        label: "Core",
        mode: "brush",
        size: 1,
        range: {},
        ...tool,
      },
      opacity: 0.55,
      geometry: () => {},
      stroke: (_key, diff) => strokes.push(diff),
      disarm: () => {},
      ...extra,
    };
    const element = document.createElement("div");
    const canvas = document.createElement("canvas");
    element.append(canvas);
    document.body.append(element);
    render(
      <LabelmapLayerContext.Provider value={layer}>
        <LabelmapOverlay view={view(element)} seriesId="s" sample={sample} />
      </LabelmapLayerContext.Provider>,
    );
    const painted = (value = 1) => [...labelmap.voxels].filter((v) => v === value).length;
    return { element, canvas, labelmap, strokes, painted };
  };

  it("keeps one finger's touches from Cornerstone while armed; two fingers reach it", () => {
    const { element, canvas } = armedVolume();
    const seen: number[] = [];
    // Cornerstone listens on the viewport element, after the overlay's capture-phase guard.
    element.addEventListener("touchstart", (event) =>
      seen.push((event as unknown as { touches: { length: number } }).touches.length),
    );
    element.addEventListener("touchmove", () => seen.push(-1));
    act(() => {
      canvas.dispatchEvent(touch("touchstart", 1));
      canvas.dispatchEvent(touch("touchmove", 1));
      canvas.dispatchEvent(touch("touchstart", 2));
      canvas.dispatchEvent(touch("touchmove", 2));
    });
    expect(seen).toEqual([2, -1]);
  });

  it("paints with one finger, and drops the stroke when a second finger starts a pinch", () => {
    const { element, painted, strokes } = armedVolume({ size: 3 });
    const finger = { pointerType: "touch", isPrimary: true, pointerId: 7 };
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 2, 2, 0, finger));
      element.dispatchEvent(pointer("pointermove", 4, 2, -1, finger));
    });
    expect(painted()).toBeGreaterThan(0);
    act(() => {
      element.dispatchEvent(
        pointer("pointerdown", 6, 6, 0, { pointerType: "touch", isPrimary: false, pointerId: 8 }),
      );
      element.dispatchEvent(pointer("pointermove", 5, 2, -1, finger));
      element.dispatchEvent(pointer("pointerup", 5, 2, 0, finger));
      element.dispatchEvent(
        pointer("pointerup", 6, 6, 0, { pointerType: "touch", isPrimary: false, pointerId: 8 }),
      );
    });
    expect(painted()).toBe(0);
    expect(strokes).toHaveLength(0);
    // Once both fingers are up, one finger paints again.
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 2, 2, 0, finger));
      element.dispatchEvent(pointer("pointerup", 2, 2, 0, finger));
    });
    expect(strokes).toHaveLength(1);
  });

  it("scales the disc with a pen's pressure, within the set diameter", () => {
    const press = (pressure: number) => {
      const { element, painted } = armedVolume({ size: 6 });
      act(() => {
        element.dispatchEvent(pointer("pointerdown", 4, 4, 0, { pointerType: "pen", pressure }));
        element.dispatchEvent(pointer("pointerup", 4, 4, 0, { pointerType: "pen", pressure }));
      });
      cleanup();
      return painted();
    };
    const full = press(1);
    const light = press(0.1);
    // A pen without pressure (0.5 throughout) paints the set diameter, as a mouse does.
    expect(press(0.5)).toBe(full);
    expect(light).toBeGreaterThan(0);
    expect(light).toBeLessThan(full / 4);
  });

  it("fills an outline on the plane shown, nothing on a cancelled pointer", () => {
    const { element, labelmap, painted, strokes } = armedVolume({ mode: "rectangle" });
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 1, 2, 0));
      element.dispatchEvent(pointer("pointermove", 3, 4, -1));
      element.dispatchEvent(pointer("pointercancel", 3, 4, -1));
    });
    expect(painted()).toBe(0);
    expect(strokes).toHaveLength(0);
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 1, 2, 0));
      element.dispatchEvent(pointer("pointermove", 3, 4, -1));
      element.dispatchEvent(pointer("pointerup", 3, 4, 0));
    });
    // Voxels [1..3] × [2..4] of the one slice.
    expect(painted()).toBe(9);
    expect(labelmap.voxels[1 + 8 * 2]).toBe(1);
    expect(labelmap.voxels[3 + 8 * 4]).toBe(1);
    expect(labelmap.voxels[4 + 8 * 4]).toBe(0);
    expect(strokes).toHaveLength(1);
    expect(strokes[0]?.indices.length).toBe(9);
  });

  it("grows the label from the voxel pressed over its connected range, one stroke", () => {
    // The image: 100 in columns 0–2 and 6–7, 0 in columns 3–5.
    const sample: Sampler = ([x]) => (x <= 2 || x >= 6 ? 100 : 0);
    const { element, labelmap, painted, strokes } = armedVolume(
      { mode: "grow", range: { lower: 50 } },
      sample,
    );
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 1, 4, 0));
      element.dispatchEvent(pointer("pointermove", 7, 4, -1));
      element.dispatchEvent(pointer("pointerup", 7, 4, 0));
    });
    expect(painted()).toBe(3 * 8);
    expect(labelmap.voxels[2 + 8 * 7]).toBe(1);
    expect(labelmap.voxels[6]).toBe(0);
    expect(strokes).toHaveLength(1);
    expect(strokes[0]?.indices.length).toBe(24);
  });

  it("grows without a range over the value pressed ± the tolerance, never everything", () => {
    // Column x holds 10·x: from column 3 (30) ± 10, columns 2 to 4.
    const sample: Sampler = ([x]) => 10 * Math.round(x);
    const { element, labelmap, painted } = armedVolume(
      { mode: "grow", range: null, tolerance: 10 },
      sample,
    );
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 3, 4, 0));
      element.dispatchEvent(pointer("pointerup", 3, 4, 0));
    });
    expect(painted()).toBe(3 * 8);
    expect(labelmap.voxels[1 + 8 * 4]).toBe(0);
    expect(labelmap.voxels[4 + 8 * 4]).toBe(1);
  });

  it("shows a point, not the brush's disc, while growing", () => {
    const { element } = armedVolume({ mode: "grow", size: 40 }, () => 0);
    act(() => {
      element.dispatchEvent(pointer("pointermove", 3, 4, -1, { pointerType: "mouse" }));
    });
    const cursor = element.ownerDocument.querySelector('[data-guide="labelmap-brush"]');
    expect(cursor?.getAttribute("r")).toBe("3");
    expect(cursor?.getAttribute("data-cursor")).toBe("point");
    expect(cursor?.getAttribute("visibility")).toBe("visible");
  });

  it("picks a bound: the press reads the value under it and paints nothing", () => {
    const picked: [string, number][] = [];
    const sample: Sampler = ([x]) => 10 * Math.round(x);
    const { element, painted, strokes } = armedVolume({ picking: "upper" }, sample, {
      pick: (bound, value) => picked.push([bound, value]),
    });
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 5, 4, 0));
      element.dispatchEvent(pointer("pointerup", 5, 4, 0));
    });
    expect(picked).toEqual([["upper", 50]]);
    expect(painted()).toBe(0);
    expect(strokes).toHaveLength(0);
    // Outside the volume, nothing is picked.
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 20, 4, 0));
    });
    expect(picked).toHaveLength(1);
  });

  it("reports the image value under the pointer while armed, none once it leaves", () => {
    const value = new PointerValue();
    const sample: Sampler = ([x]) => 10 * Math.round(x);
    const { element } = armedVolume({}, sample, { pointer: value });
    act(() => {
      element.dispatchEvent(pointer("pointermove", 2, 4, -1, { pointerType: "mouse" }));
    });
    expect(value.get()).toEqual({ value: 20, hounsfield: false });
    act(() => {
      element.dispatchEvent(pointer("pointerleave", 2, 4, -1));
    });
    expect(value.get()).toBeNull();
  });

  it("keeps a brush stroke to the range when the tool has one", () => {
    const sample: Sampler = ([x]) => 10 * Math.round(x);
    const { element, labelmap } = armedVolume({ size: 7, range: { lower: 25, upper: 45 } }, sample);
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 4, 4, 0));
      element.dispatchEvent(pointer("pointerup", 4, 4, 0));
    });
    expect(labelmap.voxels[3 + 8 * 4]).toBe(1);
    expect(labelmap.voxels[4 + 8 * 4]).toBe(1);
    expect(labelmap.voxels[2 + 8 * 4]).toBe(0);
    expect(labelmap.voxels[5 + 8 * 4]).toBe(0);
  });

  it("records the slices a label is painted across, for interpolation", () => {
    const { element, labelmap } = armedVolume({ value: 2 });
    expect(labelmap.axisOf(2)).toBe(2);
    labelmap.paintedAcross(2, 0);
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 4, 4, 0));
      element.dispatchEvent(pointer("pointerup", 4, 4, 0));
    });
    // The axial view's normal runs along k.
    expect(labelmap.axisOf(2)).toBe(2);
  });
});

describe("stroke pressure", () => {
  it("maps a pen's pressure to a share of the set diameter; others paint it whole", () => {
    expect(new StrokePressure().scale({ pointerType: "mouse", pressure: 0.2 })).toBe(1);
    expect(new StrokePressure().scale({ pointerType: "touch", pressure: 0.9 })).toBe(1);
    const pen = new StrokePressure();
    // Pressure unknown so far (0.5): the set diameter.
    expect(pen.scale({ pointerType: "pen", pressure: 0.5 })).toBe(1);
    expect(pen.scale({ pointerType: "pen", pressure: 0 })).toBe(1);
    expect(pen.scale({ pointerType: "pen", pressure: 1 })).toBe(1);
    // Now it reports pressure: linear from MIN_PRESSURE_SCALE, 0.5 included.
    expect(pen.scale({ pointerType: "pen", pressure: 0.5 })).toBeCloseTo(
      MIN_PRESSURE_SCALE + (1 - MIN_PRESSURE_SCALE) / 2,
    );
    expect(pen.scale({ pointerType: "pen", pressure: 0 })).toBeCloseTo(MIN_PRESSURE_SCALE);
    expect(pen.scale({ pointerType: "pen", pressure: 3 })).toBe(1);
  });
});

describe("2D masks over a stack view", () => {
  // A 4 × 3 picture shown at 2 CSS pixels per image pixel: canvas point (x, y) is world
  // (x / 2 − 0.5, y / 2 − 0.5), so pixel [0, 0] (centred on world 0) covers canvas [0, 2)².
  const at = (x: number, y: number): [number, number, number] => [x / 2 - 0.5, y / 2 - 0.5, 0];
  const grid = { ...geometry, dimensions: [4, 3, 1] as [number, number, number] };
  const labelmap = Labelmap.empty(grid, 2);
  labelmap.voxels[1 + 4 * 2] = 1; // pixel [1, 2]
  labelmap.voxels[3] = 2; // pixel [3, 0]
  const image = {
    assetId: "a1",
    frame: 0,
    pixels: pixelFrame([0, 0, 0], [1, 0, 0, 0, 1, 0], [1, 1]),
    size: [4, 3] as const,
  };
  const shown = {
    key: "k",
    seriesId: "s",
    assetId: "a1",
    labelmap,
    segments: [
      { value: 1, color: "#FF0000", label: "Lesion" },
      { value: 2, color: "#00FF00", label: "Bone" },
    ],
    editable: false,
    own: false,
  };

  it("draws each canvas pixel as the image pixel it falls on, at the layer's opacity", () => {
    const masks = imageMasks([shown], image);
    expect(masks).toHaveLength(1);
    const pixels = maskPixels(8, 6, at, masks, 1);
    const word = (x: number, y: number) => pixels[x + 8 * y] ?? 0;
    const alpha = maskAlpha(1, false);
    expect(alpha).toBe(204);
    // Pixel [1, 2]: canvas x 2–3, y 4–5, red.
    for (const [x, y] of [
      [2, 4],
      [3, 5],
      [2, 5],
    ] as const) {
      expect(word(x, y)).toBe(((alpha << 24) | 0xff) >>> 0);
    }
    // Pixel [3, 0]: green.
    expect(word(7, 0)).toBe(((alpha << 24) | 0xff00) >>> 0);
    expect(word(0, 0)).toBe(0);
    expect(word(1, 4)).toBe(0);
    expect(word(4, 4)).toBe(0);
    expect(word(2, 3)).toBe(0);
    // Opacity 0 draws nothing; the reader's own masks are drawn more opaque than others'.
    expect(maskPixels(8, 6, at, masks, 0).every((value) => value === 0)).toBe(true);
    expect(maskAlpha(0.55, true)).toBe(140);
    expect(maskAlpha(0.55, false)).toBeLessThan(140);
  });

  it("draws each label at its share of the opacity, and not at all when hidden", () => {
    const masks = imageMasks(
      [
        {
          ...shown,
          segments: [
            { value: 1, color: "#FF0000", label: "Lesion", opacity: 0.5 },
            { value: 2, color: "#00FF00", label: "Bone", opacity: 0 },
          ],
        },
      ],
      image,
    );
    const pixels = maskPixels(8, 6, at, masks, 1);
    expect(pixels[2 + 8 * 4]).toBe(((102 << 24) | 0xff) >>> 0);
    expect(pixels[7]).toBe(0);
  });

  it("shows a mask only on its image and frame, and only on the image's pixel grid", () => {
    expect(imageMasks([shown], { ...image, assetId: "a2" })).toHaveLength(0);
    expect(imageMasks([shown], { ...image, frame: 1 })).toHaveLength(0);
    expect(imageMasks([shown], { ...image, size: [3, 4] })).toHaveLength(0);
    expect(imageMasks([{ ...shown, assetId: undefined }], image)).toHaveLength(0);
    expect(imageMasks([shown], null)).toHaveLength(0);
  });
});

describe("painting 2D masks over a stack view", () => {
  // A 4 × 3 image shown at 2 CSS pixels per image pixel; pixel [i, j] is centred on canvas
  // (2i + 1, 2j + 1). `spacing` is the image's pixel size in world units (mm; 1 for pixels).
  const paint = (
    tool: Partial<SegmentationTool>,
    points: readonly (readonly [number, number])[],
    { spacing = 1, assetId = "a1", sample = null as PixelSampler | null } = {},
  ) => {
    const labelmap = Labelmap.empty({ ...geometry, dimensions: [4, 3, 1] }, 2);
    labelmap.voxels.fill(2, 0, 1);
    const strokes: LabelmapDiff[] = [];
    const layer: LabelmapLayer = {
      labelmaps: [
        {
          key: "k",
          seriesId: "s",
          assetId: "a1",
          labelmap,
          segments: [{ value: 1, color: "#FF0000", label: "Lesion" }],
          editable: true,
          own: true,
        },
      ],
      tool: {
        key: "k",
        value: 1,
        color: "#FF0000",
        label: "Lesion",
        mode: "brush",
        size: 1,
        range: {},
        // These cases paint over pixel [0, 0]'s label 2 ("Paint over other classes" on).
        paintOver: true,
        ...tool,
      },
      opacity: 0.55,
      geometry: () => {},
      stroke: (_key, diff) => strokes.push(diff),
      disarm: () => {},
    };
    const element = document.createElement("div");
    document.body.append(element);
    const world = ([x, y]: readonly number[]) =>
      [(x ?? 0) / 2 - 0.5, (y ?? 0) / 2 - 0.5, 0].map((w) => w * spacing);
    const stack = {
      ...view(element),
      name: "stack",
      viewport: {
        element,
        canvasToWorld: world,
        worldToCanvas: ([x, y]: number[]) => [
          ((x ?? 0) / spacing + 0.5) * 2,
          ((y ?? 0) / spacing + 0.5) * 2,
        ],
        getCamera: () => ({ viewPlaneNormal: [0, 0, 1] }),
      },
      image: () => ({
        assetId,
        frame: 0,
        pixels: pixelFrame([0, 0, 0], [1, 0, 0, 0, 1, 0], [spacing, spacing]),
        size: [4, 3] as const,
      }),
    } as unknown as ShapeView;
    render(
      <LabelmapLayerContext.Provider value={layer}>
        <ImageLabelmapOverlay view={stack} seriesId="s" sample={sample} />
      </LabelmapLayerContext.Provider>,
    );
    const [first, ...rest] = points;
    const down = pointer("pointerdown", first?.[0] ?? 0, first?.[1] ?? 0, 0);
    act(() => {
      element.dispatchEvent(down);
      for (const [x, y] of rest) element.dispatchEvent(pointer("pointermove", x, y, -1));
      element.dispatchEvent(pointer("pointerup", rest.at(-1)?.[0] ?? 0, rest.at(-1)?.[1] ?? 0, 0));
    });
    const painted = (value: number) =>
      [...labelmap.voxels.keys()]
        .filter((n) => labelmap.voxels[n] === value)
        .map((n) => [n % 4, Math.floor(n / 4)]);
    return { painted, strokes, taken: down.defaultPrevented };
  };

  it("paints the pixel under the pointer with the smallest brush, and records the stroke", () => {
    const { painted, strokes, taken } = paint({}, [[3, 5]]);
    expect(taken).toBe(true);
    expect(painted(1)).toEqual([[1, 2]]);
    expect(strokes).toHaveLength(1);
  });

  it("sizes the brush in pixels without a pixel spacing, in millimetres with one", () => {
    // 3 pixels across: the pixel and its eight neighbours (√2 ≤ 1.5), over another label too.
    expect(paint({ size: 3 }, [[3, 3]]).painted(1)).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
      [0, 1],
      [1, 1],
      [2, 1],
      [0, 2],
      [1, 2],
      [2, 2],
    ]);
    // 1 mm on 0.5 mm pixels: the pixel and its four edge neighbours (0.5 mm away).
    expect(paint({ size: 1 }, [[3, 3]], { spacing: 0.5 }).painted(1)).toEqual([
      [1, 0],
      [0, 1],
      [1, 1],
      [2, 1],
      [1, 2],
    ]);
  });

  it("paints along the stroke, erases, and keeps to the range when the brush has one", () => {
    expect(
      paint({}, [
        [1, 3],
        [7, 3],
      ]).painted(1),
    ).toEqual([
      [0, 1],
      [1, 1],
      [2, 1],
      [3, 1],
    ]);
    // Pixel [0, 0] holds 2 to start with.
    expect(paint({ mode: "eraser" }, [[1, 1]]).painted(2)).toEqual([]);
    const sample: PixelSampler = ([i]) => i * 10;
    expect(
      paint({ mode: "brush", size: 9, range: { lower: 15, upper: 25 } }, [[3, 3]], {
        sample,
      }).painted(1),
    ).toEqual([
      [2, 0],
      [2, 1],
      [2, 2],
    ]);
  });

  it("grows the label over the image's connected pixels in the range", () => {
    // Columns 0 and 2 hold 100, column 1 holds 0: from pixel [0, 1], only column 0 fills.
    const sample: PixelSampler = ([i]) => (i === 1 ? 0 : 100);
    const { painted, strokes } = paint(
      { mode: "grow", range: { lower: 50, upper: 150 } },
      [[1, 3]],
      {
        sample,
      },
    );
    expect(painted(1)).toEqual([
      [0, 0],
      [0, 1],
      [0, 2],
    ]);
    expect(strokes).toHaveLength(1);
  });

  it("fills a rectangle, a circle and a lasso drawn on the image, one stroke each", () => {
    // Canvas (1, 1) to (5, 5): the centres of pixels [0, 0] to [2, 2] lie inside (and not
    // pixel [0, 0], which holds 2, any less).
    const rectangle = paint({ mode: "rectangle", size: 1 }, [
      [1, 1],
      [3, 3],
      [5, 5],
    ]);
    expect(rectangle.taken).toBe(true);
    expect(rectangle.painted(1)).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
      [0, 1],
      [1, 1],
      [2, 1],
      [0, 2],
      [1, 2],
      [2, 2],
    ]);
    expect(rectangle.strokes).toHaveLength(1);
    // Centred on pixel [1, 1] (canvas (3, 3)), radius 2 canvas pixels: it and its four edge
    // neighbours.
    expect(
      paint({ mode: "circle" }, [
        [3, 3],
        [5, 3],
      ]).painted(1),
    ).toEqual([
      [1, 0],
      [0, 1],
      [1, 1],
      [2, 1],
      [1, 2],
    ]);
    // A triangle over the top right: pixels [2, 0], [3, 0] and [3, 1].
    expect(
      paint({ mode: "lasso" }, [
        [4, 0],
        [8, 0],
        [8, 4],
        [4, 0],
      ]).painted(1),
    ).toEqual([
      [2, 0],
      [3, 0],
      [3, 1],
    ]);
    // A click encloses nothing: no stroke.
    const click = paint({ mode: "rectangle" }, [[3, 3]]);
    expect(click.painted(1)).toEqual([]);
    expect(click.strokes).toHaveLength(0);
  });

  it("keeps other classes unless the tool paints over them, in every mode", () => {
    // Pixel [0, 0] holds 2: off, the brush, the fills and growing leave it, the eraser too.
    const keep = { paintOver: false };
    expect(paint({ ...keep, size: 3 }, [[3, 3]]).painted(2)).toEqual([[0, 0]]);
    expect(
      paint({ ...keep, mode: "rectangle" }, [
        [1, 1],
        [5, 5],
      ]).painted(2),
    ).toEqual([[0, 0]]);
    const everywhere: PixelSampler = () => 100;
    const grown = paint({ ...keep, mode: "grow", range: { lower: 50, upper: 150 } }, [[3, 3]], {
      sample: everywhere,
    });
    expect(grown.painted(2)).toEqual([[0, 0]]);
    expect(grown.painted(1)).toHaveLength(11);
    expect(paint({ ...keep, mode: "eraser", size: 3 }, [[1, 1]]).painted(2)).toEqual([[0, 0]]);
    // On: replaced, and erased.
    expect(paint({ size: 3 }, [[3, 3]]).painted(2)).toEqual([]);
    expect(paint({ mode: "eraser", size: 3 }, [[1, 1]]).painted(2)).toEqual([]);
  });

  it("leaves the pointer to the viewer when the armed mask is not the image's on screen", () => {
    const { painted, strokes, taken } = paint({}, [[3, 5]], { assetId: "a2" });
    expect(taken).toBe(false);
    expect(painted(1)).toEqual([]);
    expect(strokes).toHaveLength(0);
  });
});

describe("masks in every plane", () => {
  // A 4 × 4 × 512 volume of 1 mm voxels seen side on: canvas x runs along j, y along k.
  const thin = { ...geometry, dimensions: [4, 4, 512] as [number, number, number] };
  const segments = [{ value: 1, color: "#FF0000", label: "Lesion" }];
  const drawn = (labelmap: Labelmap) => [
    {
      labelmap,
      segments,
      own: true,
      toIndex: (world: Vec3) => worldToIndex(thin, world),
    },
  ];

  it("shows every painted slice of a 512-slice volume in a 300-pixel-high canvas", () => {
    const [w, h] = [8, 300];
    // The whole volume fits the canvas: 4 mm across 8 pixels, 512 mm down 300.
    const centre = (x: number, y: number): Vec3 => [1, (x * 4) / w - 0.5, (y * 512) / h - 0.5];
    const corner = (x: number, y: number): Vec3 => centre(x - 0.5, y - 0.5);
    const labelmap = Labelmap.empty(thin, 1);
    const hidden: Record<string, number[]> = { pixels: [], images: [] };
    for (let k = 0; k < 512; k++) {
      const index = 1 + 4 * ((k % 4) + 4 * k);
      labelmap.voxels[index] = 1;
      if (maskPixels(w, h, centre, drawn(labelmap), 1).every((word) => word === 0)) {
        hidden.pixels?.push(k);
      }
      const images = maskImages(w, h, corner, drawn(labelmap), 1);
      if (images.every(({ pixels }) => pixels.every((word) => word === 0))) hidden.images?.push(k);
      labelmap.voxels[index] = 0;
    }
    expect(hidden).toEqual({ pixels: [], images: [] });
  });

  it("draws a plane along the voxel axes at voxel resolution where voxels are big", () => {
    // 4 canvas pixels per voxel, the plane through i = 1: across j, down k.
    const at = (x: number, y: number): Vec3 => [1, x / 4 - 0.5, y / 4 - 0.5];
    const labelmap = Labelmap.empty(thin, 1);
    labelmap.voxels[1 + 4 * (2 + 4 * 1)] = 1; // [1, 2, 1]
    const [image, ...rest] = maskImages(16, 16, at, drawn(labelmap), 1);
    expect(rest).toHaveLength(0);
    if (!image) throw new Error("no image");
    // Voxels j 0–3 across, k 0–3 down (those the canvas shows), each 4 pixels from canvas 0.
    expect([image.width, image.height]).toEqual([4, 4]);
    expect(image.transform).toEqual([4, 4, 0, 0]);
    const lit = [...image.pixels.keys()].filter((n) => image.pixels[n] !== 0);
    expect(lit).toEqual([2 + 4 * 1]);
  });

  it("samples an oblique plane pixel by pixel", () => {
    const at = (x: number, y: number): Vec3 => [x / 4, x / 4, y / 4];
    const labelmap = Labelmap.empty(thin, 1);
    labelmap.voxels[1 + 4 * (1 + 4 * 1)] = 1;
    const [image] = maskImages(16, 16, at, drawn(labelmap), 1);
    expect(image?.transform).toEqual([1, 1, 0, 0]);
    expect([image?.width, image?.height]).toEqual([16, 16]);
    expect(image?.pixels.some((word) => word !== 0)).toBe(true);
  });

  it("finds a stroke's painted voxel nearest its centre", () => {
    const flat = { ...geometry, dimensions: [8, 8, 4] as [number, number, number] };
    const at = (i: number, j: number, k: number) => i + 8 * (j + 8 * k);
    // A ring around [4, 4, 2]: its mean, [4, 4.25, 2], is empty; the nearest painted voxel is on it.
    const ring = [at(3, 4, 2), at(5, 4, 2), at(4, 3, 2), at(4, 6, 2)];
    expect(strokeCentre(flat, new Uint32Array(ring))).toEqual([3, 4, 2]);
    expect(strokeCentre(flat, new Uint32Array())).toBeNull();
  });

  it("reports where a stroke lies when the tool follows strokes", () => {
    const labelmap = Labelmap.empty(geometry, 1);
    const followed: [number[], string][] = [];
    const layer = (follow: boolean): LabelmapLayer => ({
      labelmaps: [{ key: "mine", seriesId: "s", labelmap, segments, editable: true, own: true }],
      tool: {
        key: "mine",
        value: 1,
        color: "#FF0000",
        label: "Lesion",
        mode: "brush",
        size: 1,
        range: {},
        follow,
      },
      opacity: 0.55,
      geometry: () => {},
      stroke: () => {},
      disarm: () => {},
    });
    const element = document.createElement("div");
    document.body.append(element);
    const overlay = (follow: boolean) => (
      <LabelmapLayerContext.Provider value={layer(follow)}>
        <LabelmapOverlay
          view={view(element)}
          seriesId="s"
          sample={null}
          onStroke={(centre, name) => followed.push([[...centre], name])}
        />
      </LabelmapLayerContext.Provider>
    );
    const { rerender } = render(overlay(true));
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 2, 3, 0));
      element.dispatchEvent(pointer("pointermove", 4, 3, -1));
      element.dispatchEvent(pointer("pointerup", 4, 3, 0));
    });
    expect(followed).toEqual([[[3, 3, 0], "axial"]]);
    rerender(overlay(false));
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 2, 5, 0));
      element.dispatchEvent(pointer("pointerup", 2, 5, 0));
    });
    expect(followed).toHaveLength(1);
  });
});
