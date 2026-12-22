/**
 * Shape editing: relabelling a shape from its row in the task panel, cutting a hole into
 * a polygon, and moving shapes without dragging (WCAG 2.5.7): a click on a handle and a click on
 * its destination, or the arrow keys. A reload keeps it all. Then the keyboard-only pass of
 * drawing (the drawing half of `a11y-routes.spec.ts`'s keyboard pass, which covers sign-in and
 * forms): arming tools with their keys, placing a point and a box without a pointer, moving one
 * with the arrow keys, picking a handle, and relabelling it, by Tab, arrows and Enter alone; axe
 * finds nothing on the workspace in either theme.
 */
import { expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  expandShapeLists,
  expectSynced,
  showTask,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { axialThroughCentre, openSeries, type Point3, uploadPhantom } from "./phantom.ts";
import { drawnShapes, enableViewerHooks, LOCAL_SERVICES_ARGS, volumeHook } from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "landmark",
      name: "Landmark",
      type: "ygg.geometry.point@1",
      level: "series",
      modality: "ct",
      config: {
        labels: [
          { id: "centre", name: "Centre", color: "#E5484D" },
          { id: "spine", name: "Spine", color: "#30A46C" },
        ],
      },
    },
    {
      id: "extent",
      name: "Extent",
      type: "ygg.geometry.box@1",
      level: "series",
      modality: "ct",
      config: {
        labels: [
          { id: "lesion", name: "Lesion", color: "#FFB224" },
          { id: "cyst", name: "Cyst", color: "#0091FF" },
        ],
      },
    },
    {
      id: "outline",
      name: "Outline",
      type: "ygg.geometry.polygon@1",
      level: "series",
      modality: "ct",
      config: { labels: [{ id: "organ", name: "Organ", color: "#8E4EC6" }] },
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
// These tests read the task panel's shape rows: the list expanded.
test.beforeEach(({ context }) => expandShapeLists(context));
test.describe.configure({ mode: "serial" });

let project: FreshProject;
let seriesId = "";

test.beforeAll(async ({ browser }, testInfo) => {
  testInfo.setTimeout(180_000);
  ({ project } = await FreshProject.createActive("shape-editing", MANIFEST, ["Modena"]));
  const page = await browser.newPage();
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await uploadPhantom(page, project, testInfo, "EDIT-001");
  await page.close();
});

/** Signs in, unlocks and opens the phantom with the axial plane at z = 0. */
async function open(page: Page): Promise<void> {
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  seriesId = await openSeries(page, project, true);
  await axialThroughCentre(page, seriesId);
}

async function click(page: Page, world: Point3): Promise<void> {
  const [x, y] = await volumeHook(page, seriesId).clientPoint("axial", world);
  await page.mouse.click(x, y);
}

/** The shapes of one task drawn in the axial view. */
async function shapesOf(page: Page, task: string) {
  const { origin, shapes } = await drawnShapes(page, "axial");
  return { origin, shapes: shapes.filter((shape) => shape.task === task) };
}

/** A drawn shape's centre handle in the page, and its ring count. */
async function centreOf(page: Page, key: string) {
  return page.evaluate((key) => {
    const svg = document.querySelector('[data-guide="shape-overlay"][data-view="axial"]');
    const g = svg?.querySelector(`[data-guide="shape"][data-key="${key}"]`);
    const box = svg?.getBoundingClientRect();
    const [x = 0, y = 0] = (g?.getAttribute("data-centre") ?? "0,0").split(",").map(Number);
    return [x + (box?.left ?? 0), y + (box?.top ?? 0)] as [number, number];
  }, key);
}

/** The axial view's shapes (MPR draws a box's edge in the other views too). */
const axial = (page: Page, selector: string) =>
  page.locator(`[data-guide="shape-overlay"][data-view="axial"] ${selector}`);
const section = (page: Page) => page.locator('[data-guide="task-section-series"]');
const saved = (page: Page) => expectSynced(page);
const near = (a: readonly number[], b: readonly number[], tolerance = 1.5) =>
  a.length === b.length && a.every((value, i) => Math.abs(value - (b[i] ?? 0)) <= tolerance);

test("relabel a box, cut a hole in a polygon, move shapes by two clicks and by arrow keys; a reload keeps them", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await open(page);
  const viewer = page.locator('[data-guide="workspace-viewer"]');

  // A box (two clicks), then its label changed from its row in the panel.
  await showTask(page, "Extent");
  await viewer.hover();
  await page.keyboard.press("o");
  await click(page, [-40, -30, 0]);
  await click(page, [-20, -10, 0]);
  await expect.poll(async () => (await shapesOf(page, "extent")).shapes.length).toBe(1);
  const extent = page.locator('[data-guide="task-extent"]');
  await extent.locator('[data-guide="shape-relabel"] button').click();
  await page.getByRole("option", { name: "Cyst" }).click();
  await expect.poll(async () => (await shapesOf(page, "extent")).shapes[0]?.label).toBe("Cyst");
  await expect(extent.locator('[data-guide="shape-item"]')).toContainText("Cyst");

  // Tool down: a click on the box's centre handle picks it, a click on the image puts it there.
  await viewer.hover();
  await page.keyboard.press("Escape");
  const [box] = (await shapesOf(page, "extent")).shapes;
  const centre = await centreOf(page, box?.key ?? "");
  await page.mouse.click(centre[0], centre[1]);
  await expect(axial(page, `[data-key="${box?.key}"]`)).toHaveAttribute("data-picked", "centre");
  await click(page, [20, -20, 0]);
  await expect
    .poll(async () => {
      const { min = [], max = [] } =
        (await shapesOf(page, "extent")).shapes[0]?.selector.geometry ?? {};
      return near(min, [10, -30, 0]) && near(max, [30, -10, 0]);
    })
    .toBe(true);

  // A corner picked, then put down by a click: the box grows.
  const handle = axial(page, `[data-key="${box?.key}"] [data-guide="shape-handle"]`).nth(2);
  await handle.click();
  await expect(handle).toHaveAttribute("data-picked", "true");
  await click(page, [40, 0, 0]);
  await expect
    .poll(async () => {
      const { min = [], max = [] } =
        (await shapesOf(page, "extent")).shapes[0]?.selector.geometry ?? {};
      return near(min, [10, -30, 0]) && near(max, [40, 0, 0]);
    })
    .toBe(true);

  // The arrow keys move the selected box: 1 pixel, and 10 with Shift.
  const before = (await shapesOf(page, "extent")).shapes[0]?.points ?? [];
  await viewer.hover();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  await expect
    .poll(async () => {
      const after = (await shapesOf(page, "extent")).shapes[0]?.points ?? [];
      return after.map((p, i) => [
        Math.round(p[0] - (before[i]?.[0] ?? 0)),
        Math.round(p[1] - (before[i]?.[1] ?? 0)),
      ]);
    })
    .toEqual(before.map(() => [1, 10]));

  // A polygon, then a hole cut into it with the hole tool and the polygon gestures.
  await showTask(page, "Outline");
  await viewer.hover();
  await page.keyboard.press("g");
  for (const vertex of [
    [-50, 10, 0],
    [-10, 10, 0],
    [-10, 50, 0],
    [-50, 50, 0],
  ] as Point3[]) {
    await click(page, vertex);
  }
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await shapesOf(page, "outline")).shapes.length).toBe(1);
  const outline = page.locator('[data-guide="task-outline"]');
  await outline.locator('[data-guide="shape-hole"]').click();
  await expect(outline.locator('[data-guide="shape-hole-hint"]')).toBeVisible();
  for (const vertex of [
    [-40, 20, 0],
    [-20, 20, 0],
    [-30, 40, 0],
  ] as Point3[]) {
    await click(page, vertex);
  }
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => {
      const [polygon] = (await shapesOf(page, "outline")).shapes;
      const rings = (polygon?.selector.geometry.coordinates ?? []) as number[][][];
      return rings.map((ring) => ring.length);
    })
    .toEqual([5, 4]);
  await expect(outline.locator('[data-guide="shape-hole-hint"]')).toHaveCount(0);
  // A hole outside the polygon is refused, and says why.
  await outline.locator('[data-guide="shape-hole"]').click();
  for (const vertex of [
    [0, 20, 0],
    [10, 20, 0],
    [5, 30, 0],
  ] as Point3[]) {
    await click(page, vertex);
  }
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-guide="shape-close-refused"]').first()).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expectNoViolations(page);

  // Everything saved; a reload shows the same selectors.
  await saved(page);
  const selectors = async () =>
    (await drawnShapes(page, "axial")).shapes
      .map((shape) => `${shape.task}|${shape.label}|${JSON.stringify(shape.selector)}`)
      .sort();
  const kept = await selectors();
  expect(kept).toHaveLength(2);
  await page.reload();
  await unlockHere(page);
  await expect(page.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
    "data-loaded",
    "true",
    { timeout: 30_000 },
  );
  await axialThroughCentre(page, seriesId);
  await expect.poll(selectors, { timeout: 30_000 }).toEqual(kept);
  // And on the server: the box is a cyst, the polygon has its hole.
  const rows = await project.annotations(seriesId);
  const of = (task: string) => rows.filter(({ row }) => row.task === `${task}@1`);
  expect(of("extent").map(({ payload }) => (payload as { body: unknown }).body)).toMatchObject([
    { label: "cyst" },
  ]);
  const polygon = of("outline")[0]?.payload as unknown as {
    selector: { geometry: { coordinates: number[][][] } };
  };
  expect(polygon.selector.geometry.coordinates).toHaveLength(2);
});

/** Presses Tab until `target` has the focus; fails if it never does. */
async function tabTo(page: Page, target: ReturnType<Page["locator"]>, limit = 150) {
  for (let i = 0; i < limit; i++) {
    if (await target.evaluate((element) => element === document.activeElement).catch(() => false)) {
      return;
    }
    await page.keyboard.press("Tab");
  }
  throw new Error(`not reachable with Tab: ${target}`);
}

test("keyboard only: draw a point and a box, move one, pick a handle and relabel it", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await open(page);
  await expect(section(page)).toBeVisible({ timeout: 30_000 });
  // The landmark's task shown; from here on, the keyboard alone. Clear the focus the click left.
  await showTask(page, "Landmark");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const before = {
    point: (await shapesOf(page, "landmark")).shapes.length,
    box: (await shapesOf(page, "extent")).shapes.length,
  };

  // P arms the point tool; Enter draws it at the centre of the view.
  await page.keyboard.press("p");
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await shapesOf(page, "landmark")).shapes.length)
    .toBe(before.point + 1);
  // Placing put the tool down and selected the point: the arrows move it.
  const point = axial(page, '[data-guide="shape"][data-task="landmark"][data-selected="true"]');
  await expect(point).toHaveCount(1);
  const where = async () =>
    ((await point.getAttribute("data-points")) ?? "0,0").split(",").map(Number);
  const start = await where();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Shift+ArrowUp");
  await expect
    .poll(async () => {
      const [x = 0, y = 0] = await where();
      return [Math.round(x - (start[0] ?? 0)), Math.round(y - (start[1] ?? 0))];
    })
    .toEqual([-2, -10]);

  // On the box's task, O arms the box tool; Enter places a box at the centre, then a picked
  // corner moves alone.
  await showTask(page, "Extent");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("o");
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await shapesOf(page, "extent")).shapes.length)
    .toBe(before.box + 1);
  const selectedBox = axial(page, '[data-guide="shape"][data-task="extent"][data-selected="true"]');
  await expect(selectedBox).toHaveCount(1);
  const corners = async () =>
    ((await selectedBox.getAttribute("data-points")) ?? "")
      .split(" ")
      .map((pair) => pair.split(",").map(Number));
  const square = await corners();
  await page.keyboard.press(".");
  await expect(selectedBox).toHaveAttribute("data-picked", "0");
  await page.keyboard.press("Shift+ArrowLeft");
  await expect
    .poll(async () => {
      const now = await corners();
      return now.map((p, i) => Math.round((p[0] ?? 0) - (square[i]?.[0] ?? 0)));
    })
    // The picked corner and the one below it move left; the opposite side stays.
    .toEqual([-10, 0, 0, -10]);
  await page.keyboard.press("Escape");
  await expect(selectedBox).not.toHaveAttribute("data-picked", /.*/);

  // The box's row: its label control, by Tab and the arrow keys.
  const relabel = page.locator(
    '[data-guide="task-extent"] [data-guide="shape-item"][data-selected="true"] [data-guide="shape-relabel"] button',
  );
  await tabTo(page, relabel);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("option", { name: "Cyst" })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(selectedBox).toHaveAttribute("data-label", "Cyst");
  await saved(page);
  await expectNoViolations(page);
});

test("the shape list follows the axial slice, and a row picked brings its shape back", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await open(page);
  const hook = volumeHook(page, seriesId);
  const viewer = page.locator('[data-guide="workspace-viewer"]');
  await showTask(page, "Landmark");
  const task = page.locator('[data-guide="task-landmark"]');
  const rows = task.locator('[data-guide="shape-item"]');
  const before = (await shapesOf(page, "landmark")).shapes.length;

  // A point on the slice through the centre: pressing the axial view makes it the current one.
  await viewer.hover();
  await page.keyboard.press("p");
  await click(page, [30, 30, 0]);
  await expect.poll(async () => (await shapesOf(page, "landmark")).shapes.length).toBe(before + 1);
  await expect(task.getByRole("radio", { name: "This slice" })).toBeChecked();
  await expect(rows).toHaveCount(before + 1);
  // The tool down and nothing selected (the selected shape stays listed off its slice).
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(task.locator('[data-guide="shape-item"][data-selected]')).toHaveCount(0);

  // The wheel scrolls the axial view: nothing of the task there, then a point of its own.
  const [x, y] = await hook.clientPoint("axial", [0, 0, 0]);
  await page.mouse.move(x, y);
  for (let notch = 0; notch < 6; notch++) await page.mouse.wheel(0, 100);
  await expect.poll(async () => Math.abs((await hook.focalPoint("axial"))[2])).toBeGreaterThan(10);
  await expect(task.locator('[data-guide="slice-scope-empty"]')).toBeVisible();
  await page.keyboard.press("p");
  await click(page, [-30, 30, 0]);
  await expect(rows).toHaveCount(1);

  // All lists every point; a row picked selects it and moves the view back to its slice.
  await task.getByRole("radio", { name: "All" }).click();
  await expect(rows).toHaveCount(before + 2);
  await viewer.hover();
  await page.keyboard.press("Escape");
  await rows.first().locator('[data-guide="shape-select"]').click();
  await expect(rows.first()).toHaveAttribute("data-selected", "true");
  await expect.poll(async () => (await hook.focalPoint("axial"))[2]).toBeCloseTo(0, 0);
  await task.getByRole("radio", { name: "This slice" }).click();
  await expect(rows).toHaveCount(before + 1);
  await saved(page);
  await expectNoViolations(page);
});

test("an outline saved crossing itself is drawn like any other; a new one stays open", async ({
  page,
}) => {
  test.setTimeout(150_000);
  // A figure of eight, saved before outlines were checked: its two loops cancel out, no area.
  const eight = [
    [30, -60, 0],
    [60, -30, 0],
    [60, -60, 0],
    [30, -30, 0],
    [30, -60, 0],
  ];
  await project.annotate(
    "outline@1",
    "ygg.geometry.polygon@1",
    { kind: "series", id: (await project.seriesList())[0]?.id ?? "" },
    {
      body: { label: "organ" },
      selector: {
        space: "patient-LPS",
        frameOfReference: "series",
        geometry: { type: "Polygon", coordinates: [eight] },
      },
    },
  );
  await open(page);
  await expect
    .poll(async () =>
      (await shapesOf(page, "outline")).shapes.map(
        ({ selector }) => (selector.geometry.coordinates as number[][][])[0],
      ),
    )
    .toContainEqual(eight);

  await showTask(page, "Outline");
  const before = (await shapesOf(page, "outline")).shapes.length;
  await page.locator('[data-guide="workspace-viewer"]').hover();
  await page.keyboard.press("g");
  for (const vertex of [
    [-60, -60, 0],
    [-30, -30, 0],
    [-30, -60, 0],
    [-60, -30, 0],
  ] as Point3[]) {
    await click(page, vertex);
  }
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-guide="shape-close-refused"]')).toHaveAttribute(
    "data-reason",
    "outlineCrossing",
  );
  expect((await shapesOf(page, "outline")).shapes).toHaveLength(before);
  await page.keyboard.press("Escape");
});
