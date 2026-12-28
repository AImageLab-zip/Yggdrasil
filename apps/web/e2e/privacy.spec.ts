/**
 * A HEIC photo (`packages/deid/tests/heic/photo.heic`, EXIF and XMP naming "Rossi Maria") through
 * the upload page: dropped files upload at once, the photo is stored as HEIC without its
 * metadata, and the viewer decodes it; no plaintext became a Blob or URL, and the CSP held.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
import {
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  strictCsp,
  viewerHook,
} from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      name: "Photo",
      formats: ["png", "jpeg", "heic"],
      deid: { profile: "strip-metadata" },
    },
  ],
  tasks: [],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";
const PHOTO = fileURLToPath(
  new URL("../../../packages/deid/tests/heic/photo.heic", import.meta.url),
);
const HEIC = readFileSync(PHOTO);

test("a HEIC photo uploads without its metadata and opens", async ({ page }) => {
  test.setTimeout(240_000);
  const { project } = await FreshProject.createActive("privacy", MANIFEST, ["Modena"]);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);

  await test.step("one photo chosen, nothing asked", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-files"]').click();
    await (await chooser).setFiles([PHOTO]);
    await expect(page.locator('[data-guide="upload-status"]')).toHaveText("Upload complete", {
      timeout: 120_000,
    });
  });

  const [series] = await project.seriesList();
  const photoSeries = series?.id ?? "";
  await test.step("the photo is stored as HEIC without metadata", async () => {
    const [stored] = await project.assetsOf(photoSeries);
    expect(stored?.meta).toEqual({
      kind: "asset",
      format: "heic",
      mediaType: "image/heic",
      image: { width: 64, height: 48 },
    });
    const text = Buffer.from(stored?.bytes ?? new Uint8Array()).toString("latin1");
    expect(text).not.toContain("Rossi");
    expect(text).not.toContain("SyntheticCam");
    expect(stored?.bytes.length).toBe(HEIC.length);
  });

  await test.step("the viewer decodes the HEIC photo", async () => {
    await page.goto(`/projects/${project.id}/workspace?item=${photoSeries}`);
    await unlockHere(page);
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
    // The source's pixel (20, 10) was (80, 50, 128); HEVC keeps it near.
    const [r = 0, g = 0, b = 0] = await viewerHook(page, photoSeries).imageValues([20, 10]);
    expect(Math.abs(r - 80)).toBeLessThan(12);
    expect(Math.abs(g - 50)).toBeLessThan(12);
    expect(Math.abs(b - 128)).toBeLessThan(12);
    expect(await leaks(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
});
