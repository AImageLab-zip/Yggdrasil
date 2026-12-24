/**
 * Picture editing (Yggdrasil 3 parity P7) on a 64×32 picture with a red marker at its
 * top-left corner and a blue one at its top-right:
 *
 * - an uploader turns it a quarter clockwise and mirrors it, and the camera follows; each change
 *   is stored at once in the series' metadata, and the stored image is untouched;
 * - a crop dragged on screen keeps part of it: the view fits the crop and a mask hides the rest;
 * - a polygon drawn on the transformed picture is stored in the original image's pixels, and after
 *   a reload it sits on the same pixels, under the same transform;
 * - the export holds the transform in the series' metadata and the polygon in original pixels.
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
  expectSynced,
  signInWithOtp,
  stateDataChecked,
  submitByLeaving,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { drawnShapes, enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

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
      id: "lesion",
      name: "Outline",
      type: "ygg.geometry.polygon@1",
      level: "asset",
      modality: "photo",
      config: { labels: [{ id: "lesion", name: "Lesion", color: "#E5484D" }] },
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

const { red, blue } = ORIENTATION_PNG;
let project: FreshProject;
let series = "";
let asset = "";

/** The polygon's vertices, in the stored image's pixels. */
const VERTICES: [number, number][] = [
  [8, 10],
  [24, 10],
  [24, 24],
  [8, 24],
];

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("photo-transforms", MANIFEST, ["Modena"]);
  project = created.project;
  const site = created.sites.get("Modena") ?? "";
  ({ series } = await project.createSeries(site, "PHOTO-001", "photo", "ygg.image2d@1"));
  asset = await project.uploadAsset(series, orientationPng(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width: ORIENTATION_PNG.width, height: ORIENTATION_PNG.height },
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

const close = (a: readonly number[], b: readonly number[], tolerance = 1.5) =>
  a.length === b.length && a.every((v, i) => Math.abs(v - (b[i] ?? Number.NaN)) <= tolerance);

function expectRgb(actual: readonly number[], expected: readonly number[], what: string) {
  for (const [i, value] of expected.entries()) {
    expect(Math.abs((actual[i] ?? -999) - value), what).toBeLessThan(40);
  }
}

/** Where a stored pixel of the picture is drawn on the page, and what colour it is there. */
const sample = (page: Page, pixel: [number, number]) => viewerHook(page, series).sampleImage(pixel);

const transforms = async () =>
  (await project.seriesMeta(series)).transforms as Record<string, unknown>[] | undefined;

test("rotate, mirror and crop a picture, draw a polygon, reload: it stays on the same pixels", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await openWorkspace(page);
  const hook = viewerHook(page, series);

  await test.step("untransformed: red at the top-left, blue at the top-right", async () => {
    const r = await sample(page, [4, 3]);
    const b = await sample(page, [59, 3]);
    expectRgb(r.rgb, red, "red marker");
    expect(r.canvas[0]).toBeLessThan(b.canvas[0]);
    expect(Math.abs(r.canvas[1] - b.canvas[1])).toBeLessThan(2);
  });

  await test.step("a quarter turn clockwise, stored at once", async () => {
    await page.locator('[data-guide="picture-edit"]').click();
    await expect(page.locator('[data-guide="picture-panel"]')).toBeVisible();
    await expectNoViolations(page);
    await page.locator('[data-guide="picture-rotate-right"]').click();
    await expect.poll(transforms, { timeout: 30_000 }).toEqual([{ asset, rotation: 90 }]);
    // Turned clockwise, the top row runs down the right-hand side: red above blue.
    await expect
      .poll(async () => {
        const [r, b] = [await sample(page, [4, 3]), await sample(page, [59, 3])];
        return Math.abs(r.canvas[0] - b.canvas[0]) < 2 && r.canvas[1] < b.canvas[1];
      })
      .toBe(true);
    expectRgb((await sample(page, [4, 3])).rgb, red, "red marker, turned");
  });

  await test.step("mirrored left to right", async () => {
    await page.locator('[data-guide="picture-mirror-horizontal"]').click();
    await expect
      .poll(transforms, { timeout: 30_000 })
      .toEqual([{ asset, mirror: true, rotation: 270 }]);
    // The stored rows are now the screen's columns: red at the top-left, blue below it.
    await expect
      .poll(async () => {
        const [r, b, middle] = [
          await sample(page, [4, 3]),
          await sample(page, [59, 3]),
          await sample(page, [32, 16]),
        ];
        return (
          Math.abs(r.canvas[0] - b.canvas[0]) < 2 &&
          r.canvas[1] < b.canvas[1] &&
          r.canvas[0] < middle.canvas[0]
        );
      })
      .toBe(true);
    await expect(page.locator('[data-guide="picture-angle"] input')).toHaveValue(/^[-−]90$/);
  });

  await test.step("a crop dragged on screen: the view fits it and a mask hides the rest", async () => {
    await page.locator('[data-guide="picture-crop"]').click();
    // On screen (the transformed canvas, 32 × 64) a pixel's place is its stored row and column,
    // swapped: the upper half of the canvas is the stored columns 0–32.
    const [x0, y0] = await hook.clientPointOfImage([1, 1]);
    const [x1, y1] = await hook.clientPointOfImage([30, 30]);
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    await page.mouse.move(x1, y1, { steps: 8 });
    await page.mouse.up();
    await expect
      .poll(
        async () => {
          const crop = (await transforms())?.[0]?.crop as Record<string, number> | undefined;
          return crop && [crop.x, crop.y, crop.width, crop.height];
        },
        { timeout: 30_000 },
      )
      .toEqual([1.5, 1.5, 29, 29]);
    await expect(page.locator('[data-guide="picture-crop-mask"]')).toBeVisible();
    // The crop fills the view's height; the blue marker (stored column 59) is off screen below.
    const box = await page.locator('[data-guide="stack-canvas"]').boundingBox();
    await expect
      .poll(async () => (await hook.clientPointOfImage([59, 3]))[1])
      .toBeGreaterThan((box?.y ?? 0) + (box?.height ?? 0));
    expect(await page.locator('[data-guide="picture-crop-mask"] path').getAttribute("d")).toMatch(
      /^M0 0H/,
    );
    await page.locator('[data-guide="picture-close"]').click();
  });

  await test.step("a polygon drawn on the transformed picture, in original pixels", async () => {
    await page.locator('[data-guide="workspace-viewer"]').hover();
    await page.keyboard.press("g");
    for (const vertex of VERTICES) {
      const [x, y] = await hook.clientPointOfImage(vertex);
      await page.mouse.click(x, y);
    }
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await drawnShapes(page, "stack")).shapes.length, { timeout: 30_000 })
      .toBe(1);
    await expectSynced(page);
    await expect
      .poll(
        async () => {
          const [row] = await project.annotationsOf({ seriesId: series });
          const ring = (
            row?.payload as { selector?: { geometry?: { coordinates?: number[][][] } } } | undefined
          )?.selector?.geometry?.coordinates?.[0];
          return ring?.slice(0, 4).every((p, i) => close(p, VERTICES[i] ?? [], 0.6)) ?? false;
        },
        { timeout: 30_000 },
      )
      .toBe(true);
  });

  await test.step("a reload keeps the transform, and the polygon on the same pixels", async () => {
    await page.reload();
    await unlockHere(page);
    await viewerReady(page);
    await expect(page.locator('[data-guide="picture-crop-mask"]')).toBeVisible();
    const [r, b] = [await sample(page, [4, 3]), await sample(page, [12, 3])];
    expectRgb(r.rgb, red, "red marker after the reload");
    // Still turned and mirrored: the stored row runs down the screen.
    expect(Math.abs(r.canvas[0] - b.canvas[0])).toBeLessThan(2);
    expect(r.canvas[1]).toBeLessThan(b.canvas[1]);
    await expect
      .poll(async () => {
        const { origin, shapes } = await drawnShapes(page, "stack");
        const points = shapes[0]?.points ?? [];
        const expected = await Promise.all(VERTICES.map((v) => hook.clientPointOfImage(v)));
        return (
          points.length >= 4 &&
          expected.every((p, i) => {
            const drawn = points[i] ?? [Number.NaN, Number.NaN];
            return close([origin[0] + drawn[0], origin[1] + drawn[1]], p);
          })
        );
      })
      .toBe(true);
    await expectNoViolations(page);
    // Submitted on leaving annotation mode, so the export (which leaves drafts out) takes it.
    await submitByLeaving(page);
    await expect
      .poll(async () => (await project.annotationsOf({ seriesId: series }))[0]?.row.status, {
        timeout: 30_000,
      })
      .toBe("submitted");
  });

  await test.step("the stored image is unchanged", async () => {
    expectRgb(await hook.imageValues([59, 3]), blue, "stored blue marker");
    expectRgb(await hook.imageValues([4, 3]), red, "stored red marker");
  });
});

test("the export holds the transform and the polygon in original pixels", async ({
  page,
}, testInfo) => {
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
  await tasks.getByText("Outline", { exact: true }).click();
  await expect(tasks.getByRole("checkbox", { name: "Outline", exact: true })).toBeChecked();
  await page.locator('[data-guide="export-card"]').getByLabel("Title").fill("Photos");
  await page.locator('[data-guide="export-licence"]').getByRole("textbox").fill("CC BY 4.0");
  await stateDataChecked(page);
  await page.getByRole("button", { name: /^Export 1 patient, .* and 1 annotation$/ }).click();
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
  const path = testInfo.outputPath("photos.zip");
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  const script =
    "import csv, io, json, sys, zipfile\n" +
    "z = zipfile.ZipFile(sys.argv[1])\n" +
    "names = z.namelist()\n" +
    "series = [json.loads(z.read(n)) for n in names if n.endswith('/series.json')]\n" +
    "table = [n for n in names if n == 'tables/tasks/lesion.csv']\n" +
    "rows = list(csv.DictReader(io.StringIO(z.read(table[0]).decode()))) if table else []\n" +
    "print(json.dumps({'series': series, 'rows': rows}))\n";
  const found = JSON.parse(execFileSync("python3", ["-c", script, path], { encoding: "utf8" })) as {
    series: { meta: { transforms?: unknown } }[];
    rows: Record<string, string>[];
  };
  expect(found.series[0]?.meta.transforms).toEqual([
    { asset, mirror: true, rotation: 270, crop: { x: 1.5, y: 1.5, width: 29, height: 29 } },
  ]);
  expect(found.rows[0]).toMatchObject({ shape: "Polygon", space: "pixel" });
  const ring = (JSON.parse(found.rows[0]?.coordinates ?? "[]") as number[][][])[0] ?? [];
  for (const [i, vertex] of VERTICES.entries()) {
    expect(close(ring[i] ?? [], vertex, 0.6), `vertex ${i} in original pixels`).toBe(true);
  }
});
