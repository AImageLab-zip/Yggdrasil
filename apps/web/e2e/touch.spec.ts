/**
 * Touch on a tablet (spec §12): on a tablet-sized viewport with touch, a polygon drawn by
 * taps, an outline whose side a finger traces, and a mask painted by a finger's stroke reach the
 * drawing and painting tools and not
 * Cornerstone's touch tools (the picture neither pans, zooms nor changes its window), while two
 * fingers still pinch to zoom, even with the brush armed, and paint nothing. Region growing by a
 * tap fills the connected region in its range. Before any tool is armed, one finger is still the
 * viewer's (the control: the window changes). The workspace passes axe at this size.
 */
import { type CDPSession, expect, type Page, test } from "@playwright/test";
import { pixelGeometry, readLabelmap } from "../../../packages/cornerstone/src/labelmapFile.ts";
import { ORIENTATION_PNG, orientationPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  expectSynced,
  showTask,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { drawnShapes, enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

const LABELMAP = "ygg.segmentation.labelmap@1";
const LESION = "#E5484D";
const SCAR = "#30A46C";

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
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "outline",
      name: "Outline",
      type: "ygg.geometry.polygon@1",
      level: "asset",
      modality: "photo",
      config: { labels: [{ id: "organ", name: "Organ", color: "#8E4EC6" }] },
    },
    {
      id: "lesion",
      name: "Lesion mask",
      type: LABELMAP,
      level: "asset",
      modality: "photo",
      config: {
        labels: [
          { id: "lesion", name: "Lesion", color: LESION },
          { id: "scar", name: "Scar", color: SCAR },
        ],
      },
    },
  ],
});

/** An iPad Air in portrait: the desktop layout at its narrowest tablet width, with touch. */
test.use({
  launchOptions: { args: LOCAL_SERVICES_ARGS },
  viewport: { width: 820, height: 1180 },
  hasTouch: true,
});

const { width, height }: { width: number; height: number } = ORIENTATION_PNG;
/** The reader's own masks: drawn at the default opacity, 0.55. */
const OWN = 140;

const hex = (color: string) =>
  [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16)) as [number, number, number];

/** Expects the mask layer at image pixel `pixel` to be `color`, or clear (null). */
async function expectMask(
  page: Page,
  seriesId: string,
  pixel: [number, number],
  color: string | null,
) {
  const hook = viewerHook(page, seriesId);
  if (color === null) {
    await expect
      .poll(async () => (await hook.labelmapImage(pixel))[3], { message: "clear" })
      .toBe(0);
    return;
  }
  await expect
    .poll(async () => (await hook.labelmapImage(pixel))[3], { message: `${color} at ${pixel}` })
    .toBe(OWN);
  const [r, g, b] = await hook.labelmapImage(pixel);
  const [er, eg, eb] = hex(color);
  expect(
    Math.abs(r - er) + Math.abs(g - eg) + Math.abs(b - eb),
    `${color} at ${pixel}`,
  ).toBeLessThan(9);
}

/** The stack view's camera and window. */
const viewOf = (page: Page, seriesId: string) =>
  page.evaluate(
    (id) =>
      (
        globalThis as unknown as {
          __yggViewers: Record<string, { view(): unknown }>;
        }
      ).__yggViewers[id]?.view() as {
        focalPoint: [number, number, number];
        parallelScale: number;
        voi: { lower: number; upper: number } | undefined;
      },
    seriesId,
  );

/** Real touches through the browser's input pipeline (touch and pointer events alike). */
class Fingers {
  private constructor(private readonly cdp: CDPSession) {}

  static async of(page: Page) {
    return new Fingers(await page.context().newCDPSession(page));
  }

  private send(type: "touchStart" | "touchMove" | "touchEnd", points: [number, number][]) {
    return this.cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map(([x, y], id) => ({ x, y, id, radiusX: 4, radiusY: 4, force: 1 })),
    });
  }

  /** One finger down at the first point, through the others, then up. */
  async stroke(...points: [number, number][]) {
    const [first, ...rest] = points;
    if (!first) return;
    await this.send("touchStart", [first]);
    let last = first;
    for (const next of rest) {
      for (let s = 1; s <= 4; s++) {
        await this.send("touchMove", [
          [last[0] + ((next[0] - last[0]) * s) / 4, last[1] + ((next[1] - last[1]) * s) / 4],
        ]);
      }
      last = next;
    }
    await this.send("touchEnd", []);
  }

  async tap(point: [number, number]) {
    await this.stroke(point);
  }

  /** Two fingers from `a` and `b`, moved apart by `spread` CSS pixels each, then lifted. */
  async pinch(a: [number, number], b: [number, number], spread: number) {
    await this.send("touchStart", [a, b]);
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    const length = Math.hypot(dx, dy) || 1;
    const [ux, uy] = [dx / length, dy / length];
    for (let s = 1; s <= 8; s++) {
      const d = (spread * s) / 8;
      await this.send("touchMove", [
        [a[0] - ux * d, a[1] - uy * d],
        [b[0] + ux * d, b[1] + uy * d],
      ]);
    }
    await this.send("touchEnd", []);
  }
}

test("touch on a tablet: taps draw a polygon, a finger paints and grows a mask, two fingers zoom", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });
  await page.addInitScript(enableViewerHooks);

  const { project, sites } = await FreshProject.createActive("touch", MANIFEST, ["Modena"]);
  const { series } = await project.createSeries(
    sites.get("Modena") ?? "",
    "IMG-001",
    "photo",
    "ygg.image2d@1",
  );
  await project.uploadAsset(series, orientationPng(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width, height },
  });
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${series}`));
  await unlockHere(page);
  await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });
  // A touch screen gets the comfortable density, the task panel's compact controls too.
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
  const label = page.locator('[data-guide="task-outline"] [data-guide="shape-label-organ"]');
  expect((await label.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(39);
  const hook = viewerHook(page, series);
  const at = (pixel: [number, number]) => hook.clientPointOfImage(pixel);
  const fingers = await Fingers.of(page);
  const outline = page.locator('[data-guide="task-outline"]');
  const lesion = page.locator('[data-guide="task-lesion"]');
  await page.screenshot({ path: test.info().outputPath("tablet-workspace.png") });

  await test.step("before a tool is armed, one finger is the viewer's", async () => {
    const before = await viewOf(page, series);
    await fingers.stroke(await at([20, 16]), await at([40, 10]));
    await expect
      .poll(async () => JSON.stringify(await viewOf(page, series)))
      .not.toBe(JSON.stringify(before));
    // On a colour picture that finger pans (there is no window to change): Reset puts the
    // picture back where the steps below expect it.
    await page.locator('[data-guide="stack-reset"]').tap();
    await expect
      .poll(async () => JSON.stringify(await viewOf(page, series)))
      .toBe(JSON.stringify(before));
  });

  // Every tool below leaves the camera and the window as they are now.
  let still = await viewOf(page, series);
  const unmoved = async () => expect(await viewOf(page, series)).toEqual(still);

  await test.step("taps draw a polygon, closed by a tap on its first vertex", async () => {
    await outline.locator('[data-guide="shape-label-organ"]').tap();
    await expect(outline.locator('[data-guide="shape-label-organ"]')).toHaveAttribute(
      "aria-checked",
      "true",
    );
    const corners: [number, number][] = [
      [16, 10],
      [30, 10],
      [30, 24],
      [16, 24],
    ];
    for (const corner of corners) await fingers.tap(await at(corner));
    await page.screenshot({ path: test.info().outputPath("tablet-polygon.png") });
    // A finger lands near enough the first vertex to close the polygon.
    const [x, y] = await at([16, 10]);
    await fingers.tap([x + 6, y + 5]);
    await expect
      .poll(async () =>
        (await drawnShapes(page, "stack")).shapes.filter((s) => s.task === "outline"),
      )
      .toHaveLength(1);
    const [shape] = (await drawnShapes(page, "stack")).shapes;
    expect(shape?.geometry).toBe("Polygon");
    const rings = shape?.selector.geometry.coordinates as number[][][] | undefined;
    // Four vertices and the closing one: the tap near the first vertex closed it.
    expect(rings?.[0]).toHaveLength(5);
    await unmoved();
    await outline.locator('[data-guide="shape-label-organ"]').tap();
  });

  await test.step("taps for corners, a finger traces a side, a tap on the first closes it", async () => {
    await outline.locator('[data-guide="shape-label-organ"]').tap();
    await fingers.tap(await at([36, 10]));
    await fingers.tap(await at([56, 10]));
    // From the last corner, round the right side and the base: the outline stays open.
    await fingers.stroke(
      await at([56, 10]),
      await at([59, 17]),
      await at([56, 24]),
      await at([46, 26]),
      await at([36, 24]),
    );
    const [x, y] = await at([36, 10]);
    await fingers.tap([x + 5, y + 4]);
    const traced = async () =>
      (await drawnShapes(page, "stack")).shapes.filter((s) => s.task === "outline");
    await expect.poll(async () => (await traced()).length).toBe(2);
    const ring = (await traced())
      .map((s) => (s.selector.geometry.coordinates as number[][][])[0] ?? [])
      .find((points) => points.some(([px = 0]) => px > 50));
    // Two corners and the traced stretch (simplified), where the finger went.
    expect(ring?.length).toBeGreaterThan(5);
    expect(Math.max(...(ring ?? []).map(([px = 0]) => px))).toBeGreaterThan(58);
    await page.screenshot({ path: test.info().outputPath("tablet-outline-traced.png") });
    await unmoved();
    await outline.locator('[data-guide="shape-label-organ"]').tap();
  });

  await test.step("a finger's stroke paints the mask", async () => {
    // One task at a time: the mask's page.
    await showTask(page, "Lesion mask");
    await lesion.locator('[data-guide="labelmap-label-lesion"]').tap();
    const size = lesion.getByRole("slider", { name: "Diameter" });
    await size.fill("3");
    await size.press("Tab");
    // Another task page may change the viewer's size, and a resize fits the picture again
    // (spec §12): the stroke is what must leave the view as it is.
    still = await viewOf(page, series);
    await fingers.stroke(await at([36, 28]), await at([50, 28]));
    for (const pixel of [
      [36, 28],
      [43, 29],
      [50, 27],
    ] as [number, number][]) {
      await expectMask(page, series, pixel, LESION);
    }
    await expectMask(page, series, [43, 25], null);
    await unmoved();
  });

  await test.step("two fingers pinch to zoom with the brush armed, and paint nothing", async () => {
    const [ax, ay] = await at([20, 16]);
    const [bx, by] = await at([44, 16]);
    await fingers.pinch([ax, ay], [bx, by], 60);
    await expect
      .poll(async () => (await viewOf(page, series)).parallelScale)
      .toBeLessThan(still.parallelScale * 0.9);
    await expectMask(page, series, [20, 16], null);
    await expectMask(page, series, [44, 16], null);
    await expectMask(page, series, [32, 16], null);
  });

  await test.step("a tap grows the region in range from the point pressed", async () => {
    await lesion.locator('[data-guide="labelmap-label-scar"]').tap();
    await page.locator('[data-guide="palette-brush-grow"]').tap();
    const range = lesion.locator('[data-guide="labelmap-range"]');
    // Growing shows no brush diameter, only its tolerance (the tool's own setting, under the
    // labels) until a range is on.
    await expect(lesion.locator('[data-guide="labelmap-size"]')).toHaveCount(0);
    await expect(
      lesion.locator('[data-guide="labelmap-settings"] [data-guide="labelmap-tolerance"]'),
    ).toBeVisible();
    await range.locator('[data-guide="labelmap-ranged"]').tap();
    // The grey background (luma 128), not the red marker (87) or the blue one (52).
    await range.getByRole("textbox", { name: "From value" }).fill("120");
    await range.getByRole("textbox", { name: "To value" }).fill("140");
    await range.getByRole("textbox", { name: "To value" }).press("Tab");
    const zoomed = await viewOf(page, series);
    await fingers.tap(await at([32, 12]));
    await expectMask(page, series, [32, 12], SCAR);
    await expectMask(page, series, [26, 20], SCAR);
    await expectMask(page, series, [38, 9], SCAR);
    await expectMask(page, series, [4, 3], null);
    await expectMask(page, series, [width - 5, 3], null);
    // With "Paint over other classes" off (the default), growing keeps another class's voxels:
    // the lesion stroke on grey stays a lesion.
    await expectMask(page, series, [43, 28], LESION);
    expect(await viewOf(page, series)).toEqual(zoomed);
    await page.screenshot({ path: test.info().outputPath("tablet-painted.png") });
  });

  await test.step("the shape and the mask are on the server", async () => {
    await expectSynced(page);
    const shapes = (await project.annotationsOf({ task: "outline" })).filter(
      ({ row }) => row.deletedAt === null,
    );
    expect(shapes).toHaveLength(2);
    const [mask] = (await project.annotationsOf({ task: "lesion" })).filter(
      ({ row }) => row.deletedAt === null,
    );
    const body = mask?.payload.body as { mask: { asset: string } };
    const { voxels } = await readLabelmap(
      await project.readAsset(body.mask.asset),
      pixelGeometry(width, height),
    );
    const value = ([x, y]: [number, number]) => voxels[x + width * y] ?? 0;
    // The lesion stroke kept its class (paint over off); the scar grew over the rest.
    expect(value([43, 28])).toBe(1);
    expect(value([32, 12])).toBe(2);
    expect(value([4, 3])).toBe(0);
    // Exactly the grey background: every pixel but the two 12 × 8 markers.
    expect([...voxels].filter((v) => v === 1 || v === 2).length).toBe(width * height - 2 * 12 * 8);
    expect([...voxels].filter((v) => v > 2)).toEqual([]);
  });

  await test.step("the workspace passes axe at tablet size, with no error", async () => {
    await expectNoViolations(page);
    expect(errors).toEqual([]);
  });
});
