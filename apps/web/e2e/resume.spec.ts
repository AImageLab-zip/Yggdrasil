import { writeFileSync } from "node:fs";
import { type BrowserContext, expect, type Page, type Route, test } from "@playwright/test";
import { ctSeries, newUid } from "../../../scripts/seed/synthetic.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithDevice, unlockHere } from "./helpers.ts";

// Ingest resume: an upload stopped by a reload or a crashed tab is kept in the encrypted
// draft store; picking the same files again continues it, with no new series and only the
// assets missing on the server uploaded.

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "mri",
      plugin: "ygg.volume@1",
      name: "Brain MRI",
      formats: ["dicom"],
      sequences: [
        { id: "t1", name: "T1" },
        { id: "t1c", name: "T1c" },
        { id: "t2", name: "T2" },
      ],
      deid: { profile: "ps3.15-basic", options: [] },
      layout: "mpr",
    },
  ],
  tasks: [],
});

const SLICES = 40;
const DESCRIPTIONS = ["AX T1", "AX T1C POST", "AX T2"];
const TOTAL = SLICES * DESCRIPTIONS.length;
/** Storage PUTs let through before the rest are held, mid-way through two series' batches. */
const BEFORE = 50;

const isStoragePut = (route: Route) => {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  return request.method() === "PUT" && path.includes("/a/") && !path.startsWith("/v1/");
};

async function choose(page: Page, paths: string[]): Promise<void> {
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="upload-choose-files"]').click();
  await (await chooser).setFiles(paths);
}

/** Ends the page without running its code, as a crashed tab. */
async function crash(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  const crashed = page.waitForEvent("crash");
  void cdp.send("Page.crash").catch(() => {});
  await crashed;
  await page.close().catch(() => {});
}

for (const how of ["reload", "crash"] as const) {
  test(`an upload stopped by a ${how} continues from the same files: no new series, only the missing assets`, async ({
    context,
    page,
  }, testInfo) => {
    test.setTimeout(240_000);
    const { project } = await FreshProject.createActive(`resume-${how}`, MANIFEST, ["Modena"]);
    const studyUid = newUid();
    const files = DESCRIPTIONS.flatMap(
      (description) =>
        ctSeries("Doe^Jane", {
          slices: SLICES,
          size: 16,
          modality: "MR",
          description,
          patientId: "MRN-R",
          studyUid,
          studyDate: "20240301",
        }).files,
    );
    const paths = files.map((bytes, i) => {
      const path = testInfo.outputPath(`resume-${String(i).padStart(3, "0")}.dcm`);
      writeFileSync(path, bytes);
      return path;
    });

    // The first PUTs go through; the later ones are held, so the upload is mid-way.
    let stage: "before" | "after" = "before";
    let before = 0;
    let after = 0;
    const held: Route[] = [];
    await context.route(
      (url) => url.pathname.includes("/a/"),
      async (route) => {
        if (!isStoragePut(route)) return route.continue();
        if (stage === "after") {
          after++;
          return route.continue();
        }
        if (++before > BEFORE) {
          held.push(route);
          return;
        }
        return route.continue();
      },
    );

    const { email, device } = project.admin;
    await signInWithDevice(page, email, device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    await choose(page, paths);
    await expect.poll(() => held.length, { timeout: 60_000 }).toBeGreaterThan(0);
    const { api } = project.admin.session;
    const params = { params: { path: { project_id: project.id } } };
    const assetParams = { params: { path: { project_id: project.id }, query: { limit: 1000 } } };
    const seriesIds = async () =>
      ((await api.GET("/v1/projects/{project_id}/series", params)).data?.items ?? []).map(
        ({ id }) => id,
      );
    const seriesBefore = await seriesIds();
    expect(seriesBefore.length).toBeGreaterThan(0);

    // The tab goes: reloaded, or crashed and opened again.
    let next = page;
    if (how === "reload") {
      await page.reload();
    } else {
      await crash(context, page);
      next = await context.newPage();
      await next.goto(`/projects/${project.id}/upload`);
    }
    for (const route of held) await route.abort().catch(() => {});
    stage = "after";
    await unlockHere(next);
    // The page says what to choose again, and has nothing else to press but giving it up.
    await expect(next.locator('[data-guide="upload-kept"]')).toContainText(`(${TOTAL} files)`);
    const status = next.locator('[data-guide="upload-status"]');
    await expect(status).toHaveAttribute("data-phase", "stopped");
    // What the server holds complete now; nothing more completes until the upload resumes.
    const completeBefore = (
      (await api.GET("/v1/projects/{project_id}/assets", assetParams)).data?.items ?? []
    ).filter((asset) => asset.state === "complete" && !asset.deletedAt).length;
    expect(completeBefore).toBeGreaterThan(0);
    expect(completeBefore).toBeLessThan(TOTAL);
    // Each series also gets a thumbnail, one PUT of its own once the series is done.
    const thumbnails = async () =>
      (
        (
          await api.GET("/v1/projects/{project_id}/assets", {
            params: { path: { project_id: project.id }, query: { role: "thumbnail", limit: 1000 } },
          })
        ).data?.items ?? []
      ).filter((asset) => asset.state === "complete" && !asset.deletedAt);
    const thumbnailsBefore = (await thumbnails()).length;

    await choose(next, paths);
    await expect(status).toHaveText("Upload complete", { timeout: 120_000 });

    // Complete means every file: the summary, no bar left, and the patient's row say the same.
    await expect(next.locator('[data-guide="upload-done-summary"]')).toHaveText(
      `1 patient · ${TOTAL} files · Modena`,
    );
    await expect(next.locator('[data-guide="upload-progress-overall"]')).toHaveCount(0);
    await expect(next.locator('[data-guide="upload-progress-patient"]')).toHaveText([/Done$/]);

    // Only the missing assets were uploaded (and the thumbnails), into the same series rows.
    const thumbnailsAfter = await thumbnails();
    expect(new Set(thumbnailsAfter.map((asset) => asset.seriesId)).size).toBe(3);
    expect(after).toBe(TOTAL - completeBefore + thumbnailsAfter.length - thumbnailsBefore);
    const seriesAfter = await seriesIds();
    expect(seriesAfter).toHaveLength(3);
    for (const id of seriesBefore) expect(seriesAfter).toContain(id);
    const rows = (await api.GET("/v1/projects/{project_id}/series", params)).data?.items ?? [];
    expect(rows.map((row) => row.assetCount)).toEqual([SLICES, SLICES, SLICES]);
    const patients = (await api.GET("/v1/projects/{project_id}/patients", params)).data?.items;
    expect(patients).toHaveLength(1);
    const live = (
      (await api.GET("/v1/projects/{project_id}/assets", assetParams)).data?.items ?? []
    )
      .filter((asset) => !asset.deletedAt)
      .map((asset) => asset.state);
    expect(live).toEqual(Array.from({ length: TOTAL }, () => "complete"));

    // The kept upload is gone once complete.
    await next.reload();
    await unlockHere(next);
    await expect(next.locator('[data-guide="upload-choose-files"]')).toBeVisible();
    await expect(next.locator('[data-guide="upload-kept"]')).toHaveCount(0);
  });
}

test("a re-upload without the kept upload goes into the series the server holds", async ({
  context,
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const { project } = await FreshProject.createActive("readopt", MANIFEST, ["Modena"]);
  const studyUid = newUid();
  const [t1, t2] = ["AX T1", "AX T2"].map(
    (description) =>
      ctSeries("Doe^Jane", {
        slices: 12,
        size: 16,
        modality: "MR",
        description,
        patientId: "MRN-A",
        studyUid,
        studyDate: "20240301",
      }).files,
  ) as [Uint8Array[], Uint8Array[]];
  const write = (files: Uint8Array[], name: string) =>
    files.map((bytes, i) => {
      const path = testInfo.outputPath(`${name}-${String(i).padStart(2, "0")}.dcm`);
      writeFileSync(path, bytes);
      return path;
    });
  const t1Paths = write(t1, "t1");
  const t2Paths = write(t2, "t2");
  let puts = 0;
  await context.route(
    (url) => url.pathname.includes("/a/"),
    async (route) => {
      if (isStoragePut(route)) puts++;
      return route.continue();
    },
  );

  const mapping = testInfo.outputPath("mapping.csv");
  writeFileSync(mapping, "real_id,pseudonym\r\nMRN-A,ADO-001\r\n");
  const upload = async (paths: string[]) => {
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    // The mapping file files both uploads under one patient.
    await page.locator('[data-guide="upload-options"] > summary').click();
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-import-mapping"]').click();
    await (await chooser).setFiles([mapping]);
    await choose(page, paths);
    await expect(page.locator('[data-guide="upload-status"]')).toHaveText("Upload complete", {
      timeout: 120_000,
    });
  };

  const { email, device } = project.admin;
  await signInWithDevice(page, email, device);
  await page.getByRole("link", { name: project.title }).click();
  // First: half of T1. Its kept upload goes once complete, as on another device.
  await upload(t1Paths.slice(0, 6));
  const { api } = project.admin.session;
  const params = { params: { path: { project_id: project.id } } };
  const rows = async () =>
    ((await api.GET("/v1/projects/{project_id}/series", params)).data?.items ?? []).filter(
      (row) => !row.deletedAt,
    );
  const [first] = await rows();
  expect(first?.assetCount).toBe(6);

  // Then all of T1 and T2: T1's six stored instances are not sent again, its other six go into
  // the same series, and T2 is a new series.
  await page.reload();
  await unlockHere(page);
  await page.goto(`/projects/${project.id}`);
  puts = 0;
  await upload([...t1Paths, ...t2Paths]);
  const after = await rows();
  expect(after).toHaveLength(2);
  const again = after.find((row) => row.id === first?.id);
  expect(again?.assetCount).toBe(12);
  expect(after.find((row) => row.id !== first?.id)?.assetCount).toBe(12);
  // Six T1 instances, twelve T2 instances and T2's thumbnail.
  expect(puts).toBe(6 + 12 + 1);
  const patients = (await api.GET("/v1/projects/{project_id}/patients", params)).data?.items;
  expect(patients).toHaveLength(1);
});
