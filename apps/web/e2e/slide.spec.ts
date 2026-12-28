/**
 * Whole-slide images, on `packages/deid/tests/slide/slide.svs`: an Aperio-style tiled
 * TIFF of three levels (1024 × 768, 512 × 384, 256 × 192; JPEG tiles of 256 with shared tables),
 * a thumbnail, label and macro pictures, and a patient's and a doctor's names in its description,
 * dates and scanner fields (made by `make-fixtures.ts`, nothing downloaded):
 *
 * - uploaded through the real ingest: an NDPI beside it is refused with a message to convert it,
 *   the stored file keeps its levels and tiles but none of the
 *   text nor the label and macro pictures;
 * - the slide viewer reads the tiles it shows by range and decodes them in memory (never a Blob
 *   or URL, under a production CSP): it pans and zooms, switching levels;
 * - a polygon drawn on the slide autosaves as a `slide` selector in level-0 pixels and is drawn
 *   again after a reload;
 * - the export holds the slide without its text and the polygon as GeoJSON.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { expectNoViolations } from "./axe.ts";
import { WEB_URL } from "./env.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  checkPatientsFirst,
  chooseExportSelection,
  expectSynced,
  signInWithOtp,
  stateDataChecked,
  submitByLeaving,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import {
  drawnShapes,
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  strictCsp,
} from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "he",
      plugin: "ygg.slide@1",
      name: "H&E",
      formats: ["tiff"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "biopsy", name: "Biopsy" }] },
  tasks: [
    {
      id: "tumour",
      name: "Tumour outline",
      type: "ygg.geometry.polygon@1",
      level: "series",
      modality: "he",
      config: { labels: [{ id: "tumour", name: "Tumour", color: "#E5484D" }] },
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";
const SLIDE = readFileSync(
  new URL("../../../packages/deid/tests/slide/slide.svs", import.meta.url),
);
const IDENTIFYING = ["Rossi", "Bianchi", "Ospedale", "1956", "barcode"];
/** The polygon's vertices, in level-0 pixels (inside the large blob at (650, 450)). */
const VERTICES: [number, number][] = [
  [560, 380],
  [740, 400],
  [700, 560],
];

let project: FreshProject;
let series = "";

const canvas = (page: Page): Locator => page.locator('[data-guide="slide-canvas"]');

/** The viewer's camera, from its attributes. */
async function camera(page: Page) {
  const element = canvas(page);
  const [level, zoom, cx, cy] = await Promise.all(
    ["data-level", "data-zoom", "data-cx", "data-cy"].map(async (name) =>
      Number(await element.getAttribute(name)),
    ),
  );
  return { level: level ?? 0, zoom: zoom ?? 1, cx: cx ?? 0, cy: cy ?? 0 };
}

/** Where level-0 pixel `[x, y]` (a selector's coordinates: pixel centres) is in the page. */
async function clientPoint(page: Page, [x, y]: [number, number]): Promise<[number, number]> {
  const box = await canvas(page).boundingBox();
  if (!box) throw new Error("no slide canvas");
  const { zoom, cx, cy } = await camera(page);
  return [
    box.x + box.width / 2 + (x + 0.5 - cx) * zoom,
    box.y + box.height / 2 + (y + 0.5 - cy) * zoom,
  ];
}

/** Red, green and blue on the canvas at a page point. */
const colourAt = (page: Page, point: [number, number]) =>
  page.evaluate(([x, y]: [number, number]) => {
    const surface = document.querySelector<HTMLCanvasElement>('[data-guide="slide-canvas"] canvas');
    const box = surface?.getBoundingClientRect();
    const context = surface?.getContext("2d");
    if (!surface || !box || !context) return [-1, -1, -1];
    const ratio = surface.width / box.width;
    const data = context.getImageData(
      Math.round((x - box.left) * ratio),
      Math.round((y - box.top) * ratio),
      1,
      1,
    ).data;
    return [data[0] ?? -1, data[1] ?? -1, data[2] ?? -1];
  }, point);

const viewerReady = async (page: Page) => {
  await expect(page.locator('[data-guide="slide-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });
  await expect
    .poll(async () => Number(await canvas(page).getAttribute("data-drawn")))
    .toBeGreaterThan(0);
};

const saved = (page: Page) => expectSynced(page);

async function openSeries(page: Page): Promise<void> {
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${series}`));
  await unlockHere(page);
  await viewerReady(page);
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  ({ project } = await FreshProject.createActive("slide", MANIFEST, ["Modena"]));
});

test("upload a slide, pan and zoom across its levels, draw a polygon, reload", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);
  const root = testInfo.outputPath("slides");
  mkdirSync(`${root}/PATH-001`, { recursive: true });
  writeFileSync(`${root}/PATH-001/biopsy.svs`, SLIDE);
  // A Hamamatsu slide beside it: refused with a message to convert it first (owner).
  writeFileSync(`${root}/PATH-001/old.ndpi`, SLIDE.subarray(0, 64));

  await test.step("upload through the real ingest: an NDPI refused, the slide flagged", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-folder"]').click();
    await (await chooser).setFiles(root);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText("1 file");
    const refused = page.locator('[data-guide="upload-rejected-reason"]');
    await expect(refused).toHaveCount(1);
    await expect(refused).toHaveAttribute("data-reason", "slide");
    await expect(refused).toContainText("Convert to pyramidal TIFF/OME-TIFF");
    await expect(refused).toContainText("old.ndpi");
    await page.getByRole("textbox", { name: "Pseudonym" }).fill("PATH-001");
    const status = page.locator('[data-guide="upload-status"]');
    await expectNoViolations(page);
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete", { timeout: 120_000 });
  });

  await test.step("the stored slide keeps its pyramid and loses its text and pictures", async () => {
    await page.goto("/");
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-workspace"]').click();
    await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
    for (const kind of ["patient", "study", "group"]) {
      // A patient with one study lists no study; a modality with one series has no folder.
      const row = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`).first();
      if ((await row.count()) > 0) await row.getByRole("button").click();
    }
    await page.locator('[data-guide="worklist-series"]').first().click();
    await expect(page).toHaveURL(/item=/);
    series = new URL(page.url()).searchParams.get("item") ?? "";
    expect(series).not.toBe("");
    const [asset] = await project.assetsOf(series);
    expect(asset?.meta).toMatchObject({
      format: "tiff",
      mediaType: "image/tiff",
      slide: {
        width: 1024,
        height: 768,
        levels: [
          { width: 1024, height: 768, tileWidth: 256, tileHeight: 256 },
          { width: 512, height: 384 },
          { width: 256, height: 192 },
        ],
        mpp: 0.5,
        magnification: 20,
        container: "svs",
      },
    });
    const text = Buffer.from(asset?.bytes ?? new Uint8Array()).toString("latin1");
    expect(IDENTIFYING.filter((word) => text.includes(word))).toEqual([]);
    expect(asset?.bytes.length).toBe(SLIDE.length);
  });

  await openSeries(page);

  await test.step("pan and zoom: the level follows the zoom, the tiles the view", async () => {
    const fitted = await camera(page);
    expect(fitted.level).toBe(0);
    expect(fitted.cx).toBe(512);
    // Inside the large blob, the tissue's pink; outside it, the slide's white.
    const pink = await colourAt(page, await clientPoint(page, [650, 450]));
    expect(pink[0]).toBeGreaterThan((pink[1] ?? 255) + 30);
    const white = await colourAt(page, await clientPoint(page, [1000, 740]));
    expect(Math.min(...white)).toBeGreaterThan(220);
    await canvas(page).hover();
    await page.keyboard.press("-");
    await page.keyboard.press("-");
    await expect.poll(async () => (await camera(page)).level).toBe(1);
    await page.locator('[data-guide="slide-fit"]').click();
    for (let i = 0; i < 3; i++) await page.locator('[data-guide="slide-zoom-in"]').click();
    await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(fitted.zoom * 3);
    expect((await camera(page)).level).toBe(0);
    // Drag to pan: the slide follows the pointer.
    const before = await camera(page);
    const box = await canvas(page).boundingBox();
    if (!box) throw new Error("no canvas");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 60, { steps: 6 });
    await page.mouse.up();
    const after = await camera(page);
    expect(after.cx).toBeCloseTo(before.cx - 120 / before.zoom, 3);
    expect(after.cy).toBeCloseTo(before.cy - 60 / before.zoom, 3);
    // The wheel zooms about the pointer.
    await page.mouse.wheel(0, 300);
    await expect.poll(async () => (await camera(page)).zoom).toBeLessThan(after.zoom);
    await page.locator('[data-guide="slide-fit"]').click();
    await expect.poll(async () => (await camera(page)).cx).toBe(512);
    await expectNoViolations(page);
  });

  await test.step("a polygon in level-0 pixels, autosaved as a slide selector", async () => {
    await canvas(page).hover();
    await page.keyboard.press("g");
    for (const vertex of VERTICES) {
      const [x, y] = await clientPoint(page, vertex);
      await page.mouse.click(x, y);
    }
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await drawnShapes(page, "slide")).shapes.length).toBe(1);
    await page.keyboard.press("Escape");
    await saved(page);
    const rows = await project.annotations(series);
    expect(rows).toHaveLength(1);
    const payload = rows[0]?.payload as {
      body: { measurements?: { scale?: string } };
      selector: { space: string; geometry: { coordinates: number[][][] } };
    };
    expect(payload.selector.space).toBe("slide");
    const [ring] = payload.selector.geometry.coordinates;
    expect(ring).toHaveLength(4);
    for (const [i, [x, y]] of VERTICES.entries()) {
      expect(ring?.[i]?.[0]).toBeCloseTo(x, 0);
      expect(ring?.[i]?.[1]).toBeCloseTo(y, 0);
    }
    // Measured in millimetres from the scanner's 0.5 µm per pixel.
    expect(payload.body.measurements?.scale).toBe("spacing");
  });

  await test.step("after a reload the polygon is drawn again; submitted", async () => {
    await openSeries(page);
    await expect.poll(async () => (await drawnShapes(page, "slide")).shapes.length).toBe(1);
    await expectNoViolations(page);
    await submitByLeaving(page, { stay: true });
  });

  expect(await leaks(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("the export holds the slide without its text, and the polygon as GeoJSON", async ({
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
  const tasks: Locator = page.locator('[data-guide="export-task"]');
  await tasks.getByText("Tumour outline", { exact: true }).click();
  await expect(tasks.getByRole("checkbox", { name: "Tumour outline", exact: true })).toBeChecked();
  await page.locator('[data-guide="export-card"]').getByLabel("Title").fill("Slides");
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
  const path = testInfo.outputPath("slides.zip");
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  const script =
    "import json, sys, zipfile\n" +
    "z = zipfile.ZipFile(sys.argv[1])\n" +
    "print(json.dumps({'slides': {n: z.read(n).decode('latin1') for n in z.namelist() if n.endswith('.tif')},\n" +
    "  'geojson': {n: json.loads(z.read(n)) for n in z.namelist() if n.startswith('geojson/')}}))\n";
  const { slides, geojson } = JSON.parse(
    execFileSync("python3", ["-c", script, path], { encoding: "utf8", maxBuffer: 1 << 26 }),
  ) as {
    slides: Record<string, string>;
    geojson: Record<
      string,
      {
        type: string;
        features: {
          geometry: { type: string; coordinates: number[][][] };
          properties: { classification: { name: string } };
        }[];
      }
    >;
  };
  const [slide] = Object.values(slides);
  expect(slide?.length).toBe(SLIDE.length);
  expect(IDENTIFYING.filter((word) => slide?.includes(word))).toEqual([]);
  const files = Object.keys(geojson);
  expect(files).toHaveLength(1);
  expect(files[0]).toMatch(new RegExp(`^geojson/tumour/${series}/user-[0-9a-f-]+\\.geojson$`));
  const collection = geojson[files[0] ?? ""];
  expect(collection?.type).toBe("FeatureCollection");
  const [feature] = collection?.features ?? [];
  expect(feature?.geometry.type).toBe("Polygon");
  expect(feature?.properties.classification).toEqual({ name: "Tumour" });
  // Corner-origin pixels: the selector's coordinates plus ½.
  const [x, y] = feature?.geometry.coordinates[0]?.[0] ?? [];
  expect(x).toBeCloseTo((VERTICES[0]?.[0] ?? 0) + 0.5, 0);
  expect(y).toBeCloseTo((VERTICES[0]?.[1] ?? 0) + 0.5, 0);
});
