/**
 * Measurements and the remaining shapes on a picture without pixel spacing:
 *
 * - each new type is drawn with its key and gesture (line, polyline, angle, Cobb angle,
 *   bidirectional, ellipse, freehand, probe, oriented box), shows what it measures beside it and
 *   in its row, autosaves with the measurements in its body, and is edited (a handle moved by two
 *   clicks, or the shape nudged with an arrow key) and measured again;
 * - a reload keeps every shape and value;
 * - a known-length calibration (a line over the picture and its length) sets the image's scale in
 *   the series' metadata, and the reader's shapes are measured again in millimetres;
 * - an export's task tables hold each type's measured values with their units.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { ORIENTATION_PNG, orientationPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { WEB_URL } from "./env.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  chooseExportSelection,
  expandShapeLists,
  expectSynced,
  showTask,
  signInWithOtp,
  stateDataChecked,
  submitByLeaving,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

const KINDS = [
  ["line", "Line", "ygg.geometry.line@1", "#E5484D"],
  ["polyline", "Polyline", "ygg.geometry.polyline@1", "#30A46C"],
  ["angle", "Angle", "ygg.geometry.angle@1", "#FFB224"],
  ["cobb", "Cobb", "ygg.geometry.cobb@1", "#0091FF"],
  ["bidirectional", "Bidirectional", "ygg.geometry.bidirectional@1", "#8E4EC6"],
  ["ellipse", "Ellipse", "ygg.geometry.ellipse@1", "#12A594"],
  ["freehand", "Freehand", "ygg.geometry.freehand@1", "#E54666"],
  ["probe", "Probe", "ygg.geometry.probe@1", "#F76B15"],
  ["obox", "Oriented box", "ygg.geometry.oriented-box@1", "#3E63DD"],
] as const;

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
  tasks: KINDS.map(([id, name, type, color]) => ({
    id,
    name,
    type,
    level: "asset",
    modality: "photo",
    config: { labels: [{ id: "mark", name: `${name} mark`, color }] },
  })),
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
// These tests read the task panel's shape rows: the list expanded.
test.beforeEach(({ context }) => expandShapeLists(context));
test.describe.configure({ mode: "serial" });

const { width, height } = ORIENTATION_PNG;
let project: FreshProject;
let patient = "";
let series = "";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("measurements", MANIFEST, ["Modena"]);
  project = created.project;
  const site = created.sites.get("Modena") ?? "";
  ({ patient, series } = await project.createSeries(site, "MEAS-001", "photo", "ygg.image2d@1"));
  await project.uploadAsset(series, orientationPng(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width, height },
  });
});

const viewerReady = (page: Page) =>
  expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });

async function openWorkspace(page: Page): Promise<void> {
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${series}`));
  await unlockHere(page);
  await viewerReady(page);
}

/** Where pixel `[column, row]` of the picture is on the page. */
const at = (page: Page, pixel: [number, number]) =>
  viewerHook(page, series).clientPointOfImage(pixel);

async function click(page: Page, pixel: [number, number]): Promise<void> {
  const [x, y] = await at(page, pixel);
  await page.mouse.click(x, y);
}

async function drag(page: Page, path: readonly [number, number][]): Promise<void> {
  const [first, ...rest] = path;
  if (!first) return;
  const [x0, y0] = await at(page, first);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (const pixel of rest) {
    const [x, y] = await at(page, pixel);
    await page.mouse.move(x, y, { steps: 8 });
  }
  await page.mouse.up();
}

/** The measurements the overlay shows for the shape of `task` (from its body). */
async function measurementsOf(page: Page, task: string) {
  const shape = page.locator(
    `[data-guide="shape-overlay"][data-view="stack"] [data-guide="shape"][data-task="${task}"]`,
  );
  await expect(shape).toHaveCount(1);
  const value = await shape.getAttribute("data-measurements");
  return value
    ? (JSON.parse(value) as Record<string, { value: number; unit: string } | string>)
    : {};
}

const quantity = (m: Record<string, unknown>, name: string) =>
  m[name] as { value: number; unit: string } | undefined;

/** The live annotations' bodies of the patient, by task. */
async function bodies(): Promise<Map<string, Record<string, unknown>[]>> {
  const rows = await project.annotationsOf({ patientId: patient });
  const byTask = new Map<string, Record<string, unknown>[]>();
  for (const { row, payload } of rows) {
    const task = row.task.split("@")[0] ?? "";
    byTask.set(task, [...(byTask.get(task) ?? []), payload.body as Record<string, unknown>]);
  }
  return byTask;
}

const saved = (page: Page) => expectSynced(page);

/** Shows task `name` (each task's tools come with it), then presses its tool's `key`. */
async function tool(page: Page, name: string, key: string): Promise<void> {
  await showTask(page, name);
  await page.locator('[data-guide="workspace-viewer"]').hover();
  await page.keyboard.press(key);
}

test("draw, measure, edit and reload each new shape on a picture", async ({ page }) => {
  test.setTimeout(240_000);
  await openWorkspace(page);
  const viewer = page.locator('[data-guide="workspace-viewer"]');
  await viewer.hover();

  await test.step("a line by two clicks: its length in pixels", async () => {
    await tool(page, "Line", "d");
    await click(page, [10, 8]);
    await click(page, [40, 8]);
    const m = await measurementsOf(page, "line");
    expect(m.scale).toBe("pixels");
    expect(quantity(m, "length")).toEqual({ value: 30, unit: "px" });
    // The selected shape (picked in the viewer, no tool armed) shows it in the panel.
    await page.keyboard.press("Escape");
    await click(page, [25, 8]);
    await expect(
      page.locator('[data-guide="task-line"] [data-guide="shape-measurement"]'),
    ).toHaveText("30 px");
  });

  await test.step("a polyline ended with Enter", async () => {
    await tool(page, "Polyline", "Shift+D");
    await click(page, [5, 20]);
    await click(page, [15, 20]);
    await click(page, [15, 28]);
    await page.keyboard.press("Enter");
    expect(quantity(await measurementsOf(page, "polyline"), "length")).toEqual({
      value: 18,
      unit: "px",
    });
  });

  await test.step("an angle of three clicks", async () => {
    await tool(page, "Angle", "k");
    await click(page, [30, 20]);
    await click(page, [20, 20]);
    await click(page, [20, 10]);
    const value = quantity(await measurementsOf(page, "angle"), "angle");
    expect(value?.unit).toBe("deg");
    expect(value?.value).toBeCloseTo(90, 3);
  });

  await test.step("a Cobb angle of two lines", async () => {
    await tool(page, "Cobb", "Shift+K");
    await click(page, [40, 15]);
    await click(page, [50, 15]);
    await click(page, [40, 25]);
    await click(page, [50, 15]);
    expect(quantity(await measurementsOf(page, "cobb"), "angle")?.value).toBeCloseTo(45, 3);
  });

  await test.step("a bidirectional measurement by dragging its long axis", async () => {
    await tool(page, "Bidirectional", "j");
    await drag(page, [
      [10, 26],
      [30, 26],
    ]);
    const m = await measurementsOf(page, "bidirectional");
    expect(quantity(m, "longAxis")?.value).toBeCloseTo(20, 3);
    expect(quantity(m, "shortAxis")?.value).toBeCloseTo(10, 3);
  });

  await test.step("an ellipse with its area and the values inside", async () => {
    await tool(page, "Ellipse", "y");
    await drag(page, [
      [44, 4],
      [60, 12],
    ]);
    const m = await measurementsOf(page, "ellipse");
    expect(quantity(m, "area")?.unit).toBe("px2");
    expect(quantity(m, "area")?.value).toBeCloseTo(Math.PI * 8 * 4, 1);
    expect(quantity(m, "mean")?.unit).toBe("1");
    expect(m.samples).toBeGreaterThan(80);
  });

  await test.step("a freehand task's outline traced with the outline tool, closed on its start", async () => {
    // Freehand tasks draw with the outline tool, on its key.
    await tool(page, "Freehand", "g");
    await drag(page, [
      [2, 10],
      [8, 10],
      [8, 16],
      [2, 16],
      [2, 10],
    ]);
    const area = quantity(await measurementsOf(page, "freehand"), "area");
    expect(area?.unit).toBe("px2");
    expect(area?.value).toBeGreaterThan(25);
    expect(area?.value).toBeLessThan(45);
  });

  await test.step("a probe reads the value under it", async () => {
    await tool(page, "Probe", "u");
    await click(page, [32, 16]);
    const value = quantity(await measurementsOf(page, "probe"), "value");
    expect(value?.unit).toBe("1");
    expect(value?.value).toBe(ORIENTATION_PNG.background[0]);
  });

  await test.step("an oriented box, turned by a side handle", async () => {
    await tool(page, "Oriented box", "Shift+O");
    await drag(page, [
      [20, 2],
      [28, 6],
    ]);
    expect(quantity(await measurementsOf(page, "obox"), "area")?.value).toBeCloseTo(32, 2);
  });
  await saved(page);

  await test.step("edit: the line's end moved by two clicks, then nudged with an arrow key", async () => {
    await page.keyboard.press("Escape");
    // One task at a time: the line's.
    await showTask(page, "Line");
    await click(page, [25, 8]);
    const line = page.locator(
      '[data-guide="shape-overlay"][data-view="stack"] [data-guide="shape"][data-task="line"]',
    );
    await expect(line).toHaveAttribute("data-selected", "true");
    await line.locator('[data-guide="shape-handle"]').nth(1).click();
    await click(page, [50, 8]);
    await expect
      .poll(async () => quantity(await measurementsOf(page, "line"), "length")?.value)
      .toBeCloseTo(40, 3);
    const before = await line.getAttribute("data-selector");
    await viewer.hover();
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => line.getAttribute("data-selector")).not.toBe(before);
    expect(quantity(await measurementsOf(page, "line"), "length")?.value).toBeCloseTo(40, 3);
  });
  await saved(page);

  await test.step("the server holds every shape with its measurements", async () => {
    await expect
      .poll(
        async () => {
          const found = await bodies();
          return KINDS.map(([task]) => {
            const body = found.get(task)?.[0];
            return [task, body?.measurements !== undefined];
          });
        },
        { timeout: 30_000 },
      )
      .toEqual(KINDS.map(([task]) => [task, true]));
  });

  await test.step("a reload keeps the shapes and their values", async () => {
    await page.reload();
    await unlockHere(page);
    await viewerReady(page);
    for (const [task] of KINDS) {
      expect(Object.keys(await measurementsOf(page, task)).length).toBeGreaterThan(0);
    }
    expect(quantity(await measurementsOf(page, "line"), "length")?.value).toBeCloseTo(40, 3);
    await expectNoViolations(page);
  });
});

test("a known-length calibration turns the measurements into millimetres", async ({ page }) => {
  test.setTimeout(120_000);
  await openWorkspace(page);
  await page.locator('[data-guide="calibrate"]').click();
  await expect(page.locator('[data-guide="calibration-panel"]')).toBeVisible();
  await click(page, [0, 30]);
  await click(page, [50, 30]);
  const length = page.locator('[data-guide="calibration-length"] input');
  await length.fill("25");
  await length.press("Tab");
  await expectNoViolations(page);
  await page.locator('[data-guide="calibration-apply"]').click();
  await expect(page.locator('[data-guide="calibration-scale"]')).toHaveText(
    "Calibrated: 0.5 mm per pixel",
    { timeout: 30_000 },
  );
  // The reader's shapes on the image are measured again with the scale.
  await expect
    .poll(async () => {
      const m = await measurementsOf(page, "line");
      return [m.scale, quantity(m, "length")?.unit, quantity(m, "length")?.value];
    })
    .toEqual(["calibration", "mm", 20]);
  expect(quantity(await measurementsOf(page, "obox"), "area")).toEqual({ value: 8, unit: "mm2" });
  await saved(page);
  const meta = await project.seriesMeta(series);
  expect(meta.calibrations).toEqual([
    expect.objectContaining({
      mmPerPixel: 0.5,
      length: 25,
      line: [
        [0, 30],
        [50, 30],
      ],
    }),
  ]);
  await expect
    .poll(async () => {
      const body = (await bodies()).get("line")?.[0] as
        | { measurements?: { scale?: string } }
        | undefined;
      return body?.measurements?.scale;
    })
    .toBe("calibration");
  // Submitted, so the export (which leaves drafts out) takes them.
  await submitByLeaving(page, { stay: true });
});

test("the export's tables hold the measured values", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-releases"]').click();
  await expect(page.locator('[data-guide="export-page"]')).toBeVisible();
  await page.locator('[data-guide="export-register-bundled-open"]').click();
  const dialog = page.locator('[data-guide="export-register-bundled"]');
  await dialog.locator('[data-guide="export-register-submit"]').click();
  await expect(dialog.getByRole("status")).toContainText("Registered.");
  await dialog.locator('[data-guide="export-register-done"]').click();
  await chooseExportSelection(page);
  await expect(page.locator('[data-guide="export-tree-patient"]')).toHaveCount(1, {
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "Select all shown" }).click();
  const tasks = page.locator('[data-guide="export-task"]');
  for (const [, name] of KINDS) {
    await tasks.getByText(name, { exact: true }).click();
    await expect(tasks.getByRole("checkbox", { name, exact: true })).toBeChecked();
  }
  await page.locator('[data-guide="export-card"]').getByLabel("Title").fill("Measurements");
  await page.locator('[data-guide="export-licence"]').getByRole("textbox").fill("CC BY 4.0");
  await stateDataChecked(page);
  await page.getByRole("button", { name: /^Export 1 patient, .* and 9 annotations$/ }).click();
  await expect(page.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });

  const exports = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/exports", {
      params: { path: { project_id: project.id } },
    }),
    "listing exports",
  );
  const exportId = exports.items[0]?.id ?? "";
  const row = page.locator(`[data-guide="export-row"][data-export="${exportId}"]`);
  await expect(row).toHaveAttribute("data-status", "ready", { timeout: 150_000 });
  await row.locator('[data-guide="export-copy-link"]').click();
  const link = await page
    .getByRole("dialog")
    .locator('[data-guide="export-link-value"] input')
    .inputValue();
  const token = link.split("/x/")[1] ?? "";
  const response = await fetch(`${WEB_URL}/x/${token}/1`, { redirect: "follow" });
  expect(response.status).toBe(200);
  const path = testInfo.outputPath("measurements.zip");
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  const script =
    "import csv, io, json, sys, zipfile\n" +
    "z = zipfile.ZipFile(sys.argv[1])\n" +
    "print(json.dumps({n: list(csv.DictReader(io.StringIO(z.read(n).decode())))\n" +
    "  for n in z.namelist() if n.startswith('tables/tasks/') and n.endswith('.csv')}))\n";
  const tables = JSON.parse(
    execFileSync("python3", ["-c", script, path], { encoding: "utf8" }),
  ) as Record<string, Record<string, string>[]>;
  const first = (task: string) => tables[`tables/tasks/${task}.csv`]?.[0] ?? {};
  expect(first("line")).toMatchObject({
    shape: "LineString",
    scale: "calibration",
    length: "20",
    "length.unit": "mm",
  });
  expect(first("angle")).toMatchObject({ shape: "LineString", "angle.unit": "deg" });
  expect(Number(first("angle").angle)).toBeCloseTo(90, 3);
  expect(Number(first("cobb").angle)).toBeCloseTo(45, 3);
  expect(first("bidirectional")["longAxis.unit"]).toMatch(/^(px|mm)$/);
  expect(first("ellipse")).toMatchObject({ shape: "Ellipse", "area.unit": expect.any(String) });
  expect(Number(first("ellipse").samples)).toBeGreaterThan(0);
  expect(first("probe")).toMatchObject({ shape: "Point", value: "128", "value.unit": "1" });
  expect(first("obox")).toMatchObject({ shape: "OrientedBox", area: "8", "area.unit": "mm2" });
  expect(first("freehand")).toMatchObject({ shape: "Polygon" });
  expect(first("polyline")["length.unit"]).toMatch(/^(px|mm)$/);
});
