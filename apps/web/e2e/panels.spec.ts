/**
 * The workspace's side panels (spec §12): dragged wider or narrower from their inner edge, the
 * viewer gives or takes the width; closed, they give their space back to the viewer, and a fitted
 * image is fitted again to the viewer's new size, centred. Whatever changes the viewer's size (a panel, focus mode, the window), every viewport's
 * canvas follows it, so an image is never stretched: its pixels are as wide as they are tall.
 */
import { gzipSync } from "node:zlib";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  ORIENTATION_PNG,
  orientationPhantom,
  orientationPng,
} from "../../../scripts/seed/synthetic.ts";
import { FreshProject } from "./fresh.ts";
import {
  openPanel,
  pickLayout,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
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
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS }, viewport: { width: 1440, height: 900 } });

let project: FreshProject;
let photo = "";
let pair = "";
let volume = "";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("panels", MANIFEST, ["Modena"]);
  project = created.project;
  const site = created.sites.get("Modena") ?? "";
  ({ series: photo } = await project.createSeries(site, "PAN-001", "photo", "ygg.image2d@1"));
  const { width, height } = ORIENTATION_PNG;
  await project.uploadAsset(photo, orientationPng(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width, height },
  });
  ({ series: pair } = await project.createSeries(site, "PAN-003", "photo", "ygg.image2d@1"));
  for (const _ of [1, 2]) {
    await project.uploadAsset(pair, orientationPng(), {
      kind: "asset",
      format: "png",
      mediaType: "image/png",
      image: { width, height },
    });
  }
  ({ series: volume } = await project.createSeries(site, "PAN-002", "mr", "ygg.volume@1"));
  await project.uploadAsset(volume, gzipSync(orientationPhantom("sform-las")), {
    kind: "asset",
    format: "nifti",
    mediaType: "application/gzip",
  });
});

/**
 * How far from square a displayed canvas pixel is, at worst, over the viewer's canvases: the
 * horizontal scale of the drawing (its pixels per CSS pixel) over the vertical one, minus one.
 */
const stretch = (page: Page) =>
  page.locator('[data-guide="workspace-viewer"]').evaluate((viewer) => {
    let worst = 0;
    for (const canvas of viewer.querySelectorAll("canvas")) {
      if (canvas.clientWidth < 8 || canvas.clientHeight < 8) continue;
      // Empty: the detail of a large image, on one that is shown whole.
      if (canvas.width === 0 && canvas.height === 0) continue;
      const x = canvas.width / canvas.clientWidth;
      const y = canvas.height / canvas.clientHeight;
      worst = Math.max(worst, Math.abs(x / y - 1));
    }
    return worst;
  });

/** Waits until no canvas is stretched (the viewports follow their elements within a frame). */
const notStretched = (page: Page) =>
  expect.poll(() => stretch(page), { timeout: 5_000 }).toBeLessThan(0.02);

const widthOf = async (locator: Locator) => (await locator.boundingBox())?.width ?? 0;

/**
 * Where the picture is on screen: its size and its centre's offset from the centre of the
 * viewport showing it (client pixels).
 */
async function placement(
  page: Page,
): Promise<{ size: [number, number]; offset: [number, number]; fill: number }> {
  const hook = viewerHook(page, photo);
  await hook.render();
  const { width, height } = ORIENTATION_PNG;
  const [x0, y0] = await hook.clientPointOfImage([0, 0]);
  const [x1, y1] = await hook.clientPointOfImage([width, height]);
  const box = await page
    .locator('[data-guide="stack-viewer"] canvas.cornerstone-canvas')
    .first()
    .boundingBox();
  if (!box) throw new Error("the viewport is not shown");
  return {
    size: [x1 - x0, y1 - y0],
    offset: [(x0 + x1) / 2 - (box.x + box.width / 2), (y0 + y1) / 2 - (box.y + box.height / 2)],
    // How much of the viewport the picture fills along its limiting side.
    fill: Math.max((x1 - x0) / box.width, (y1 - y0) / box.height),
  };
}

/**
 * Waits until the picture is fitted as `expected` was: the same share of the viewport along its
 * limiting side and the same centre, within a hundredth.
 */
const fittedAs = (page: Page, expected: Awaited<ReturnType<typeof placement>>) =>
  expect
    .poll(
      async () => {
        const now = await placement(page);
        return Math.max(
          Math.abs(now.fill - expected.fill) * 100,
          // The offset in hundredths of the picture: its centre's place, whatever its scale.
          ...now.offset.map(
            (v, i) =>
              Math.abs(
                v / (now.size[i] ?? 1) - (expected.offset[i] ?? 0) / (expected.size[i] ?? 1),
              ) * 100,
          ),
        );
      },
      { timeout: 5_000 },
    )
    .toBeLessThanOrEqual(1);

async function open(page: Page, series: string, guide: string): Promise<void> {
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);
  await expect(page.locator(`[data-guide="${guide}"]`).first()).toHaveAttribute(
    "data-state",
    "ready",
    { timeout: 30_000 },
  );
}

/** Drags `separator` by `dx` CSS pixels. */
async function drag(page: Page, separator: Locator, dx: number): Promise<void> {
  const box = await separator.boundingBox();
  if (!box) throw new Error("the separator is not shown");
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 6 });
  await page.mouse.up();
}

test("panels resize, close giving the viewer their space, and never stretch the image", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  const viewer = page.locator('[data-guide="workspace-viewer"]');
  const worklistEdge = page.getByRole("separator", { name: "Worklist width" });
  // The side bar's panel, beside the viewer at the end.
  const tasksEdge = page.getByRole("separator", { name: "Panel width" });

  await test.step("a picture: closing a panel gives its width to the viewer", async () => {
    await open(page, photo, "stack-viewer");
    await openPanel(page, "info");
    await notStretched(page);
    const before = await widthOf(viewer);
    const tasks = await widthOf(page.locator('[data-guide="rail-panel-place"]'));
    const worklist = await widthOf(page.locator('[data-guide="worklist-place"]'));
    const shown = await placement(page);
    // The 64 × 32 picture is on screen, twice as wide as it is tall.
    expect(shown.size[0]).toBeGreaterThan(64);
    expect(shown.size[0] / shown.size[1]).toBeCloseTo(2, 1);
    await page.getByRole("button", { name: "Close the panel" }).click();
    await expect(page.locator('[data-guide="rail-panel"]')).toHaveCount(0);
    await expect.poll(() => widthOf(viewer)).toBeCloseTo(before + tasks, 0);
    await notStretched(page);
    // Neither stretched nor cropped: fitted again to the wider viewer, centred.
    await fittedAs(page, shown);
    await page.getByRole("button", { name: "Hide the worklist" }).click();
    await expect.poll(() => widthOf(viewer)).toBeCloseTo(before + tasks + worklist, 0);
    await notStretched(page);
    await fittedAs(page, shown);
    await openPanel(page, "info");
    await page.getByRole("button", { name: "Show the worklist" }).click();
    await expect.poll(() => widthOf(viewer)).toBeCloseTo(before, 0);
    await notStretched(page);
    await fittedAs(page, shown);
  });

  await test.step("dragging an edge gives the viewer's width to the panel, and back", async () => {
    const before = await widthOf(viewer);
    await drag(page, worklistEdge, 120);
    await expect(worklistEdge).toHaveAttribute("aria-valuenow", "424");
    expect(await widthOf(viewer)).toBeCloseTo(before - 120, 0);
    await notStretched(page);
    await drag(page, tasksEdge, 100);
    await expect(tasksEdge).toHaveAttribute("aria-valuenow", "256");
    await notStretched(page);
    // The widths are this browser's: a reload keeps them.
    await page.reload();
    await unlockHere(page);
    await openPanel(page, "info");
    await expect(worklistEdge).toHaveAttribute("aria-valuenow", "424");
    await expect(tasksEdge).toHaveAttribute("aria-valuenow", "256");
  });

  await test.step("focus mode and a resized window keep the pixels square", async () => {
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
    await page.keyboard.press("f");
    await notStretched(page);
    await page.keyboard.press("f");
    await page.setViewportSize({ width: 1100, height: 760 });
    await notStretched(page);
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await test.step("a volume: every view of the MPR follows the panels", async () => {
    await open(page, volume, "volume-viewer");
    await notStretched(page);
    await drag(page, worklistEdge, -150);
    await notStretched(page);
    await openPanel(page, "info");
    await notStretched(page);
    await page.getByRole("button", { name: "Close the panel" }).click();
    await page.keyboard.press("f");
    await notStretched(page);
    await page.keyboard.press("f");
    await notStretched(page);
  });
});

test("narrow screens: pictures side by side, three planes stacked, a top bar without overlaps", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);

  await test.step("two pictures of a series side by side", async () => {
    await open(page, pair, "stack-viewer");
    await pickLayout(page, "Side by side");
    const cells = page.locator('[data-guide="side-by-side-cell"]');
    await expect(cells).toHaveCount(2);
    for (const [index, cell] of (await cells.all()).entries()) {
      await expect(cell.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
        "data-state",
        "ready",
        { timeout: 30_000 },
      );
      // Each cell opens on its own picture.
      await expect(cell.locator('[data-guide="stack-position"]')).toHaveText(
        `Image ${index + 1} of 2`,
      );
    }
    // The cell pressed last has the toolbar.
    await cells.nth(1).click();
    await expect(cells.nth(1)).toHaveAttribute("data-active", "true");
    await expect(cells.nth(0)).toHaveAttribute("data-active", "false");
    // A single picture offers no such layout.
    await open(page, photo, "stack-viewer");
    await expect(page.locator('[data-guide="viewer-layout"]')).toHaveCount(0);
  });

  await test.step("a tall, narrow viewer puts the axial plane across the top", async () => {
    await open(page, volume, "volume-viewer");
    await expect(page.locator('[data-guide="volume-viewer"]')).not.toHaveAttribute(
      "data-tall",
      "true",
    );
    await page.setViewportSize({ width: 768, height: 1024 });
    await openPanel(page, "info");
    const viewer = page.locator('[data-guide="volume-viewer"]');
    await expect(viewer).toHaveAttribute("data-tall", "true");
    const axial = await page.locator('[data-guide="volume-axial"]').boundingBox();
    const sagittal = await page.locator('[data-guide="volume-sagittal"]').boundingBox();
    expect(axial && sagittal && axial.width > sagittal.width * 1.8).toBe(true);
    expect(axial && sagittal && axial.y + axial.height <= sagittal.y + 1).toBe(true);
    await notStretched(page);
  });

  await test.step("at 200 % zoom (720 px) no top bar control lies under another", async () => {
    await page.setViewportSize({ width: 720, height: 450 });
    const bar = page.locator('[data-guide="workspace-top-bar"]');
    await expect(bar.locator('[data-guide="workspace-more"]')).toBeVisible();
    const covered = await bar.evaluate((header) =>
      [...header.querySelectorAll<HTMLElement>("button, a[href]")]
        .filter((control) => {
          const box = control.getBoundingClientRect();
          // Out of sight in the bar's scrolling content: a swipe or the focus brings it in.
          return box.width > 0 && box.right <= window.innerWidth && box.left >= 0;
        })
        .filter((control) => {
          const box = control.getBoundingClientRect();
          const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
          return !(hit && control.contains(hit));
        })
        .map((control) => control.getAttribute("aria-label") ?? control.textContent),
    );
    expect(covered).toEqual([]);
    await page.setViewportSize({ width: 1440, height: 900 });
  });
});
