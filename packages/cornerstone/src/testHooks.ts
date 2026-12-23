/**
 * Pixel checks for end-to-end tests. A test that defines `globalThis.__yggViewers` (an init
 * script) gets each open stack viewer under its series ID; without it this module does nothing.
 * The hooks read only what the page already rendered.
 */
import { Enums, type StackViewport, type Types } from "@cornerstonejs/core";
import { shownImage } from "./largeImage.ts";

export interface Sample {
  /** CSS pixels on the viewport canvas. */
  readonly canvas: [number, number];
  readonly size: [number, number];
  /** Red, green and blue (0–255) displayed there. */
  readonly rgb: [number, number, number];
}

export interface ViewerHook {
  readonly count: number;
  index(): number;
  /** Shows image `index` and waits until it is drawn. */
  setIndex(index: number): Promise<void>;
  /** Renders again and waits until it is drawn. */
  render(): Promise<void>;
  /** How image pixels are sampled now: `NEAREST` or `LINEAR`. */
  interpolation(): string;
  /** What is displayed at a world position (LPS mm; for pictures, pixel units). */
  sampleWorld(world: [number, number, number]): Sample;
  /** What is displayed at the centre of pixel `[column, row]` of the current image's file. */
  sampleImage(pixel: [number, number]): Sample;
  /**
   * The decoded samples of pixel `[column, row]` of the current image: one value for
   * grey images (stored values, modality-rescaled when the loader pre-scales them), red, green
   * and blue for colour ones.
   */
  imageValues(pixel: [number, number]): number[];
  /** Where pixel `[column, row]` (continuous) of the current image is in the page (client pixels). */
  clientPointOfImage(pixel: [number, number]): [number, number];
  /** Red, green, blue and alpha of the 2D mask layer at the centre of pixel `[column, row]`. */
  labelmapImage(pixel: [number, number]): [number, number, number, number];
  /** The camera's focal point and parallel scale (smaller: zoomed in), and the window. */
  view(): {
    focalPoint: [number, number, number];
    parallelScale: number;
    voi: { lower: number; upper: number } | undefined;
  };
  /** Sets the window (modality values) and waits until it is drawn. */
  setVoi(lower: number, upper: number): Promise<void>;
}

/** The hooks of a volume viewer: one entry per viewport, by its plane key. */
export interface VolumeHook {
  readonly planes: readonly string[];
  /** Renders every viewport again and waits until they are drawn. */
  render(): Promise<void>;
  /** What is displayed at a world position (LPS mm) projected on a viewport. */
  sampleWorld(plane: string, world: [number, number, number]): Sample;
  /** Where a world position projects in the page (client pixels), for mouse events. */
  clientPoint(plane: string, world: [number, number, number]): [number, number];
  focalPoint(plane: string): [number, number, number];
  viewPlaneNormal(plane: string): [number, number, number];
  voi(plane: string): { lower: number; upper: number } | undefined;
  /** Red, green, blue and alpha of the labelmap layer at a world position on a viewport. */
  labelmapSample(plane: string, world: [number, number, number]): [number, number, number, number];
  /** How many label surfaces the volume rendering draws (0 without a rendering). */
  surfaces(): number;
}

declare global {
  var __yggViewers: Record<string, ViewerHook | VolumeHook> | undefined;
}

/** The labelmap canvases of open views, by series ID and view (plane key, or `stack`). */
const labelmapCanvases = new Map<string, HTMLCanvasElement>();

/** The canvases of images' full detail (`DetailOverlay`), by series ID. */
const detailCanvases = new Map<string, HTMLCanvasElement>();

/** Registers (or forgets) the canvas a stack's full detail is drawn on. */
export function exposeDetailCanvas(seriesId: string, canvas: HTMLCanvasElement | null): void {
  if (!globalThis.__yggViewers) return;
  if (canvas) detailCanvases.set(seriesId, canvas);
  else detailCanvases.delete(seriesId);
}

/** The label surface counts of open volume renderings, by series ID. */
const renderingSurfaces = new Map<string, () => number>();

/** Registers (or forgets) how many label surfaces a series' volume rendering draws. */
export function exposeRenderingSurfaces(seriesId: string, count: (() => number) | null): void {
  if (!globalThis.__yggViewers) return;
  if (count) renderingSurfaces.set(seriesId, count);
  else renderingSurfaces.delete(seriesId);
}

/** Registers (or forgets) the labelmap layer of a view, for `labelmapSample`. */
export function exposeLabelmapCanvas(
  seriesId: string,
  plane: string,
  canvas: HTMLCanvasElement | null,
): void {
  if (!globalThis.__yggViewers) return;
  const key = `${seriesId}|${plane}`;
  if (canvas) labelmapCanvases.set(key, canvas);
  else labelmapCanvases.delete(key);
}

function drawn(element: HTMLElement): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the viewport did not render")), 10_000);
    element.addEventListener(
      Enums.Events.IMAGE_RENDERED,
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** What a viewport's canvas displays at CSS pixel `canvas`. */
function sampleCanvas(target: HTMLCanvasElement, canvas: [number, number]): Sample {
  const scale = target.width / target.clientWidth;
  const context = target.getContext("2d");
  if (!context) throw new Error("the viewport canvas has no 2D context");
  const [r = 0, g = 0, b = 0] = context.getImageData(
    Math.floor(canvas[0] * scale),
    Math.floor(canvas[1] * scale),
    1,
    1,
  ).data;
  return { canvas, size: [target.clientWidth, target.clientHeight], rgb: [r, g, b] };
}

export function exposeViewer(
  id: string,
  viewport: StackViewport | null,
  imageIds: readonly string[],
  element: HTMLElement,
): void {
  const hooks = globalThis.__yggViewers;
  if (!hooks) return;
  if (!viewport) {
    delete hooks[id];
    return;
  }
  /** The world position of pixel `[column, row]` of the stored image on screen. */
  const worldOf = (pixel: readonly [number, number]) => {
    const pixels = shownImage(viewport)?.pixels;
    if (!pixels) throw new Error("no image displayed");
    return [...pixels.toWorld(pixel)] as [number, number, number];
  };
  const sampleWorld = (world: [number, number, number]) =>
    sampleCanvas(viewport.canvas, viewport.worldToCanvas(world) as [number, number]);
  hooks[id] = {
    count: imageIds.length,
    index: () => viewport.getCurrentImageIdIndex(),
    async setIndex(index) {
      const done = drawn(element);
      await viewport.setImageIdIndex(index);
      await done;
    },
    async render() {
      const done = drawn(element);
      viewport.render();
      await done;
    },
    interpolation: () =>
      viewport.getProperties().interpolationType === Enums.InterpolationType.NEAREST
        ? "NEAREST"
        : "LINEAR",
    sampleWorld,
    sampleImage(pixel) {
      const world = worldOf(pixel);
      const under = sampleWorld(world);
      // The full detail lies over Cornerstone's canvas, where it is drawn.
      const detail = detailCanvases.get(id);
      const scale = detail && detail.width / (detail.clientWidth || detail.width);
      const [x, y] = under.canvas;
      const over = scale
        ? detail.getContext("2d")?.getImageData(Math.floor(x * scale), Math.floor(y * scale), 1, 1)
        : undefined;
      const [r = 0, g = 0, b = 0, a = 0] = over?.data ?? [];
      return { ...under, detail: a === 255, ...(a === 255 && { rgb: [r, g, b] }) };
    },
    imageValues([column, row]) {
      const image = shownImage(viewport)?.image;
      if (!image) throw new Error("no image displayed");
      const pixels = image.getPixelData();
      const components = pixels.length / (image.rows * image.columns);
      const at = (row * image.columns + column) * components;
      return [...pixels.subarray(at, at + Math.min(components, 3))];
    },
    clientPointOfImage([column, row]) {
      const [x = 0, y = 0] = viewport.worldToCanvas(worldOf([column, row]));
      const box = viewport.canvas.getBoundingClientRect();
      return [box.left + x, box.top + y];
    },
    labelmapImage([column, row]) {
      const canvas = labelmapCanvases.get(`${id}|stack`);
      const context = canvas?.getContext("2d");
      if (!canvas || !context) return [0, 0, 0, 0];
      const [x = 0, y = 0] = viewport.worldToCanvas(worldOf([column, row]));
      const scale = canvas.width / (canvas.clientWidth || canvas.width);
      const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(
        Math.floor(x * scale),
        Math.floor(y * scale),
        1,
        1,
      ).data;
      return [r, g, b, a];
    },
    view() {
      const { focalPoint = [0, 0, 0], parallelScale = 0 } = viewport.getCamera();
      const range = viewport.getProperties().voiRange;
      return {
        focalPoint: [...focalPoint] as [number, number, number],
        parallelScale,
        voi: range ? { lower: range.lower, upper: range.upper } : undefined,
      };
    },
    async setVoi(lower, upper) {
      const done = drawn(element);
      viewport.setProperties({ voiRange: { lower, upper } });
      viewport.render();
      await done;
    },
  };
}

export function exposeVolume(
  id: string,
  viewports: ReadonlyMap<string, Types.IVolumeViewport> | null,
): void {
  const hooks = globalThis.__yggViewers;
  if (!hooks) return;
  if (!viewports) {
    delete hooks[id];
    return;
  }
  const get = (plane: string) => {
    const viewport = viewports.get(plane);
    if (!viewport) throw new Error(`no ${plane} viewport`);
    return viewport;
  };
  const point = (value: Types.Point3 | undefined) =>
    [...(value ?? [0, 0, 0])] as [number, number, number];
  hooks[id] = {
    planes: [...viewports.keys()],
    async render() {
      const done = [...viewports.values()].map(({ element }) => drawn(element));
      for (const viewport of viewports.values()) viewport.render();
      await Promise.all(done);
    },
    sampleWorld(plane, world) {
      const viewport = get(plane);
      return sampleCanvas(viewport.canvas, viewport.worldToCanvas(world) as [number, number]);
    },
    clientPoint(plane, world) {
      const viewport = get(plane);
      const [x = 0, y = 0] = viewport.worldToCanvas(world);
      const box = viewport.canvas.getBoundingClientRect();
      return [box.left + x, box.top + y];
    },
    focalPoint: (plane) => point(get(plane).getCamera().focalPoint),
    viewPlaneNormal: (plane) => point(get(plane).getCamera().viewPlaneNormal),
    voi: (plane) => get(plane).getProperties()?.voiRange,
    labelmapSample(plane, world) {
      const canvas = labelmapCanvases.get(`${id}|${plane}`);
      const context = canvas?.getContext("2d");
      if (!canvas || !context) return [0, 0, 0, 0];
      const [x = 0, y = 0] = get(plane).worldToCanvas(world);
      const scale = canvas.width / (canvas.clientWidth || canvas.width);
      const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(
        Math.floor(x * scale),
        Math.floor(y * scale),
        1,
        1,
      ).data;
      return [r, g, b, a];
    },
    surfaces: () => renderingSurfaces.get(id)?.() ?? 0,
  };
}
