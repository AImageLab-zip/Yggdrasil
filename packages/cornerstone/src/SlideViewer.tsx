/**
 * The slide viewer (spec §5): a whole-slide image's pyramid drawn tile by tile on a
 * canvas, from a tiled TIFF or a DICOM whole-slide image's instances (`slideSource.ts`). Only the
 * tiles on screen are read, by range, through the host's decrypting reader, and decoded in memory
 * (JPEG tiles with `ImageDecoder`, JPEG 2000 and HTJ2K frames, and JPEG where the browser has no
 * `ImageDecoder`, by the DICOM image loader's codecs in its decode worker, others here), never
 * through a Blob or URL. A slide of several planes (a confocal stack) shows one plane at a time.
 * The level drawn is the coarsest whose pixels are no larger than the screen's; coarser levels'
 * tiles already decoded show underneath while finer ones arrive. Drag to pan, wheel or pinch to
 * zoom, with keys and buttons for both.
 *
 * Shapes are the workspace's, drawn by `ShapeOverlay` as on pictures: this view is a viewport
 * whose world is the slide's level-0 pixels (in millimetres when the scanner recorded a scale), and
 * `slide` selectors are those pixels (`slideLayer` turns them into the overlay's pixel selectors
 * and back). Not Cornerstone: a slide is no one image a GPU texture holds.
 */

import { Enums, getWebWorkerManager, type Types } from "@cornerstonejs/core";
import type { ViewerProps } from "@yggdrasil/plugin-api";
import type { Selector, SlideAssetStructure, Target } from "@yggdrasil/specs";
import { cn } from "@yggdrasil/ui";
import {
  LOADING_ONLY,
  releaseFocus,
  type Shape,
  type ShapeLayer,
  ShapeLayerContext,
  SizeObserver,
  ToolAction,
  ToolbarGroup,
  useShapeLayer,
  useShortcut,
  useViewerCell,
  ViewerSpinner,
} from "@yggdrasil/viewer-shell";
import { ChevronDown, ChevronUp, Maximize, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { coversOn, onCovers } from "./covers.ts";
import { startCornerstone } from "./engine.ts";
import { OVERLAY_TEXT, OVERLAY_VIEW, OverlayDetail } from "./overlayDetail.tsx";
import {
  Drafts,
  ShapeKeys,
  ShapeOverlay,
  type ShapeView,
  useShapeEditing,
} from "./ShapeOverlay.tsx";
import { useShown } from "./shown.ts";
import {
  allTiles,
  type CanvasSize,
  canvasToImage,
  fitCamera,
  imageToCanvas,
  levelFor,
  MAX_ZOOM,
  minZoom,
  pan,
  type SlideCamera,
  slideScaleBar,
  type TileRef,
  tileKey,
  toRgba,
  visibleTiles,
  zoomAt,
} from "./slide.ts";
import { type EncodedTile, type SlideSource, slideSource } from "./slideSource.ts";
import { ImageEntry } from "./WindowPresets.tsx";

const messages = defineMessages({
  group: { id: "slideViewer.group", defaultMessage: "Slide viewer" },
  tools: { id: "slideViewer.tools", defaultMessage: "Slide tools" },
  zoomIn: { id: "slideViewer.zoomIn", defaultMessage: "Zoom in" },
  zoomOut: { id: "slideViewer.zoomOut", defaultMessage: "Zoom out" },
  fit: { id: "slideViewer.fit", defaultMessage: "Show the whole slide" },
  left: { id: "slideViewer.left", defaultMessage: "Pan left" },
  right: { id: "slideViewer.right", defaultMessage: "Pan right" },
  up: { id: "slideViewer.up", defaultMessage: "Pan up" },
  down: { id: "slideViewer.down", defaultMessage: "Pan down" },
  loading: { id: "slideViewer.loading", defaultMessage: "Loading the slide…" },
  failed: { id: "slideViewer.failed", defaultMessage: "Slide failed to load." },
  someFailed: {
    id: "slideViewer.someFailed",
    defaultMessage: "Some tiles failed to load.",
  },
  planes: { id: "slideViewer.planes", defaultMessage: "Planes" },
  previousPlane: { id: "slideViewer.previousPlane", defaultMessage: "Previous plane" },
  nextPlane: { id: "slideViewer.nextPlane", defaultMessage: "Next plane" },
  notSlide: {
    id: "slideViewer.notSlide",
    defaultMessage: "No readable slide.",
  },
});
const magnificationMessage = defineMessage<{ magnification: number }>({
  id: "slideViewer.magnification",
  defaultMessage: "{magnification}× scan",
});
const zoomMessage = defineMessage<{ zoom: string }>({
  id: "slideViewer.zoom",
  defaultMessage: "Zoom {zoom}",
});
const planeMessage = defineMessage<{ plane: number; planes: number }>({
  id: "slideViewer.plane",
  defaultMessage: "Plane {plane} of {planes}",
});
const scaleMessage = defineMessage<{ micrometres: number }>({
  id: "slideViewer.scale",
  defaultMessage: "{micrometres} µm",
});

/** Decoded tiles kept per viewer, in bytes of RGBA. */
const CACHE_BYTES = 256 * 1024 * 1024;
/** Tiles read and decoded at once. */
const PARALLEL = 6;
/** A zoom step of the buttons and keys, and a wheel notch's (deltaY 100). */
const STEP = 1.5;
/** How far an arrow key pans: a fifth of the view. */
const PAN_PART = 0.2;

type Status =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "error"; message: "failed" | "notSlide" };

interface Cached {
  /** None where a sparse level has no tile. */
  readonly bitmap: ImageBitmap | null;
  readonly bytes: number;
  readonly level: number;
  readonly plane: number;
}

/** What the readouts and test attributes show, updated after each frame. */
interface Readout {
  readonly plane: number;
  readonly level: number;
  readonly zoom: number;
  readonly cx: number;
  readonly cy: number;
  readonly drawn: number;
  readonly failed: number;
}

/**
 * The view of one slide: camera, tile reads, decoding, cache and drawing. It is also the
 * viewport the shape overlay maps through (`ViewportLike`).
 */
class SlideView {
  readonly element: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly source: SlideSource;
  private readonly structure: SlideAssetStructure;
  /** Millimetres per level-0 pixel, or 1 (world units are pixels) without a scale. */
  readonly mm: number;
  readonly planes: number;
  camera: SlideCamera = { cx: 0, cy: 0, zoom: 1 };
  /** The plane shown, of a slide of several (zero-based). */
  plane = 0;
  private size: CanvasSize = { width: 1, height: 1 };
  private readonly cache = new Map<string, Cached>();
  private cached = 0;
  private readonly pending = new Set<string>();
  private readonly failed = new Set<string>();
  private queue: TileRef[] = [];
  private running = 0;
  private frame = 0;
  private closed = false;
  private readonly listeners = new Set<() => void>();
  private readout: Readout = { plane: 0, level: 0, zoom: 1, cx: 0, cy: 0, drawn: 0, failed: 0 };
  private fitted = false;

  private readonly leaveCovers: () => void;

  constructor(element: HTMLDivElement, canvas: HTMLCanvasElement, source: SlideSource) {
    this.element = element;
    this.canvas = canvas;
    this.source = source;
    this.structure = source.structure;
    this.mm = this.structure.mpp ? this.structure.mpp / 1000 : 1;
    this.planes = this.structure.planes ?? 1;
    this.leaveCovers = onCovers((assets) => {
      if (assets.has(source.assetId)) this.render();
    });
  }

  // --- ViewportLike, for the shape overlay ---

  getCamera(): Types.ICamera {
    const { cx, cy, zoom } = this.camera;
    const focal: Types.Point3 = [(cx - 0.5) * this.mm, (cy - 0.5) * this.mm, 0];
    return {
      focalPoint: focal,
      position: [focal[0], focal[1], -1],
      viewPlaneNormal: [0, 0, 1],
      viewUp: [0, -1, 0],
      parallelProjection: true,
      parallelScale: (this.size.height / 2 / zoom) * this.mm,
    } as Types.ICamera;
  }

  canvasToWorld(point: Types.Point2): Types.Point3 {
    const [u, v] = canvasToImage(this.camera, this.size, [point[0], point[1]]);
    return [(u - 0.5) * this.mm, (v - 0.5) * this.mm, 0];
  }

  worldToCanvas(world: Types.Point3): Types.Point2 {
    const u = world[0] / this.mm + 0.5;
    const v = world[1] / this.mm + 0.5;
    return imageToCanvas(this.camera, this.size, [u, v]);
  }

  // --- State for React ---

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  current = (): Readout => this.readout;

  // --- Camera ---

  bounds() {
    return { min: minZoom(this.structure, this.size), max: MAX_ZOOM };
  }

  resize(): void {
    const box = this.element.getBoundingClientRect();
    const size = { width: Math.max(1, box.width), height: Math.max(1, box.height) };
    if (size.width === this.size.width && size.height === this.size.height) return;
    this.size = size;
    // The window that shows it: the page's, or the pop-out window's (another screen, maybe).
    const ratio = this.element.ownerDocument.defaultView?.devicePixelRatio || 1;
    this.canvas.width = Math.round(size.width * ratio);
    this.canvas.height = Math.round(size.height * ratio);
    // Fitted once the element has a size (a hidden zone has none yet).
    if (!this.fitted && box.width > 1 && box.height > 1) {
      this.fitted = true;
      this.camera = fitCamera(this.structure, size);
    }
    this.render();
  }

  set(camera: SlideCamera): void {
    this.camera = camera;
    this.render();
  }

  fit(): void {
    this.set(fitCamera(this.structure, this.size));
  }

  zoomBy(factor: number, at?: readonly [number, number]): void {
    const point = at ?? [this.size.width / 2, this.size.height / 2];
    this.set(zoomAt(this.camera, this.size, factor, point, this.bounds()));
  }

  panBy(dx: number, dy: number): void {
    this.set(pan(this.camera, this.structure, dx, dy));
  }

  /** Brings a canvas point to the centre, zoomed by `factor`. */
  centreOn(point: readonly [number, number], factor: number): void {
    const [cx, cy] = canvasToImage(this.camera, this.size, point);
    const { min, max } = this.bounds();
    this.set({ cx, cy, zoom: Math.min(max, Math.max(min, this.camera.zoom * factor)) });
  }

  panPart(x: number, y: number): void {
    this.panBy(-x * this.size.width * PAN_PART, -y * this.size.height * PAN_PART);
  }

  /** Shows plane `plane` (clamped), keeping the camera. */
  setPlane(plane: number): void {
    const next = Math.min(this.planes - 1, Math.max(0, Math.round(plane)));
    if (next === this.plane) return;
    this.plane = next;
    this.render();
  }

  private key(tile: TileRef, plane = this.plane): string {
    return `${plane}/${tileKey(tile)}`;
  }

  // --- Drawing ---

  render(): void {
    if (this.closed || this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }

  private draw(): void {
    const context = this.canvas.getContext("2d");
    if (!context || this.closed) return;
    const ratio = this.canvas.width / this.size.width;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.fillStyle = "#000";
    context.fillRect(0, 0, this.canvas.width, this.canvas.height);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    // The slide's area: what shows where a sparse level has no tile, or tiles still load.
    const [left, top] = imageToCanvas(this.camera, this.size, [0, 0]);
    context.fillStyle = this.source.background;
    context.fillRect(
      left,
      top,
      this.structure.width * this.camera.zoom,
      this.structure.height * this.camera.zoom,
    );
    const levels = this.structure.levels.length;
    const level = levelFor(this.structure, this.camera.zoom, ratio);
    // Smooth when shrinking; past one screen pixel per image pixel, show the pixels.
    context.imageSmoothingEnabled = this.camera.zoom * ratio < 2;
    context.imageSmoothingQuality = "high";
    let drawn = 0;
    // Coarser levels first, so finer tiles cover them as they arrive.
    for (let at = levels - 1; at >= level; at--) {
      for (const tile of visibleTiles(this.structure, at, this.camera, this.size)) {
        const key = this.key(tile);
        const cached = this.cache.get(key);
        if (!cached) continue;
        // Least recently used last: touch it.
        this.cache.delete(key);
        this.cache.set(key, cached);
        if (!cached.bitmap) {
          if (at === level) drawn++;
          continue;
        }
        const [x, y] = imageToCanvas(this.camera, this.size, [tile.x, tile.y]);
        const width = tile.width * this.camera.zoom;
        const height = tile.height * this.camera.zoom;
        context.drawImage(cached.bitmap, 0, 0, tile.columns, tile.rows, x, y, width, height);
        if (at === level) drawn++;
      }
    }
    // Covered parts, over every level: `slide` coordinates are level-0 pixels, centres whole.
    context.fillStyle = "#000";
    for (const { x, y } of coversOn(this.source.assetId, this.plane)) {
      const [cx, cy] = imageToCanvas(this.camera, this.size, [x[0], y[0]]);
      const { zoom } = this.camera;
      context.fillRect(cx, cy, (x[1] - x[0] + 1) * zoom, (y[1] - y[0] + 1) * zoom);
    }
    // The coarsest level is the backdrop: all of it, first; then what the view needs.
    const wanted = [
      ...allTiles(this.structure, levels - 1),
      ...(level < levels - 1 ? visibleTiles(this.structure, level, this.camera, this.size) : []),
    ].filter((tile) => {
      const key = this.key(tile);
      return !this.cache.has(key) && !this.pending.has(key) && !this.failed.has(key);
    });
    this.queue = wanted;
    this.pump();
    this.readout = {
      plane: this.plane,
      level,
      zoom: this.camera.zoom,
      cx: this.camera.cx,
      cy: this.camera.cy,
      drawn,
      failed: this.failed.size,
    };
    this.element.dispatchEvent(new CustomEvent(Enums.Events.IMAGE_RENDERED));
    for (const listener of this.listeners) listener();
  }

  // --- Tiles ---

  private pump(): void {
    while (this.running < PARALLEL && this.queue.length > 0) {
      const tile = this.queue.shift() as TileRef;
      const plane = this.plane;
      const key = this.key(tile, plane);
      if (this.cache.has(key) || this.pending.has(key)) continue;
      this.pending.add(key);
      this.running++;
      this.load(plane, tile)
        .then((bitmap) => {
          if (this.closed) {
            bitmap?.close();
            return;
          }
          this.store(key, bitmap, tile.level, plane);
        })
        .catch((error: unknown) => {
          if (this.closed) return;
          console.error(error);
          this.failed.add(key);
        })
        .finally(() => {
          this.pending.delete(key);
          this.running--;
          if (this.closed) return;
          this.render();
        });
    }
  }

  private async load(plane: number, tile: TileRef): Promise<ImageBitmap | null> {
    const encoded = await this.source.tile(plane, tile);
    return encoded && decodeTile(encoded);
  }

  private store(key: string, bitmap: ImageBitmap | null, level: number, plane: number): void {
    const bytes = bitmap ? bitmap.width * bitmap.height * 4 : 0;
    this.cache.set(key, { bitmap, bytes, level, plane });
    this.cached += bytes;
    const coarsest = this.structure.levels.length - 1;
    for (const [old, entry] of this.cache) {
      if (this.cached <= CACHE_BYTES) break;
      // The coarsest level of the plane shown stays: it is the backdrop of every view.
      if (entry.level === coarsest && entry.plane === this.plane) continue;
      entry.bitmap?.close();
      this.cache.delete(old);
      this.cached -= entry.bytes;
    }
  }

  close(): void {
    this.leaveCovers();
    this.closed = true;
    if (this.frame) cancelAnimationFrame(this.frame);
    for (const { bitmap } of this.cache.values()) bitmap?.close();
    this.cache.clear();
    this.queue = [];
    this.listeners.clear();
  }
}

/** A tile decoded in memory, as a bitmap. */
async function decodeTile(tile: EncodedTile): Promise<ImageBitmap> {
  if (tile.kind === "raw") {
    const { data, columns, rows, samples } = tile;
    if (data.length < columns * rows * samples) throw new Error("a short tile");
    return createImageBitmap(new ImageData(toRgba(data, columns * rows, samples), columns, rows));
  }
  if (tile.kind === "jpeg" && typeof ImageDecoder !== "undefined") {
    const decoder = new ImageDecoder({ data: tile.bytes, type: "image/jpeg" });
    try {
      const { image } = await decoder.decode();
      try {
        return await createImageBitmap(image);
      } finally {
        image.close();
      }
    } finally {
      decoder.close();
    }
  }
  return decodeWithCodecs(tile);
}

/** What the DICOM image loader's decode task gives back. */
interface DecodedFrame {
  readonly pixelData: Uint8Array;
  readonly columns?: number;
  readonly rows?: number;
}

/**
 * A JPEG (where the browser has no `ImageDecoder`), JPEG 2000 or HTJ2K tile decoded by the DICOM
 * image loader's codecs in its decode worker (libjpeg-turbo, OpenJPEG, OpenJPH), from memory.
 */
async function decodeWithCodecs(tile: Exclude<EncodedTile, { kind: "raw" }>): Promise<ImageBitmap> {
  await startCornerstone();
  const jpeg = tile.kind === "jpeg";
  const frame = (await getWebWorkerManager().executeTask("dicomImageLoader", "decodeTask", {
    imageFrame: {
      bitsAllocated: 8,
      bitsStored: 8,
      pixelRepresentation: 0,
      planarConfiguration: 0,
      samplesPerPixel: jpeg ? 3 : tile.samples,
      photometricInterpretation: jpeg ? "RGB" : tile.photometric,
      ...(jpeg ? {} : { columns: tile.columns, rows: tile.rows }),
    },
    transferSyntax: jpeg ? "1.2.840.10008.1.2.4.50" : tile.transferSyntax,
    pixelData: tile.bytes,
    options: { preScale: { enabled: false } },
    decodeConfig: {},
  })) as DecodedFrame;
  const columns = frame.columns ?? (jpeg ? 0 : tile.columns);
  const rows = frame.rows ?? (jpeg ? 0 : tile.rows);
  const samples = columns * rows > 0 ? frame.pixelData.length / (columns * rows) : 0;
  if (!(samples === 1 || samples === 3 || samples === 4)) {
    throw new Error("a decoded tile of an unexpected size");
  }
  return createImageBitmap(
    new ImageData(toRgba(frame.pixelData, columns * rows, samples), columns, rows),
  );
}

/**
 * `slide` selectors of this slide as the overlay's pixel selectors, and back: the plane of a
 * slide of several is the pixel selector's frame (0 for a slide of one plane).
 */
export function slideLayer(outer: ShapeLayer, seriesId: string, assetId: string): ShapeLayer {
  const ours = (target: Target) =>
    target.kind === "series" ? target.id === seriesId : target.id === assetId;
  const toPixel = (selector: Selector): Selector =>
    selector.space === "slide"
      ? {
          space: "pixel",
          frame: selector.plane ?? 0,
          ...(selector.geometry && { geometry: selector.geometry }),
        }
      : selector;
  const toSlide = (selector: Selector): Selector =>
    selector.space === "pixel"
      ? {
          space: "slide",
          ...(selector.frame ? { plane: selector.frame } : {}),
          ...(selector.geometry && { geometry: selector.geometry }),
        }
      : selector;
  const shown = <T extends Pick<Shape, "target" | "selector">>(shape: T): T =>
    ours(shape.target) ? { ...shape, selector: toPixel(shape.selector) } : shape;
  const targetOf = (key: string) => outer.shapes.find((shape) => shape.key === key)?.target;
  const back = (key: string, selector: Selector) => {
    const target = targetOf(key);
    return target && ours(target) ? toSlide(selector) : selector;
  };
  return {
    ...outer,
    shapes: outer.shapes.map(shown),
    ...(outer.area && { area: { ...outer.area, shapes: outer.area.shapes.map(shown) } }),
    add: (target, selector, measurements) =>
      outer.add(target, ours(target) ? toSlide(selector) : selector, measurements),
    change: (key, selector, measurements) => outer.change(key, back(key, selector), measurements),
    cut: (key, selector) => outer.cut(key, back(key, selector)),
  };
}

export default function SlideViewer({ target, assets, read }: ViewerProps) {
  const intl = useIntl();
  const { active } = useViewerCell();
  const element = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [view, setView] = useState<SlideView | null>(null);
  const [shapeView, setShapeView] = useState<ShapeView | null>(null);
  const drafts = useMemo(() => new Drafts(), []);
  const editingShape = useShapeEditing(drafts);
  const outer = useShapeLayer();
  const [source, setSource] = useState<SlideSource | null>(null);
  const structure = source?.structure;
  // The slide's assets, by what identifies them: a new array of the same assets keeps the view.
  const slideAssets = assets.filter((asset) => asset.meta.slide);
  const assetsKey = slideAssets.map(({ id, size }) => `${id}:${size}`).join(" ");
  const latest = useRef(slideAssets);
  latest.current = slideAssets;

  useEffect(() => {
    const host = element.current;
    const surface = canvas.current;
    if (!host || !surface) return;
    if (!assetsKey) {
      setStatus({ kind: "error", message: "notSlide" });
      return;
    }
    let closed = false;
    let current: SlideView | null = null;
    const cleanups: (() => void)[] = [];
    (async () => {
      const opened = await slideSource(latest.current, read);
      if (closed) return;
      if (!opened) {
        setStatus({ kind: "error", message: "notSlide" });
        return;
      }
      const structure = opened.structure;
      const slideView = new SlideView(host, surface, opened);
      current = slideView;
      slideView.resize();
      const observer = new SizeObserver(() => slideView.resize());
      observer.observe(host);
      cleanups.push(() => observer.disconnect());

      // Pan with a drag of the primary (or middle) button; the shape tools take the primary
      // button first when armed (their capture listener cancels the press).
      const pointers = new Map<number, [number, number]>();
      let pinch: { distance: number } | null = null;
      const local = (event: PointerEvent): [number, number] => {
        const box = host.getBoundingClientRect();
        return [event.clientX - box.left, event.clientY - box.top];
      };
      const down = (event: PointerEvent) => {
        if (event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return;
        releaseFocus(host);
        pointers.set(event.pointerId, local(event));
        host.setPointerCapture?.(event.pointerId);
        if (pointers.size === 2) {
          const [a, b] = [...pointers.values()] as [[number, number], [number, number]];
          pinch = { distance: Math.hypot(a[0] - b[0], a[1] - b[1]) };
        }
      };
      const move = (event: PointerEvent) => {
        const last = pointers.get(event.pointerId);
        if (!last) return;
        const now = local(event);
        if (pointers.size === 2 && pinch) {
          const other = [...pointers.entries()].find(([id]) => id !== event.pointerId)?.[1];
          if (!other) return;
          const distance = Math.hypot(now[0] - other[0], now[1] - other[1]);
          const middle: [number, number] = [(now[0] + other[0]) / 2, (now[1] + other[1]) / 2];
          if (pinch.distance > 0) slideView.zoomBy(distance / pinch.distance, middle);
          slideView.panBy((now[0] - last[0]) / 2, (now[1] - last[1]) / 2);
          pinch = { distance };
        } else if (pointers.size === 1) {
          slideView.panBy(now[0] - last[0], now[1] - last[1]);
        }
        pointers.set(event.pointerId, now);
      };
      const up = (event: PointerEvent) => {
        pointers.delete(event.pointerId);
        if (pointers.size < 2) pinch = null;
      };
      const wheel = (event: WheelEvent) => {
        event.preventDefault();
        const notches = event.deltaMode === 0 ? event.deltaY / 100 : event.deltaY / 3;
        slideView.zoomBy(STEP ** -notches, local(event as unknown as PointerEvent));
      };
      const listen = <K extends keyof HTMLElementEventMap>(
        type: K,
        listener: (event: HTMLElementEventMap[K]) => void,
        options?: AddEventListenerOptions,
      ) => {
        host.addEventListener(type, listener, options);
        cleanups.push(() => host.removeEventListener(type, listener, options));
      };
      listen("pointerdown", down);
      listen("pointermove", move);
      listen("pointerup", up);
      listen("pointercancel", up);
      listen("wheel", wheel, { passive: false });
      listen("contextmenu", (event) => event.preventDefault());

      setView(slideView);
      setSource(opened);
      const mm = slideView.mm;
      setShapeView({
        name: "slide",
        viewport: slideView,
        half: () => Number.POSITIVE_INFINITY,
        centreOn: (point, factor) => slideView.centreOn(point, factor),
        patient: false,
        seriesImage: true,
        image: () => ({
          assetId: opened.assetId,
          frame: slideView.plane,
          pixels: {
            toWorld: ([x, y]) => [x * mm, y * mm, 0],
            fromWorld: ([x, y]) => [x / mm, y / mm],
          },
          size: [structure.width, structure.height],
        }),
        millimetres: () => structure.mpp !== undefined,
      });
      setStatus({ kind: "ready" });
    })().catch((error: unknown) => {
      if (closed) return;
      console.error(error);
      setStatus({ kind: "error", message: "failed" });
    });
    return () => {
      closed = true;
      for (const cleanup of cleanups) cleanup();
      current?.close();
      setView(null);
      setSource(null);
      setShapeView(null);
    };
  }, [assetsKey, read]);

  const readout = useSyncExternalStore(view?.subscribe ?? noSubscribe, view?.current ?? noReadout);
  const layer = useMemo(
    () => (outer && source ? slideLayer(outer, target.id, source.assetId) : outer),
    [outer, target.id, source],
  );
  const planes = structure?.planes ?? 1;

  const ready = status.kind === "ready";
  useShown(target.id, assets, ready);
  const controls = ready && active;
  const group = intl.formatMessage(messages.group);
  const shortcut = (id: string, keys: string, label: keyof typeof messages, run: () => void) =>
    controls
      ? { id: `slide.${id}`, keys, label: intl.formatMessage(messages[label]), group, run }
      : null;
  useShortcut(shortcut("zoom-in", "=", "zoomIn", () => view?.zoomBy(STEP)));
  useShortcut(shortcut("zoom-out", "-", "zoomOut", () => view?.zoomBy(1 / STEP)));
  useShortcut(shortcut("fit", "r", "fit", () => view?.fit()));
  // While the selected shape is on screen with no tool armed, the arrow keys move it.
  const panning = controls && !editingShape;
  useShortcut(panning ? shortcut("left", "arrowleft", "left", () => view?.panPart(-1, 0)) : null);
  useShortcut(panning ? shortcut("right", "arrowright", "right", () => view?.panPart(1, 0)) : null);
  useShortcut(panning ? shortcut("up", "arrowup", "up", () => view?.panPart(0, -1)) : null);
  useShortcut(panning ? shortcut("down", "arrowdown", "down", () => view?.panPart(0, 1)) : null);
  // A stack's planes: Page Up and Page Down, as a volume's.
  const stepPlane = (by: number) => view?.setPlane(readout.plane + by);
  useShortcut(
    planes > 1 && readout.plane > 0
      ? shortcut("previous-plane", "pageup", "previousPlane", () => stepPlane(-1))
      : null,
  );
  useShortcut(
    planes > 1 && readout.plane < planes - 1
      ? shortcut("next-plane", "pagedown", "nextPlane", () => stepPlane(1))
      : null,
  );

  const bar = structure?.mpp && ready ? slideScaleBar(structure.mpp, readout.zoom, 120) : undefined;
  const zoomText = intl.formatMessage(zoomMessage, {
    zoom: intl.formatNumber(readout.zoom, { style: "percent", maximumFractionDigits: 1 }),
  });
  return (
    <div
      // Its details (`overlayDetail.tsx`) show while the pointer is over it.
      className={cn("absolute inset-0", OVERLAY_VIEW, status.kind === "loading" && LOADING_ONLY)}
      data-guide="slide-viewer"
      data-state={status.kind}
    >
      {controls && (
        <ToolbarGroup label={intl.formatMessage(messages.tools)} data-guide="slide-tools">
          <ToolAction
            icon={ZoomIn}
            label={intl.formatMessage(messages.zoomIn)}
            shortcut="slide.zoom-in"
            onPress={() => view?.zoomBy(STEP)}
            data-guide="slide-zoom-in"
          />
          <ToolAction
            icon={ZoomOut}
            label={intl.formatMessage(messages.zoomOut)}
            shortcut="slide.zoom-out"
            onPress={() => view?.zoomBy(1 / STEP)}
            data-guide="slide-zoom-out"
          />
          <ToolAction
            icon={Maximize}
            label={intl.formatMessage(messages.fit)}
            shortcut="slide.fit"
            onPress={() => view?.fit()}
            data-guide="slide-fit"
          />
        </ToolbarGroup>
      )}
      {controls && <ImageEntry guide="slide" />}
      {controls && planes > 1 && (
        <ToolbarGroup label={intl.formatMessage(messages.planes)} data-guide="slide-planes">
          <ToolAction
            icon={ChevronUp}
            label={intl.formatMessage(messages.previousPlane)}
            shortcut="slide.previous-plane"
            onPress={() => stepPlane(-1)}
            isDisabled={readout.plane <= 0}
            data-guide="slide-previous-plane"
          />
          <span
            className="px-1 py-0.5 text-center font-mono text-xs wrap-break-word tabular-nums"
            data-guide="slide-plane"
          >
            {intl.formatMessage(planeMessage, { plane: readout.plane + 1, planes })}
          </span>
          <ToolAction
            icon={ChevronDown}
            label={intl.formatMessage(messages.nextPlane)}
            shortcut="slide.next-plane"
            onPress={() => stepPlane(1)}
            isDisabled={readout.plane >= planes - 1}
            data-guide="slide-next-plane"
          />
        </ToolbarGroup>
      )}
      <div
        ref={element}
        className="absolute inset-0 cursor-crosshair touch-none"
        data-guide="slide-canvas"
        data-plane={readout.plane}
        data-level={readout.level}
        data-zoom={readout.zoom}
        data-cx={readout.cx}
        data-cy={readout.cy}
        data-drawn={readout.drawn}
      >
        <canvas ref={canvas} className="absolute inset-0 size-full" />
      </div>
      <ShapeLayerContext.Provider value={layer}>
        <ShapeOverlay view={shapeView} seriesId={target.id} assets={assets} drafts={drafts} />
        <ShapeKeys seriesId={target.id} drafts={drafts} enabled={controls} />
      </ShapeLayerContext.Provider>
      {ready && (
        <>
          {/* The zoom and the scan's magnification are details: there on the pointer, for a
              moment after a zoom, or by the reader's choice. */}
          <OverlayDetail
            value={zoomText}
            className={`${OVERLAY_TEXT} start-2 bottom-2`}
            data-guide="slide-zoom"
          >
            {zoomText}
            {structure?.magnification
              ? ` · ${intl.formatMessage(magnificationMessage, {
                  magnification: structure.magnification,
                })}`
              : ""}
          </OverlayDetail>
          {/* The scale bar is a measurement a pathologist reads sizes from: always there. */}
          {bar && (
            <div
              className={`${OVERLAY_TEXT} bottom-2 end-2 flex flex-col items-end gap-0.5`}
              data-guide="slide-scale"
            >
              <span>{intl.formatMessage(scaleMessage, { micrometres: bar.micrometres })}</span>
              <span
                className="block h-1.5 border-x border-b border-white/85 [filter:drop-shadow(0_0_1px_black)]"
                style={{ width: `${bar.pixels}px` }}
              />
            </div>
          )}
          {readout.failed > 0 && (
            <p
              role="alert"
              className="absolute inset-x-0 top-0 bg-surface px-3 py-1 text-sm text-warn-fg"
              data-guide="slide-load-failed"
            >
              {intl.formatMessage(messages.someFailed)}
            </p>
          )}
        </>
      )}
      {status.kind === "loading" && (
        <ViewerSpinner
          label={intl.formatMessage(messages.loading)}
          className="pointer-events-none absolute inset-0"
          // A slide reads the tiles it shows, never the whole file: no byte bar.
          showProgress={false}
        />
      )}
      {status.kind === "error" && <Note alert>{intl.formatMessage(messages[status.message])}</Note>}
    </div>
  );
}

const noSubscribe = () => () => {};
const NO_READOUT: Readout = { plane: 0, level: 0, zoom: 1, cx: 0, cy: 0, drawn: 0, failed: 0 };
const noReadout = () => NO_READOUT;

function Note({ children, alert = false }: { children: string; alert?: boolean }) {
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center">
      <p
        role={alert ? "alert" : "status"}
        className="max-w-sm rounded-control bg-surface px-3 py-2 text-sm text-fg-muted"
      >
        {children}
      </p>
    </div>
  );
}
