/**
 * The orientation phantom for labelmap specs: uploaded through the real ingest, opened in MPR,
 * and its masks read back (from the viewer's labelmap layer, and from the API as a processor
 * reads them).
 */
import { writeFileSync } from "node:fs";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { indexToWorld } from "../../../packages/cornerstone/src/geometry.ts";
import { readVolumeFile } from "../../../packages/cornerstone/src/volumeFile.ts";
import { newUid, orientationCt, orientationEnhancedCt } from "../../../scripts/seed/synthetic.ts";
import type { FreshProject } from "./fresh.ts";
import { annotate } from "./helpers.ts";
import { volumeHook } from "./viewer.ts";

export type Point3 = [number, number, number];

/** A NIfTI labelmap's voxels with their LPS positions (§4 rules, as a processor reads it). */
export async function maskVoxels(file: Uint8Array) {
  const { geometry, scalars } = await readVolumeFile(file, "nifti");
  const [I, J] = geometry.dimensions;
  const voxels: { value: number; world: Point3; index: Point3 }[] = [];
  scalars.forEach((value, n) => {
    if (value === 0) return;
    const index: Point3 = [n % I, Math.floor(n / I) % J, Math.floor(n / (I * J))];
    voxels.push({ value, index, world: indexToWorld(geometry, index) as Point3 });
  });
  return { geometry, scalars, voxels };
}

/**
 * Uploads the orientation phantom (one axial CT series) through the upload page, as a signed-in
 * admin whose keys are unlocked, with patient pseudonym `pseudonym`: one instance per slice, or
 * (`enhanced`) one Enhanced CT instance whose frames are the slices, out of order.
 */
export async function uploadPhantom(
  page: Page,
  project: FreshProject,
  testInfo: TestInfo,
  pseudonym: string,
  storage: "single-frame" | "enhanced" = "single-frame",
): Promise<void> {
  const options = {
    patientId: `MRN-${pseudonym}`,
    // Clean Descriptors scrubs the patient's name from it; the review screen shows what stays.
    description: "PHANTOM Doe",
    studyUid: newUid(),
  };
  const files =
    storage === "enhanced"
      ? orientationEnhancedCt("Doe^Jane", "axial", {
          ...options,
          // Odd slices first, then even ones: the frames' positions place them.
          instances: [Array.from({ length: 32 }, (_, f) => (f < 16 ? 2 * f + 1 : 2 * (f - 16)))],
        }).files
      : orientationCt("Doe^Jane", "axial", options).files;
  const paths = files.map((bytes, i) => {
    const path = testInfo.outputPath(`phantom-${i}.dcm`);
    writeFileSync(path, bytes);
    return path;
  });
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-upload"]').click();
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="upload-choose-files"]').click();
  await (await chooser).setFiles(paths);
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText(`${files.length} file`);
  await page
    .locator('[data-guide="upload-patient"]')
    .getByRole("textbox", { name: "Pseudonym" })
    .fill(pseudonym);
  const status = page.locator('[data-guide="upload-status"]');
  await page.locator('[data-guide="upload-review"]').click();
  await expect(status).toHaveAttribute("data-phase", "review");
  const reviewed = page.locator('[data-guide="upload-review-series"]');
  await expect(reviewed.and(page.locator('[data-state="running"]'))).toHaveCount(0, {
    timeout: 60_000,
  });
  await expect(reviewed.first().locator('[data-guide="upload-review-cleaned"]')).toContainText(
    "SeriesDescription: PHANTOM X",
  );
  await page.locator('[data-guide="upload-start"]').click();
  await expect(status).toHaveText("Upload complete.", { timeout: 90_000 });
}

/** Waits for the volume viewer to show every slice. */
export async function volumeLoaded(page: Page): Promise<void> {
  await expect(page.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
    "data-loaded",
    "true",
    { timeout: 30_000 },
  );
}

/** Opens the workspace's only series from the start page and waits for every slice. */
export async function openSeries(
  page: Page,
  project: FreshProject,
  /** Then enters annotation mode, to answer the series' tasks. */
  annotating = false,
): Promise<string> {
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-workspace"]').click();
  await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
  for (const kind of ["patient", "study", "group"]) {
    const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
  }
  await page.locator('[data-guide="worklist-series"]').first().click();
  await volumeLoaded(page);
  // Outside annotation mode the series' tasks, where the project has some, are in the work
  // column already: nothing to open.
  if (annotating) {
    await annotate(page);
    await volumeLoaded(page);
  }
  return new URL(page.url()).searchParams.get("item") ?? "";
}

/** Moves the axial plane to z = 0 with a crosshair click in the coronal view. */
export async function axialThroughCentre(page: Page, id: string) {
  const hook = volumeHook(page, id);
  const target: Point3 = [10, (await hook.focalPoint("coronal"))[1], 0];
  const [x, y] = await hook.clientPoint("coronal", target);
  await page.mouse.move(x - 5, y - 5);
  await page.mouse.click(x, y);
  await expect.poll(async () => (await hook.focalPoint("axial"))[2]).toBeCloseTo(0, 1);
}

/** The labelmap layer's colour and opacity at a point of the axial view, once drawn. */
export async function maskAt(page: Page, id: string, world: Point3) {
  const hook = volumeHook(page, id);
  await hook.render();
  // The layer draws on the next animation frame.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
  return hook.labelmapSample("axial", world);
}
