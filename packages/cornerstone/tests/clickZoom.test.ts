import type { Types } from "@cornerstonejs/core";
import { describe, expect, it } from "vitest";
import { isMirrored, setMirrored } from "../src/camera.ts";
import { CLICK_ZOOM, centreOn, zoomAt, zoomedCamera } from "../src/clickZoom.ts";

/** An orthographic view of the z = 0 plane: `scale` world units from the centre to the top. */
function fakeView(width = 200, height = 100) {
  const view = {
    element: { clientWidth: width, clientHeight: height } as HTMLElement,
    camera: {
      focalPoint: [10, 20, 0],
      position: [10, 20, 100],
      parallelScale: 50,
    } as Types.ICamera,
    renders: 0,
    getCamera() {
      return this.camera;
    },
    setCamera(camera: Types.ICamera) {
      this.camera = { ...this.camera, ...camera };
    },
    canvasToWorld([x, y]: Types.Point2): Types.Point3 {
      const unit = (this.camera.parallelScale ?? 1) / (height / 2);
      const [fx, fy] = this.camera.focalPoint ?? [0, 0, 0];
      return [fx + (x - width / 2) * unit, fy + (y - height / 2) * unit, 0];
    },
    render() {
      this.renders += 1;
    },
  };
  return view;
}

describe("the Zoom tool's click", () => {
  it("zooms in around the clicked point, which stays under the pointer", () => {
    const view = fakeView();
    const clicked: Types.Point2 = [150, 30];
    const before = view.canvasToWorld(clicked);
    zoomAt(view, clicked, false);
    expect(view.camera.parallelScale).toBe(50 / CLICK_ZOOM);
    const after = view.canvasToWorld(clicked);
    for (let i = 0; i < 3; i++) expect(after[i]).toBeCloseTo(before[i] ?? 0);
    // The position moves with the focal point: the view keeps its distance and direction.
    expect(view.camera.position?.[2]).toBe(100);
    expect(view.renders).toBe(1);
  });

  it("zooms out with Alt or Shift, back where it was", () => {
    const view = fakeView();
    const start = structuredClone(view.camera);
    zoomAt(view, [150, 30], false);
    zoomAt(view, [150, 30], true);
    expect(view.camera.parallelScale).toBeCloseTo(start.parallelScale ?? 0);
    for (let i = 0; i < 3; i++) {
      expect(view.camera.focalPoint?.[i]).toBeCloseTo(start.focalPoint?.[i] ?? 0);
    }
  });

  it("brings a point to the centre, zoomed in (framing the area to annotate)", () => {
    const view = fakeView();
    const point = view.canvasToWorld([150, 30]);
    centreOn(view, [150, 30], 4);
    expect(view.camera.parallelScale).toBe(50 / 4);
    const centre = view.canvasToWorld([100, 50]);
    for (let i = 0; i < 3; i++) expect(centre[i]).toBeCloseTo(point[i] ?? 0);
    expect(view.camera.position).toEqual([point[0], point[1], 100]);
    expect(view.renders).toBe(1);
  });

  it("changes nothing on a camera without a scale", () => {
    expect(zoomedCamera({}, [0, 0, 0], 2)).toEqual({});
  });
});

/** Cornerstone's flip as it is: `flip({ flipHorizontal: true })` toggles, `false` does nothing;
 * `setCamera({ flipHorizontal })` flips only when it differs. */
function fakeMirror() {
  return {
    flipHorizontal: false,
    flip({ flipHorizontal }: { flipHorizontal?: boolean }) {
      if (flipHorizontal) this.flipHorizontal = !this.flipHorizontal;
    },
    getCamera() {
      return { flipHorizontal: this.flipHorizontal };
    },
    setCamera({ flipHorizontal }: { flipHorizontal?: boolean }) {
      if (flipHorizontal !== undefined && flipHorizontal !== this.flipHorizontal) {
        this.flip({ flipHorizontal: true });
      }
    },
    /** What the viewer did before: mirrors once, never back. */
    setViewPresentation({ flipHorizontal }: { flipHorizontal: boolean }) {
      if (flipHorizontal !== this.flipHorizontal) this.flip({ flipHorizontal });
    },
  };
}

describe("Mirror the view", () => {
  it("toggles on every press", () => {
    const view = fakeMirror();
    const states = [1, 2, 3, 4].map(() => {
      setMirrored(view, !isMirrored(view));
      return isMirrored(view);
    });
    expect(states).toEqual([true, false, true, false]);
  });

  it("was stuck with the view presentation (the bug it fixes)", () => {
    const view = fakeMirror();
    view.setViewPresentation({ flipHorizontal: true });
    view.setViewPresentation({ flipHorizontal: false });
    expect(view.flipHorizontal).toBe(true);
  });

  it("sets the wanted state, a no-op when it holds", () => {
    const view = fakeMirror();
    setMirrored(view, false);
    expect(isMirrored(view)).toBe(false);
    setMirrored(view, true);
    setMirrored(view, true);
    expect(isMirrored(view)).toBe(true);
  });
});
