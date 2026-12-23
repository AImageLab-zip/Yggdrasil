/**
 * The Zoom tool's click (spec §12): a click on the image zooms in around the clicked point, which
 * stays under the pointer; with Alt or Shift held it zooms out. Dragging (Cornerstone's Zoom
 * tool), the secondary button, a pinch and Ctrl+wheel zoom as before. Shared by the stack and
 * volume viewers, whose slice viewports are orthographic: the zoom is the camera's
 * `parallelScale`, and the focal point moves towards the clicked point by the same factor.
 */
import type { Types } from "@cornerstonejs/core";

/** How much one click zooms in (and one Alt- or Shift-click out). */
export const CLICK_ZOOM = 2;

/** A press that moves farther than this (CSS pixels) is a drag, not a click. */
const CLICK_SLOP = 4;

/** What the click needs of a Cornerstone viewport (stack and volume viewports have it). */
export interface ZoomViewport {
  readonly element: HTMLElement;
  getCamera(): Types.ICamera;
  setCamera(camera: Types.ICamera): void;
  canvasToWorld(point: Types.Point2): Types.Point3;
  render(): void;
}

type Vec3 = Types.Point3;

const toward = (from: Vec3, to: Vec3, factor: number): Vec3 => [
  to[0] + (from[0] - to[0]) / factor,
  to[1] + (from[1] - to[1]) / factor,
  to[2] + (from[2] - to[2]) / factor,
];

/**
 * The camera zoomed by `factor` (above 1: in) around the world point `at`, which keeps its
 * place on the canvas: the focal point and position move towards it, the scale shrinks.
 */
export function zoomedCamera(camera: Types.ICamera, at: Vec3, factor: number): Types.ICamera {
  const { focalPoint, position, parallelScale } = camera;
  if (!focalPoint || !position || !parallelScale || !(factor > 0)) return {};
  const focal = toward(focalPoint as Vec3, at, factor);
  const shift: Vec3 = [
    focal[0] - focalPoint[0],
    focal[1] - focalPoint[1],
    focal[2] - focalPoint[2],
  ];
  return {
    parallelScale: parallelScale / factor,
    focalPoint: focal,
    position: [position[0] + shift[0], position[1] + shift[1], position[2] + shift[2]],
  };
}

/**
 * Moves `viewport` so that the canvas point (CSS pixels) comes to its centre, zoomed by `factor`
 * (above 1: in).
 */
export function centreOn(viewport: ZoomViewport, point: Types.Point2, factor: number): void {
  const { focalPoint, position, parallelScale } = viewport.getCamera();
  if (!focalPoint || !position || !parallelScale || !(factor > 0)) return;
  const at = viewport.canvasToWorld(point);
  const moved = (from: Types.Point3): Types.Point3 => [
    from[0] + at[0] - focalPoint[0],
    from[1] + at[1] - focalPoint[1],
    from[2] + at[2] - focalPoint[2],
  ];
  viewport.setCamera({
    parallelScale: parallelScale / factor,
    focalPoint: moved(focalPoint),
    position: moved(position),
  });
  viewport.render();
}

/** Zooms `viewport` around the canvas point (CSS pixels): in, or out when `out`. */
export function zoomAt(viewport: ZoomViewport, point: Types.Point2, out: boolean): void {
  const at = viewport.canvasToWorld(point);
  const camera = zoomedCamera(viewport.getCamera(), at, out ? 1 / CLICK_ZOOM : CLICK_ZOOM);
  if (camera.parallelScale === undefined) return;
  viewport.setCamera(camera);
  viewport.render();
}

/**
 * Listens on `viewport.element` for clicks of the primary button while `active()` (the Zoom tool
 * holds it and no task's tool is armed) and zooms at each. Returns the removal.
 */
export function listenClickZoom(viewport: ZoomViewport, active: () => boolean): () => void {
  const element = viewport.element;
  let down: { id: number; x: number; y: number } | null = null;
  const onDown = (event: PointerEvent) => {
    down =
      event.button === 0 && event.isPrimary && active()
        ? { id: event.pointerId, x: event.clientX, y: event.clientY }
        : null;
  };
  const onUp = (event: PointerEvent) => {
    const start = down;
    down = null;
    if (!start || start.id !== event.pointerId || event.button !== 0 || !active()) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > CLICK_SLOP) return;
    const rect = element.getBoundingClientRect();
    zoomAt(
      viewport,
      [event.clientX - rect.left, event.clientY - rect.top],
      event.altKey || event.shiftKey,
    );
  };
  // In the capture phase: Cornerstone's tools stop the mouse events they handle.
  element.addEventListener("pointerdown", onDown, true);
  window.addEventListener("pointerup", onUp, true);
  return () => {
    element.removeEventListener("pointerdown", onDown, true);
    window.removeEventListener("pointerup", onUp, true);
  };
}
