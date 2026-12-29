/**
 * What Anonymize is for (spec §7). In an end-to-end encrypted project a box drawn on one slice of a
 * CT is black on that slice in every plane and nowhere else, "All slices" carries it through the
 * volume, and removing it shows the part again. On a video or a 3D surface the mode says in one line
 * that it does not support them and goes on to the next picture; a release that holds some says how
 * many, and needs the statement even when every picture was looked at.
 */
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { deidentifyMesh } from "@yggdrasil/deid";
import { ok } from "../../../scripts/seed/client.ts";
import { photoPng, sphereStl } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  expectSynced,
  signInWithOtp,
  stateDataChecked,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { openSeries, type Point3, uploadPhantom, volumeLoaded } from "./phantom.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, volumeHook } from "./viewer.ts";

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

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS }, viewport: { width: 1440, height: 900 } });

const MIXED = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      name: "Photo",
      formats: ["png"],
      deid: { profile: "strip-metadata" },
    },
    {
      id: "lap",
      plugin: "ygg.video@1",
      name: "Laparoscopy",
      formats: ["mp4"],
      deid: { profile: "strip-metadata" },
    },
    {
      id: "scan",
      plugin: "ygg.mesh@1",
      name: "Intraoral scan",
      formats: ["stl"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [],
});

const panelOf = (page: Page) => page.locator('[data-guide="anonymize-panel"]');

/** Whether a position of the volume is drawn black on `plane`. */
async function shows(page: Page, id: string, plane: string, world: Point3, black: boolean) {
  await expect
    .poll(
      async () => Math.max(...(await volumeHook(page, id).sampleWorld(plane, world)).rgb) <= 2,
      { message: `${plane} ${world} ${black ? "black" : "visible"}` },
    )
    .toBe(black);
}

test("a box on a slice and on all of them", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  const { project } = await FreshProject.createActive("anonymize-ct", MANIFEST, ["Modena"]);
  ok(
    await project.admin.session.api.PATCH("/v1/projects/{project_id}", {
      params: { path: { project_id: project.id } },
      body: { anonymize: true },
    }),
    "turning the mode on",
  );
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await uploadPhantom(page, project, testInfo, "ANO-CT-1");
  await page.goto("/");
  await unlockHere(page);
  const series = await openSeries(page, project);
  await page.locator('[data-guide="anonymize-mode"]').click();
  const panel = panelOf(page);
  await expect(panel).toBeVisible();
  await volumeLoaded(page);

  const hook = volumeHook(page, series);
  // The marker on the patient's right: bright on every plane through it.
  const z = (await hook.focalPoint("axial"))[2];
  const inside: Point3 = [-20, -30, z];
  const above: Point3 = [-20, -30, z + 15];
  await shows(page, series, "axial", inside, false);
  const from = await hook.clientPoint("axial", [-35, -45, z]);
  const to = await hook.clientPoint("axial", [-5, -15, z]);
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 });
  await page.mouse.move(...to, { steps: 4 });
  await page.mouse.up();
  const cover = panel.locator('[data-guide="anonymize-cover"]');
  await expect(cover).toHaveCount(1);
  await shows(page, series, "axial", inside, true);
  await expectSynced(page);

  // The panel counts as the viewer does, though the file stores its slices the other way round.
  const counted = async () => {
    const text = await page
      .locator('[data-guide="volume-axial"] [data-guide="volume-position"] [data-compact]')
      .getAttribute("data-compact");
    return Number(text?.split("/")[0]);
  };
  const drawn = await counted();
  await expect(cover).toContainText(`Axial slice ${drawn}`);
  // Two slices more, by the number the viewer gives them: those turn black, and the next does not.
  await cover.getByText("Range", { exact: true }).click();
  const first = cover.locator('[data-guide="anonymize-first"]').getByRole("textbox");
  await expect(first).toHaveValue(String(drawn));
  await first.fill(String(drawn - 2));
  await first.press("Enter");
  await first.blur();
  await expect(cover).toContainText(`Axial slices ${drawn - 2} to ${drawn}`);
  await expectSynced(page);
  await page.locator('[data-guide="volume-axial"]').hover();
  for (const back of [1, 2, 3]) {
    await page.keyboard.press("ArrowUp");
    await expect.poll(counted).toBe(drawn - back);
    const here: Point3 = [inside[0], inside[1], (await hook.focalPoint("axial"))[2]];
    await shows(page, series, "axial", here, back < 3);
  }
  for (const _ of [1, 2, 3]) await page.keyboard.press("ArrowDown");
  await expect.poll(counted).toBe(drawn);
  await cover.getByText("This slice", { exact: true }).click();
  await expectSynced(page);

  // The coronal plane through the box shows it on that slice alone.
  const [, focal] = await hook.focalPoint("coronal");
  const onCoronal = (point: Point3): Point3 => [point[0], focal, point[2]];
  const through = focal > -45 && focal < -15;
  if (through) {
    await shows(page, series, "coronal", onCoronal(inside), true);
    await shows(page, series, "coronal", onCoronal(above), false);
  }

  await cover
    .getByRole("radio", { name: "All slices" })
    .or(cover.getByText("All slices"))
    .last()
    .click();
  await expect(cover).toContainText("All slices");
  if (through) await shows(page, series, "coronal", onCoronal(above), true);
  await expectSynced(page);
  await page.reload();
  await unlockHere(page);
  await volumeLoaded(page);
  await expect(cover).toContainText("All slices", { timeout: 30_000 });
  await shows(page, series, "axial", inside, true);

  await cover.locator('[data-guide="anonymize-remove"]').click();
  await expect(cover).toHaveCount(0);
  await shows(page, series, "axial", inside, false);
});

test("videos and 3D surfaces are not supported, and a release says so", async ({ page }) => {
  test.setTimeout(300_000);
  const { project, sites } = await FreshProject.createActive("anonymize-kinds", MIXED, ["Modena"], {
    open: true,
  });
  ok(
    await project.admin.session.api.PATCH("/v1/projects/{project_id}", {
      params: { path: { project_id: project.id } },
      body: { anonymize: true },
    }),
    "turning the mode on",
  );
  const add = async (
    pseudonym: string,
    modality: string,
    plugin: string,
    bytes: Uint8Array,
    meta: Parameters<FreshProject["uploadAsset"]>[2],
  ) => {
    const { series } = await project.createSeries(
      sites.get("Modena") ?? "",
      pseudonym,
      modality,
      plugin,
    );
    await project.uploadAsset(series, bytes, meta);
    return series;
  };
  const film = readFileSync(
    new URL("../../../packages/deid/tests/video/frames.mp4", import.meta.url),
  );
  const video = await add("ANO-KIND-1", "lap", "ygg.video@1", new Uint8Array(film), {
    kind: "asset",
    format: "mp4",
    mediaType: "video/mp4",
    video: { width: 64, height: 48, codec: "avc1.64000a", frames: 30, duration: 3, frameRate: 10 },
  });
  const photo = await add("ANO-KIND-2", "photo", "ygg.image2d@1", photoPng(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width: 256, height: 192 },
  });
  const stl = deidentifyMesh(sphereStl(), "stl");
  const mesh = await add("ANO-KIND-3", "scan", "ygg.mesh@1", stl.bytes, {
    kind: "asset",
    format: "stl",
    mediaType: "model/stl",
    mesh: stl.mesh,
  });

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(`/projects/${project.id}/workspace?item=${video}&mode=anonymize`);
  await unlockHere(page);
  const panel = panelOf(page);
  const line = panel.locator('[data-guide="anonymize-unsupported"]');
  await expect(line).toHaveText("Anonymize does not support videos.", { timeout: 60_000 });
  await expect(panel.locator('[data-guide="anonymize-draw"]')).toHaveCount(0);
  await expect(panel.locator('[data-guide="anonymize-done"]')).toHaveCount(0);
  // One picture is to check: neither the video nor the surface counts.
  await expect(panel.locator('[data-guide="anonymize-progress"]')).toContainText("0 of 1 checked");
  await expect(page.locator('[data-guide="anonymize-mode"]')).toHaveAttribute(
    "data-selected",
    "true",
  );
  // The video itself shows as ever.
  await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });
  await expectNoViolations(page);

  // The next patient is the photo's, by the button; from the surface, back to it.
  await panel.locator('[data-guide="anonymize-next"]').click();
  await expect(page).toHaveURL(new RegExp(photo));
  await page.goto(`/projects/${project.id}/workspace?item=${mesh}&mode=anonymize`);
  await unlockHere(page);
  await expect(line).toHaveText("Anonymize does not support 3D surfaces.", { timeout: 60_000 });
  await expect(panel.locator('[data-guide="anonymize-next"]')).toBeDisabled();
  await panel.locator('[data-guide="anonymize-next-picture"]').click();
  await expect(page).toHaveURL(new RegExp(photo));
  await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });
  await panel.locator('[data-guide="anonymize-done"]').click();
  await expect(panel.locator('[data-guide="anonymize-progress"]')).toContainText("1 of 1 checked");

  // Every picture was looked at, and that is not enough: the statement is.
  await page.goto(`/projects/${project.id}/releases`);
  await unlockHere(page);
  await expect(page.locator('[data-guide="export-options"]')).toBeVisible({ timeout: 60_000 });
  await page.getByText("To share with others", { exact: true }).click();
  await expect(page.locator('[data-guide="export-unsupported"]')).toContainText(
    "Anonymize does not support them: 1 video and 1 3D surface.",
  );
  await expect(page.locator('[data-guide="export-looked"]')).toHaveText("1 of 1 looked at");
  const confirm = page.locator('[data-guide="export-confirm"]');
  await expect(confirm).toBeDisabled();
  await expectNoViolations(page);
  await stateDataChecked(page);
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });
  const row = page.locator('[data-guide="export-row"]').first();
  await expect(row.locator('[data-guide="export-not-checked"]')).toHaveText(
    "Not checked in Yggdrasil: 1 video and 1 3D surface",
  );
  await expect(row).toHaveAttribute("data-status", "ready", { timeout: 120_000 });
});
