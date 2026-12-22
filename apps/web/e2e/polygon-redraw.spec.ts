/**
 * Redrawing a stretch of a polygon's outline (spec §12) on a 128×96 picture with a bright square
 * from pixel (40, 30) to (87, 65): with the polygon tool on the selected polygon, whose right side
 * is off (at 100), a stroke from its top edge to its bottom one replaces that side.
 *
 * - Magnetic (on by default): a rough stroke a few pixels right of the square sticks to its edge;
 *   Undo puts the outline back.
 * - Alt+G turns Magnetic off (remembered on the device): the stroke goes where the hand went.
 * - A stroke that does not end on the outline is not used, and the viewer says so.
 * - Every change autosaves like any reshape.
 *
 * Drawing with the outline tool (G): clicks place corners and a drag traces, in one outline. A
 * trace released away from the first point leaves the outline open; Backspace takes the whole
 * traced stretch back; a click on the first corner closes it, and so does a trace ending there.
 * The traced stretch is simplified (a few points, not one per pixel) and follows the hand.
 *
 * No outline is saved crossing itself: a figure of eight stays open, whole, and the viewer says
 * so; a trace's small loop goes when it closes; a corner dragged over the opposite side stays.
 */
import { expect, type Page, test } from "@playwright/test";
import { synthPng } from "../../../scripts/seed/synthetic.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  expectSynced,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import {
  drawnShapes,
  drawnSketches,
  enableViewerHooks,
  LOCAL_SERVICES_ARGS,
  viewerHook,
} from "./viewer.ts";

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
      id: "teeth",
      name: "Teeth",
      type: "ygg.geometry.polygon@1",
      level: "asset",
      modality: "photo",
      config: { labels: [{ id: "tooth", name: "Tooth", color: "#30A46C" }] },
    },
  ],
});

const WIDTH = 128;
const HEIGHT = 96;
/** The bright square: columns 40 to 87, rows 30 to 65. */
const inSquare = (x: number, y: number) => x >= 40 && x < 88 && y >= 30 && y < 66;
const picture = () =>
  synthPng({ width: WIDTH, height: HEIGHT, colourType: 2, bitDepth: 8 }, (x, y) =>
    inSquare(x, y) ? [235, 225, 205] : [120, 40, 50],
  );

/** The outline drawn first: right in three sides, its right side 12 pixels out. */
const OUTLINE: [number, number][] = [
  [40, 30],
  [100, 30],
  [100, 65],
  [40, 65],
];
/** A rough hand along the square's right edge, a few pixels outside it. */
const HAND: [number, number][] = [
  [75, 30],
  [80, 31],
  [89, 34],
  [91, 40],
  [90, 47],
  [92, 54],
  [90, 60],
  [82, 64],
  [75, 65],
];

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

let project: FreshProject;
let series = "";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("polygon-redraw", MANIFEST, ["Modena"]);
  project = created.project;
  const site = created.sites.get("Modena") ?? "";
  ({ series } = await project.createSeries(site, "REDRAW-001", "photo", "ygg.image2d@1"));
  await project.uploadAsset(series, picture(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width: WIDTH, height: HEIGHT },
  });
});

async function openWorkspace(page: Page): Promise<void> {
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${series}`));
  await unlockHere(page);
  await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });
}

/** The outer ring of the one polygon on screen, in the picture's pixels (not closed). */
async function ring(page: Page): Promise<number[][]> {
  const { shapes } = await drawnShapes(page, "stack");
  const coordinates = shapes[0]?.selector.geometry.coordinates as number[][][] | undefined;
  return coordinates?.[0]?.slice(0, -1) ?? [];
}

/** Drags the mouse through pixels of the picture, as a hand would. */
async function stroke(page: Page, pixels: readonly [number, number][]): Promise<void> {
  const hook = viewerHook(page, series);
  const points = await Promise.all(pixels.map((pixel) => hook.clientPointOfImage(pixel)));
  const [first = [0, 0], ...rest] = points;
  await page.mouse.move(first[0], first[1]);
  await page.mouse.down();
  for (const [x, y] of rest) await page.mouse.move(x, y, { steps: 4 });
  await page.mouse.up();
}

const rightmost = (points: number[][]) => Math.max(...points.map(([x = 0]) => x));
/** Whether `points` has one within half a pixel of `point` (clicks land between pixels). */
const has = (points: number[][], [x, y]: readonly number[]) =>
  points.some(
    ([px = 0, py = 0]) => Math.abs(px - (x ?? 0)) <= 0.6 && Math.abs(py - (y ?? 0)) <= 0.6,
  );

test("redraw a stretch of a polygon: magnetic onto the edge, undo, by hand, refused off the outline", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await openWorkspace(page);
  const hook = viewerHook(page, series);
  const magnetic = page.locator('[data-guide="palette-magnetic"]');

  let drawn: number[][] = [];
  await test.step("a polygon drawn with its right side off", async () => {
    await page.locator('[data-guide="workspace-viewer"]').hover();
    await page.keyboard.press("g");
    for (const vertex of OUTLINE) {
      const [x, y] = await hook.clientPointOfImage(vertex);
      await page.mouse.click(x, y);
    }
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await ring(page)).length, { timeout: 30_000 }).toBe(4);
    drawn = await ring(page);
    expect(OUTLINE.every((vertex) => has(drawn, vertex))).toBe(true);
    await expectSynced(page);
    // The polygon tool stays armed on the new polygon, selected; Magnetic is on by default.
    await expect(page.locator('[data-guide="palette-tool-polygon"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(magnetic).toHaveAttribute("aria-pressed", "true");
    await expect(magnetic).toHaveAccessibleName(/Magnetic/);
  });

  await test.step("magnetic: a rough stroke sticks to the square's edge", async () => {
    await stroke(page, HAND);
    await expect
      .poll(async () => {
        const points = await ring(page);
        return points.length > 4 && rightmost(points) <= 88.5 && rightmost(points) >= 86;
      })
      .toBe(true);
    const points = await ring(page);
    // Few points, not one per pixel; the left side untouched.
    expect(points.length).toBeLessThan(14);
    expect(has(points, [40, 30]) && has(points, [40, 65])).toBe(true);
    await expectSynced(page);
  });

  await test.step("Undo puts the outline back", async () => {
    await page.locator('[data-guide="workspace-viewer"]').hover();
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => ring(page)).toEqual(drawn);
    await expectSynced(page);
  });

  await test.step("Alt+G turns Magnetic off: the stroke goes where the hand went", async () => {
    await page.keyboard.press("Alt+g");
    await expect(magnetic).toHaveAttribute("aria-pressed", "false");
    expect(await page.evaluate(() => localStorage.getItem("ygg-polygon-magnetic"))).toBe("off");
    await stroke(page, HAND);
    await expect
      .poll(async () => {
        const points = await ring(page);
        return points.length > 4 && rightmost(points) > 90 && rightmost(points) < 93;
      })
      .toBe(true);
    await expectSynced(page);
  });

  await test.step("a stroke that does not end on the outline is not used", async () => {
    const before = await ring(page);
    await stroke(page, [
      [60, 30],
      [60, 40],
      [62, 48],
    ]);
    await expect(page.locator('[data-guide="shape-edit-refused"]')).toBeVisible();
    expect(await ring(page)).toEqual(before);
  });

  await test.step("Magnetic stays off after a reload", async () => {
    await page.reload();
    await unlockHere(page);
    await page.locator('[data-guide="workspace-viewer"]').hover();
    await page.keyboard.press("g");
    await expect(magnetic).toHaveAttribute("aria-pressed", "false");
    await magnetic.click();
    await expect(magnetic).toHaveAttribute("aria-pressed", "true");
  });
});

test("the outline tool: corners clicked, stretches traced, Backspace takes a trace back whole", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await openWorkspace(page);
  const hook = viewerHook(page, series);
  const click = async (pixel: [number, number]) => {
    const [x, y] = await hook.clientPointOfImage(pixel);
    await page.mouse.click(x, y);
  };
  /** How many points the outline in progress has (none: no outline in progress). */
  const sketched = async () => (await drawnSketches(page, "stack"))[0]?.points.length ?? 0;
  const outlines = async () => (await drawnShapes(page, "stack")).shapes;
  const before = (await outlines()).length;
  // Below the bright square: two corners clicked, then the right side and the base traced.
  const corners: [number, number][] = [
    [4, 72],
    [34, 72],
  ];
  const traced: [number, number][] = [
    [34, 72],
    [37, 78],
    [38, 84],
    [34, 90],
    [20, 92],
    [6, 90],
  ];

  await page.locator('[data-guide="workspace-viewer"]').hover();
  await page.keyboard.press("g");
  await expect(page.locator('[data-guide="palette-tool-polygon"]')).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await test.step("a trace released away from the first corner leaves the outline open", async () => {
    for (const corner of corners) await click(corner);
    await expect.poll(sketched).toBe(2);
    await stroke(page, traced);
    await expect.poll(sketched).toBeGreaterThan(4);
    // Simplified: a point where the hand turned, not one per pixel.
    expect(await sketched()).toBeLessThan(12);
    expect(await outlines()).toHaveLength(before);
  });

  await test.step("Backspace takes the whole traced stretch back", async () => {
    await page.keyboard.press("Backspace");
    await expect.poll(sketched).toBe(2);
  });

  await test.step("traced again, then a corner, then a click on the first corner closes it", async () => {
    await stroke(page, traced);
    await expect.poll(sketched).toBeGreaterThan(4);
    await click([4, 84]);
    await click(corners[0] as [number, number]);
    await expect.poll(async () => (await outlines()).length).toBe(before + 1);
    await expect.poll(sketched).toBe(0);
    const shape = (await outlines()).find((one) =>
      (one.selector.geometry.coordinates as number[][][])[0]?.some(([, y = 0]) => y > 85),
    );
    const rings = shape?.selector.geometry.coordinates as number[][][] | undefined;
    const points = rings?.[0]?.slice(0, -1) ?? [];
    // The clicked corners, the traced side where the hand went (no magnet on a new outline), the
    // last corner.
    expect(has(points, [4, 72]) && has(points, [34, 72]) && has(points, [4, 84])).toBe(true);
    expect(rightmost(points)).toBeGreaterThan(37);
    expect(rightmost(points)).toBeLessThan(39);
    expect(points.length).toBeLessThan(14);
    await expectSynced(page);
  });

  await test.step("a trace ending on its own start closes the outline", async () => {
    // The tool stays armed on the outline just closed; this trace starts away from it.
    await stroke(page, [
      [100, 72],
      [124, 72],
      [124, 92],
      [100, 92],
      [100, 72],
    ]);
    await expect.poll(async () => (await outlines()).length).toBe(before + 2);
    await expect.poll(sketched).toBe(0);
    await expectSynced(page);
  });
});

test("an outline is not saved crossing itself", async ({ page }) => {
  test.setTimeout(150_000);
  await openWorkspace(page);
  const hook = viewerHook(page, series);
  const click = async (pixel: [number, number]) => {
    const [x, y] = await hook.clientPointOfImage(pixel);
    await page.mouse.click(x, y);
  };
  const sketched = async () => (await drawnSketches(page, "stack"))[0]?.points.length ?? 0;
  const outlines = async () => (await drawnShapes(page, "stack")).shapes;
  const outer = async (key: string) => {
    const shape = (await outlines()).find((one) => one.key === key);
    return (shape?.selector.geometry.coordinates as number[][][] | undefined)?.[0] ?? [];
  };
  const before = (await outlines()).map(({ key }) => key);
  const added = async () => (await outlines()).filter(({ key }) => !before.includes(key));
  const open = page.locator('[data-guide="shape-close-refused"]');

  await page.locator('[data-guide="workspace-viewer"]').hover();
  await page.keyboard.press("g");

  await test.step("a figure of eight stays open, and Backspace takes its last corner back", async () => {
    // Above the bright square.
    for (const corner of [
      [10, 4],
      [34, 24],
      [34, 4],
      [10, 24],
    ] as [number, number][]) {
      await click(corner);
    }
    await expect.poll(sketched).toBe(4);
    await page.keyboard.press("Enter");
    await expect(open).toHaveAttribute("data-reason", "outlineCrossing");
    await expect(open).toContainText("The outline crosses itself");
    expect(await sketched()).toBe(4);
    expect(await added()).toHaveLength(0);
    await page.keyboard.press("Backspace");
    await expect.poll(sketched).toBe(3);
    await expect(open).toHaveCount(0);
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await added()).length).toBe(1);
    await expect.poll(sketched).toBe(0);
    await expectSynced(page);
  });

  await test.step("a trace closes without the small loop on its way", async () => {
    const first = (await added()).map(({ key }) => key);
    await stroke(page, [
      [60, 3],
      [100, 3],
      [100, 12],
      [102, 12],
      [102, 10],
      [98, 10],
      [98, 25],
      [60, 25],
      [60, 3],
    ]);
    await expect.poll(async () => (await added()).length).toBe(2);
    const key = (await added()).find((one) => !first.includes(one.key))?.key ?? "";
    const points = await outer(key);
    expect(rightmost(points)).toBeLessThan(101);
    expect(has(points, [98, 25]) && has(points, [60, 25])).toBe(true);
    await expectSynced(page);

    // Its first corner dragged over the opposite side: the outline stays, and the viewer says so.
    await page.keyboard.press("Escape");
    const corner = page.locator(`[data-key="${key}"] [data-guide="shape-handle"]`).first();
    const [x, y] = await hook.clientPointOfImage([110, 18]);
    await corner.hover();
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 6 });
    await page.mouse.up();
    await expect(page.locator('[data-guide="shape-edit-refused"]')).toHaveAttribute(
      "data-reason",
      "editCrossing",
    );
    expect(await outer(key)).toEqual(points);
  });
});
