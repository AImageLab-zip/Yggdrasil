/**
 * The project's Data page: the patients in the worklist inside the project's pages (the rail
 * stays), a patient's series as tiles with their thumbnails, a series opening in the workspace
 * and the workspace's way back to the same patient; "Continue" opening the reader's next item in
 * annotation mode; and, on a narrow window, the list alone, a series opening at once.
 */
import { readFileSync } from "node:fs";
import { gzipSync, inflateSync } from "node:zlib";
import { expect, type Page, test } from "@playwright/test";
import {
  COLOUR_JPEG,
  colourJpegDicom,
  ORIENTATION_PNG,
  orientationPhantom,
  orientationPng,
} from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
import { LOCAL_SERVICES_ARGS } from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      name: "Dermoscopy",
      formats: ["png"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "benign",
      name: "Benign",
      type: "ygg.classification.single@1",
      level: "series",
      modality: "photo",
      config: {
        options: [
          { id: "yes", name: "Yes" },
          { id: "no", name: "No" },
        ],
      },
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

const { width, height } = ORIENTATION_PNG;
const VIDEO = readFileSync(
  new URL("../../../packages/deid/tests/video/frames.mp4", import.meta.url),
);

/** A project with three patients, each a series of one PNG and its thumbnail. */
async function dataProject() {
  const { project, sites } = await FreshProject.createActive("data", MANIFEST, ["Modena"]);
  const series: string[] = [];
  for (const pseudonym of ["DERM-001", "DERM-002", "DERM-003"]) {
    const created = await project.createSeries(
      sites.get("Modena") ?? "",
      pseudonym,
      "photo",
      "ygg.image2d@1",
    );
    await project.uploadAsset(created.series, orientationPng(), {
      kind: "asset",
      format: "png",
      mediaType: "image/png",
      image: { width, height },
    });
    await project.uploadAsset(
      created.series,
      orientationPng(),
      { kind: "asset", format: "thumbnail", mediaType: "image/png" },
      "thumbnail",
    );
    series.push(created.series);
  }
  return { project, series };
}

/** The RGBA pixels of a thumbnail as `encodePng` writes it (one IDAT, filter 0 on every row). */
function thumbnailPixels(png: Buffer) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const idat = png.indexOf("IDAT");
  const raw = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
  const at = (x: number, y: number) => {
    const i = y * (1 + width * 4) + 1 + x * 4;
    return [raw[i], raw[i + 1], raw[i + 2]];
  };
  return { width, height, at };
}

async function signIn(page: Page, project: FreshProject) {
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
}

test("the Data page lists the patients, shows a patient's series and opens one in the workspace", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const { project, series } = await dataProject();
  await signIn(page, project);
  await page.goto(`/projects/${project.id}`);
  await unlockHere(page);

  await test.step("the rail's Workspace opens the workspace, its Data this page, whose Upload uploads", async () => {
    // The Workspace entry, outlined in ink, leaves the project's pages for the workspace.
    const workspace = page.locator('[data-guide="nav-workspace"]');
    await expect(workspace).toHaveText("Workspace");
    await expect(workspace).toHaveClass(/border-fg/);
    await workspace.click();
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/workspace`));
    await page.goto(`/projects/${project.id}`);
    await unlockHere(page);
    const data = page.locator('[data-guide="project-data"]');
    await data.click();
    await page.locator('[data-guide="project-upload"]').click();
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/upload$`));
    await expect(data).toHaveAttribute("aria-current", "page");
    await page.locator('[data-guide="upload-data-link"]').click();
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/data$`));
    await expect(page.locator('[data-guide="data-page"]')).toContainText("3 patients · 3 series");
    const list = page.locator('[data-guide="data-worklist"]');
    for (const pseudonym of ["DERM-001", "DERM-002", "DERM-003"]) {
      await expect(list.getByText(pseudonym)).toBeVisible();
    }
    await expect(page.locator('[data-guide="data-patient"]')).toContainText("Pick a patient");
    await expectNoViolations(page);
  });

  await test.step("a patient picked shows its series as tiles, with their thumbnails", async () => {
    await page.locator('[data-guide="data-worklist"]').getByText("DERM-002").click();
    await expect(page).toHaveURL(/[?&]item=/);
    const pane = page.locator('[data-guide="data-patient"]');
    await expect(pane.getByRole("heading", { name: "DERM-002" })).toBeVisible();
    await expect(pane).toContainText("1 study");
    const tile = pane.locator('[data-guide="patient-overview-series"]');
    await expect(tile).toHaveCount(1);
    await expect(tile.locator('[data-guide="patient-overview-thumbnail"]')).toBeVisible();
    await expectNoViolations(page);
  });

  await test.step("a tile opens the series in the workspace; its project icon comes back here", async () => {
    await page.locator('[data-guide="patient-overview-series"]').click();
    await expect(page).toHaveURL(new RegExp(`/workspace\\?item=${series[1]}`));
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
    await page.locator('[data-guide="workspace-project"]').click();
    await expect(page).toHaveURL(new RegExp(`/data\\?item=${series[1]}`));
    await expect(
      page.locator('[data-guide="data-patient"]').getByRole("heading", { name: "DERM-002" }),
    ).toBeVisible();
  });

  await test.step("Continue opens the next item of the queue, in annotation mode", async () => {
    await page.locator('[data-guide="data-continue"]').click();
    await expect(page).toHaveURL(/\/workspace\?.*mode=annotate/);
    const url = new URL(page.url());
    expect(series).toContain(url.searchParams.get("item"));
  });
});

test("on a narrow window the Data page is the list, and a series opens at once", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 700, height: 900 });
  const { project, series } = await dataProject();
  await signIn(page, project);
  await page.goto(`/projects/${project.id}/data`);
  await unlockHere(page);
  const list = page.locator('[data-guide="data-worklist"]');
  await expect(list.getByText("DERM-003")).toBeVisible();
  await expect(page.locator('[data-guide="data-patient"]')).toHaveCount(0);
  await list.getByText("DERM-003").click();
  await list.getByText("Dermoscopy").click();
  await expect(page).toHaveURL(new RegExp(`/workspace\\?item=${series[2]}`));
});

test("series uploaded without a thumbnail get one when a member who uploads shows them", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const manifest = JSON.stringify({
    manifestVersion: 1,
    modalities: [
      {
        id: "photo",
        plugin: "ygg.image2d@1",
        name: "Dermoscopy",
        formats: ["png"],
        deid: { profile: "strip-metadata" },
      },
      {
        id: "ct",
        plugin: "ygg.volume@1",
        name: "CT",
        formats: ["nifti"],
        deid: { profile: "ps3.15-basic" },
      },
      {
        id: "dicom",
        plugin: "ygg.volume@1",
        name: "Endoscopy still",
        formats: ["dicom"],
        deid: { profile: "ps3.15-basic" },
      },
      {
        id: "lap",
        plugin: "ygg.video@1",
        name: "Laparoscopy",
        formats: ["mp4"],
        deid: { profile: "strip-metadata" },
      },
    ],
    structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
    tasks: [],
  });
  const { project, sites } = await FreshProject.createActive("thumbs", manifest, ["Modena"]);
  const site = sites.get("Modena") ?? "";
  // As the command line sends them: the files alone, no thumbnail.
  const photo = await project.createSeries(site, "PHOTO-001", "photo", "ygg.image2d@1");
  await project.uploadAsset(photo.series, orientationPng(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width, height },
  });
  const ct = await project.createSeries(site, "CT-001", "ct", "ygg.volume@1");
  await project.uploadAsset(ct.series, gzipSync(orientationPhantom("sform-las")), {
    kind: "asset",
    format: "nifti",
    mediaType: "application/gzip",
  });
  // A JPEG-compressed DICOM instance: the upload makes no thumbnail of compressed DICOM.
  const dicom = await project.createSeries(site, "DCM-001", "dicom", "ygg.volume@1");
  await project.uploadAsset(dicom.series, colourJpegDicom("DCM-001"), {
    kind: "asset",
    format: "dicom",
    mediaType: "application/dicom",
    dicom: { rows: COLOUR_JPEG.height, columns: COLOUR_JPEG.width },
  });
  const video = await project.createSeries(site, "LAP-001", "lap", "ygg.video@1");
  await project.uploadAsset(video.series, new Uint8Array(VIDEO), {
    kind: "asset",
    format: "mp4",
    mediaType: "video/mp4",
    video: { width: 64, height: 48, codec: "avc1.64000a", frames: 30, duration: 3, frameRate: 10 },
  });
  for (const id of [photo.series, ct.series, dicom.series, video.series]) {
    expect(await project.assetsOf(id, "thumbnail")).toEqual([]);
  }

  await signIn(page, project);
  await page.goto(`/projects/${project.id}/data`);
  await unlockHere(page);
  const list = page.locator('[data-guide="data-worklist"]');
  const pane = page.locator('[data-guide="data-patient"]');
  for (const [pseudonym, series] of [
    ["PHOTO-001", photo.series],
    ["CT-001", ct.series],
    ["DCM-001", dicom.series],
    ["LAP-001", video.series],
  ] as const) {
    await test.step(`${pseudonym}: its tile gets a thumbnail, stored as the series'`, async () => {
      await list.getByText(pseudonym).click();
      await expect(pane.getByRole("heading", { name: pseudonym })).toBeVisible();
      await expect(pane.locator('[data-guide="patient-overview-thumbnail"]')).toBeVisible({
        timeout: 60_000,
      });
      const [thumbnail] = await project.assetsOf(series, "thumbnail");
      expect(thumbnail?.meta).toMatchObject({ format: "thumbnail", mediaType: "image/png" });
      const png = Buffer.from(thumbnail?.bytes ?? new Uint8Array());
      expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
      if (pseudonym === "DCM-001") {
        // The instance's colours, decoded: red at the top left, yellow at the bottom right.
        const { width: w, height: h, at } = thumbnailPixels(png);
        const near = (actual: (number | undefined)[], expected: readonly number[]) =>
          actual.every((value, c) => Math.abs((value ?? 0) - (expected[c] ?? 0)) < 40);
        expect(near(at(Math.floor(w / 4), Math.floor(h / 4)), COLOUR_JPEG.quadrants[0])).toBe(true);
        expect(
          near(at(Math.floor((3 * w) / 4), Math.floor((3 * h) / 4)), COLOUR_JPEG.quadrants[3]),
        ).toBe(true);
      }
    });
  }
});
