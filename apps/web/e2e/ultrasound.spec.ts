/**
 * Ultrasound, on synthetic files (`scripts/seed/synthetic.ts` `ultrasoundDicom`): a
 * 64 × 48 grey cine loop of 20 frames at 10 frames per second (DICOM Ultrasound Multi-frame
 * Image), a still of the same patient, and an MP4 cine loop (`packages/deid/tests/video/
 * frames.mp4`). Both DICOM files have a white band of "burned-in text" above a scan region
 * calibrated at half a millimetre a pixel (Sequence of Ultrasound Regions).
 *
 * - uploaded through the real ingest: every series is flagged as ultrasound, the review shows
 *   where the scan region lies and the band above it, and the stored files keep their timing and
 *   regions but not the patient's name;
 * - the DICOM cine plays in the video player's bar at its Frame Time, steps between the frames a
 *   task annotates, and shows each frame exactly;
 * - a line inside the region measures in millimetres (`scale: region`); masks go on annotated
 *   frames of the cine (one annotation per frame) and on frame 0 of the still; the MP4 loop plays
 *   and takes a line; after a reload the cine's line and mask sit on the same frame.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import {
  newUid,
  ULTRASOUND,
  ultrasoundDicom,
  ultrasoundValue,
} from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotate,
  annotating,
  expandShapeLists,
  expectSynced,
  showTask,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import {
  drawnShapes,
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
      id: "abdomen",
      plugin: "ygg.ultrasound@1",
      name: "Abdominal ultrasound",
      formats: ["dicom", "mp4", "webm"],
      deid: { profile: "ps3.15-basic" },
    },
  ],
  structure: { timepoints: [{ id: "visit", name: "Visit" }] },
  tasks: [
    {
      id: "depth",
      name: "Depth",
      type: "ygg.geometry.line@1",
      level: "series",
      modality: "abdomen",
      frameRate: 2,
      config: { labels: [{ id: "lesion", name: "Lesion", color: "#E5484D" }] },
    },
    {
      id: "organ",
      name: "Organ",
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "abdomen",
      frameRate: 2,
      config: { labels: [{ id: "liver", name: "Liver", color: "#0091FF" }] },
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
// These tests read the task panel's shape rows: the list expanded.
test.beforeEach(({ context }) => expandShapeLists(context));
test.describe.configure({ mode: "serial" });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";
const MP4 = readFileSync(new URL("../../../packages/deid/tests/video/frames.mp4", import.meta.url));

let project: FreshProject;
const series = { cine: "", still: "", mp4: "" };

const viewerReady = (page: Page) =>
  expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });

/** The frame on screen and its value at pixel (32, 24), inside the scan region. */
async function expectFrame(page: Page, id: string, n: number): Promise<void> {
  const hook = viewerHook(page, id);
  await expect
    .poll(async () => {
      const index = await hook.index();
      const [value] = await hook.imageValues([32, 24]);
      return index === n && value === ultrasoundValue(32, 24, n);
    })
    .toBe(true);
}

async function open(page: Page, id: string, annotation = true): Promise<void> {
  const path = `/projects/${project.id}/workspace?item=${id}`;
  await page.goto(annotation ? annotating(path) : path);
  await unlockHere(page);
  await viewerReady(page);
}

async function click(page: Page, id: string, pixel: [number, number]): Promise<void> {
  const [x, y] = await viewerHook(page, id).clientPointOfImage(pixel);
  await page.mouse.click(x, y);
}

/** Presses the primary button at pixel `at` of the frame on screen: one brush dab. */
async function dab(page: Page, id: string, at: [number, number]): Promise<void> {
  const [x, y] = await viewerHook(page, id).clientPointOfImage(at);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 1, y, { steps: 2 });
  await page.mouse.up();
}

const maskAlpha = async (page: Page, id: string, at: [number, number]) =>
  (await viewerHook(page, id).labelmapImage(at))[3];

/** The line of task `depth` the overlay shows: its measurements and selector. */
async function line(page: Page) {
  const shape = page.locator(
    '[data-guide="shape-overlay"][data-view="stack"] [data-guide="shape"][data-task="depth"]',
  );
  await expect(shape).toHaveCount(1);
  return {
    measurements: JSON.parse((await shape.getAttribute("data-measurements")) ?? "{}"),
    selector: JSON.parse((await shape.getAttribute("data-selector")) ?? "{}"),
  };
}

/** Draws a line of task `depth` by two clicks, 20 pixels across inside the scan region. */
async function drawLine(page: Page, id: string): Promise<void> {
  await showTask(page, "Depth");
  await page.locator('[data-guide="workspace-viewer"]').hover();
  await page.keyboard.press("d");
  await click(page, id, [10, 20]);
  await click(page, id, [30, 20]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
}

const assetSaved = (page: Page) => expectSynced(page);

test.beforeAll(async () => {
  test.setTimeout(120_000);
  ({ project } = await FreshProject.createActive("ultrasound", MANIFEST, ["Modena"]));
});

test("upload ultrasound stills and cine loops, play them, measure in the region, mask frames", async ({
  page,
}, testInfo) => {
  test.setTimeout(360_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);
  const root = testInfo.outputPath("ultrasound");
  mkdirSync(`${root}/US-001`, { recursive: true });
  // One patient (the DICOM files' Patient ID is the MP4's folder), two studies.
  const study = { patientId: "US-001", studyUid: newUid() };
  writeFileSync(`${root}/US-001/cine.dcm`, ultrasoundDicom("Rossi^Maria", study));
  writeFileSync(
    `${root}/US-001/still.dcm`,
    ultrasoundDicom("Rossi^Maria", { ...study, frames: 1 }),
  );
  writeFileSync(`${root}/US-001/loop.mp4`, MP4);

  await test.step("upload through the real ingest: the scan region shown, then uploaded", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-upload"]').click();
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-folder"]').click();
    await (await chooser).setFiles(root);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText("3 files: 3 series");
    await page.getByRole("textbox", { name: "Pseudonym" }).fill("US-001");
    const status = page.locator('[data-guide="upload-status"]');
    await page.locator('[data-guide="upload-review"]').click();
    await expect(status).toHaveAttribute("data-phase", "review");
    const reviewed = page.locator('[data-guide="upload-review-series"]');
    await expect(reviewed).toHaveCount(3);
    for (const card of await reviewed.all()) {
      await expect(card).toHaveAttribute("data-state", "done", { timeout: 60_000 });
      await expect(card).toContainText("Ultrasound often has burned-in name and date.");
    }
    const hints = page.locator('[data-guide="upload-review-scan"]');
    await expect(hints).toHaveCount(2);
    await expect(hints.first()).toHaveText(
      "Scan region: columns 0–63, rows 8–47 of 64 × 48. Burned-in text is usually outside it. Check the 8 rows above the scan region.",
    );
    await expectNoViolations(page);
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete.", { timeout: 120_000 });
  });

  await test.step("the stored files keep their timing and regions, not the name", async () => {
    await page.goto("/");
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-workspace"]').click();
    await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
    await page.locator('[data-guide="worklist-patient"]').first().getByRole("button").click();
    const studies = page.locator('[data-guide="worklist-study"]');
    await expect(studies).toHaveCount(2);
    for (const study of await studies.all()) await study.getByRole("button").click();
    const folders = page.locator('[data-guide="worklist-group"][aria-expanded="false"]');
    while ((await folders.count()) > 0) await folders.first().getByRole("button").click();
    const items = page.locator('[data-guide="worklist-series"]');
    await expect(items).toHaveCount(3);
    // Going through every series: the worklist pinned open, as a reader who browses keeps it.
    await page.locator('[data-guide="pin-worklist"]').click();
    for (const item of await items.all()) {
      await item.click();
      await expect(page).toHaveURL(/item=/);
      const id = new URL(page.url()).searchParams.get("item") ?? "";
      const [asset] = await project.assetsOf(id);
      const meta = asset?.meta as {
        format: string;
        dicom?: { frames?: number };
      };
      if (meta.format === "mp4") series.mp4 = id;
      else if ((meta.dicom?.frames ?? 1) > 1) series.cine = id;
      else series.still = id;
      const text = Buffer.from(asset?.bytes ?? new Uint8Array()).toString("latin1");
      expect(text).not.toContain("Rossi");
    }
    const [cine] = await project.assetsOf(series.cine);
    expect(cine?.meta).toMatchObject({
      format: "dicom",
      dicom: {
        frames: 20,
        frameTime: ULTRASOUND.frameTime,
        ultrasoundRegions: [
          {
            x0: 0,
            y0: ULTRASOUND.band,
            x1: ULTRASOUND.width - 1,
            y1: ULTRASOUND.height - 1,
            unitsX: 3,
            unitsY: 3,
            deltaX: ULTRASOUND.delta,
            deltaY: ULTRASOUND.delta,
          },
        ],
      },
    });
  });

  await test.step("the DICOM cine plays at its frame time and steps through its frames", async () => {
    // The player plays outside annotation mode.
    await open(page, series.cine, false);
    const time = page.locator('[data-guide="video-time"]');
    await expect(time).toHaveText("0:00.000 / 0:02.000 · frame 1 of 20");
    // In View mode nothing is annotated: no rate note, and Page Down jumps ten frames, as it
    // does through any stack (annotation mode steps between annotated frames, below).
    await expect(page.locator('[data-guide="video-rate-note"]')).toHaveCount(0);
    await expect(page.locator('[data-guide="stack-regions"] polygon')).toHaveCount(1);
    await expectFrame(page, series.cine, 0);
    await page.locator('[data-guide="workspace-viewer"]').hover();
    await page.keyboard.press("PageDown");
    await expectFrame(page, series.cine, 10);
    await expect(time).toHaveText("0:01.000 / 0:02.000 · frame 11 of 20");
    await page.keyboard.press("ArrowDown");
    await expectFrame(page, series.cine, 11);
    await page.keyboard.press("PageUp");
    await expectFrame(page, series.cine, 1);
    await page.keyboard.press("ArrowRight");
    await expectFrame(page, series.cine, 2);
    await page.keyboard.press("ArrowLeft");
    await expectFrame(page, series.cine, 1);
    const play = page.locator('[data-guide="video-play"]');
    // A short clip loops by default; without the loop it plays once and stops.
    const loop = page.locator('[data-guide="video-loop"]');
    await expect(loop).toHaveAttribute("aria-pressed", "true");
    await loop.click();
    await expect(loop).toHaveAttribute("aria-pressed", "false");
    await play.click();
    await expect.poll(() => viewerHook(page, series.cine).index()).toBeGreaterThan(8);
    // The loop stops on its last frame. Pausing with the button would race with that end: once
    // the loop has stopped, the button starts it over, and it moves on from the frame set below.
    await expect(play).toHaveAccessibleName("Play");
    await expectFrame(page, series.cine, 19);
    await viewerHook(page, series.cine).setIndex(5);
    await expectFrame(page, series.cine, 5);
    await expectNoViolations(page);
  });

  await test.step("a line in the scan region measures in millimetres; a mask on frame 6", async () => {
    await annotate(page);
    // Annotation mode annotates the cine at the task's rate.
    await expect(page.locator('[data-guide="video-rate-note"]')).toHaveText(
      "Annotating 2 frames/s",
    );
    await drawLine(page, series.cine);
    await expect
      .poll(async () => (await line(page)).measurements)
      .toEqual({ scale: "region", length: { value: 10, unit: "mm" } });
    expect((await line(page)).selector.frame).toBe(5);
    // Selected in the viewer, the line shows its length in the panel.
    await click(page, series.cine, [20, 20]);
    await expect(
      page.locator('[data-guide="task-depth"] [data-guide="shape-measurement"]'),
    ).toHaveText("10 mm");
    // One task at a time: the mask's page.
    await showTask(page, "Organ");
    const organ = page.locator('[data-guide="task-organ"]');
    await expect(organ.locator('[data-guide="labelmap-frame"]')).toHaveText("Mask of frame 6");
    await organ.locator('[data-guide="labelmap-label-liver"]').click();
    await dab(page, series.cine, [32, 30]);
    await expect.poll(() => maskAlpha(page, series.cine, [32, 30])).toBeGreaterThan(50);
    await assetSaved(page);
    await expect
      .poll(
        async () =>
          (await project.annotations(series.cine))
            .map(({ row, payload }) => ({
              task: row.task,
              frame: row.frame ?? null,
              selector: (payload as { selector?: { frame?: number } }).selector?.frame,
              measurements: (payload.body as { measurements?: unknown }).measurements,
            }))
            .sort((a, b) => a.task.localeCompare(b.task)),
        { timeout: 30_000 },
      )
      .toEqual([
        {
          task: "depth@1",
          frame: null,
          selector: 5,
          measurements: { scale: "region", length: { value: 10, unit: "mm" } },
        },
        { task: "organ@1", frame: 5, selector: 5, measurements: undefined },
      ]);
    await expectNoViolations(page);
  });

  await test.step("the still: no player, a line in millimetres and a mask of frame 1", async () => {
    await open(page, series.still);
    await expect(page.locator('[data-guide="video-bar"]')).toHaveCount(0);
    await drawLine(page, series.still);
    await expect
      .poll(async () => (await line(page)).measurements)
      .toEqual({ scale: "region", length: { value: 10, unit: "mm" } });
    await showTask(page, "Organ");
    const organ = page.locator('[data-guide="task-organ"]');
    await expect(organ.locator('[data-guide="labelmap-frame"]')).toHaveText("Mask of frame 1");
    await organ.locator('[data-guide="labelmap-label-liver"]').click();
    await dab(page, series.still, [32, 30]);
    await expect.poll(() => maskAlpha(page, series.still, [32, 30])).toBeGreaterThan(50);
    await assetSaved(page);
    await expect
      .poll(
        async () =>
          (await project.annotations(series.still))
            .filter(({ row }) => row.task === "organ@1")
            .map(({ row }) => row.frame),
        { timeout: 30_000 },
      )
      .toEqual([0]);
  });

  await test.step("the MP4 cine loop plays and takes a line, in pixels", async () => {
    await open(page, series.mp4);
    await expect(page.locator('[data-guide="video-time"]')).toHaveText(
      "0:00.000 / 0:03.000 · frame 1 of 30",
    );
    await expect(page.locator('[data-guide="stack-regions"]')).toHaveCount(0);
    await drawLine(page, series.mp4);
    await expect
      .poll(async () => (await line(page)).measurements)
      .toEqual({ scale: "pixels", length: { value: 20, unit: "px" } });
  });

  await test.step("after a reload the cine's line and mask sit on frame 6", async () => {
    await open(page, series.cine);
    await expectFrame(page, series.cine, 0);
    expect((await drawnShapes(page, "stack")).shapes).toEqual([]);
    await showTask(page, "Organ");
    const organ = page.locator('[data-guide="task-organ"]');
    await expect(organ.locator('[data-guide="labelmap-frame-count"]')).toHaveText(
      "1 frame with a mask",
    );
    await organ.locator('[data-guide="labelmap-frame-next"]').click();
    await expectFrame(page, series.cine, 5);
    await expect
      .poll(async () => (await drawnShapes(page, "stack")).shapes.map((s) => s.selector.frame))
      .toEqual([5]);
    await expect.poll(() => maskAlpha(page, series.cine, [32, 30])).toBeGreaterThan(50);
    await expectNoViolations(page);
  });

  expect(await leaks(page)).toEqual([]);
  expect(errors).toEqual([]);
});
