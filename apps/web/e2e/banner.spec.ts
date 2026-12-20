/**
 * Project banners (spec §4, §11 step 2), on synthetic pictures: a project without one shows a
 * generated pattern; an admin picks a picture in the setup wizard's Basics step, moves the 3:1
 * crop and uses it, which stores a PNG of the crop (de-identified, re-encoded, encrypted, an
 * asset of role `banner`); the project's page and card draw it; a second picture replaces it, and
 * removing it brings the pattern back. No plaintext became a Blob or URL.
 */
import { writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { photoPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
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
  tasks: [
    {
      id: "finding",
      name: "Finding",
      type: "ygg.classification.single@1",
      level: "series",
      modality: "photo",
      config: {
        options: [
          { id: "benign", name: "Benign" },
          { id: "malignant", name: "Malignant" },
        ],
      },
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";

/** The width and height a PNG's header declares. */
function pngSize(png: Uint8Array): [number, number] {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return [view.getUint32(16), view.getUint32(20)];
}

async function openBasics(page: Page, project: FreshProject): Promise<void> {
  await page.goto(`/projects/${project.id}/setup?step=basics`);
  await unlockHere(page);
  await expect(page.locator('[data-guide="wizard-banner"]')).toBeVisible();
}

async function useBanner(page: Page, file: string): Promise<void> {
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="wizard-banner-choose"]').click();
  await (await chooser).setFiles(file);
  await expect(page.getByRole("img", { name: "The banner as it will be stored" })).toBeVisible();
  // The crop moves to the bottom of the picture.
  await page.getByRole("slider", { name: "Crop position" }).press("End");
  await expect(page.locator('[data-guide="wizard-banner-position"]')).toContainText("100");
  await expectNoViolations(page);
  await page.locator('[data-guide="wizard-banner-use"]').click();
  await expect(page.locator('[data-guide="wizard-banner-current-image"]')).toHaveAttribute(
    "data-state",
    "drawn",
    { timeout: 30_000 },
  );
}

test("an admin sets, replaces and removes the project's banner", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const { project } = await FreshProject.createActive("banner", MANIFEST, ["Modena"]);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(instrumentPlaintext);
  await strictCsp(page, STORAGE_ORIGIN);
  const tall = testInfo.outputPath("tall.png");
  writeFileSync(tall, photoPng(900, 600));
  const wide = testInfo.outputPath("wide.png");
  writeFileSync(wide, photoPng(2400, 400));

  await test.step("without a banner, a pattern is drawn", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    const card = page.locator('[data-guide="project-card"]').filter({ hasText: project.title });
    await expect(card.locator('[data-guide="project-card-banner"] svg')).toHaveAttribute(
      "data-state",
      "generated",
    );
    await card.getByRole("link", { name: project.title }).click();
    await expect(page.locator('[data-guide="project-banner"] svg')).toHaveAttribute(
      "data-state",
      "generated",
    );
  });

  let first = "";
  await test.step("an admin picks a picture and uses its crop", async () => {
    await openBasics(page, project);
    await useBanner(page, tall);
    // 900 × 600 cropped to 3:1 at the bottom: 900 × 300, at its own size.
    await expect(page.locator('[data-guide="wizard-banner-current-image"]')).toHaveJSProperty(
      "width",
      900,
    );
    first = (await project.read()).bannerAssetId ?? "";
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    const png = await project.readAsset(first);
    expect([...png.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
    expect(pngSize(png)).toEqual([900, 300]);
  });

  await test.step("the project's page and card draw it", async () => {
    await page.goto(`/projects/${project.id}`);
    await unlockHere(page);
    await expect(page.locator('[data-guide="project-banner-image"]')).toHaveAttribute(
      "data-state",
      "drawn",
      { timeout: 30_000 },
    );
    await expectNoViolations(page);
    await page.goto("/");
    const card = page.locator('[data-guide="project-card"]').filter({ hasText: project.title });
    await expect(card.locator('[data-guide="project-card-banner-image"]')).toHaveAttribute(
      "data-state",
      "drawn",
      { timeout: 30_000 },
    );
    await expectNoViolations(page);
  });

  await test.step("a second picture replaces it; removing it brings the pattern back", async () => {
    await openBasics(page, project);
    await useBanner(page, wide);
    const second = (await project.read()).bannerAssetId ?? "";
    expect(second).not.toEqual(first);
    // 2400 × 400 cropped to 1200 × 400 at the right end: stored at that size.
    expect(pngSize(await project.readAsset(second))).toEqual([1200, 400]);
    await page.locator('[data-guide="wizard-banner-remove"]').click();
    await expect(page.locator('[data-guide="wizard-banner-current"] svg')).toHaveAttribute(
      "data-state",
      "generated",
    );
    expect((await project.read()).bannerAssetId).toBeNull();
    expect(await leaks(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
});
