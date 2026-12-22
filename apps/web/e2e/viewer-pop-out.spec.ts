/**
 * The viewer pop-out (spec §12): Pop out the viewer moves the viewer and the tool palette to an
 * ordinary browser window (not a Document Picture-in-Picture one: it resizes, maximises and goes
 * full screen), while the page keeps the worklist and the task panel. The page's one Cornerstone engine keeps drawing there, sizes
 * follow the window, and drags work (the window's document-level events are forwarded to the
 * page's). The slide, mesh, signal and video viewers work there too. The viewer comes back on the
 * page's button, or when the window closes.
 *
 * Every wait is on a condition (a size followed, a colour drawn, an attribute changed), never on a
 * fixed delay: under load a render or a resize can take several frames.
 */

import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { deidentifyMesh } from "../../../packages/deid/src/mesh/index.ts";
import {
  deidentifyEdf,
  edfChannels,
  readEdfHeader,
} from "../../../packages/deid/src/signal/index.ts";
import { deidentifySlide } from "../../../packages/deid/src/slide/index.ts";
import { deidentifyMp4 } from "../../../packages/deid/src/video/index.ts";
import {
  eegEdf,
  ORIENTATION_PNG,
  orientationPhantom,
  orientationPng,
  sphereMesh,
  sphereStl,
} from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      name: "Photo",
      formats: ["png"],
      deid: { profile: "strip-metadata" },
    },
    {
      id: "mr",
      plugin: "ygg.volume@1",
      name: "MR",
      formats: ["nifti"],
      deid: { profile: "ps3.15-basic" },
      layout: "mpr",
    },
    {
      id: "he",
      plugin: "ygg.slide@1",
      name: "H&E",
      formats: ["tiff"],
      deid: { profile: "strip-metadata" },
    },
    {
      id: "scan",
      plugin: "ygg.mesh@1",
      name: "Scan",
      formats: ["stl"],
      deid: { profile: "strip-metadata" },
    },
    {
      id: "eeg",
      plugin: "ygg.signal@1",
      name: "EEG",
      formats: ["edf"],
      deid: { profile: "strip-metadata" },
    },
    {
      id: "lap",
      plugin: "ygg.video@1",
      name: "Laparoscopy",
      formats: ["mp4"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [],
});

/** A repository file, in a buffer of its own (the readers view the whole of `buffer`). */
const fixture = (path: string) =>
  new Uint8Array(readFileSync(new URL(`../../../${path}`, import.meta.url)));

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS }, viewport: { width: 1440, height: 900 } });

let project: FreshProject;
const series = { photo: "", volume: "", slide: "", mesh: "", signal: "", video: "" };

test.beforeAll(async () => {
  test.setTimeout(180_000);
  const created = await FreshProject.createActive("viewer-pop-out", MANIFEST, ["Modena"]);
  project = created.project;
  const site = created.sites.get("Modena") ?? "";
  const add = async (
    pseudonym: string,
    modality: string,
    plugin: string,
    bytes: Uint8Array,
    meta: { kind: "asset"; format: string; mediaType: string; [structure: string]: unknown },
  ) => {
    const { series: id } = await project.createSeries(site, pseudonym, modality, plugin);
    await project.uploadAsset(id, bytes, meta);
    return id;
  };
  const { width, height } = ORIENTATION_PNG;
  series.photo = await add("VPO-001", "photo", "ygg.image2d@1", orientationPng(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width, height },
  });
  series.volume = await add(
    "VPO-002",
    "mr",
    "ygg.volume@1",
    gzipSync(orientationPhantom("sform-las")),
    { kind: "asset", format: "nifti", mediaType: "application/gzip" },
  );
  // The other formats as the ingest stores them: de-identified, with the structure it reads.
  const slide = await deidentifySlide(fixture("packages/deid/tests/slide/slide.svs"));
  series.slide = await add("VPO-003", "he", "ygg.slide@1", slide.bytes, {
    kind: "asset",
    format: "tiff",
    mediaType: "image/tiff",
    slide: slide.slide,
  });
  const mesh = deidentifyMesh(sphereStl(), "stl");
  series.mesh = await add("VPO-004", "scan", "ygg.mesh@1", mesh.bytes, {
    kind: "asset",
    format: "stl",
    mediaType: "model/stl",
    mesh: mesh.mesh,
  });
  const edf = deidentifyEdf(eegEdf("VPO-005"));
  const header = readEdfHeader(edf.bytes);
  series.signal = await add("VPO-005", "eeg", "ygg.signal@1", edf.bytes, {
    kind: "asset",
    format: "edf",
    mediaType: "application/octet-stream",
    signal: {
      container: header.kind,
      duration: header.records * header.recordDuration,
      channels: edfChannels(header),
    },
  });
  const video = await deidentifyMp4(fixture("packages/deid/tests/video/frames.mp4"));
  const { codec, samples, duration } = video.track;
  series.video = await add("VPO-006", "lap", "ygg.video@1", video.bytes, {
    kind: "asset",
    format: "mp4",
    mediaType: "video/mp4",
    video: {
      width: video.track.width,
      height: video.track.height,
      codec,
      frames: samples.length,
      duration,
      frameRate: samples.length / duration,
    },
  });
});

async function signIn(page: Page): Promise<void> {
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
}

/** Opens `item` in the workspace and waits until its viewer (`guide`) is ready. */
async function open(page: Page, item: string, guide: string): Promise<void> {
  await page.goto(`/projects/${project.id}/workspace?item=${item}`);
  await unlockHere(page);
  await expect(page.locator(`[data-guide="${guide}"]`).first()).toHaveAttribute(
    "data-state",
    "ready",
    { timeout: 30_000 },
  );
}

/** Presses Pop out the viewer and returns the window it opened. */
async function popOutViewer(page: Page): Promise<Page> {
  const opened = page.waitForEvent("popup");
  await page.locator('[data-guide="workspace-more"]').click();
  await page.locator('[data-guide="pop-out-viewer"]').click();
  const pip = await opened;
  await expect(pip.locator('[data-guide="pop-out-window"][data-pop-out="viewer"]')).toBeVisible();
  await expect(page.locator('[data-guide="viewer-away"]')).toBeVisible();
  return pip;
}

/** Brings the viewer back with the page's button (the page stays open while the window closes). */
async function bringBack(page: Page, pip: Page): Promise<void> {
  const closed = pip.waitForEvent("close");
  await page.locator('[data-guide="viewer-away"]').getByRole("button").click();
  await closed;
  await expect(page.locator('[data-guide="viewer-away"]')).toHaveCount(0);
}

/** The size of `canvas`: drawn (pixels) and displayed (CSS). */
const canvasSize = (canvas: Locator) =>
  canvas.evaluate((element: HTMLCanvasElement) => ({
    width: element.width,
    height: element.height,
    clientWidth: element.clientWidth,
    clientHeight: element.clientHeight,
  }));

/**
 * Waits until `canvas`'s drawn size is its displayed one (device pixel ratio 1 in the suite), as
 * wide as `width`: the viewer followed the size of the window it is in, without stretching.
 */
async function expectFollows(canvas: Locator, width: number): Promise<void> {
  await expect
    .poll(async () => {
      const size = await canvasSize(canvas);
      return (
        size.clientWidth === width &&
        size.width === size.clientWidth &&
        size.height === size.clientHeight
      );
    })
    .toBe(true);
}

/** The largest difference of a colour channel between `actual` and `expected`. */
const farthest = (
  actual: readonly (readonly number[])[],
  expected: readonly (readonly number[])[],
): number =>
  Math.max(
    ...expected.flatMap((colour, i) =>
      colour.map((value, channel) => Math.abs((actual[i]?.[channel] ?? -255) - value)),
    ),
  );

/** A drag with the left button from the centre of `target`, in its window. */
async function dragAcross(window: Page, target: Locator, by: [number, number]): Promise<void> {
  const box = await target.boundingBox();
  if (!box) throw new Error("nothing to drag on");
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await window.mouse.move(x, y);
  await window.mouse.down();
  await window.mouse.move(x + by[0], y + by[1], { steps: 8 });
  await window.mouse.up();
}

test("the picture pops out to an ordinary window, renders there and comes back", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  await open(page, series.photo, "stack-viewer");
  const hook = viewerHook(page, series.photo);
  const pageCanvas = page.locator("canvas.cornerstone-canvas").first();
  const { clientWidth: onPage } = await canvasSize(pageCanvas);
  const { width, height } = ORIENTATION_PNG;
  // The red marker, the blue one, the background.
  const pixels: [number, number][] = [
    [2, 2],
    [width - 3, 2],
    [width / 2, height - 3],
  ];
  const expected = [ORIENTATION_PNG.red, ORIENTATION_PNG.blue, ORIENTATION_PNG.background];
  const seen = async () => {
    const samples = [];
    for (const pixel of pixels) samples.push((await hook.sampleImage(pixel)).rgb);
    return farthest(samples, expected);
  };
  await expect.poll(seen).toBeLessThan(8);

  const pip = await popOutViewer(page);
  // The viewer and the tools moved; the page keeps its side bar and worklist.
  await expect(page.locator("canvas.cornerstone-canvas")).toHaveCount(0);
  await expect(page.locator('[data-guide="rail"]')).toBeVisible();
  await expect(page.locator('[data-guide="workspace-worklist"]')).toBeVisible();
  await expect(pip.locator('[data-guide="viewer-toolbar"]')).toBeVisible();
  await expectNoViolations(page);
  // One window at a time: the task panel's pop-out is not offered while the viewer is out.
  await expect(pip.locator('[data-guide="pop-out"]')).toHaveCount(0);
  // An ordinary window the page opened, not a Picture-in-Picture one.
  expect(await pip.evaluate(() => window.opener !== null)).toBe(true);
  expect(
    await page.evaluate(
      () =>
        (globalThis as { documentPictureInPicture?: { window: Window | null } })
          .documentPictureInPicture?.window ?? null,
    ),
  ).toBeNull();
  // The page's ResizeObserver sees the node in the window's document, and the engine resizes the
  // viewport to the window: the canvas is not stretched.
  const inWindow = pip.locator("canvas.cornerstone-canvas").first();
  await expectFollows(inWindow, await pip.evaluate(() => window.innerWidth));
  // The page's one rendering engine still draws into the canvas, now in the window: the
  // picture's pixels are there, as on the page (the hook reads the canvas the window shows).
  await expect.poll(seen).toBeLessThan(8);

  // The window resizes to any size (maximised, full screen): the viewer follows it, unstretched.
  await pip.setViewportSize({ width: 1280, height: 860 });
  await expectFollows(inWindow, 1280);
  await expect.poll(seen).toBeLessThan(8);
  await pip.setViewportSize({ width: 520, height: 400 });
  await expectFollows(inWindow, 520);

  // The page's button brings it back, and the canvas follows the page's box again.
  await bringBack(page, pip);
  await expect(page.locator("canvas.cornerstone-canvas")).toHaveCount(1);
  await expectFollows(pageCanvas, onPage);
  await expect.poll(seen).toBeLessThan(8);

  // Closing the window does too.
  const again = await popOutViewer(page);
  await again.close();
  await expect(page.locator('[data-guide="viewer-away"]')).toHaveCount(0);
  await expectFollows(pageCanvas, onPage);

  // Leaving the page (another address, a reload) closes the window with it.
  const third = await popOutViewer(page);
  const gone = third.waitForEvent("close");
  await page.goto(`/projects/${project.id}`);
  await gone;
});

test("a window the browser blocks says so, and the viewer stays on the page", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await open(page, series.photo, "stack-viewer");
  // A popup blocker: `window.open` answers null.
  await page.evaluate(() => {
    window.open = () => null;
  });
  await page.locator('[data-guide="workspace-more"]').click();
  await page.locator('[data-guide="pop-out-viewer"]').click();
  await expect(page.getByText("The browser blocked the window.", { exact: false })).toBeVisible();
  await expect(page.locator('[data-guide="viewer-away"]')).toHaveCount(0);
  await expect(page.locator("canvas.cornerstone-canvas")).toHaveCount(1);
});

test("in the window, the wheel moves through slices and drags adjust the window", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  await open(page, series.volume, "volume-viewer");
  // The left button adjusts the window (MPR starts on the crosshairs).
  await page.locator('[data-guide="volume-tool-window-level"]').click();
  const pip = await popOutViewer(page);
  const canvas = pip.locator("canvas.cornerstone-canvas").first();
  await expect
    .poll(async () => {
      const size = await canvasSize(canvas);
      return size.width > 0 && size.width === size.clientWidth;
    })
    .toBe(true);
  const position = pip.locator('[data-guide="volume-position"]').first();
  const voi = pip.locator('[data-guide="volume-voi"]').first();

  // The wheel listens on the viewport's element, which travelled with the viewer.
  const before = (await position.textContent()) ?? "";
  const box = await canvas.boundingBox();
  if (!box) throw new Error("no canvas in the window");
  await pip.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 3; i++) await pip.mouse.wheel(0, 100);
  await expect(position).not.toHaveText(before);

  // Cornerstone follows a drag on the page's document: the window's events are forwarded there.
  const level = (await voi.textContent()) ?? "";
  await dragAcross(pip, canvas, [80, 60]);
  await expect(voi).not.toHaveText(level);

  // Back on the page, the drag works as before.
  await bringBack(page, pip);
  const onPage = page.locator('[data-guide="volume-voi"]').first();
  const unchanged = (await onPage.textContent()) ?? "";
  await dragAcross(page, page.locator("canvas.cornerstone-canvas").first(), [-80, -60]);
  await expect(onPage).not.toHaveText(unchanged);
});

test("the slide, mesh, signal and video viewers work in the window", async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page);

  await test.step("a slide pans with a drag", async () => {
    await open(page, series.slide, "slide-viewer");
    const pip = await popOutViewer(page);
    const canvas = pip.locator('[data-guide="slide-canvas"]');
    const surface = canvas.locator("canvas");
    await expectFollows(surface, await pip.evaluate(() => window.innerWidth));
    await expect
      .poll(async () => Number(await canvas.getAttribute("data-drawn")))
      .toBeGreaterThan(0);
    const cx = await canvas.getAttribute("data-cx");
    await dragAcross(pip, canvas, [60, 30]);
    await expect(canvas).not.toHaveAttribute("data-cx", cx ?? "");
    await bringBack(page, pip);
  });

  await test.step("a mesh zooms with the wheel and turns with a drag", async () => {
    await open(page, series.mesh, "mesh-viewer");
    const pip = await popOutViewer(page);
    const canvas = pip.locator('[data-guide="mesh-canvas"]');
    await expectFollows(canvas.locator("canvas"), await pip.evaluate(() => window.innerWidth));
    const scale = await canvas.getAttribute("data-scale");
    const box = await canvas.boundingBox();
    if (!box) throw new Error("no mesh canvas");
    await pip.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await pip.mouse.wheel(0, -200);
    await expect(canvas).not.toHaveAttribute("data-scale", scale ?? "");
    // A vertex on screen moves as the drag turns the model.
    const [vertex] = sphereMesh().positions;
    const vertexOnScreen = () =>
      page.evaluate(
        ([id, vertex]) => {
          const hooks = (globalThis as { __yggViewers?: Record<string, unknown> }).__yggViewers;
          const hook = hooks?.[id] as
            | { clientPoint(p: [number, number, number]): [number, number] }
            | undefined;
          return hook?.clientPoint(vertex).map(Math.round).join(",") ?? "";
        },
        [series.mesh, vertex as [number, number, number]] as const,
      );
    const at = await vertexOnScreen();
    // The first vertex is a pole: a vertical drag moves it.
    await dragAcross(pip, canvas, [0, 80]);
    await expect.poll(vertexOnScreen).not.toBe(at);
    await bringBack(page, pip);
  });

  await test.step("a signal speeds up with its key and pans with a drag", async () => {
    await open(page, series.signal, "signal-viewer");
    const pip = await popOutViewer(page);
    const canvas = pip.locator('[data-guide="signal-canvas"]');
    await expectFollows(canvas, await canvas.evaluate((element) => element.clientWidth));
    // Keys typed in the window reach the viewer's shortcuts: faster, so less fits on screen.
    await canvas.focus();
    const speed = await canvas.getAttribute("data-speed");
    await pip.keyboard.press("]");
    await pip.keyboard.press("]");
    await expect(canvas).not.toHaveAttribute("data-speed", speed ?? "");
    const start = await canvas.getAttribute("data-start");
    await dragAcross(pip, canvas, [-200, 0]);
    await expect(canvas).not.toHaveAttribute("data-start", start ?? "");
    await bringBack(page, pip);
  });

  await test.step("a video plays and pauses", async () => {
    await open(page, series.video, "stack-viewer");
    const pip = await popOutViewer(page);
    const hook = viewerHook(page, series.video);
    await expectFollows(
      pip.locator("canvas.cornerstone-canvas").first(),
      await pip.evaluate(() => window.innerWidth),
    );
    expect(await hook.index()).toBe(0);
    await pip.locator('[data-guide="video-play"]').click();
    await expect.poll(() => hook.index()).toBeGreaterThan(3);
    await pip.locator('[data-guide="video-play"]').click();
    await bringBack(page, pip);
  });
});
