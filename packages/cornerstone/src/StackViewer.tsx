/**
 * The stack viewer (spec §5, §12): one image of a series at a time, for DICOM series (volumes
 * slice by slice, radiographs) and PNG or JPEG pictures. Window/level with presets, pan, zoom
 * (nearest-neighbour sampling once image pixels are big; the Zoom tool's click zooms in, Alt- or
 * Shift-click out), a crosshair cursor,
 * a millimetre scale bar and patient-orientation letters. EXIF orientation turns the camera,
 * never the pixels, so image coordinates stay those of the stored file; so does a picture's
 * display transform (crop, mirror, rotation), from which point the viewer sets the camera
 * itself (`transform.ts`). 2D masks (asset-level labelmaps) show over the image they lie on.
 * Videos are stacks of their frames, decoded with WebCodecs, with a player's controls.
 *
 * Loaded lazily (`lazy.tsx`) with Cornerstone.
 */

import {
  Enums,
  eventTarget,
  metaData,
  type StackViewport,
  type Types,
  utilities,
} from "@cornerstonejs/core";
import { ToolGroupManager, Enums as ToolsEnums } from "@cornerstonejs/tools";
import type { ViewerAsset, ViewerProps } from "@yggdrasil/plugin-api";
import { Button, cn } from "@yggdrasil/ui";
import {
  annotationFrames,
  LOADING_ONLY,
  type PictureTransform,
  releaseFocus,
  TOOL_SET_CLASSES,
  ToolAction,
  ToolButton,
  ToolbarGroup,
  ToolPopover,
  useShapeLayer,
  useShell,
  useShortcut,
  useUndo,
  useVideoLayer,
  useViewerCell,
  ViewerSpinner,
} from "@yggdrasil/viewer-shell";
import {
  ChevronDown,
  ChevronUp,
  Contrast,
  FlipHorizontal2,
  Hand,
  RotateCcw,
  RotateCw,
  Shrink,
  ZoomIn,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ToggleButtonGroup } from "react-aria-components";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { AssistOverlay } from "./AssistOverlay.tsx";
import { Calibration } from "./Calibration.tsx";
import { applyCamera, isMirrored, type ShownCamera, setMirrored, shownCamera } from "./camera.ts";
import { centreOn, listenClickZoom } from "./clickZoom.ts";
import { DetailOverlay } from "./DetailOverlay.tsx";
import { followSize, renderingEngine, startCornerstone } from "./engine.ts";
import { causeMessages, type FailureCause, failureCause } from "./failure.ts";
import { dicomVolume } from "./geometry.ts";
import { ImageLabelmapOverlay, type PixelSampler } from "./LabelmapOverlay.tsx";
import { decodedImage, samplesOf, shownImage } from "./largeImage.ts";
import { FrameLoadError, imageIdOf, registerSource, releaseAsset, videoTrackOf } from "./loader.ts";
import { calibratedRegion } from "./measure.ts";
import {
  OVERLAY_QUIET,
  OVERLAY_TEXT,
  OVERLAY_VIEW,
  OverlayDetail,
  OverlayPosition,
} from "./overlayDetail.tsx";
import { CropMask, PictureTools } from "./PictureTransform.tsx";
import { Playback } from "./playback.ts";
import {
  Drafts,
  ShapeKeys,
  ShapeOverlay,
  type ShapeView,
  useShapeEditing,
} from "./ShapeOverlay.tsx";
import { stackHalfSpacing } from "./shapes.ts";
import { useShown } from "./shown.ts";
import {
  type Cine,
  dicomCine,
  edgeLabels,
  exifPresentation,
  imageAtFraction,
  isClip,
  NEAREST_FROM,
  nearestImage,
  patientOrientationEdges,
  scaleBar,
  stackFraction,
  stackImages,
  stackPlanes,
  type Vec3,
  type WindowPreset,
  windowPresets,
  zoomPercent,
} from "./stack.ts";
import { exposeViewer } from "./testHooks.ts";
import { displayMap, fittedCamera, isIdentity } from "./transform.ts";
import { VideoBar } from "./VideoBar.tsx";
import { decoderConfig, VideoError } from "./video.ts";
import {
  appliedPreset,
  DetailsButton,
  exactWindow,
  IMAGE_ICON,
  IMAGE_WINDOW,
  InvertButton,
  presetName,
  type ShownWindow,
  useImageKeys,
  WindowPresetButtons,
} from "./WindowPresets.tsx";
import { useCtrlWheel } from "./wheel.ts";

const messages = defineMessages({
  group: { id: "stackViewer.group", defaultMessage: "Image viewer" },
  tools: { id: "stackViewer.tools", defaultMessage: "Navigate" },
  image: { id: "stackViewer.image", defaultMessage: "Image" },
  windowLevel: { id: "stackViewer.windowLevel", defaultMessage: "Window/level" },
  pan: { id: "stackViewer.pan", defaultMessage: "Pan" },
  zoom: { id: "stackViewer.zoom", defaultMessage: "Zoom" },
  zoomNote: {
    id: "stackViewer.zoomNote",
    defaultMessage: "Click to zoom in, Alt+click to zoom out; drag or Ctrl+wheel",
  },
  reset: { id: "stackViewer.reset", defaultMessage: "Reset the view" },
  rotate: { id: "stackViewer.rotate", defaultMessage: "Rotate the view" },
  flip: { id: "stackViewer.flip", defaultMessage: "Mirror the view" },
  fit: { id: "stackViewer.fit", defaultMessage: "Fit to the view" },
  viewOnlyNote: {
    id: "stackViewer.viewOnlyNote",
    defaultMessage: "On this screen only: the picture is unchanged.",
  },
  previous: { id: "stackViewer.previous", defaultMessage: "Previous image" },
  next: { id: "stackViewer.next", defaultMessage: "Next image" },
  loading: { id: "stackViewer.loading", defaultMessage: "Loading the images…" },
  failed: { id: "stackViewer.failed", defaultMessage: "Images failed to load." },
  failedOne: { id: "stackViewer.failedOne", defaultMessage: "The image failed to load." },
  failedVideo: { id: "stackViewer.failedVideo", defaultMessage: "The video failed to load." },
  retry: { id: "stackViewer.retry", defaultMessage: "Try again" },
  first: { id: "stackViewer.first", defaultMessage: "First image" },
  last: { id: "stackViewer.last", defaultMessage: "Last image" },
  back10: { id: "stackViewer.back10", defaultMessage: "Back 10 images" },
  forward10: { id: "stackViewer.forward10", defaultMessage: "Forward 10 images" },
  someFailed: {
    id: "stackViewer.someFailed",
    defaultMessage: "Some images failed to load.",
  },
  empty: { id: "stackViewer.empty", defaultMessage: "No readable images." },
  noWebcodecs: {
    id: "stackViewer.noWebcodecs",
    defaultMessage: "Video not supported. Use a recent Chrome, Edge or Firefox.",
  },
});
const codecMessage = defineMessage<{ codec: string }>({
  id: "stackViewer.codec",
  defaultMessage: "Codec not supported ({codec}).",
});

const unsupported = defineMessage<{ format: string }>({
  id: "stackViewer.unsupported",
  defaultMessage: "Unsupported format: {format}.",
});
const position = defineMessage<{ index: number; count: number }>({
  id: "stackViewer.position",
  defaultMessage: "Image {index} of {count}",
});
const windowValue = defineMessage<{ width: number; center: number }>({
  id: "stackViewer.windowValue",
  defaultMessage: "W {width} L {center}",
});
const scaleValue = defineMessage<{ mm: number }>({
  id: "stackViewer.scale",
  defaultMessage: "{mm} mm",
});
const zoomValue = defineMessage<{ zoom: number }>({
  id: "stackViewer.zoomValue",
  defaultMessage: "{zoom}%",
});
const windowChange = defineMessage<{ preset: string }>({
  id: "stackViewer.windowChange",
  defaultMessage: "Window: {preset}",
});

/** The corner texts a viewer narrower than 16rem leaves out: the window, the scale and the zoom. */
const NARROW_HIDDEN = "@max-[16rem]:hidden";

const SUPPORTED = new Set([
  "application/dicom",
  "image/png",
  "image/jpeg",
  "image/heic",
  "video/mp4",
  "video/webm",
]);

type Tool = "window-level" | "pan" | "zoom";

const TOOL_NAMES: Record<Tool, string> = {
  "window-level": "WindowLevel",
  pan: "Pan",
  zoom: "Zoom",
};

interface Overlay {
  readonly index: number;
  readonly count: number;
  readonly voi?: { width: number; center: number };
  readonly scale?: { mm: number; pixels: number };
  readonly edges?: ReturnType<typeof edgeLabels>;
  /** The image's calibrated ultrasound regions, as canvas polygons (`x,y …`). */
  readonly regions?: readonly string[];
  /** The zoom and pan, as the address keeps them. */
  readonly camera?: ShownCamera;
  /** The zoom in percent: 100 is one image pixel per CSS pixel. */
  readonly zoom?: number;
  /** The view is mirrored left to right (the reader's Mirror toggle, undo and reset included). */
  readonly mirrored?: boolean;
}

type Status =
  | { kind: "loading" }
  | {
      kind: "ready";
      modality?: string;
      /** A colour picture: no window, so Pan holds the primary button and there is no Invert. */
      colour?: boolean;
    }
  | { kind: "error"; message: "failed" | "empty" | "noWebcodecs"; tooLarge?: boolean }
  | { kind: "codec"; codec: string }
  | { kind: "unsupported"; format: string };

/** The camera and display state the view controls change, for undo. */
interface ViewState {
  readonly camera?: Types.ICamera;
  readonly voi?: Types.VOIRange;
}

let viewports = 0;

/** How long the player waits for what the host draws over a frame (`VideoLayer.ready`). */
const READY_WAIT_MS = 1000;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The stack viewer; "Try again" on a failed load opens it afresh. */
export default function StackViewer(props: ViewerProps) {
  const [attempt, setAttempt] = useState(0);
  return <StackView key={attempt} {...props} onRetry={() => setAttempt((n) => n + 1)} />;
}

function StackView({
  target,
  assets,
  read,
  view,
  onView,
  onRetry,
}: ViewerProps & { onRetry: () => void }) {
  const intl = useIntl();
  const { stack: undo } = useUndo();
  const { active, link } = useViewerCell();
  const element = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLElement>(null);
  /** The view to open on (the address'), read once when the stack is shown. */
  const openingView = useRef(view);
  useCtrlWheel(root);
  const viewportRef = useRef<StackViewport | null>(null);
  const toolGroupRef = useRef<string | null>(null);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [overlay, setOverlay] = useState<Overlay>({ index: 0, count: 0 });
  const [tool, setTool] = useState<Tool>("window-level");
  /** The click of the Zoom tool zooms while it holds the primary button (no task's tool armed). */
  const clickZooms = useRef(false);
  /** An image other than the first one shown failed to load or decode. */
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadCause, setLoadCause] = useState<FailureCause | undefined>();
  const [shapeView, setShapeView] = useState<ShapeView | null>(null);
  const [sampler, setSampler] = useState<PixelSampler | null>(null);
  const drafts = useMemo(() => new Drafts(), []);
  const editingShape = useShapeEditing(drafts);
  const layer = useShapeLayer();
  /** The workspace's shapes as of the last render, for Cornerstone's event handlers. */
  const layerRef = useRef(layer);
  layerRef.current = layer;
  const videoLayer = useVideoLayer();
  const videoLayerRef = useRef(videoLayer);
  videoLayerRef.current = videoLayer;
  /**
   * Each video's and DICOM instance's frame timing, once read: a video's from its
   * index, an instance's from its metadata. Timed ones of several frames are cine loops, played
   * with the video player's bar.
   */
  const [cines, setCines] = useState<ReadonlyMap<string, Cine> | null>(null);
  /** A transform shown instead of the stored one (the whole picture while cropping). */
  const [preview, setPreview] = useState<PictureTransform | null>(null);
  const previewRef = useRef(preview);
  previewRef.current = preview;
  /** Shows the current image as its orientation and transform say (again, with `true`). */
  const presentRef = useRef<(again?: boolean) => void>(() => {});
  /** Whether the viewer has set the camera for a transform: it keeps doing so from then on. */
  const customRef = useRef(false);
  const orientationOf = useCallback(
    (assetId: string) => assets.find(({ id }) => id === assetId)?.meta.image?.orientation ?? 1,
    [assets],
  );
  /** The transform shown on an image: the preview, else the stored one; none on patient images. */
  const placedSeries = assets.every(
    ({ meta }) => meta.dicom?.imagePositionPatient && meta.dicom.imageOrientationPatient,
  );
  const transformOf = useCallback(
    (assetId: string, frame: number): PictureTransform | undefined =>
      placedSeries
        ? undefined
        : (previewRef.current ?? layerRef.current?.transform?.(assetId, frame)),
    [placedSeries],
  );

  const unsupportedAsset = assets.find(({ meta }) => !SUPPORTED.has(meta.mediaType));

  useEffect(() => {
    const host = element.current;
    if (!host || unsupportedAsset) return;
    let closed = false;
    const viewportId = `ygg-stack-${++viewports}`;
    const toolGroupId = `${viewportId}-tools`;
    const images = stackImages(assets);
    const imageIds = images.map(imageIdOf);
    const orientations = new Map(
      assets.map(({ id, meta }) => [id, meta.image?.orientation ?? 1] as const),
    );
    const placed = new Set(
      assets.filter(({ meta }) => meta.dicom?.imageOrientationPatient).map(({ id }) => id),
    );
    /** Patient Orientation of projection images without Image Orientation (Patient). */
    const oriented = new Map(
      assets.flatMap(({ id, meta }) => {
        const letters = meta.dicom?.patientOrientation;
        return letters && !placed.has(id) ? [[id, letters as [string, string]] as const] : [];
      }),
    );
    // Linked navigation: the nearest image to the shared patient point, or the same place
    // by index when this stack or the viewer that moved has no patient geometry.
    const planes = stackPlanes(assets, images);
    let leave = () => {};
    let unfollow = () => {};
    let unzoom = () => {};
    const listeners: [EventTarget, string, EventListener][] = [];
    const listen = (on: EventTarget, type: string, listener: EventListener) => {
      on.addEventListener(type, listener);
      listeners.push([on, type, listener]);
    };

    (async () => {
      await startCornerstone();
      if (closed) return;
      if (images.length === 0) {
        setStatus({ kind: "error", message: "empty" });
        return;
      }
      for (const asset of assets) {
        const { mediaType, format } = asset.meta;
        registerSource(asset.id, {
          mediaType,
          read: () => read(asset.id),
          ...(asset.meta.image && { size: asset.meta.image }),
          ...(asset.meta.video && {
            video: {
              format: format === "webm" ? "webm" : "mp4",
              size: asset.size ?? 0,
              read: (start: number, end: number) => read(asset.id, start, end),
            },
          }),
        });
      }
      // A video's index (its frames' times) is read before its first frame is shown.
      const videoId = assets.length === 1 && assets[0]?.meta.video ? assets[0].id : undefined;
      const track = videoId ? await videoTrackOf(videoId) : undefined;
      if (track) await decoderConfig(track);
      if (closed) return;
      const timing = new Map<string, Cine>();
      for (const asset of assets) {
        if (track && asset.id === videoId) {
          timing.set(asset.id, { times: track.times, duration: track.duration, timed: true });
        } else if (asset.meta.dicom) {
          const cine = dicomCine(asset.meta.dicom);
          // A clip without a stated frame time still plays, at the assumed rate.
          timing.set(
            asset.id,
            !cine.timed && isClip(asset.meta.dicom) ? { ...cine, timed: true } : cine,
          );
        }
      }
      /** A series of one cine loop (a video, or a timed multi-frame instance) starts at frame 0. */
      const loop = assets.length === 1 && (timing.get(assets[0]?.id ?? "")?.timed ?? false);
      const engine = renderingEngine();
      engine.enableElement({
        viewportId,
        element: host,
        type: Enums.ViewportType.STACK,
        defaultOptions: { background: [0, 0, 0] },
      });
      unfollow = followSize(host);
      // Cornerstone makes the element focusable and cancels every key typed into it; the viewer's
      // keys are the shell's shortcuts (spec §12), so the element never takes the focus.
      host.removeAttribute("tabindex");
      const viewport = engine.getViewport(viewportId) as StackViewport;
      viewportRef.current = viewport;
      unzoom = listenClickZoom(viewport, () => clickZooms.current);

      const toolGroup = ToolGroupManager.createToolGroup(toolGroupId);
      if (!toolGroup) throw new Error(`tool group ${toolGroupId} exists`);
      toolGroupRef.current = toolGroupId;
      for (const name of [...Object.values(TOOL_NAMES), "StackScroll"]) {
        toolGroup.addTool(name);
      }
      toolGroup.addViewport(viewportId, engine.id);
      const { MouseBindings } = ToolsEnums;
      toolGroup.setToolActive("WindowLevel", {
        bindings: [{ mouseButton: MouseBindings.Primary }],
      });
      toolGroup.setToolActive("Pan", { bindings: [{ mouseButton: MouseBindings.Auxiliary }] });
      // Two fingers pinch to zoom and move to pan (Cornerstone's Zoom tool pans with them).
      // Ctrl+wheel zooms whatever tool holds the primary button; the plain wheel scrolls.
      toolGroup.setToolActive("Zoom", {
        bindings: [
          { mouseButton: MouseBindings.Secondary },
          { numTouchPoints: 2 },
          { mouseButton: MouseBindings.Wheel, modifierKey: ToolsEnums.KeyboardBindings.Ctrl },
        ],
      });
      toolGroup.setToolActive("StackScroll", { bindings: [{ mouseButton: MouseBindings.Wheel }] });

      /**
       * EXIF orientation of the current image, as a camera turn, when it changes. Once a picture
       * has a display transform, the viewer sets the whole camera itself, for every image
       * it shows from then on (Cornerstone re-applies its own presentation on each new image).
       */
      let presented: number | undefined;
      let shown: string | undefined;
      customRef.current = false;
      const present = (again = false) => {
        const image = images[viewport.getCurrentImageIdIndex()];
        const assetId = image?.assetId ?? "";
        const frame = image?.frame ? image.frame - 1 : 0;
        const orientation = orientations.get(assetId) ?? 1;
        const transform = transformOf(assetId, frame);
        // A quarter turn (EXIF 5 to 8) swaps the picture's width and height: Cornerstone fits the
        // picture before it turns it, so a wide viewer would show it overflowing; the viewer fits
        // the turned picture itself.
        if (!customRef.current && isIdentity(transform) && orientation <= 4) {
          if (orientation === presented) return;
          presented = orientation;
          viewport.setViewPresentation(exifPresentation(orientation));
          return;
        }
        const key = `${assetId}|${frame}|${orientation}|${JSON.stringify(transform ?? {})}`;
        if (customRef.current && !again && key === shown) return;
        const data = shownImage(viewport);
        if (!data) return;
        customRef.current = true;
        shown = key;
        const map = displayMap(transform, data.size, orientation);
        const fitted = fittedCamera(
          map,
          data.pixels,
          host.clientWidth / Math.max(1, host.clientHeight),
        );
        const camera = viewport.getCamera();
        const [p = [0, 0, 1], f = [0, 0, 0]] = [camera.position, camera.focalPoint];
        const distance = Math.hypot(p[0] - f[0], p[1] - f[1], p[2] - f[2]) || 1;
        const [n, focal] = [fitted.viewPlaneNormal, fitted.focalPoint];
        viewport.setCamera({
          viewUp: [...fitted.viewUp],
          viewPlaneNormal: [...n],
          focalPoint: [...focal],
          position: [
            focal[0] + n[0] * distance,
            focal[1] + n[1] * distance,
            focal[2] + n[2] * distance,
          ],
          parallelScale: fitted.parallelScale,
        });
        viewport.render();
      };
      presentRef.current = present;
      const update = () => {
        const index = viewport.getCurrentImageIdIndex();
        const camera = viewport.getCamera();
        const current = shownImage(viewport);
        const image = current?.image;
        // World millimetres per CSS pixel along the canvas' vertical.
        const [a, b] = [viewport.canvasToWorld([0, 0]), viewport.canvasToWorld([0, 1])];
        const worldPerPixel = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
        const imagePixel = image?.rowPixelSpacing || 1;
        const nearest = imagePixel / worldPerPixel >= NEAREST_FROM;
        const interpolationType = nearest
          ? Enums.InterpolationType.NEAREST
          : Enums.InterpolationType.LINEAR;
        if (viewport.getProperties().interpolationType !== interpolationType) {
          viewport.setProperties({ interpolationType });
          viewport.render();
        }
        const { voiRange: range } = viewport.getProperties();
        const assetId = images[index]?.assetId ?? "";
        const hasSpacing = (viewport as unknown as { hasPixelSpacing?: boolean }).hasPixelSpacing;
        const window = range && utilities.windowLevel.toWindowLevel(range.lower, range.upper);
        const letters = oriented.get(assetId);
        const direction = letters ? current?.direction : undefined;
        const regions = assets
          .find(({ id }) => id === assetId)
          ?.meta.dicom?.ultrasoundRegions?.filter(calibratedRegion);
        const frame = regions?.length ? current?.pixels : undefined;
        setOverlay({
          regions:
            frame &&
            regions?.map(({ x0, y0, x1, y1 }) =>
              (
                [
                  [x0 - 0.5, y0 - 0.5],
                  [x1 + 0.5, y0 - 0.5],
                  [x1 + 0.5, y1 + 0.5],
                  [x0 - 0.5, y1 + 0.5],
                ] as const
              )
                .map((corner) => {
                  const [x = 0, y = 0] = viewport.worldToCanvas([
                    ...frame.toWorld(corner),
                  ] as Types.Point3);
                  return `${x},${y}`;
                })
                .join(" "),
            ),
          index,
          count: imageIds.length,
          // An 8-bit picture's whole range is no window worth reading ("W 255 L 128"): shown
          // once the reader changes it.
          voi:
            window && !image?.color && !(range && wholeByte(range))
              ? { width: Math.round(window.windowWidth), center: Math.round(window.windowCenter) }
              : undefined,
          scale: hasSpacing ? scaleBar(worldPerPixel, host.clientWidth / 4) : undefined,
          camera: shownCamera(viewport),
          zoom: zoomPercent(imagePixel, worldPerPixel),
          mirrored: isMirrored(viewport),
          edges: !(camera.viewUp && camera.viewPlaneNormal)
            ? undefined
            : placed.has(assetId)
              ? edgeLabels(camera.viewUp as Vec3, camera.viewPlaneNormal as Vec3)
              : letters && direction
                ? patientOrientationEdges(
                    letters,
                    [direction[0] ?? 1, direction[1] ?? 0, direction[2] ?? 0],
                    [direction[3] ?? 0, direction[4] ?? 1, direction[5] ?? 0],
                    camera.viewUp as Vec3,
                    camera.viewPlaneNormal as Vec3,
                  )
                : undefined,
        });
      };
      // The secondary button zooms.
      listen(host, "contextmenu", (event) => event.preventDefault());
      // The tools cancel mousedown, which would leave the focus where it was (say, in the
      // worklist, which keeps the arrow keys): pressing the image releases it, as a click would.
      listen(host, "pointerdown", () => {
        releaseFocus(host);
      });
      listen(host, Enums.Events.CAMERA_MODIFIED, update);
      listen(host, Enums.Events.VOI_MODIFIED, update);
      /**
       * Tells the workspace which image (and frame, of a video or a DICOM instance)
       * of the open series is on screen.
       */
      const publish = () => {
        const shapes = layerRef.current;
        const index = viewport.getCurrentImageIdIndex();
        const image = images[index];
        const assetId = image?.assetId;
        if (assetId) shapes?.onImage?.(target.id, assetId);
        const cine = assetId ? timing.get(assetId) : undefined;
        if (assetId && cine) {
          const frame = (image?.frame ?? 1) - 1;
          videoLayerRef.current?.onFrame?.({
            seriesId: target.id,
            assetId,
            frame,
            time: cine.times[frame] ?? 0,
            times: cine.times,
            duration: cine.duration,
          });
        }
      };
      /** The image a linked move asked for, so arriving there is not sent back. */
      let followed: number | undefined;
      let joined: ReturnType<NonNullable<typeof link>["join"]> | undefined;
      listen(host, Enums.Events.STACK_NEW_IMAGE, () => {
        present(true);
        update();
        publish();
        const index = viewport.getCurrentImageIdIndex();
        if (followed === index) {
          followed = undefined;
          return;
        }
        followed = undefined;
        joined?.navigate(planes?.[index]?.centre ?? null, stackFraction(index, imageIds.length));
      });
      listen(eventTarget, Enums.Events.IMAGE_LOAD_ERROR, ((event: CustomEvent) => {
        if (imageIds.includes(event.detail?.imageId)) {
          setLoadFailed(true);
          setLoadCause(failureCause(event.detail?.error));
        }
      }) as EventListener);

      // The image the workspace asks for (the address' `asset`) comes first, so the first image
      // reported is the one asked for and the address keeps it; else a video or cine loop starts
      // at its first frame, other stacks in their middle.
      const wanted = layerRef.current?.image;
      const asked = wanted === undefined ? -1 : images.findIndex((i) => i.assetId === wanted);
      // Else the address' slice, else a video or cine loop starts at its first frame, other stacks
      // in their middle.
      const kept = openingView.current;
      const slice =
        !loop && kept?.slice !== undefined && kept.slice <= imageIds.length ? kept.slice - 1 : -1;
      const opening = loop ? 0 : slice >= 0 ? slice : Math.floor((imageIds.length - 1) / 2);
      const first = asked < 0 || (!loop && images[opening]?.assetId === wanted) ? opening : asked;
      await viewport.setStack(imageIds, first);
      if (closed) return;
      // The address' window, on a grey-scale image.
      if (kept?.window && viewport.getCornerstoneImage()?.color !== true) {
        const { width, center } = kept.window;
        viewport.setProperties({
          voiRange: utilities.windowLevel.toLowHighRange(width, center),
        });
      }
      present(true);
      // The address' zoom and pan, on the fitted image.
      if (kept) applyCamera(viewport, kept);
      viewport.render();
      const modality = metaData.get(
        Enums.MetadataModules.GENERAL_SERIES,
        viewport.getCurrentImageId(),
      )?.modality as string | undefined;
      update();
      const colour = viewport.getCornerstoneImage()?.color === true;
      if (colour) {
        const primary = { mouseButton: MouseBindings.Primary };
        toolGroup.setToolPassive("WindowLevel", { removeAllBindings: [primary] });
        toolGroup.setToolActive("Pan", { bindings: [primary] });
        setTool("pan");
      }
      setStatus({ kind: "ready", modality, colour });
      setCines(timing);
      exposeViewer(target.id, viewport, imageIds, host);
      if (link) {
        joined = link.join((point, fraction) => {
          const index =
            point && planes
              ? nearestImage(planes, point as Vec3)
              : fraction === undefined
                ? undefined
                : imageAtFraction(fraction, imageIds.length);
          if (index === undefined || index === viewport.getCurrentImageIdIndex()) return;
          followed = index;
          void viewport.setImageIdIndex(index);
        });
        leave = () => joined?.leave();
      }
      const half = stackHalfSpacing(assets);
      const annotated = new Map<string, ReadonlySet<number>>();
      // Voxel selectors need the series' canonical geometry: DICOM stacks that form a volume.
      const layout = dicomVolume(assets);
      const volume = layout.ok ? layout.geometry : null;
      setShapeView({
        name: "stack",
        viewport,
        // The image nearest a position: placed series only.
        ...(planes && {
          goTo: (world: Vec3) => {
            const index = nearestImage(planes, world);
            if (index !== viewport.getCurrentImageIdIndex()) {
              void viewport.setImageIdIndex(index).catch(() => {});
            }
            return true;
          },
        }),
        centreOn: (point, factor) => centreOn(viewport, [...point], factor),
        half: () => half,
        // A stack of several images, not a video's or a cine loop's frames.
        sliced: images.length > 1 && timing.size === 0,
        volume: () => volume,
        // Positions and orientations make world space the patient's; pictures have neither.
        patient: placedSeries,
        image: () => {
          const image = images[viewport.getCurrentImageIdIndex()];
          const data = shownImage(viewport);
          if (!image || !data) return null;
          return {
            assetId: image.assetId,
            // Stack frames count from 1, selector frames from 0.
            frame: image.frame ? image.frame - 1 : 0,
            pixels: data.pixels,
            size: data.size,
            ...(data.copy && { drawn: data.copy.pixels }),
          };
        },
        // A video's or DICOM instance's annotated frames at a task's annotation frame rate.
        ...(timing.size > 0 && {
          annotationFrame: (frame: number, rate: number) => {
            const assetId = images[viewport.getCurrentImageIdIndex()]?.assetId ?? "";
            const cine = timing.get(assetId);
            if (!cine) return true;
            const key = `${assetId}|${rate}`;
            let frames = annotated.get(key);
            if (!frames) {
              frames = new Set(annotationFrames(cine.times, rate));
              annotated.set(key, frames);
            }
            return frames.has(frame);
          },
        }),
        // Images with a pixel spacing measure in millimetres; pictures in pixels.
        millimetres: () => {
          const image = images[viewport.getCurrentImageIdIndex()];
          const asset = assets.find(({ id }) => id === image?.assetId);
          return Boolean(asset?.meta.dicom?.pixelSpacing);
        },
        values: () => {
          const data = shownImage(viewport);
          if (!data) return null;
          return {
            unit: modality === "CT" ? "HU" : "1",
            pixels: {
              frame: data.pixels,
              at: (column, row) => pixelValue(decodedImage(viewport), [column, row]),
            },
            span: pixelSpan(viewport.getCornerstoneImage()),
          };
        },
      });
      setSampler(
        () => (pixel: readonly [number, number]) => pixelValue(decodedImage(viewport), pixel),
      );
      publish();
    })().catch((failure: unknown) => {
      if (closed) return;
      console.error(failure);
      const error = failure instanceof FrameLoadError ? failure.cause : failure;
      if (error instanceof VideoError && error.code === "no-webcodecs") {
        setStatus({ kind: "error", message: "noWebcodecs" });
      } else if (error instanceof VideoError && error.code === "codec") {
        const codec = assets[0]?.meta.video?.codec ?? "";
        setStatus({ kind: "codec", codec });
      } else {
        const tooLarge = failureCause(error) === "tooLarge";
        setStatus({ kind: "error", message: "failed", tooLarge });
      }
    });

    return () => {
      closed = true;
      setCines(null);
      presentRef.current = () => {};
      leave();
      unfollow();
      unzoom();
      setShapeView(null);
      setSampler(null);
      for (const [on, type, listener] of listeners) on.removeEventListener(type, listener);
      exposeViewer(target.id, null, [], host);
      if (toolGroupRef.current) ToolGroupManager.destroyToolGroup(toolGroupRef.current);
      toolGroupRef.current = null;
      viewportRef.current = null;
      void startCornerstone().then(() => {
        const engine = renderingEngine();
        if (engine.getViewport(viewportId)) engine.disableElement(viewportId);
        for (const asset of assets) {
          releaseAsset(
            asset.id,
            imageIds.filter((id) => id.startsWith(`ygg:${asset.id}`)),
          );
        }
      });
    };
  }, [target.id, assets, read, unsupportedAsset, link, placedSeries, transformOf]);

  const ready = status.kind === "ready";
  useShown(target.id, assets, ready && !loadFailed);
  // A load that failed is tried again by itself once the connection is back.
  const failedLoad = (status.kind === "error" && status.message === "failed") || loadFailed;
  useEffect(() => {
    if (!failedLoad) return;
    window.addEventListener("online", onRetry);
    return () => window.removeEventListener("online", onRetry);
  }, [failedLoad, onRetry]);
  // In a hanging protocol, only the active cell's viewer has the toolbar and the keys.
  const controls = ready && active;

  // A picture's transform changed (stored, or the crop preview): show it.
  const onScreen = stackImages(assets)[overlay.index];
  const transformKey = onScreen
    ? JSON.stringify(transformOf(onScreen.assetId, onScreen.frame ? onScreen.frame - 1 : 0) ?? {})
    : "";
  useEffect(() => {
    if (ready) presentRef.current();
  }, [ready, transformKey, preview]);

  // The workspace asks for an image of the open series (the task panel's choice): show it.
  const requested = assets.some(({ id }) => id === layer?.image) ? layer?.image : undefined;
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!ready || !requested || !viewport) return;
    const images = stackImages(assets);
    if (images[viewport.getCurrentImageIdIndex()]?.assetId === requested) return;
    const index = images.findIndex(({ assetId }) => assetId === requested);
    if (index >= 0) void viewport.setImageIdIndex(index);
  }, [ready, requested, assets]);

  // The cine loop on screen (a video, or a timed multi-frame instance) and where its frames
  // start in the stack.
  const cine = onScreen && cines?.get(onScreen.assetId);
  const loop = cine?.timed && cine.times.length > 1 ? cine : null;
  // The view as the reader moves (the address keeps it): the image and, on grey scale, the window.
  const reportView = useRef(onView);
  reportView.current = onView;
  const shownWidth = overlay.voi?.width;
  const shownCenter = overlay.voi?.center;
  const looping = loop !== null;
  const zoom = overlay.camera?.zoom;
  const [panX, panY] = overlay.camera?.pan ?? [];
  useEffect(() => {
    if (!ready || overlay.count < 1 || looping) return;
    // The window as the view has it, not as the overlay rounds it: the address opens on the
    // same range again.
    const range =
      shownWidth === undefined ? undefined : viewportRef.current?.getProperties().voiRange;
    const window = range
      ? exactWindow(range)
      : shownWidth !== undefined && shownCenter !== undefined
        ? { width: shownWidth, center: shownCenter }
        : undefined;
    reportView.current?.({
      ...(overlay.count > 1 && { slice: overlay.index + 1 }),
      ...(window && { window }),
      ...(zoom !== undefined && { zoom }),
      ...(panX !== undefined && panY !== undefined && { pan: [panX, panY] as const }),
    });
  }, [ready, overlay.index, overlay.count, shownWidth, shownCenter, looping, zoom, panX, panY]);
  const start = onScreen ? firstImageOf(assets, onScreen.assetId) : 0;
  const cineRef = useRef({ cine, start, seriesId: target.id });
  cineRef.current = { cine, start, seriesId: target.id };

  // The player of the cine loop on screen: it plays, and every jump (the bar's, the arrow keys',
  // the workspace's) pauses it first and lands on its frame.
  const [playback] = useState(
    () =>
      new Playback({
        current: () => {
          const viewport = viewportRef.current;
          return viewport ? viewport.getCurrentImageIdIndex() - cineRef.current.start : 0;
        },
        show: async (frame) => {
          const viewport = viewportRef.current;
          const index = cineRef.current.start + frame;
          if (!viewport || viewport.getCurrentImageIdIndex() === index) return;
          // The frame shows with what the host draws over it (its masks), once that is ready.
          const ready = videoLayerRef.current?.ready?.(cineRef.current.seriesId, frame);
          if (ready) await Promise.race([ready, delay(READY_WAIT_MS)]);
          await viewport.setImageIdIndex(index);
        },
      }),
  );
  const loopTimes = loop?.times;
  const loopDuration = loop?.duration ?? 0;
  useEffect(() => {
    playback.load(loopTimes ?? [], loopDuration);
  }, [playback, loopTimes, loopDuration]);
  useEffect(() => () => playback.pause(), [playback]);
  // Annotation mode holds the frame: entering it pauses the player on the frame it shows.
  const locked = videoLayer?.locked === true;
  useEffect(() => {
    if (locked) void playback.stop();
  }, [playback, locked]);

  // The workspace asks the player for a frame of the image on screen (a temporal annotation's
  // start; a mask's frame).
  const seek = videoLayer?.seek?.seriesId === target.id ? videoLayer.seek : undefined;
  useEffect(() => {
    const viewport = viewportRef.current;
    const { cine: shown, start } = cineRef.current;
    if (!ready || !seek || !viewport || !shown) return;
    if (shown.timed && shown.times.length > 1) {
      void playback.seek(seek.frame);
      return;
    }
    const index = start + Math.min(Math.max(0, seek.frame), shown.times.length - 1);
    if (viewport.getCurrentImageIdIndex() !== index) void viewport.setImageIdIndex(index);
  }, [ready, seek?.nonce]);

  // Choosing one of the viewer's tools puts down the task's tool that held the primary button.
  const { annotationTool } = useShell();
  clickZooms.current = tool === "zoom" && !annotationTool;
  const selectTool = (next: Tool) => {
    annotationTool?.disarm();
    const toolGroupId = toolGroupRef.current;
    const toolGroup = toolGroupId ? ToolGroupManager.getToolGroup(toolGroupId) : undefined;
    if (!toolGroup) return;
    const primary = { mouseButton: ToolsEnums.MouseBindings.Primary };
    // Only the primary button changes hands: pan and zoom keep their own buttons.
    toolGroup.setToolPassive(TOOL_NAMES[tool], { removeAllBindings: [primary] });
    toolGroup.setToolActive(TOOL_NAMES[next], { bindings: [primary] });
    setTool(next);
  };

  /**
   * Applies a view change and records it on the undo stack: the window, and the camera too when
   * the change moves it (so undoing a preset keeps a zoom made since).
   */
  const change = (
    label: string,
    apply: (viewport: StackViewport) => void,
    { camera = false } = {},
  ) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const capture = (): ViewState => ({
      camera: camera ? viewport.getCamera() : undefined,
      voi: viewport.getProperties().voiRange,
    });
    const restore = (state: ViewState) => {
      if (viewportRef.current !== viewport) return;
      if (state.camera) viewport.setCamera(state.camera);
      if (state.voi) viewport.setProperties({ voiRange: state.voi });
      viewport.render();
    };
    const before = capture();
    apply(viewport);
    viewport.render();
    const after = capture();
    undo.push({ label, undo: () => restore(before), redo: () => restore(after) });
  };

  /** The preset last chosen, with the window it set: selected while the image keeps it. */
  const [chosen, setChosen] = useState<{ id: string; window: ShownWindow } | null>(null);
  const applyPreset = (preset: WindowPreset | null) => {
    const id = preset?.id ?? IMAGE_WINDOW;
    change(intl.formatMessage(windowChange, { preset: presetName(intl, id) }), (viewport) => {
      if (preset) {
        const voiRange = utilities.windowLevel.toLowHighRange(preset.width, preset.center);
        viewport.setProperties({ voiRange });
      } else viewport.resetProperties();
    });
    const range = viewportRef.current?.getProperties().voiRange;
    const window = range && utilities.windowLevel.toWindowLevel(range.lower, range.upper);
    setChosen(
      window
        ? {
            id,
            window: {
              width: Math.round(window.windowWidth),
              center: Math.round(window.windowCenter),
            },
          }
        : null,
    );
  };

  // Invert: the grey scale the other way round (a reset clears it, as it clears the window).
  const [inverted, setInverted] = useState(false);
  const invert = (next: boolean) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    viewport.setProperties({ invert: next });
    viewport.render();
    setInverted(next);
  };

  const resetView = () => {
    setInverted(false);
    change(
      intl.formatMessage(messages.reset),
      (viewport) => {
        viewport.resetProperties();
        if (customRef.current) {
          presentRef.current(true);
          return;
        }
        viewport.resetCamera();
        const assetId = stackImages(assets)[viewport.getCurrentImageIdIndex()]?.assetId;
        const orientation = assets.find(({ id }) => id === assetId)?.meta.image?.orientation;
        viewport.setViewPresentation(exifPresentation(orientation));
      },
      { camera: true },
    );
  };

  // The reader's own view of a picture (spec §12): turned, mirrored, fitted or at one screen pixel
  // per image pixel. Camera changes only, undoable, never stored: the picture's display transform
  // (`PictureTransform`) is the uploaders' and every reader's.
  const rotateView = () =>
    change(
      intl.formatMessage(messages.rotate),
      (viewport) => {
        const { rotation = 0 } = viewport.getViewPresentation();
        viewport.setViewPresentation({ rotation: (rotation + 90) % 360 });
      },
      { camera: true },
    );
  const flipView = () =>
    change(
      intl.formatMessage(messages.flip),
      (viewport) => {
        setMirrored(viewport, !isMirrored(viewport));
      },
      { camera: true },
    );
  const fitView = () =>
    change(
      intl.formatMessage(messages.fit),
      (viewport) => {
        const { rotation = 0 } = viewport.getViewPresentation();
        const mirrored = isMirrored(viewport);
        viewport.resetCamera();
        viewport.setViewPresentation({ rotation });
        setMirrored(viewport, mirrored);
      },
      { camera: true },
    );
  const step = (delta: number) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    // A cine loop's player pauses first, then the stack steps from the frame it stopped on.
    void playback.stop().then(() => {
      if (viewportRef.current === viewport) void utilities.scroll(viewport, { delta });
    });
  };

  const group = intl.formatMessage(messages.group);
  const shortcut = (id: string, keys: string, label: string, run: () => void) => ({
    id: `stack.${id}`,
    keys,
    label,
    group,
    run,
  });
  useShortcut(
    controls && !(status.kind === "ready" && status.colour)
      ? shortcut("window-level", "w", intl.formatMessage(messages.windowLevel), () =>
          selectTool("window-level"),
        )
      : null,
  );
  useShortcut(
    controls
      ? shortcut("pan", "h", intl.formatMessage(messages.pan), () => selectTool("pan"))
      : null,
  );
  useShortcut(
    controls
      ? shortcut("zoom", "z", intl.formatMessage(messages.zoom), () => selectTool("zoom"))
      : null,
  );
  useShortcut(
    controls ? shortcut("reset", "r", intl.formatMessage(messages.reset), resetView) : null,
  );
  // While the selected shape is on screen with no tool armed, the arrow keys move it.
  const stepping = controls && !editingShape;
  useShortcut(
    stepping
      ? shortcut("previous", "arrowup", intl.formatMessage(messages.previous), () => step(-1))
      : null,
  );
  useShortcut(
    stepping
      ? shortcut("next", "arrowdown", intl.formatMessage(messages.next), () => step(1))
      : null,
  );
  // Jumps through the stack; fallbacks, so a video's Page Up and Down win.
  const jump = (id: string, keys: string, label: string, delta: number) =>
    stepping ? { ...shortcut(id, keys, label, () => step(delta)), fallback: true } : null;
  useShortcut(jump("first", "home", intl.formatMessage(messages.first), -1_000_000));
  useShortcut(jump("last", "end", intl.formatMessage(messages.last), 1_000_000));
  useShortcut(jump("back-10", "pageup", intl.formatMessage(messages.back10), -10));
  useShortcut(jump("forward-10", "pagedown", intl.formatMessage(messages.forward10), 10));

  const presets = windowPresets(status.kind === "ready" ? status.modality : undefined);
  const colour = status.kind === "ready" && status.colour === true;
  useImageKeys({
    enabled: controls,
    group,
    presets: presets.length > 0 || overlay.voi ? presets : null,
    onApply: applyPreset,
    invert: colour ? null : () => invert(!inverted),
  });

  if (unsupportedAsset) {
    return (
      <Note alert>{intl.formatMessage(unsupported, { format: unsupportedAsset.meta.format })}</Note>
    );
  }

  const tools: [Tool, typeof Contrast, keyof typeof messages, string][] = [
    ...(colour
      ? []
      : [
          ["window-level", Contrast, "windowLevel", "W"] as [
            Tool,
            typeof Contrast,
            keyof typeof messages,
            string,
          ],
        ]),
    ["pan", Hand, "pan", "H"],
    ["zoom", ZoomIn, "zoom", "Z"],
  ];

  return (
    // Focusable, so a keyboard reaches the image: the arrow keys and the other viewer keys are the
    // shell's shortcuts, typed here rather than into Cornerstone's element (which cancels them).
    <section
      ref={root}
      aria-label={intl.formatMessage(messages.group)}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the viewport takes the keyboard focus (spec §12)
      tabIndex={0}
      // A size container: a narrow viewer drops its window and scale texts (`NARROW_HIDDEN`).
      className={cn(
        "@container absolute inset-0 outline-none focus-visible:focus-ring focus-visible:outline-offset-[-2px]",
        // Its details show while the pointer is over it or it has the keyboard focus.
        OVERLAY_VIEW,
        // Until the first image, only the spinner.
        status.kind === "loading" && LOADING_ONLY,
      )}
      data-guide="stack-viewer"
      data-state={status.kind}
    >
      {controls && (
        <ToolbarGroup
          label={intl.formatMessage(messages.tools)}
          section="navigate"
          data-guide="stack-tools"
        >
          {/* A task's tool holds the primary button: none of these is selected meanwhile, and
              choosing one puts it down. */}
          <ToggleButtonGroup
            aria-label={intl.formatMessage(messages.tools)}
            selectionMode="single"
            selectedKeys={annotationTool ? [] : [tool]}
            onSelectionChange={(keys) => {
              const [next] = keys;
              if (typeof next !== "string") return;
              selectTool(next as Tool);
            }}
            className={TOOL_SET_CLASSES}
          >
            {tools.map(([id, Icon, label, key]) => (
              <ToolButton
                key={id}
                id={id}
                icon={Icon}
                label={intl.formatMessage(messages[label])}
                keys={key}
                {...(id === "zoom" && { note: intl.formatMessage(messages.zoomNote) })}
                data-guide={`stack-tool-${id}`}
              />
            ))}
          </ToggleButtonGroup>
          {/* A stack's other images are a press away, not only a wheel or a key. */}
          {loop === null && overlay.count > 1 && (
            <>
              <ToolAction
                icon={ChevronUp}
                label={intl.formatMessage(messages.previous)}
                shortcut="stack.previous"
                onPress={() => step(-1)}
                data-guide="stack-previous"
              />
              <ToolAction
                icon={ChevronDown}
                label={intl.formatMessage(messages.next)}
                shortcut="stack.next"
                onPress={() => step(1)}
                data-guide="stack-next"
              />
            </>
          )}
        </ToolbarGroup>
      )}
      {/* One entry for what the image looks like: the window presets, Invert, the view's turns
          and the texts over the image, each by its name and key. */}
      {controls && (
        <ToolbarGroup
          label={intl.formatMessage(messages.image)}
          section="view"
          data-guide="stack-image"
        >
          <ToolPopover
            icon={IMAGE_ICON}
            label={intl.formatMessage(messages.image)}
            active={inverted || (overlay.mirrored ?? false)}
            data-guide="stack-image-menu"
          >
            <WindowPresetButtons
              presets={presets}
              selected={appliedPreset(presets, overlay.voi, chosen)}
              shown={overlay.voi}
              onApply={applyPreset}
              guide="stack"
            />
            {!colour && <InvertButton inverted={inverted} onChange={invert} guide="stack" />}
            <ToolAction
              icon={RotateCw}
              label={intl.formatMessage(messages.rotate)}
              note={intl.formatMessage(messages.viewOnlyNote)}
              onPress={rotateView}
              data-guide="stack-rotate"
            />
            {/* Two states, as Invert: selected while the view is mirrored. */}
            <ToolButton
              icon={FlipHorizontal2}
              label={intl.formatMessage(messages.flip)}
              note={intl.formatMessage(messages.viewOnlyNote)}
              isSelected={overlay.mirrored ?? false}
              onChange={flipView}
              data-guide="stack-flip"
            />
            <ToolAction
              icon={Shrink}
              label={intl.formatMessage(messages.fit)}
              onPress={fitView}
              data-guide="stack-fit"
            />
            <DetailsButton />
          </ToolPopover>
        </ToolbarGroup>
      )}
      {controls && (
        <ToolbarGroup label={intl.formatMessage(messages.reset)} section="reset">
          <ToolAction
            icon={RotateCcw}
            label={intl.formatMessage(messages.reset)}
            shortcut="stack.reset"
            onPress={resetView}
            data-guide="stack-reset"
          />
        </ToolbarGroup>
      )}
      {/* Cornerstone draws into this element and sets its inline cursor; over the image (and the
          the cursor is a crosshair (spec §12). */}
      <div
        ref={element}
        // Named for screen readers: which image of the stack is on screen.
        role="img"
        aria-label={
          ready && overlay.count > 0
            ? intl.formatMessage(position, { index: overlay.index + 1, count: overlay.count })
            : intl.formatMessage(messages.image)
        }
        className="absolute inset-0 [&_canvas]:cursor-crosshair"
        data-guide="stack-canvas"
      />
      <DetailOverlay viewport={shapeView ? viewportRef.current : null} seriesId={target.id} />
      <CropMask view={shapeView} transformOf={transformOf} orientation={orientationOf} />{" "}
      <ImageLabelmapOverlay view={shapeView} seriesId={target.id} sample={sampler} />
      <ShapeOverlay view={shapeView} seriesId={target.id} assets={assets} drafts={drafts} />
      <AssistOverlay view={shapeView} seriesId={target.id} frames />
      <Calibration view={shapeView} seriesId={target.id} controls={controls} />
      <PictureTools
        view={shapeView}
        seriesId={target.id}
        controls={controls}
        orientation={orientationOf}
        onPreview={setPreview}
      />
      <ShapeKeys seriesId={target.id} drafts={drafts} enabled={controls} />
      {ready && overlay.regions && overlay.regions.length > 0 && (
        <svg
          aria-hidden
          className="pointer-events-none absolute inset-0 size-full"
          data-guide="stack-regions"
        >
          {overlay.regions.map((points) => (
            <polygon
              key={points}
              points={points}
              fill="none"
              stroke="rgb(255 255 255 / 0.45)"
              strokeDasharray="4 4"
            />
          ))}
        </svg>
      )}
      {/* A single image that failed has no position, window or scale to show. */}
      {ready && !(loadFailed && overlay.count === 1) && (
        <Overlays overlay={overlay} video={loop !== null} />
      )}
      {ready && loop && (
        <VideoBar
          seriesId={target.id}
          times={loop.times}
          duration={loop.duration}
          frame={overlay.index - start}
          playback={playback}
          {...(videoLayer?.frameRate !== undefined && { frameRate: videoLayer.frameRate })}
          controls={active}
          keys={stepping}
          locked={locked}
        />
      )}
      {ready && loadFailed && (
        <p
          role="alert"
          className="absolute inset-x-0 top-0 bg-surface px-3 py-1 text-sm text-warn-fg"
          data-guide="stack-load-failed"
        >
          {intl.formatMessage(overlay.count === 1 ? messages.failedOne : messages.someFailed)}
          {loadCause && ` ${intl.formatMessage(causeMessages[loadCause])}`}{" "}
          {loadCause !== "tooLarge" && (
            <Button variant="ghost" className="ms-2" onPress={onRetry}>
              {intl.formatMessage(messages.retry)}
            </Button>
          )}
        </p>
      )}
      {status.kind === "loading" && (
        <ViewerSpinner
          label={intl.formatMessage(messages.loading)}
          className="pointer-events-none absolute inset-0"
        />
      )}
      {status.kind === "error" && (
        <Note
          alert
          {...(status.message === "failed" &&
            !status.tooLarge && {
              action: <Button onPress={onRetry}>{intl.formatMessage(messages.retry)}</Button>,
            })}
        >
          {[
            intl.formatMessage(
              status.message !== "failed"
                ? messages[status.message]
                : assets.length === 1 && assets[0]?.meta.video
                  ? messages.failedVideo
                  : stackImages(assets).length === 1
                    ? messages.failedOne
                    : messages.failed,
            ),
            ...(status.tooLarge ? [intl.formatMessage(causeMessages.tooLarge)] : []),
          ].join(" ")}
        </Note>
      )}
      {status.kind === "codec" && (
        <Note alert>{intl.formatMessage(codecMessage, { codec: status.codec })}</Note>
      )}
    </section>
  );
}

/**
 * The value of pixel `[column, row]` of a decoded image, for the threshold brush on 2D masks: the
 * modality value (rescaled, as a CT's Hounsfield units) of a grey image, the luma (Rec. 601) of a
 * colour one.
 */
export function pixelValue(
  image: Types.IImage | undefined,
  [column, row]: readonly [number, number],
): number | undefined {
  if (!image) return undefined;
  const { columns, rows } = image;
  if (column < 0 || row < 0 || column >= columns || row >= rows) return undefined;
  const data = image.getPixelData();
  const samples = samplesOf(image);
  const at = (column + columns * row) * samples;
  if (samples >= 3) {
    const [r = 0, g = 0, b = 0] = [data[at], data[at + 1], data[at + 2]];
    return Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  }
  const stored = data[at];
  if (stored === undefined) return undefined;
  return image.preScale?.scaled ? stored : stored * (image.slope ?? 1) + (image.intercept ?? 0);
}

/**
 * The value range of `image`, its highest value less its lowest, in the values `pixelValue` reads
 * (a colour picture's: 0 to 255); undefined when the image does not record it.
 */
export function pixelSpan(image: Types.IImage | undefined): number | undefined {
  if (!image) return undefined;
  const samples = samplesOf(image);
  if (samples >= 3) return 255;
  const { minPixelValue: lower, maxPixelValue: upper } = image;
  if (!Number.isFinite(lower) || !Number.isFinite(upper)) return undefined;
  const scale = image.preScale?.scaled ? 1 : Math.abs(image.slope ?? 1);
  return (upper - lower) * scale;
}

/** Whether a window is an 8-bit picture's whole range, 0 to 255, as it opens. */
export function wholeByte(range: { readonly lower: number; readonly upper: number }): boolean {
  return Math.round(range.lower) === 0 && [255, 256].includes(Math.round(range.upper));
}

/** The index in the stack of the first image (frame) of asset `assetId`. */
function firstImageOf(assets: readonly ViewerAsset[], assetId: string): number {
  return Math.max(
    0,
    stackImages(assets).findIndex((image) => image.assetId === assetId),
  );
}

/**
 * The texts over the image (`overlayDetail.tsx`). Always there, small and muted: the orientation
 * letters and the image's place in the stack (`8 / 16`). Details, shown on the pointer, the
 * keyboard focus, a change or the reader's choice: the zoom, the window and the scale bar.
 */
function Overlays({ overlay, video }: { overlay: Overlay; video: boolean }) {
  const intl = useIntl();
  const { index, count, voi, scale, edges, zoom } = overlay;
  // A video's place is in its player's bar.
  if (video) return null;
  const text = OVERLAY_TEXT;
  const windowText = voi ? intl.formatMessage(windowValue, voi) : undefined;
  return (
    <>
      <div className={`${text} start-2 bottom-2 flex max-w-[calc(50%-0.75rem)] flex-col`}>
        {zoom !== undefined && (
          <OverlayDetail
            value={zoom}
            className={`${NARROW_HIDDEN} truncate`}
            data-guide="stack-zoom"
          >
            {intl.formatMessage(zoomValue, { zoom })}
          </OverlayDetail>
        )}
        <OverlayPosition
          label={intl.formatMessage(position, { index: index + 1, count })}
          index={index + 1}
          count={count}
          data-guide="stack-position"
        />
      </div>
      {windowText && (
        <OverlayDetail
          value={windowText}
          className={`${text} ${NARROW_HIDDEN} end-2 bottom-2 max-w-[calc(50%-0.75rem)] truncate`}
          data-guide="stack-voi"
        >
          {windowText}
        </OverlayDetail>
      )}
      {scale && (
        <OverlayDetail
          value={`${scale.mm}:${Math.round(scale.pixels)}`}
          className={`${text} ${NARROW_HIDDEN} bottom-8 end-2 flex flex-col items-end gap-0.5`}
          data-guide="stack-scale"
        >
          <span>{intl.formatMessage(scaleValue, { mm: scale.mm })}</span>
          <span
            className="block h-1.5 border-x border-b border-white/85 [filter:drop-shadow(0_0_1px_black)]"
            style={{ width: `${scale.pixels}px` }}
          />
        </OverlayDetail>
      )}
      {edges &&
        (
          [
            ["top", "left-1/2 top-2 -translate-x-1/2"], // rtl: physical
            ["bottom", "left-1/2 bottom-2 -translate-x-1/2"], // rtl: physical
            ["left", "top-1/2 left-2 -translate-y-1/2"], // rtl: physical
            ["right", "top-1/2 right-2 -translate-y-1/2"], // rtl: physical
          ] as const
        ).map(([edge, place]) => (
          <span
            key={edge}
            className={`${OVERLAY_QUIET} ${place}`}
            data-guide={`stack-orientation-${edge}`}
          >
            {edges[edge]}
          </span>
        ))}
    </>
  );
}

function Note({
  children,
  alert = false,
  action,
}: {
  children: string;
  alert?: boolean;
  /** A way out of the state the note describes (Try again). */
  action?: ReactNode;
}) {
  return (
    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center">
      <p
        role={alert ? "alert" : "status"}
        className="max-w-sm rounded-control bg-surface px-3 py-2 text-sm text-fg-muted"
      >
        {children}
      </p>
      {action && <div className="pointer-events-auto">{action}</div>}
    </div>
  );
}
