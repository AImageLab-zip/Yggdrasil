/**
 * Labelmap segmentation, on the orientation phantom uploaded through the real ingest and
 * shown in MPR under the strict Content Security Policy:
 *
 * - the brush, kept to a value range whose From value is picked on the image (the value under the
 *   pointer shown in HU), paints the right marker on the axial slice through its centre, and the
 *   sagittal and coronal planes move through the stroke and show it; undo and redo; the mask
 *   saves as an encrypted NIfTI asset whose voxels, read back from Node by the NIfTI rules any
 *   processor uses, are exactly the marker's voxels of the DICOM series;
 * - another class's brush leaves the core alone until "Paint over other classes" is on, then
 *   replaces it (the saved body's voxel counts say which);
 * - after a reload the mask is shown where it was painted;
 * - a processor proposal (written and signed as the registered processor does) can be shown,
 *   painted on (the stroke is saved on top of a copy of it, `derivedFrom` naming it; undone or
 *   cleared, no annotation is left and Accept is offered again) and accepted as the reader's own
 *   mask;
 * - an Enhanced CT (one multi-frame instance, frames out of order) gets the single-frame
 *   phantom's geometry at upload, opens in MPR with crosshairs, and is painted the same way;
 *   strokes on two sagittal slices are interpolated between sagittal slices, as one undo step.
 */
import { constants, createGzip } from "node:zlib";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { indexToWorld } from "../../../packages/cornerstone/src/geometry.ts";
import { labelmapNifti, writeLabelmap } from "../../../packages/cornerstone/src/labelmapFile.ts";
import { ORIENTATION_PHANTOM, orientationPhantomValue } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  expectSynced,
  openPanel,
  pickLayout,
  showAnswers,
  showTask,
  signInWithOtp,
  submitByLeaving,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import {
  axialThroughCentre,
  maskAt,
  maskVoxels,
  openSeries,
  type Point3,
  uploadPhantom,
  volumeLoaded,
} from "./phantom.ts";
import {
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  strictCsp,
  volumeHook,
} from "./viewer.ts";

const LABELMAP = "ygg.segmentation.labelmap@1";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      // Cleaned descriptions stay, so the worklist names the series.
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "tumour",
      name: "Tumour",
      type: LABELMAP,
      level: "series",
      modality: "ct",
      config: {
        labels: [
          { id: "core", name: "Core", color: "#E5484D" },
          { id: "edema", name: "Edema", color: "#0091FF" },
        ],
      },
    },
    {
      id: "organ",
      name: "Organ",
      type: LABELMAP,
      level: "series",
      modality: "ct",
      config: { labels: [{ id: "lung", name: "Lung", color: "#30A46C" }] },
    },
  ],
  // The processor whose proposals the test writes (`FreshProject.propose`, signed as it).
  processors: [
    {
      id: "threshold",
      trigger: "manual",
      access: "per-job",
      outputs: [
        { output: "organ", task: "organ" },
        { output: "tumour", task: "tumour" },
      ],
    },
  ],
});

const DESCRIPTOR = {
  id: "ygg.threshold",
  version: "1.0.0",
  name: "Threshold",
  inputs: { level: "series", modalities: ["ygg.volume@1"] },
  outputs: [
    { id: "organ", type: LABELMAP, labels: ["lung"] },
    { id: "tumour", type: LABELMAP, labels: ["core"] },
  ],
  triggers: ["manual"],
  access: "per-job",
};

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";

/** The right marker's centre and a body point beside it, on the axial slice z = 0. */
const RIGHT: Point3 = [-35, 0, 0];
const BESIDE: Point3 = [-35, 14, 0];
const ANTERIOR: Point3 = [0, -35, 0];

/**
 * A gzip bomb shaped as a mask of `geometry`: its NIfTI header, then 1 GiB of zeros, about 1 MiB
 * compressed (review finding L4: 1 MB inflating to 1 GiB crashed reviewers' tabs).
 */
async function bombMask(geometry: Parameters<typeof labelmapNifti>[0]["geometry"]) {
  const [I, J, K] = geometry.dimensions;
  const header = labelmapNifti({ geometry, voxels: new Uint8Array(I * J * K) });
  const gzip = createGzip({ level: constants.Z_BEST_COMPRESSION });
  const parts: Buffer[] = [];
  gzip.on("data", (part: Buffer) => parts.push(part));
  const done = new Promise((resolve, reject) => gzip.on("end", resolve).on("error", reject));
  gzip.write(header);
  const zeros = Buffer.alloc(16 * 1024 * 1024);
  for (let i = 0; i < 64; i++) {
    if (!gzip.write(zeros)) await new Promise((resolve) => gzip.once("drain", resolve));
  }
  gzip.end();
  await done;
  return new Uint8Array(Buffer.concat(parts));
}

/** Unlocks the keys again after a reload of the workspace (which stays on screen). */
/** Arms the brush and turns "Value range only" on or off in `task`'s settings. */
async function brushWithin(page: Page, task: Locator, within: boolean) {
  const brush = page.locator('[data-guide="palette-brush-brush"]');
  if ((await brush.getAttribute("aria-pressed")) !== "true") await brush.click();
  const ranged = task.getByRole("checkbox", { name: "Value range only" });
  if ((await ranged.isChecked()) !== within)
    await task.locator('[data-guide="labelmap-ranged"]').click();
  await expect(ranged).toBeChecked({ checked: within });
}

async function unlockAgain(page: Page, _project: FreshProject): Promise<void> {
  await unlockHere(page);
  await volumeLoaded(page);
}

test("labelmaps: paint, save, reload, and a processor proposal", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);

  const { project } = await FreshProject.createActive("labelmap", MANIFEST, ["Modena"]);
  await project.registerProcessor("threshold", DESCRIPTOR);
  await test.step("upload the phantom through the real ingest", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await uploadPhantom(page, project, testInfo, "SEG-001");
  });

  await page.goto("/");
  await unlockWithDeviceKey(page, project.admin.device);
  const seriesId = await openSeries(page, project, true);
  const tumour = page.locator('[data-guide="task-tumour"]');
  const organ = page.locator('[data-guide="task-organ"]');

  await test.step("the brush kept to a range picked on the image paints exactly the marker", async () => {
    await axialThroughCentre(page, seriesId);
    await tumour.locator('[data-guide="labelmap-label-core"]').click();
    await brushWithin(page, tumour, true);
    await tumour.getByRole("slider", { name: "Diameter" }).fill("40");
    const [x, y] = await volumeHook(page, seriesId).clientPoint("axial", RIGHT);
    // The value under the pointer, in Hounsfield units.
    await page.mouse.move(x, y);
    await expect(tumour.locator('[data-guide="labelmap-pointer-value"]')).toHaveText("400 HU");
    // From value picked on the marker: that click paints nothing.
    await tumour.locator('[data-guide="labelmap-pick-from"]').click();
    await expect(tumour.locator('[data-guide="labelmap-picking"]')).toBeVisible();
    await page.mouse.move(x, y);
    await expect(page.locator('[data-guide="labelmap-brush"]').first()).toHaveAttribute(
      "data-cursor",
      "pick",
    );
    await page.mouse.down();
    await page.mouse.up();
    await expect(tumour.getByRole("textbox", { name: "From value" })).toHaveValue("400");
    await expect(tumour.locator('[data-guide="labelmap-picking"]')).toHaveCount(0);
    expect((await maskAt(page, seriesId, RIGHT))[3]).toBe(0);
    // A pick is cancelled with Escape.
    await tumour.locator('[data-guide="labelmap-pick-to"]').click();
    await page.keyboard.press("Escape");
    await expect(tumour.locator('[data-guide="labelmap-picking"]')).toHaveCount(0);
    await tumour.getByRole("textbox", { name: "To value" }).fill("450");
    await tumour.getByRole("textbox", { name: "To value" }).press("Tab");
    await expectNoViolations(page);
    await page.mouse.move(x, y);
    await expect(page.locator('[data-guide="labelmap-brush"]').first()).toBeVisible();
    await page.mouse.down();
    await page.mouse.up();
    await expect
      .poll(async () => (await maskAt(page, seriesId, RIGHT))[0], {
        message: "the core colour over the marker",
      })
      .toBeGreaterThan(200);
    expect((await maskAt(page, seriesId, RIGHT))[3]).toBeGreaterThan(100);
    expect((await maskAt(page, seriesId, BESIDE))[3], "the body beside it stays clear").toBe(0);
    // The other planes moved through the stroke: it shows in each of them at once.
    const hook = volumeHook(page, seriesId);
    for (const plane of ["sagittal", "coronal"]) {
      await expect
        .poll(async () => (await hook.labelmapSample(plane, RIGHT))[0], {
          message: `the core colour over the marker in the ${plane} view`,
        })
        .toBeGreaterThan(200);
    }

    // Undo and redo the stroke (the shell's keys).
    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBe(0);
    await page.keyboard.press("Control+Shift+z");
    await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBeGreaterThan(100);
    await expectSynced(page);

    // The labels painted follow the slice of the view pressed last (the axial one): the core's
    // area on it (4 × 4 pixels of 4 mm), none a few slices on, its volume under All.
    const painted = tumour.locator('[data-guide="labelmap-painted"]');
    const core = painted.locator('[data-painted][data-label="core"]');
    await expect(core).toContainText("256 mm²");
    await page.mouse.move(x, y);
    const z = (await hook.focalPoint("axial"))[2];
    for (let notch = 0; notch < 8; notch++) await page.mouse.wheel(0, 100);
    await expect.poll(async () => (await hook.focalPoint("axial"))[2]).not.toBeCloseTo(z, 0);
    await expect(painted.locator('[data-guide="slice-scope-empty"]')).toBeVisible();
    await painted.getByRole("radio", { name: "All" }).click();
    await expect(core).toContainText(/mm³|cm³/);
    await painted.getByRole("radio", { name: "This slice" }).click();
    // The wheel scrolls what is under the pointer: back over the axial view.
    await page.mouse.move(x, y);
    for (let notch = 0; notch < 8; notch++) await page.mouse.wheel(0, -100);
    await expect(core).toContainText("256 mm²");
  });

  await test.step("a label's colour chosen on this device, and the project's back", async () => {
    await tumour.locator('[data-guide="label-colours"]').click();
    const picker = page.getByRole("dialog", { name: "Label colours" });
    await picker.getByRole("radio", { name: "Core" }).click();
    await picker
      .getByRole("listbox", { name: "Palette" })
      .getByRole("option")
      .nth(4) // #30A46C
      .click();
    await expectNoViolations(page);
    await expect
      .poll(async () => (await maskAt(page, seriesId, RIGHT))[1], {
        message: "the chosen green over the marker",
      })
      .toBeGreaterThan(120);
    expect((await maskAt(page, seriesId, RIGHT))[0]).toBeLessThan(100);
    // Kept across a reload: a preference of this device.
    await page.keyboard.press("Escape");
    await page.reload();
    await unlockAgain(page, project);
    await axialThroughCentre(page, seriesId);
    await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[1]).toBeGreaterThan(120);
    await tumour.locator('[data-guide="label-colours"]').click();
    await page.locator('[data-guide="label-colour-reset"]').click();
    await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[0]).toBeGreaterThan(200);
    await page.keyboard.press("Escape");
  });

  await test.step("the saved mask's voxels are the marker's voxels of the DICOM series", async () => {
    const [mine] = (await project.annotations(seriesId)).filter(
      ({ row }) => row.task === "tumour@1",
    );
    if (!mine) throw new Error("no tumour annotation");
    expect(mine.row.status).toBe("draft");
    const body = mine.payload.body as { mask: { asset: string }; segments: unknown };
    expect(mine.row.assets).toEqual([body.mask.asset]);
    const { geometry, voxels } = await maskVoxels(await project.readAsset(body.mask.asset));
    expect(geometry.dimensions).toEqual([64, 64, 32]);
    // The marker is a 16 mm cube: 4 × 4 pixels of 4 mm on the slice through its centre.
    expect(voxels.length).toBe(16);
    // The body counts the mask's voxels, which the statistics read as its volume.
    expect(body.segments).toEqual([{ value: 1, label: "core", voxels: 16 }]);
    for (const { value, world } of voxels) {
      expect(value).toBe(1);
      expect(world[2]).toBeCloseTo(0, 3);
      expect(orientationPhantomValue(world)).toBe(ORIENTATION_PHANTOM.right);
    }
  });

  await test.step("another class keeps the core unless Paint over other classes is on", async () => {
    const tumourBody = async () => {
      const [mine] = (await project.annotations(seriesId)).filter(
        ({ row }) => row.task === "tumour@1",
      );
      return mine?.payload.body as { segments: unknown } | undefined;
    };
    const paintOver = page.locator('[data-guide="palette-paint-over"]');
    // The colour picker of the step before may still be open: put it away.
    const picker = page.getByRole("dialog", { name: "Label colours" });
    if (await picker.isVisible()) {
      await picker.getByRole("radio").first().focus();
      await page.keyboard.press("Escape");
    }
    await expect(picker).toHaveCount(0);
    // Off by default (the task's config says nothing): the edema brush leaves the core alone.
    await expect(paintOver).toHaveAttribute("aria-pressed", "false");
    await tumour.locator('[data-guide="labelmap-label-edema"]').click();
    const [x, y] = await volumeHook(page, seriesId).clientPoint("axial", RIGHT);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();
    await expectSynced(page);
    expect((await maskAt(page, seriesId, RIGHT))[0], "still the core colour").toBeGreaterThan(200);
    expect((await tumourBody())?.segments).toEqual([{ value: 1, label: "core", voxels: 16 }]);
    // On (the button): the same stroke replaces the core.
    await paintOver.click();
    await expect(paintOver).toHaveAttribute("aria-pressed", "true");
    await expectNoViolations(page);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();
    await expect
      .poll(async () => (await maskAt(page, seriesId, RIGHT))[2], {
        message: "the edema colour over the marker",
      })
      .toBeGreaterThan(200);
    await expectSynced(page);
    await expect
      .poll(async () => (await tumourBody())?.segments)
      .toEqual([{ value: 2, label: "edema", voxels: 16 }]);
    // Undone, the core is back; Shift+B turns it off again.
    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[0]).toBeGreaterThan(200);
    await page.keyboard.press("Shift+B");
    await expect(paintOver).toHaveAttribute("aria-pressed", "false");
    await tumour.locator('[data-guide="labelmap-label-core"]').click();
    await expectSynced(page);
    await expect
      .poll(async () => (await tumourBody())?.segments)
      .toEqual([{ value: 1, label: "core", voxels: 16 }]);
  });

  await test.step("after a reload the mask shows where it was painted", async () => {
    await page.reload();
    await unlockAgain(page, project);
    await axialThroughCentre(page, seriesId);
    await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[0]).toBeGreaterThan(200);
    expect((await maskAt(page, seriesId, BESIDE))[3]).toBe(0);
    await expectSynced(page);
  });

  await test.step("the 3D view shows the scan in grey and the mask as a surface in its colour", async () => {
    const viewer = page.locator('[data-guide="volume-viewer"]');
    await pickLayout(page, "Three planes and 3D");
    await expect(viewer).toHaveAttribute("data-layout", "mpr-3d");
    await volumeLoaded(page);
    const hook = volumeHook(page, seriesId);
    await expect
      .poll(() => hook.surfaces(), { message: "the core label's surface" })
      .toBeGreaterThanOrEqual(1);
    // Looking from the front through the centre: the anterior marker, in grey.
    const centre = (await hook.sampleWorld("3d", [0, 0, 0])).rgb;
    expect(Math.max(...centre) - Math.min(...centre), `rendered ${centre}`).toBeLessThanOrEqual(2);
    // The scan always shows, and the painted marker shows through it in the core's red.
    await expect(viewer.locator('[data-guide="volume-3d-scan"]')).toHaveCount(0);
    await expect
      .poll(
        async () => {
          const [r, g, b] = (await hook.sampleWorld("3d", RIGHT)).rgb;
          return r - Math.max(g, b);
        },
        { message: "the core colour where the marker was painted" },
      )
      .toBeGreaterThan(60);
    await expectNoViolations(page);
    await pickLayout(page, "Three planes");
    await expect(viewer).toHaveAttribute("data-layout", "mpr");
    await volumeLoaded(page);
  });

  let proposal = "";
  await test.step("a processor proposal is shown and taken as the reader's start", async () => {
    // The proposal marks the anterior marker on the same slice, on the series' geometry.
    const [mine] = (await project.annotations(seriesId)).filter(
      ({ row }) => row.task === "tumour@1",
    );
    if (!mine) throw new Error("no tumour annotation");
    const asset = (mine.payload.body as { mask: { asset: string } }).mask.asset;
    const { geometry } = await maskVoxels(await project.readAsset(asset));
    const [I, J, K] = geometry.dimensions;
    const voxels = new Uint8Array(I * J * K);
    for (let j = 0; j < J; j++) {
      for (let i = 0; i < I; i++) {
        const world = indexToWorld(geometry, [i, j, 16]) as Point3;
        if (orientationPhantomValue(world) === ORIENTATION_PHANTOM.anterior) {
          voxels[i + I * (j + J * 16)] = 5;
        }
      }
    }
    const written = await project.propose(
      testInfo.outputPath("proposal.json"),
      "organ@1",
      LABELMAP,
      seriesId,
      await writeLabelmap({ geometry, voxels }),
      (assetId) => ({
        body: {
          mask: { asset: assetId, encoding: "nifti+gzip" },
          segments: [{ value: 5, label: "lung" }],
        },
        selector: { space: "voxel", frameOfReference: "series" },
      }),
    );
    proposal = written.annotationId;

    await page.reload();
    await unlockAgain(page, project);
    await axialThroughCentre(page, seriesId);
    // One task at a time: the organ's page.
    await showTask(page, "Organ");
    const item = organ.locator('[data-guide="proposal"]');
    await expect(item).toContainText("Threshold 1.0.0");
    // A processor's proposal shows at once.
    await expect(item.locator('[data-guide="labelmap-proposal-show"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect.poll(async () => (await maskAt(page, seriesId, ANTERIOR))[1]).toBeGreaterThan(150);
    await expectNoViolations(page);

    // Its classes, all ticked: Accept keeps them.
    await expect(
      item.locator('[data-guide="labelmap-proposal-classes"] [data-label="lung"] input'),
    ).toBeChecked();
    // Hidden and shown again by hand first: accepted, it still gives way to the reader's copy.
    const show = item.locator('[data-guide="labelmap-proposal-show"]');
    await show.click();
    await expect(show).toHaveAttribute("aria-pressed", "false");
    await show.click();
    await expect(show).toHaveAttribute("aria-pressed", "true");

    // Painted on instead of accepted: the stroke goes on top of the proposal, and both are saved.
    const own = async () =>
      (await project.annotations(seriesId)).filter(
        ({ row }) => row.task === "organ@1" && row.provenance.actor.kind === "user",
      );
    const accept = item.locator('[data-guide="labelmap-proposal-accept"]');
    await organ.locator('[data-guide="labelmap-label-lung"]').click();
    await brushWithin(page, organ, false);
    await organ.getByRole("slider", { name: "Diameter" }).fill("12");
    await expect(organ.locator('[data-guide="labelmap-task"]')).toHaveAttribute(
      "data-mask",
      "ready",
    );
    // Arming the brush keeps nothing by itself.
    await expectSynced(page);
    expect(await own()).toEqual([]);
    const [x, y] = await volumeHook(page, seriesId).clientPoint("axial", BESIDE);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();
    await expect.poll(async () => (await maskAt(page, seriesId, BESIDE))[1]).toBeGreaterThan(120);
    expect((await maskAt(page, seriesId, ANTERIOR))[1]).toBeGreaterThan(120);
    await expect(accept).toHaveCount(0);
    await expect(show).toHaveAttribute("aria-pressed", "false");
    await expectSynced(page);
    await expect.poll(async () => (await own()).length).toBe(1);
    const [painted] = await own();
    expect(painted?.row.provenance.derivedFrom).toEqual([proposal]);
    const mask = painted?.row.assets[0];
    if (!mask) throw new Error("no mask saved");
    const kept = (await maskVoxels(await project.readAsset(mask))).voxels;
    const isAnterior = ({ world }: { world: Point3 }) =>
      orientationPhantomValue(world) === ORIENTATION_PHANTOM.anterior;
    expect(kept.filter(isAnterior)).toHaveLength(16);
    expect(kept.filter((voxel) => !isAnterior(voxel)).length).toBeGreaterThan(0);
    // One undo: the proposal alone again, no annotation of the reader's, and Accept is back.
    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await maskAt(page, seriesId, BESIDE))[3]).toBe(0);
    expect((await maskAt(page, seriesId, ANTERIOR))[1]).toBeGreaterThan(120);
    await expect(accept).toBeVisible();
    await expect.poll(own, { timeout: 20_000 }).toEqual([]);
    // Painted on again and cleared: nothing drawn, and Accept is offered still.
    await page.mouse.down();
    await page.mouse.up();
    await expectSynced(page);
    await organ.locator('[data-guide="labelmap-clear"]').click();
    await expect.poll(async () => (await maskAt(page, seriesId, ANTERIOR))[3]).toBe(0);
    await expect(accept).toBeVisible();
    await expect.poll(own, { timeout: 20_000 }).toEqual([]);
    // The brush down.
    await organ.locator('[data-guide="labelmap-label-lung"]').click();

    await accept.click();
    await expectSynced(page);
    await expect(show).toHaveAttribute("aria-pressed", "false");
    // The reader's own mask: the proposal's own file, the lung label, nothing uploaded.
    const annotations = await project.annotations(seriesId);
    const [copy] = annotations.filter(
      ({ row }) => row.task === "organ@1" && row.provenance.actor.kind === "user",
    );
    const original = annotations.find(({ row }) => row.id === proposal);
    if (!copy || !original) throw new Error("no copy of the proposal");
    expect(copy.row.provenance.derivedFrom).toEqual([proposal]);
    const body = copy.payload.body as { mask: { asset: string }; segments: unknown };
    expect(body.mask.asset).toBe((original.payload.body as { mask: { asset: string } }).mask.asset);
    expect(body.segments).toEqual([{ value: 5, label: "lung" }]);
    const { voxels: copied } = await maskVoxels(await project.readAsset(body.mask.asset));
    expect(copied.length).toBeGreaterThan(0);
    for (const { value, world } of copied) {
      expect(value).toBe(5);
      expect(orientationPhantomValue(world)).toBe(ORIENTATION_PHANTOM.anterior);
    }
  });

  await test.step("submit, then see the proposal in opinions mode", async () => {
    // Leaving annotation mode submits; opinions mode is outside it.
    await submitByLeaving(page, { stay: true });
    // The tumour and the copy of the organ's proposal, both submitted.
    await expect
      .poll(async () => {
        const mine = (await project.annotations(seriesId)).filter(
          ({ row }) => row.provenance.actor.kind === "user",
        );
        return mine.length >= 2 && mine.every(({ row }) => row.status === "submitted");
      })
      .toBe(true);
    await openPanel(page, "opinions");
    const review = page
      .locator('[data-guide="review-item"]')
      .filter({ hasText: "Threshold 1.0.0" });
    await expect(review.locator('[data-guide="annotation-status"]')).toHaveText("Proposal");
    await expect(review.locator('[data-guide="review-show-mask"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // Nobody accepts or rejects it: a member corrects it by starting from it (above).
    await expect(review.locator("button", { hasText: /^(Accept|Reject)$/ })).toHaveCount(0);
    await expectNoViolations(page);
    const statuses = Object.fromEntries(
      (await project.annotations(seriesId)).map(({ row }) => [row.id, row.status]),
    );
    expect(statuses[proposal]).toBe("proposal");
  });

  await test.step("a proposal whose mask is a gzip bomb fails in its worker; the workspace stays usable", async () => {
    const [mine] = (await project.annotations(seriesId)).filter(
      ({ row }) => row.task === "tumour@1" && row.provenance.actor.kind === "user",
    );
    if (!mine) throw new Error("no tumour annotation");
    const asset = (mine.payload.body as { mask: { asset: string } }).mask.asset;
    const { geometry } = await maskVoxels(await project.readAsset(asset));
    const bomb = await bombMask(geometry);
    expect(bomb.length).toBeLessThan(2 * 1024 * 1024);
    await project.propose(
      testInfo.outputPath("bomb.json"),
      "tumour@1",
      LABELMAP,
      seriesId,
      bomb,
      (assetId) => ({
        body: {
          mask: { asset: assetId, encoding: "nifti+gzip" },
          segments: [{ value: 1, label: "core" }],
        },
        selector: { space: "voxel", frameOfReference: "series" },
      }),
    );
    await page.reload();
    await unlockAgain(page, project);
    await showAnswers(page);
    await axialThroughCentre(page, seriesId);
    // Shown at once, as every processor's proposal.
    const item = tumour.locator('[data-guide="proposal"]');
    await expect(item.locator('[data-guide="labelmap-proposal-unreadable"]')).toHaveText(
      "Mask unreadable (format).",
      { timeout: 30_000 },
    );
    // The page survived: the viewer still draws the reader's own mask, and still paints.
    await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBeGreaterThan(0);
    await expect(page.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
      "data-loaded",
      "true",
    );
  });

  expect(await leaks(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("an Enhanced CT: MPR with crosshairs, a labelmap painted on it, after a reload", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);

  const { project } = await FreshProject.createActive("enhanced", MANIFEST, ["Modena"]);
  await test.step("upload one Enhanced CT instance through the real ingest", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await uploadPhantom(page, project, testInfo, "MF-001", "enhanced");
  });

  await page.goto("/");
  await unlockWithDeviceKey(page, project.admin.device);
  const seriesId = await openSeries(page, project, true);
  const tumour = page.locator('[data-guide="task-tumour"]');

  await test.step("the series has the single-frame phantom's geometry, from the frames' positions", async () => {
    // Written by the uploading client, for processors.
    const { geometry } = (await project.seriesMeta(seriesId)) as { geometry?: unknown };
    expect(geometry).toEqual({
      dimensions: [64, 64, 32],
      spacing: [4, 4, 5],
      origin: [-126, -126, -80],
      direction: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
    });
  });

  await test.step("it opens in MPR, with the window of its functional groups, and crosshairs", async () => {
    const viewer = page.locator('[data-guide="volume-viewer"]');
    await expect(viewer).toHaveAttribute("data-layout", "mpr");
    await expect(page.locator('[data-guide="volume-as-stack"]')).toHaveCount(0);
    for (const plane of ["axial", "sagittal", "coronal"]) {
      await expect(
        page.locator(`[data-guide="volume-${plane}"] [data-guide="volume-voi"]`),
      ).toHaveText("W 400 L 40");
    }
    await axialThroughCentre(page, seriesId);
  });

  await test.step("the brush within a range paints the marker; its voxels are the marker's", async () => {
    await tumour.locator('[data-guide="labelmap-label-core"]').click();
    await brushWithin(page, tumour, true);
    await tumour.getByRole("slider", { name: "Diameter" }).fill("40");
    // Hounsfield units: the shared rescale of the functional groups applies.
    await tumour.getByRole("textbox", { name: "From value" }).fill("350");
    await tumour.getByRole("textbox", { name: "To value" }).fill("450");
    await tumour.getByRole("textbox", { name: "To value" }).press("Tab");
    const [x, y] = await volumeHook(page, seriesId).clientPoint("axial", RIGHT);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();
    await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[0]).toBeGreaterThan(200);
    expect((await maskAt(page, seriesId, BESIDE))[3]).toBe(0);
    await expectSynced(page);
    const [mine] = (await project.annotations(seriesId)).filter(
      ({ row }) => row.task === "tumour@1",
    );
    if (!mine) throw new Error("no tumour annotation");
    const body = mine.payload.body as { mask: { asset: string } };
    const { geometry, voxels } = await maskVoxels(await project.readAsset(body.mask.asset));
    expect(geometry.dimensions).toEqual([64, 64, 32]);
    expect(voxels.length).toBe(16);
    for (const { world } of voxels) {
      expect(world[2]).toBeCloseTo(0, 3);
      expect(orientationPhantomValue(world)).toBe(ORIENTATION_PHANTOM.right);
    }
  });

  await test.step("after a reload the mask shows where it was painted", async () => {
    await page.reload();
    await unlockAgain(page, project);
    await axialThroughCentre(page, seriesId);
    await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[0]).toBeGreaterThan(200);
    expect((await maskAt(page, seriesId, BESIDE))[3]).toBe(0);
    await expectSynced(page);
  });

  await test.step("strokes on two sagittal slices are interpolated between sagittal slices", async () => {
    const edema = tumour.locator('[data-guide="labelmap-label-edema"]');
    if ((await edema.getAttribute("aria-checked")) !== "true") await edema.click();
    await brushWithin(page, tumour, false);
    await tumour.getByRole("slider", { name: "Diameter" }).fill("12");
    const hook = volumeHook(page, seriesId);
    const sagittalX = async () => (await hook.focalPoint("sagittal"))[0];
    const paintAt = async (x: number) => {
      const [cx, cy] = await hook.clientPoint("sagittal", [x, 0, 0]);
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.up();
    };
    /** The number the sagittal view's counter shows. */
    const sagittalSlice = async () =>
      Number(
        /\d+/.exec(
          await page
            .locator('[data-guide="volume-sagittal"] [data-guide="volume-position"]')
            .innerText(),
        )?.[0],
      );
    const first = await sagittalX();
    await paintAt(first);
    const firstSlice = await sagittalSlice();
    // A few sagittal slices on: the wheel stays the viewer's while the brush is armed.
    const [wx, wy] = await hook.clientPoint("sagittal", [first, 0, 0]);
    await page.mouse.move(wx, wy);
    for (let n = 0; n < 3; n++) await page.mouse.wheel(0, 120);
    await expect.poll(async () => Math.abs((await sagittalX()) - first)).toBeGreaterThan(6);
    const second = await sagittalX();
    await paintAt(second);
    const [from, to] = [firstSlice, await sagittalSlice()].sort((a, b) => a - b);
    // The slice next to the first stroke, between the two (4 mm sagittal slices).
    const between: Point3 = [first + Math.sign(second - first) * 4, 0, 0];
    expect((await maskAt(page, seriesId, between))[3]).toBe(0);
    await page.keyboard.press("i");
    // It names the slices by the counter's numbers.
    await expect(page.getByText(/^Filled \d+ slices? \(\d+–\d+\)\.$/)).toHaveText(
      new RegExp(`\\(${from}–${to}\\)\\.$`),
    );
    await expect.poll(async () => (await maskAt(page, seriesId, between))[2]).toBeGreaterThan(200);
    // One undo step takes it back; nothing is left to fill between strokes on adjacent slices.
    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await maskAt(page, seriesId, between))[3]).toBe(0);
    await expectSynced(page);
  });

  expect(await leaks(page)).toEqual([]);
  expect(errors).toEqual([]);
});
