/**
 * Covering parts of a volume and of a video (spec §7), in an end-to-end encrypted project: a box
 * drawn on one slice of a CT is black on that slice in every plane and nowhere else, "All slices"
 * carries it through the volume, and Undo takes it back; on a video a box holds for the whole clip,
 * and the panel says at once that releases cannot cover videos yet.
 */
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { FreshProject } from "./fresh.ts";
import { expectSynced, signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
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

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS }, viewport: { width: 1440, height: 900 } });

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

test("a box on a slice, on all of them, and on a video", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  const { project, sites } = await FreshProject.createActive("anonymize-ct", MANIFEST, ["Modena"]);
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

  const { series: clip } = await project.createSeries(
    sites.get("Modena") ?? "",
    "ANO-LAP-1",
    "lap",
    "ygg.video@1",
  );
  const video = readFileSync(
    new URL("../../../packages/deid/tests/video/frames.mp4", import.meta.url),
  );
  await project.uploadAsset(clip, new Uint8Array(video), {
    kind: "asset",
    format: "mp4",
    mediaType: "video/mp4",
    video: { width: 64, height: 48, codec: "avc1.64000a", frames: 30, duration: 3, frameRate: 10 },
  });
  await page.goto(`/projects/${project.id}/workspace?item=${clip}&mode=anonymize`);
  await unlockHere(page);
  await expect(panel.locator('[data-guide="anonymize-stops"]')).toContainText(
    "Releases cannot cover videos yet",
    { timeout: 30_000 },
  );
  const canvas = page.locator('[data-guide="shape-overlay"]').first();
  const box = await canvas.boundingBox();
  if (!box) throw new Error("no picture to draw on");
  await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.45);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 4 });
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.55, { steps: 4 });
  await page.mouse.up();
  await expect(cover).toHaveCount(1);
  await expect(cover).toContainText("Whole clip");
  await expectSynced(page);
});
