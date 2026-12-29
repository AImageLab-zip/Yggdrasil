/**
 * Cornerstone3D for this page, started once (docs/spikes/cs3d-loaders.md): core, the DICOM image
 * loader with its decode worker, the tools, the `ygg:` image loader, the streaming volume loader
 * and one rendering engine that every viewport shares. This module and everything that imports Cornerstone load lazily, with
 * the viewer chunk.
 *
 * Cache policy: decoded images are kept in Cornerstone's cache up to `CACHE_BYTES`; a viewer
 * releases its series' images and Part 10 instances when it closes (`releaseAsset`), and
 * `purge()` drops everything when the keys lock.
 */
import {
  cache,
  cornerstoneStreamingImageVolumeLoader,
  getRenderingEngine,
  init as initCore,
  RenderingEngine,
  Settings,
  type Types,
  volumeLoader,
} from "@cornerstonejs/core";
import { init as initDicomLoader } from "@cornerstonejs/dicom-image-loader";
import {
  addTool,
  CrosshairsTool,
  init as initTools,
  PanTool,
  StackScrollTool,
  TrackballRotateTool,
  WindowLevelTool,
  ZoomTool,
} from "@cornerstonejs/tools";
import { logging } from "@cornerstonejs/utils";
import { SizeObserver } from "@yggdrasil/viewer-shell";
import { forgetCovers } from "./covers.ts";
import { CACHE_BYTES } from "./largeImage.ts";
import { registerYggLoader, releaseAll } from "./loader.ts";
import { forgetVolumeFiles } from "./volumes.ts";

const ENGINE_ID = "ygg";

let started: Promise<void> | undefined;

/** Starts Cornerstone once per page; later calls return the same promise. */
export function startCornerstone(): Promise<void> {
  started ??= (async () => {
    quietLibraryLogs();
    initCore();
    initDicomLoader({
      maxWebWorkers: Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)),
    });
    initTools();
    // The tools draw their cursors as SVG object URLs, which a CSP without `blob:` refuses; the
    // viewer shows a crosshair cursor itself (spec §12).
    Settings.getRuntimeSettings().set("useCursors", false);
    for (const tool of [
      WindowLevelTool,
      PanTool,
      ZoomTool,
      StackScrollTool,
      CrosshairsTool,
      TrackballRotateTool,
    ]) {
      addTool(tool);
    }
    registerYggLoader();
    volumeLoader.registerVolumeLoader(
      "cornerstoneStreamingImageVolume",
      cornerstoneStreamingImageVolumeLoader as unknown as Types.VolumeLoaderFn,
    );
    cache.setMaxCacheSize(CACHE_BYTES);
    new RenderingEngine(ENGINE_ID);
  })();
  return started;
}

/**
 * The libraries' log lines that are noise here, so real errors stay visible: dcmjs reports each
 * slice's implicit-VR pixel data ("Invalid vr type ox - using OW", per slice), and Cornerstone
 * each plane of a single-file volume it finds no image ID for ("No imageId found …"); both are
 * handled as they say, and the images render.
 */
function quietLibraryLogs(): void {
  logging.getRootLogger("validation.dcmjs").setLevel("silent");
  logging.coreLog.getLogger("utilities", "getClosestImageId").setLevel("error");
}

export function renderingEngine(): RenderingEngine {
  const engine = getRenderingEngine(ENGINE_ID);
  if (!engine) throw new Error("Cornerstone is not started");
  return engine as RenderingEngine;
}

let sizes: SizeObserver | undefined;
let resizeFrame = 0;
const followed = new Set<HTMLElement>();
/** Frames a resize is tried again while Cornerstone keeps skipping it. */
const RESIZE_TRIES = 60;

/** Whether the element's canvas holds other than its displayed size in device pixels. */
function stale(element: HTMLElement): boolean {
  const canvas = element.querySelector("canvas");
  if (!canvas || canvas.clientWidth === 0 || canvas.clientHeight === 0) return false;
  // Cornerstone sizes its canvases with the page's ratio, even in the pop-out window.
  const ratio = window.devicePixelRatio || 1;
  return (
    canvas.width !== Math.round(canvas.clientWidth * ratio) ||
    canvas.height !== Math.round(canvas.clientHeight * ratio)
  );
}

/** What a viewport's zoom needs: Cornerstone's viewports of slices, stacks and renderings. */
interface Zoomable {
  readonly id: string;
  readonly element: HTMLElement;
  getZoom(): number;
  setZoom(zoom: number): void;
  getDisplayArea?(): unknown;
  render(): void;
}

function zoomable(viewport: unknown): viewport is Zoomable {
  const candidate = viewport as Partial<Zoomable> | undefined;
  return typeof candidate?.getZoom === "function" && typeof candidate.setZoom === "function";
}

/**
 * Each resized viewport's zoom relative to its fit, as it was before the resize: a fitted image
 * stays fitted (a panel opened or closed re-fits it), a zoomed one keeps its zoom in proportion.
 */
const zoomsBefore = new Map<string, number>();

function resizeSoon(tries: number): void {
  if (resizeFrame) return;
  resizeFrame = requestAnimationFrame(() => {
    resizeFrame = 0;
    const engine = getRenderingEngine(ENGINE_ID);
    if (!engine) return;
    const viewports = engine.getViewports().filter(zoomable);
    // Read before the first try only: a skipped resize leaves the camera as it was.
    for (const viewport of viewports) {
      if (followed.has(viewport.element) && stale(viewport.element) && !viewport.getDisplayArea?.())
        if (!zoomsBefore.has(viewport.id)) zoomsBefore.set(viewport.id, viewport.getZoom());
    }
    // Keeping each camera, then each image's zoom relative to its new fit.
    engine.resize(true, true);
    for (const viewport of viewports) {
      const zoom = zoomsBefore.get(viewport.id);
      if (zoom === undefined || stale(viewport.element)) continue;
      zoomsBefore.delete(viewport.id);
      if (Number.isFinite(zoom) && zoom > 0) {
        viewport.setZoom(zoom);
        viewport.render();
      }
    }
    // Cornerstone skips a resize while a render is pending: try again on the next frame.
    if (tries > 1 && [...followed].some(stale)) resizeSoon(tries - 1);
    else zoomsBefore.clear();
  });
}

/**
 * Keeps a viewport element's canvas at the element's size. Cornerstone sizes a canvas's pixels
 * when the element is enabled and stretches them with CSS afterwards: without this, a panel
 * opened or dragged, focus mode or a resized window distorts the image. One observer serves every
 * element and resizes the engine once per frame, keeping each camera's slice, pan and zoom
 * relative to the fit: a fitted image is re-fitted to its new size (a panel opened beside it no
 * longer crops it). Returns the call that stops following the element.
 */
export function followSize(element: HTMLElement): () => void {
  sizes ??= new SizeObserver(() => resizeSoon(RESIZE_TRIES));
  followed.add(element);
  sizes.observe(element);
  return () => {
    followed.delete(element);
    sizes?.unobserve(element);
  };
}

/** Drops every decoded image and Part 10 instance (the keys locked). */
export function purge(): void {
  if (!started) return;
  releaseAll();
  forgetCovers();
  forgetVolumeFiles();
  cache.purgeCache();
}
