/**
 * Performance pass: upload and view a large CT series through the real ingest.
 * Skipped unless `YGG_PERF=1`; the size is `YGG_PERF_SLICES` slices of `YGG_PERF_SIZE`² pixels
 * (300 of 512² by default, about 150 MiB of DICOM). It reports, as attachments and on stdout,
 * how long scanning, the review, the upload and the first full view of the volume take.
 *
 *     YGG_PERF=1 pnpm --filter @yggdrasil/web exec playwright test e2e/perf.spec.ts --retries 0
 */
import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { ctSeries, newUid } from "../../../scripts/seed/synthetic.ts";
import { FreshProject } from "./fresh.ts";
import { checkPatientsFirst, signInWithOtp, unlockWithDeviceKey } from "./helpers.ts";
import { LOCAL_SERVICES_ARGS } from "./viewer.ts";

const SLICES = Number(process.env.YGG_PERF_SLICES ?? 300);
const SIZE = Number(process.env.YGG_PERF_SIZE ?? 512);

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
  tasks: [],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.skip(process.env.YGG_PERF !== "1", "set YGG_PERF=1");

test("a large CT series: scan, review, upload, first view", async ({ page }, testInfo) => {
  test.setTimeout(30 * 60_000);
  const timings: Record<string, number> = {};
  const time = async (name: string, step: () => Promise<void>) => {
    const started = Date.now();
    await step();
    timings[name] = (Date.now() - started) / 1000;
  };

  const { project } = await FreshProject.createActive("perf", MANIFEST, ["Modena"]);
  let bytes = 0;
  const paths: string[] = [];
  await time("generate", async () => {
    const { files } = ctSeries("Perf^Patient", {
      size: SIZE,
      slices: SLICES,
      description: "PERF",
      studyUid: newUid(),
    });
    files.forEach((file, i) => {
      const path = testInfo.outputPath(`slice-${i}.dcm`);
      writeFileSync(path, file);
      paths.push(path);
      bytes += file.length;
    });
  });

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(`/projects/${project.id}/upload`);
  await time("scan", async () => {
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-files"]').click();
    await (await chooser).setFiles(paths);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText(`${SLICES} files`, {
      timeout: 10 * 60_000,
    });
  });
  await page
    .locator('[data-guide="upload-patient"]')
    .getByRole("textbox", { name: "Pseudonym" })
    .fill("PERF-001");
  const status = page.locator('[data-guide="upload-status"]');
  await time("upload", async () => {
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete", { timeout: 20 * 60_000 });
  });

  await time("first view", async () => {
    await page.goto(`/projects/${project.id}/workspace`);
    await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible({ timeout: 60_000 });
    for (const kind of ["patient", "study", "group"]) {
      const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
      while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
    }
    await page.locator('[data-guide="worklist-series"]').first().click();
    await expect(page.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
      "data-loaded",
      "true",
      { timeout: 10 * 60_000 },
    );
  });

  // The page's memory with the series open, after two garbage collections: the JS heap
  // and the ArrayBuffer backing stores (decrypted chunks, Part 10 instances, the volume).
  const cdp = await page.context().newCDPSession(page);
  for (let i = 0; i < 2; i++) await cdp.send("HeapProfiler.collectGarbage");
  const usage = (await cdp.send("Runtime.getHeapUsage")) as {
    usedSize: number;
    backingStorageSize?: number;
  };
  const mib = (value: number) => Math.round(value / 2 ** 20);
  const memory = {
    jsHeapMiB: mib(usage.usedSize),
    arrayBuffersMiB: mib(usage.backingStorageSize ?? 0),
    totalMiB: mib(usage.usedSize + (usage.backingStorageSize ?? 0)),
  };

  const report = {
    slices: SLICES,
    size: SIZE,
    dicomMiB: Math.round(bytes / 2 ** 20),
    memory,
    seconds: timings,
    uploadMiBPerSecond: Math.round((bytes / 2 ** 20 / (timings.upload ?? 1)) * 10) / 10,
  };
  console.log(`perf: ${JSON.stringify(report)}`);
  await testInfo.attach("perf.json", { body: JSON.stringify(report, null, 2) });
});
