/**
 * Thumbnails and example images, on synthetic pictures:
 *
 * - an upload makes each series a thumbnail (a PNG of at most 128 pixels a side, an encrypted
 *   asset of role `thumbnail` filed under the series), which the worklist draws beside it;
 * - an admin adds an example image to an option's guideline in the setup wizard (de-identified,
 *   encrypted, stored as the project's asset of role `example`), publishes the manifest, and the
 *   side bar's Guidelines show it; no plaintext became a Blob or URL.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { expect, type Page, test } from "@playwright/test";
import { photoPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  openPanel,
  showWorklist,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { instrumentPlaintext, LOCAL_SERVICES_ARGS, leaks, strictCsp } from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      name: "Photo",
      formats: ["png", "jpeg"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "visit", name: "Visit" }] },
  tasks: [
    {
      id: "finding",
      name: "Finding",
      type: "ygg.classification.single@1",
      level: "series",
      modality: "photo",
      config: {
        options: [
          { id: "benign", name: "Benign", guideline: "Regular border." },
          { id: "malignant", name: "Malignant" },
        ],
      },
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";

let project: FreshProject;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  ({ project } = await FreshProject.createActive("thumbnails", MANIFEST, ["Modena"]));
});

/** The RGBA pixel `(x, y)` of an 8-bit RGBA, unfiltered PNG (what thumbnails are). */
function pngPixel(png: Uint8Array, x: number, y: number): number[] {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = view.getUint32(16);
  const idat: Uint8Array[] = [];
  for (let at = 8; at < png.length; ) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    if (type === "IDAT") idat.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const row = y * (1 + width * 4);
  expect(raw[row]).toBe(0);
  return [...raw.subarray(row + 1 + x * 4, row + 5 + x * 4)];
}

async function goToStep(page: Page, step: string, heading: string): Promise<void> {
  await page.locator(`[data-guide="wizard-step-${step}"]`).click();
  await expect(page.getByRole("heading", { level: 2, name: heading })).toBeVisible();
}

test("uploads make thumbnails, and guideline cards show example images", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(instrumentPlaintext);
  await strictCsp(page, STORAGE_ORIGIN);
  const root = testInfo.outputPath("thumbnails");
  mkdirSync(`${root}/SK-001`, { recursive: true });
  writeFileSync(`${root}/SK-001/lesion.png`, photoPng(256, 192));
  const example = testInfo.outputPath("example.png");
  writeFileSync(example, photoPng(120, 90));

  let series = "";
  await test.step("an upload makes the series' thumbnail", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-upload"]').click();
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-folder"]').click();
    await (await chooser).setFiles(root);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText("1 file");
    await page.getByRole("textbox", { name: "Pseudonym" }).fill("SK-001");
    await page.locator('[data-guide="upload-review"]').click();
    const status = page.locator('[data-guide="upload-status"]');
    await expect(status).toHaveAttribute("data-phase", "review");
    const card = page.locator('[data-guide="upload-review-series"]');
    await expect(card).toHaveAttribute("data-state", "done", { timeout: 60_000 });
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete.", { timeout: 120_000 });

    [{ id: series = "" } = { id: "" }] = await project.seriesList();
    // The source asset is the picture alone; the thumbnail is filed beside it.
    expect(await project.assetsOf(series)).toHaveLength(1);
    const [thumbnail, ...more] = await project.assetsOf(series, "thumbnail");
    expect(more).toEqual([]);
    expect(thumbnail?.meta).toEqual({
      kind: "asset",
      format: "thumbnail",
      mediaType: "image/png",
      image: { width: 128, height: 96 },
    });
    const png = thumbnail?.bytes ?? new Uint8Array();
    expect([...png.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
    // The middle is the lesion's dark brown, the corner the skin.
    const [r = 0, g = 0, b = 0, a = 0] = pngPixel(png, 64, 48);
    expect([Math.abs(r - 92) < 8, Math.abs(g - 58) < 8, Math.abs(b - 44) < 8, a]).toEqual([
      true,
      true,
      true,
      255,
    ]);
    expect(pngPixel(png, 2, 2)[0]).toBeGreaterThan(200);
  });

  await test.step("the worklist draws it", async () => {
    await page.goto(`/projects/${project.id}/workspace?item=${series}`);
    await unlockHere(page);
    await showWorklist(page);
    const drawn = page.locator('[data-guide="worklist-thumbnail"]');
    await expect(drawn).toHaveAttribute("data-state", "drawn", { timeout: 30_000 });
    await expect(drawn).toHaveJSProperty("width", 128);
    await expectNoViolations(page);
  });

  await test.step("an admin adds an example image to a guideline", async () => {
    await page.goto(`/projects/${project.id}`);
    await page.locator('[data-guide="project-manifest"]').click();
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    await page.locator('[data-guide="manifest-start-edit"]').click();
    await expect(page.locator('[data-guide="manifest-discard"]')).toBeVisible();
    await goToStep(page, "guides", "Guides");
    const benign = page
      .locator('[data-guide="guides-item"]')
      .filter({ has: page.getByRole("textbox", { name: "Guideline for Benign" }) });
    const chooser = page.waitForEvent("filechooser");
    await benign.locator('[data-guide="guides-example-add"]').click();
    await (await chooser).setFiles(example);
    const added = benign.locator('[data-guide="guideline-example"]');
    await expect(added).toHaveAttribute("data-state", "drawn", { timeout: 30_000 });
    await expect(benign.getByRole("img", { name: "Example 1 of Benign" })).toBeVisible();
    await expectNoViolations(page);
    // The draft autosaves; publishing makes it version 2.
    await goToStep(page, "review", "Review and publish");
    await page.locator('[data-guide="manifest-publish"]').click();
    // A later version asks first (a38923e9, #64).
    await page.locator('[data-guide="manifest-publish-confirm"]').click();
    await expect(page.locator('[data-guide="manifest-published"]')).toContainText(
      "Version 2 is live and published.",
    );
  });

  await test.step("the side bar's guidelines show the example", async () => {
    const published = await project.admin.session.api.GET(
      "/v1/projects/{project_id}/manifests/{version}",
      { params: { path: { project_id: project.id, version: 2 } } },
    );
    const manifest = JSON.parse(published.data?.manifest ?? "{}") as {
      tasks: { config: { options: { id: string; examples?: { asset: string }[] }[] } }[];
    };
    const [stored] = manifest.tasks[0]?.config.options[0]?.examples ?? [];
    expect(stored?.asset).toMatch(/^[0-9a-f-]{36}$/);
    const bytes = await project.readAsset(stored?.asset ?? "");
    // A de-identified copy of the picture, as it was.
    expect([...bytes.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);

    await page.goto(`/projects/${project.id}/workspace?item=${series}`);
    await unlockHere(page);
    // The side bar's Guidelines.
    await openPanel(page, "guidelines");
    const shown = page.locator('[data-guide="guideline-benign"] [data-guide="guideline-example"]');
    await expect(shown).toHaveAttribute("data-state", "drawn", { timeout: 30_000 });
    await expect(page.getByRole("img", { name: "Example 1 of Benign" })).toBeVisible();
    await expect(shown).toHaveJSProperty("width", 120);
    await expectNoViolations(page);
    expect(await leaks(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
});
