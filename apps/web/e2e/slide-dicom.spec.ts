/**
 * DICOM whole-slide images and slides of several planes.
 *
 * - A DICOM slide (`packages/deid/tests/slide/dicom/`, made by `make-dicom-fixtures.ts` from the
 *   tissue of `slide.svs`): three levels, one per instance (JPEG tiles TILED_FULL with a Basic
 *   Offset Table; lossless JPEG 2000 tiles TILED_SPARSE without one, in another order than the
 *   tiles', decoded by the DICOM image loader's codec; one native frame), and a label and an
 *   overview, with names, IDs and a barcode planted. Uploaded
 *   through the real ingest, the label and overview are left out with a message, the levels are
 *   one series de-identified with the Annex E profile, and the viewer reads each level's frames
 *   by range from its instance as the zoom asks; a polygon autosaves as a `slide` selector.
 * - A confocal stack: a TIFF of three full-size planes, shown plane by plane (Page Up and Page
 *   Down); a polygon drawn on plane 2 names it (`plane: 1`) and shows on that plane only.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { buildTiff, type Picture } from "../../../packages/deid/tests/slide/build.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotate,
  checkPatientsFirst,
  expectSynced,
  signInWithOtp,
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
      name: "Slides",
      formats: ["tiff", "dicom"],
      deid: { profile: "ps3.15-basic" },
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

const STORAGE_ORIGIN = "http://127.0.0.1:3900";
const DICOM = ["level-0.dcm", "level-1.dcm", "level-2.dcm", "label.dcm", "overview.dcm"];
const fixture = (name: string) =>
  readFileSync(new URL(`../../../packages/deid/tests/slide/dicom/${name}`, import.meta.url));
const IDENTIFYING = ["Rossi", "Bianchi", "Ospedale", "PATH-77", "barcode", "19560101"];
/** The polygon's vertices, in level-0 pixels (inside the large blob at (650, 450)). */
const VERTICES: [number, number][] = [
  [560, 380],
  [740, 400],
  [700, 560],
];
/** The stack's planes: 320 × 240 grey, each of one value. */
const PLANE_GREYS = [40, 130, 220];

let slides: FreshProject;
let stacks: FreshProject;

const canvas = (page: Page): Locator => page.locator('[data-guide="slide-canvas"]');

async function camera(page: Page) {
  const element = canvas(page);
  const [plane, level, zoom, cx, cy] = await Promise.all(
    ["data-plane", "data-level", "data-zoom", "data-cx", "data-cy"].map(async (name) =>
      Number(await element.getAttribute(name)),
    ),
  );
  return { plane: plane ?? 0, level: level ?? 0, zoom: zoom ?? 1, cx: cx ?? 0, cy: cy ?? 0 };
}

async function clientPoint(page: Page, [x, y]: [number, number]): Promise<[number, number]> {
  const box = await canvas(page).boundingBox();
  if (!box) throw new Error("no slide canvas");
  const { zoom, cx, cy } = await camera(page);
  return [
    box.x + box.width / 2 + (x + 0.5 - cx) * zoom,
    box.y + box.height / 2 + (y + 0.5 - cy) * zoom,
  ];
}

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

/** Pink at level-0 pixel (650, 450), once the level shown has drawn its tiles there. */
const pinkAt = async (page: Page) => {
  await expect
    .poll(async () => {
      const [r = 0, g = 0] = await colourAt(page, await clientPoint(page, [650, 450]));
      return r - g;
    })
    .toBeGreaterThan(30);
};

const saved = (page: Page) => expectSynced(page);

/** Chooses the folder `root` to upload through the real ingest, as the project's admin. */
async function choose(
  page: Page,
  project: FreshProject,
  root: string,
  scanned: string,
): Promise<void> {
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-data"]').click();
  await page.locator('[data-guide="project-upload"]').click();
  await checkPatientsFirst(page);
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="upload-choose-folder"]').click();
  await (await chooser).setFiles(root);
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText(scanned);
}

/** Uploads the chosen files under `pseudonym`. */
async function upload(page: Page, pseudonym: string): Promise<void> {
  await page.getByRole("textbox", { name: "Pseudonym" }).fill(pseudonym);
  await page.locator('[data-guide="upload-start"]').click();
  await expect(page.locator('[data-guide="upload-status"]')).toHaveText("Upload complete", {
    timeout: 120_000,
  });
}

/** Opens the project's one series in the workspace; returns its ID. */
async function openOnlySeries(page: Page, project: FreshProject): Promise<string> {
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
  const series = new URL(page.url()).searchParams.get("item") ?? "";
  expect(series).not.toBe("");
  await annotate(page);
  await viewerReady(page);
  return series;
}

/** Draws the test's polygon with G, three clicks and Enter. */
async function drawPolygon(page: Page): Promise<void> {
  await canvas(page).hover();
  await page.keyboard.press("g");
  for (const vertex of VERTICES) {
    const [x, y] = await clientPoint(page, vertex);
    await page.mouse.click(x, y);
  }
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  ({ project: slides } = await FreshProject.createActive("dicom-slide", MANIFEST, ["Modena"]));
  ({ project: stacks } = await FreshProject.createActive("slide-stack", MANIFEST, ["Modena"]));
});

test("a DICOM slide: levels from its instances, label and overview left out", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);
  const root = testInfo.outputPath("dicom");
  mkdirSync(`${root}/PATH-77`, { recursive: true });
  for (const name of DICOM) writeFileSync(`${root}/PATH-77/${name}`, fixture(name));

  let series = "";
  await test.step("upload: the label and overview left out, the levels one series", async () => {
    await choose(page, slides, root, "3 files: 1 series");
    const refused = page.locator('[data-guide="upload-rejected-reason"]');
    await expect(refused).toHaveCount(1);
    await expect(refused).toHaveAttribute("data-reason", "slideLabel");
    await expect(refused).toContainText("label.dcm");
    await expect(refused).toContainText("overview.dcm");
    await expectNoViolations(page);
    await upload(page, "PATH-002");
  });

  await test.step("the stored instances describe their levels and lose their text", async () => {
    series = await openOnlySeries(page, slides);
    const assets = await slides.assetsOf(series);
    expect(assets).toHaveLength(3);
    const levels = assets
      .map(({ meta }) => meta.slide as { width: number; container: string; mpp: number })
      .sort((a, b) => b.width - a.width);
    expect(levels.map(({ width }) => width)).toEqual([1024, 512, 256]);
    expect(levels.map(({ mpp }) => mpp)).toEqual([0.5, 1, 2]);
    expect(levels.every(({ container }) => container === "dicom")).toBe(true);
    for (const { meta, bytes } of assets) {
      expect(meta.format).toBe("dicom");
      const text = Buffer.from(bytes).toString("latin1");
      expect(IDENTIFYING.filter((word) => text.includes(word))).toEqual([]);
    }
  });

  await test.step("zooming out reads the sparse JPEG 2000 and the native levels' frames", async () => {
    const fitted = await camera(page);
    expect(fitted.level).toBe(0);
    await pinkAt(page);
    await canvas(page).hover();
    await page.keyboard.press("-");
    await page.keyboard.press("-");
    await expect.poll(async () => (await camera(page)).level).toBe(1);
    // The level's own tiles drawn (not only the coarsest level's backdrop), none failed.
    await expect.poll(async () => Number(await canvas(page).getAttribute("data-drawn"))).toBe(4);
    await pinkAt(page);
    for (let i = 0; i < 4; i++) await page.keyboard.press("-");
    await expect.poll(async () => (await camera(page)).level).toBe(2);
    await pinkAt(page);
    await page.locator('[data-guide="slide-fit"]').click();
    await expect.poll(async () => (await camera(page)).level).toBe(0);
    await expect(page.locator('[data-guide="slide-load-failed"]')).toHaveCount(0);
    await expectNoViolations(page);
  });

  await test.step("a polygon autosaves as a slide selector, and shows after a reload", async () => {
    await drawPolygon(page);
    await expect.poll(async () => (await drawnShapes(page, "slide")).shapes.length).toBe(1);
    await saved(page);
    const rows = await slides.annotations(series);
    expect(rows).toHaveLength(1);
    const selector =
      (rows[0]?.payload as { selector: Record<string, unknown> } | undefined)?.selector ?? {};
    expect(selector.space).toBe("slide");
    expect(selector.plane).toBeUndefined();
    const ring = (selector.geometry as { coordinates: number[][][] }).coordinates[0];
    expect(ring?.[1]?.[0]).toBeCloseTo(740, 0);
    expect(ring?.[1]?.[1]).toBeCloseTo(400, 0);
    await page.reload();
    await unlockHere(page);
    await viewerReady(page);
    await expect.poll(async () => (await drawnShapes(page, "slide")).shapes.length).toBe(1);
  });

  expect(await leaks(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("a confocal stack, plane by plane", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);
  const root = testInfo.outputPath("stack");
  mkdirSync(`${root}/CLE-001`, { recursive: true });
  const planes: Picture[] = PLANE_GREYS.map((grey) => ({
    width: 320,
    height: 240,
    rowsPerStrip: 60,
    data: Array.from({ length: 4 }, () => new Uint8Array(320 * 60).fill(grey)),
    compression: 1,
    photometric: 1,
    samples: 1,
    description: "Cellvizio Rossi Mario",
  }));
  writeFileSync(`${root}/CLE-001/stack.tif`, buildTiff(planes));

  await test.step("upload", async () => {
    await choose(page, stacks, root, "1 file: 1 series");
    await upload(page, "CLE-001");
  });

  let series = "";
  await test.step("the stored slide has three planes", async () => {
    series = await openOnlySeries(page, stacks);
    const [asset] = await stacks.assetsOf(series);
    expect(asset?.meta.slide).toMatchObject({ width: 320, height: 240, planes: 3 });
    expect(Buffer.from(asset?.bytes ?? new Uint8Array()).toString("latin1")).not.toContain("Rossi");
  });

  const centre = async () => {
    const box = await canvas(page).boundingBox();
    if (!box) throw new Error("no canvas");
    return colourAt(page, [box.x + box.width / 2, box.y + box.height / 2]);
  };
  await test.step("Page Down and Page Up step between the planes", async () => {
    const plane = page.locator('[data-guide="slide-plane"]');
    await expect(plane).toHaveText("Plane 1 of 3");
    await expect.poll(async () => (await centre())[0]).toBe(PLANE_GREYS[0]);
    await canvas(page).hover();
    await page.keyboard.press("PageDown");
    await expect(plane).toHaveText("Plane 2 of 3");
    await expect.poll(async () => (await centre())[0]).toBe(PLANE_GREYS[1]);
    await page.locator('[data-guide="slide-next-plane"]').click();
    await expect.poll(async () => (await centre())[0]).toBe(PLANE_GREYS[2]);
    await page.keyboard.press("PageUp");
    await expect(plane).toHaveText("Plane 2 of 3");
    await expectNoViolations(page);
  });

  await test.step("a polygon drawn on plane 2 names it and shows there only", async () => {
    const [a, b, c] = [
      [100, 60],
      [220, 80],
      [160, 180],
    ] as [number, number][];
    await canvas(page).hover();
    await page.keyboard.press("g");
    for (const vertex of [a, b, c]) {
      const [x, y] = await clientPoint(page, vertex as [number, number]);
      await page.mouse.click(x, y);
    }
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await drawnShapes(page, "slide")).shapes.length).toBe(1);
    await saved(page);
    const rows = await stacks.annotations(series);
    const selector =
      (rows[0]?.payload as { selector: Record<string, unknown> } | undefined)?.selector ?? {};
    expect(selector).toMatchObject({ space: "slide", plane: 1 });
    // Beside the polygon, which takes the pointer where it lies.
    await canvas(page).hover({ position: { x: 8, y: 8 } });
    await page.keyboard.press("PageUp");
    await expect.poll(async () => (await drawnShapes(page, "slide")).shapes.length).toBe(0);
    await page.keyboard.press("PageDown");
    await expect.poll(async () => (await drawnShapes(page, "slide")).shapes.length).toBe(1);
  });

  expect(await leaks(page)).toEqual([]);
  expect(errors).toEqual([]);
});
