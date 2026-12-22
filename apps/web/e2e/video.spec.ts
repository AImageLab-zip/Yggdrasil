/**
 * Videos, on a 64 × 48 H.264 MP4 of 30 frames at 10 frames per second whose frame n has
 * luma 8n, a key frame every 10 frames and two B-frames, with a patient's name, a doctor's, a
 * place and a date in its metadata (`packages/deid/tests/video/frames.mp4`):
 *
 * - uploaded through the real ingest: the review flags it, its metadata is gone from the stored
 *   file, and its frames are listed in the asset metadata;
 * - the player shows each frame exactly (decoded from memory with WebCodecs, never a Blob or URL,
 *   under a production CSP), stepping one frame (← → ↑ ↓) and between the frames a task annotates
 *   at one frame per second (Page Up, Page Down), forwards and back past key frames; a jump while
 *   playing (an interval's start, a step) pauses and stays on its frame;
 * - jumps of a second or ten, J, and a typed frame or timecode land on their frames;
 * - phases started at two frames show on the timeline, whose markers move by one frame with the
 *   keys and by dragging (never past their neighbour), change label and go from their menu;
 * - a box drawn on an annotated frame (refused on the others) and an interval marked at two frames
 *   autosave, and after a reload sit on the same frames;
 * - masks painted on two annotated frames are two annotations, each shown on its own frame only,
 *   and come back after a reload;
 * - the export holds the video without its metadata, the task tables the box's frame and track,
 *   the interval and the phases, and the masks as an image sequence (one PNG per frame);
 * - a box followed through the video: copied to a later frame and moved, it shows interpolated on
 *   the frames between, where moving it makes a keyframe of the same track, and held after its
 *   last keyframe until marked out of view there; a frame's mask is copied from the previous
 *   one, and undone;
 * - a processor's propagation (a mask per annotated frame, one job, through the SDK) starts the
 *   reader's masks on every frame at once, but on a frame they already painted, as one undo step,
 *   and an address naming a frame (a statistics hard example's link) opens the video on it;
 * - a mask interpolated from an earlier frame's onto the frames between, as one undo step.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { pixelGeometry, writeLabelmap } from "../../../packages/cornerstone/src/labelmapFile.ts";
import { ok } from "../../../scripts/seed/client.ts";
import { expectNoViolations } from "./axe.ts";
import { WEB_URL } from "./env.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotate,
  chooseExportSelection,
  expectSynced,
  openPanel,
  showTask,
  signInWithOtp,
  submitByLeaving,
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

const NOT_ANNOTATED =
  "Not an annotation frame: Shift+F goes to the nearest, Page Up or Page Down to the next.";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "lap",
      plugin: "ygg.video@1",
      name: "Laparoscopy",
      formats: ["mp4", "webm"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "surgery", name: "Surgery" }] },
  tasks: [
    {
      id: "tools",
      name: "Instruments",
      type: "ygg.geometry.box@1",
      level: "series",
      modality: "lap",
      frameRate: 1,
      config: { labels: [{ id: "grasper", name: "Grasper", color: "#30A46C" }] },
    },
    {
      id: "phases",
      name: "Phases",
      type: "ygg.temporal.interval@1",
      level: "series",
      modality: "lap",
      config: { labels: [{ id: "dissection", name: "Dissection", color: "#E5484D" }] },
    },
    {
      id: "stages",
      name: "Stages",
      type: "ygg.temporal.phases@1",
      level: "series",
      modality: "lap",
      config: {
        labels: [
          { id: "prep", name: "Preparation", color: "#0091FF" },
          { id: "cut", name: "Cutting", color: "#E5484D" },
        ],
      },
    },
    {
      id: "tissue",
      name: "Tissue",
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "lap",
      frameRate: 1,
      config: { labels: [{ id: "liver", name: "Liver", color: "#0091FF" }] },
    },
    {
      id: "objects",
      name: "Tracked instruments",
      type: "ygg.geometry.box@1",
      level: "series",
      modality: "lap",
      config: { labels: [{ id: "hook", name: "Hook", color: "#F76B15" }] },
    },
    {
      id: "organs",
      name: "Organs",
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "lap",
      frameRate: 1,
      config: { labels: [{ id: "gallbladder", name: "Gallbladder", color: "#30A46C" }] },
    },
    {
      id: "vessels",
      name: "Vessels",
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "lap",
      config: { labels: [{ id: "artery", name: "Artery", color: "#E5484D" }] },
    },
  ],
  processors: [
    {
      id: "propagator",
      trigger: "manual",
      access: "per-job",
      outputs: [{ output: "organs", task: "organs" }],
    },
  ],
});

/** A propagation (as SAM2-video's): one job writing a mask per annotated frame. */
const PROPAGATOR = {
  id: "ygg.propagator",
  version: "1.0.0",
  name: "Propagator",
  inputs: { level: "series", modalities: ["ygg.video@1"] },
  outputs: [{ id: "organs", type: "ygg.segmentation.labelmap@1", labels: ["gallbladder"] }],
  triggers: ["manual"],
  access: "per-job",
};

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";
const VIDEO = readFileSync(
  new URL("../../../packages/deid/tests/video/frames.mp4", import.meta.url),
);
const IDENTIFYING = ["Rossi", "Bianchi", "Ospedale", "Lavf"];

let project: FreshProject;
let series = "";

/** The red of frame `n` (luma 8n, limited range): what the decoder gives back, within rounding. */
const expectedRed = (n: number) => Math.max(0, Math.min(255, 1.164 * (8 * n - 16)));

/** The frame on screen and its red at the image's centre. */
async function frameShown(page: Page): Promise<{ index: number; red: number }> {
  const hook = viewerHook(page, series);
  return { index: await hook.index(), red: (await hook.imageValues([32, 24]))[0] ?? -1 };
}

async function expectFrame(page: Page, n: number): Promise<void> {
  await expect
    .poll(async () => {
      const { index, red } = await frameShown(page);
      return index === n && Math.abs(red - expectedRed(n)) <= 6;
    })
    .toBe(true);
}

const viewerReady = (page: Page) =>
  expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });

const saved = (page: Page) => expectSynced(page);

async function drag(page: Page, from: [number, number], to: [number, number]) {
  const hook = viewerHook(page, series);
  const [x0, y0] = await hook.clientPointOfImage(from);
  const [x1, y1] = await hook.clientPointOfImage(to);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: 8 });
  await page.mouse.up();
}

/** Presses the primary button at pixel `at` of the frame on screen: one brush dab. */
async function dab(page: Page, at: [number, number]) {
  const [x, y] = await viewerHook(page, series).clientPointOfImage(at);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 1, y, { steps: 2 });
  await page.mouse.up();
}

/** The mask layer's opacity at pixel `at` of the frame on screen. */
const maskAlpha = async (page: Page, at: [number, number]) =>
  (await viewerHook(page, series).labelmapImage(at))[3];

async function openSeries(page: Page): Promise<void> {
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);
  await viewerReady(page);
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  ({ project } = await FreshProject.createActive("video", MANIFEST, ["Modena"]));
});

test("upload a video, step through its frames, draw at one frame per second, mark an interval, reload", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);
  const root = testInfo.outputPath("video");
  mkdirSync(`${root}/LAP-001`, { recursive: true });
  writeFileSync(`${root}/LAP-001/clip.mp4`, VIDEO);
  // An AVI beside it: refused with a message to convert it first, never transcoded (owner).
  const avi = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("AVI LIST")]);
  writeFileSync(`${root}/LAP-001/old.avi`, avi);

  await test.step("upload through the real ingest: flagged, then uploaded", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-upload"]').click();
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-folder"]').click();
    await (await chooser).setFiles(root);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText(
      "1 file, 1 left out: 1 series",
    );
    const refused = page.locator('[data-guide="upload-rejected-reason"]');
    await expect(refused).toHaveCount(1);
    await expect(refused).toHaveAttribute("data-reason", "avi");
    await expect(refused).toContainText("1 AVI file not supported. Convert to MP4 or WebM");
    await expect(refused).toContainText("old.avi");
    await page.getByRole("textbox", { name: "Pseudonym" }).fill("LAP-001");
    const status = page.locator('[data-guide="upload-status"]');
    await page.locator('[data-guide="upload-review"]').click();
    await expect(status).toHaveAttribute("data-phase", "review");
    const reviewed = page.locator('[data-guide="upload-review-series"]');
    await expect(reviewed).toHaveAttribute("data-state", "done", { timeout: 60_000 });
    await expect(reviewed).toContainText("Videos may show faces or burned-in names");
    await expectNoViolations(page);
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete.", { timeout: 120_000 });
  });

  await test.step("the stored video lost its metadata and lists its frames", async () => {
    await page.goto("/");
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-workspace"]').click();
    await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
    for (const kind of ["patient", "study", "group"]) {
      // A patient with one study lists no study; a modality with one series has no folder.
      const row = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`).first();
      if ((await row.count()) > 0) await row.getByRole("button").click();
    }
    await page.locator('[data-guide="worklist-series"]').first().click();
    await expect(page).toHaveURL(/item=/);
    series = new URL(page.url()).searchParams.get("item") ?? "";
    expect(series).not.toBe("");
    const [asset] = await project.assetsOf(series);
    expect(asset?.meta).toMatchObject({
      format: "mp4",
      mediaType: "video/mp4",
      video: { width: 64, height: 48, frames: 30, duration: 3, frameRate: 10 },
    });
    const text = Buffer.from(asset?.bytes ?? new Uint8Array()).toString("latin1");
    expect(IDENTIFYING.filter((word) => text.includes(word))).toEqual([]);
    expect(asset?.bytes.length).toBe(VIDEO.length);
  });

  await openSeries(page);
  const viewer = page.locator('[data-guide="workspace-viewer"]');
  const time = page.locator('[data-guide="video-time"]');

  await test.step("each frame exactly: one at a time, and at one frame per second", async () => {
    await expect(time).toHaveText("0:00.000 / 0:03.000 · frame 1 of 30");
    // In View mode nothing is annotated: no rate note. Page Down jumps ten frames (one second
    // here), as it does through any stack.
    await expect(page.locator('[data-guide="video-rate-note"]')).toHaveCount(0);
    await expectFrame(page, 0);
    await viewer.hover();
    await page.keyboard.press("PageDown");
    await expectFrame(page, 10);
    await expect(time).toHaveText("0:01.000 / 0:03.000 · frame 11 of 30");
    await page.keyboard.press("ArrowDown");
    await expectFrame(page, 11);
    await page.keyboard.press("ArrowRight");
    await expectFrame(page, 12);
    await page.keyboard.press("ArrowLeft");
    await expectFrame(page, 11);
    await page.keyboard.press("PageDown");
    await expectFrame(page, 21);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expectFrame(page, 23);
    // Back past two key frames: decoded again from frame 0.
    await viewerHook(page, series).setIndex(3);
    await expectFrame(page, 3);
    await page.keyboard.press("PageUp");
    await expectFrame(page, 0);
    await expectNoViolations(page);
  });

  await test.step("play from the start, then pause", async () => {
    // The previous step ended on the first frame.
    await expectFrame(page, 0);
    // The bar shows while the mouse is over it, and fades out away from it.
    const bar = page.locator('[data-guide="video-bar"]');
    await page.locator('[data-guide="workspace-viewer"]').hover({ position: { x: 20, y: 20 } });
    await expect(bar).toHaveAttribute("data-awake", "false");
    const play = page.locator('[data-guide="video-play"]');
    await play.hover();
    await expect(bar).toHaveAttribute("data-awake", "true");
    await play.click();
    await expect(play).toHaveAccessibleName("Pause");
    // Pause well before the 3 s video ends: once it has stopped on its last frame, the press would
    // start it over. Polling at its default backoff (up to 1 s apart) could be that late.
    await expect
      .poll(async () => (await frameShown(page)).index, { intervals: [50] })
      .toBeGreaterThan(5);
    await play.click();
    await expect(play).toHaveAccessibleName("Play");
    const paused = (await frameShown(page)).index;
    await page.waitForTimeout(500);
    expect((await frameShown(page)).index).toBe(paused);
    await expectFrame(page, paused);
  });

  await test.step("a box only on an annotated frame", async () => {
    // Annotation mode pauses the player and holds its frame: no playing, stepping still moves.
    await annotate(page);
    await expect(page.locator('[data-guide="video-play"]')).toBeDisabled();
    await expect(page.locator('[data-guide="video-play-hint"]')).toHaveText("Esc to play");
    await viewerHook(page, series).setIndex(4);
    await expectFrame(page, 4);
    await showTask(page, "Instruments");
    await viewer.hover();
    await page.keyboard.press("o");
    await expect(page.getByText(NOT_ANNOTATED)).toBeVisible();
    // The nearest annotation frame is one icon (or Shift+F) away.
    await expect(
      page.getByRole("button", { name: "Go to the nearest annotation frame" }),
    ).toBeVisible();
    await page.keyboard.press("PageDown");
    await expectFrame(page, 10);
    await expect(page.getByText(NOT_ANNOTATED)).toHaveCount(0);
    await drag(page, [10, 10], [40, 30]);
    await expect
      .poll(async () => (await drawnShapes(page, "stack")).shapes.map((s) => s.selector.frame))
      .toEqual([10]);
    // The tool down, then the box deselected: the arrow keys step the player again.
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  });

  await test.step("an interval from frame 11 to frame 21", async () => {
    // One task at a time: the temporal fields are the series' questions.
    await showTask(page, "Questions");
    const field = page.locator('[data-guide="task-phases"]');
    await expect(field.locator('[data-guide="temporal-position"]')).toHaveText(
      "Frame 11 · 0:01.000",
    );
    await field.getByRole("button", { name: "Start an interval here" }).click();
    await viewer.hover();
    await page.keyboard.press("PageDown");
    await expectFrame(page, 20);
    await field.locator('[data-guide="temporal-end"]').click();
    await expect(field.locator('[data-guide="temporal-interval-span"]')).toHaveText(
      "0:01.000 – 0:02.000 (frames 11–21)",
    );
    await saved(page);
  });

  await test.step("the server holds the box's frame and the interval", async () => {
    await expect
      .poll(
        async () => {
          const rows = await project.annotations(series);
          return rows
            .map(({ row, payload }) => ({
              task: row.task,
              body: payload.body,
              frame: (payload as { selector?: { frame?: number } }).selector?.frame,
            }))
            .sort((a, b) => a.task.localeCompare(b.task));
        },
        { timeout: 30_000 },
      )
      .toEqual([
        {
          task: "phases@1",
          body: {
            intervals: [{ label: "dissection", start: 10, end: 20, startTime: 1, endTime: 2 }],
          },
          frame: undefined,
        },
        {
          task: "tools@1",
          body: expect.objectContaining({ label: "grasper" }),
          frame: 10,
        },
      ]);
  });

  await test.step("jumps of seconds, J, and a typed frame or timecode", async () => {
    await expectFrame(page, 20);
    await page.locator('[data-guide="video-jump-1"]').click();
    await expectFrame(page, 10);
    await page.locator('[data-guide="video-jump+1"]').click();
    await expectFrame(page, 20);
    await page.locator('[data-guide="video-jump+10"]').click();
    await expectFrame(page, 29);
    await page.locator('[data-guide="video-jump-10"]').click();
    await expectFrame(page, 0);
    const goTo = async (text: string) => {
      await page.locator('[data-guide="video-goto"]').click();
      await page.getByRole("textbox", { name: "Frame or time" }).fill(text);
      await page.keyboard.press("Enter");
    };
    await goTo("6");
    await expectFrame(page, 5);
    await goTo("0:02.5");
    await expectFrame(page, 25);
    await expect(time).toHaveText("0:02.500 / 0:03.000 · frame 26 of 30");
    await page.locator('[data-guide="video-goto"]').click();
    await page.getByRole("textbox", { name: "Frame or time" }).fill("soon");
    await page.keyboard.press("Enter");
    await expect(page.locator('[data-guide="video-goto-invalid"]')).toHaveText(
      "Frame (125) or time (1:02.5).",
    );
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-guide="video-goto-field"]')).toHaveCount(0);
    await expectFrame(page, 25);
    // J goes back ten seconds (no tool of this project takes the key).
    await viewer.hover();
    await page.keyboard.press("j");
    await expectFrame(page, 0);
  });

  await test.step("phases on the timeline: started, nudged, dragged, relabelled, removed", async () => {
    await showTask(page, "Questions");
    const field = page.locator('[data-guide="task-stages"]');
    const goTo = async (text: string) => {
      await page.locator('[data-guide="video-goto"]').click();
      await page.getByRole("textbox", { name: "Frame or time" }).fill(text);
      await page.keyboard.press("Enter");
    };
    await goTo("4");
    await expectFrame(page, 3);
    await field.getByRole("button", { name: "Start Preparation here" }).click();
    await goTo("16");
    await expectFrame(page, 15);
    await field.locator('[data-guide="phases-label"]').getByRole("button").click();
    await page.getByRole("option", { name: "Cutting" }).click();
    await field.getByRole("button", { name: "Start Cutting here" }).click();
    await expect(field.locator('[data-guide="phases-span"]')).toHaveText([
      "0:00.300 – 0:01.500",
      "0:01.500 – 0:03.000",
    ]);
    const timeline = page.locator('[data-guide="timeline"]');
    await expect(timeline.locator('[data-guide="timeline-toggle"]')).toHaveText("Phases (2)");
    const prep = timeline.getByRole("slider", { name: "Stages: start of Preparation" });
    const cut = timeline.getByRole("slider", { name: "Stages: start of Cutting" });
    await expect(prep).toHaveAttribute("aria-valuetext", "Frame 4, 0:00.300");
    // ← → move a marker one frame, and the player follows it.
    await prep.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(prep).toHaveAttribute("data-frame", "5");
    await expectFrame(page, 5);
    // Never past its neighbour: Shift moves ten frames, stopped one after the previous marker.
    await cut.focus();
    await page.keyboard.press("Shift+ArrowLeft");
    await expect(cut).toHaveAttribute("data-frame", "6");
    await page.keyboard.press("Shift+ArrowRight");
    await expect(cut).toHaveAttribute("data-frame", "16");
    // Dragged towards the end.
    const box = await cut.boundingBox();
    const track = await cut.locator("..").boundingBox();
    if (!box || !track) throw new Error("no timeline");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(track.x + track.width * 0.8, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => Number(await cut.getAttribute("data-frame"))).toBeGreaterThan(20);
    // The menu: Preparation becomes Cutting, then the later Cutting goes.
    await prep.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Cutting" }).click();
    await expect(timeline.getByRole("slider", { name: "Stages: start of Cutting" })).toHaveCount(2);
    await timeline
      .getByRole("slider", { name: "Stages: start of Cutting" })
      .last()
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove" }).click();
    await expect(timeline.getByRole("slider")).toHaveCount(1);
    // Right-click on Preparation's track near its start starts a phase there.
    const prepTrack = timeline.locator('[data-guide="timeline-track"][data-label="prep"] > div');
    const trackBox = await prepTrack.boundingBox();
    if (!trackBox) throw new Error("no track");
    await page.mouse.click(trackBox.x + 1, trackBox.y + trackBox.height / 2, { button: "right" });
    await page.getByRole("menuitem", { name: "Start Preparation here" }).click();
    await expect(field.locator('[data-guide="phases-span"]')).toHaveText([
      "0:00.000 – 0:00.500",
      "0:00.500 – 0:03.000",
    ]);
    // Zoom in and out.
    await timeline.locator('[data-guide="timeline-zoom-in"]').click();
    await expect(timeline.locator('[data-guide="timeline-tracks"]')).toHaveAttribute(
      "data-zoom",
      "2",
    );
    await timeline.locator('[data-guide="timeline-zoom-out"]').click();
    await expect(timeline.locator('[data-guide="timeline-tracks"]')).toHaveAttribute(
      "data-zoom",
      "1",
    );
    await saved(page);
    await expect
      .poll(
        async () =>
          (await project.annotations(series))
            .filter(({ row }) => row.task === "stages@1")
            .map(({ payload }) => payload.body),
        { timeout: 30_000 },
      )
      .toEqual([
        {
          markers: [
            { label: "prep", time: 0, frame: 0 },
            { label: "cut", time: 0.5, frame: 5 },
          ],
          duration: 3,
          frames: 30,
        },
      ]);
    await expectNoViolations(page);
    // Back where the masks start.
    await goTo("21");
    await expectFrame(page, 20);
  });

  await test.step("masks on two annotated frames, each on its own frame only", async () => {
    await showTask(page, "Tissue");
    const tissue = page.locator('[data-guide="task-tissue"]');
    // The interval step ended on frame 20, an annotated frame.
    await expectFrame(page, 20);
    await expect(tissue.locator('[data-guide="labelmap-frame"]')).toHaveText("Mask of frame 21");
    await tissue.locator('[data-guide="labelmap-label-liver"]').click();
    await dab(page, [16, 16]);
    await expect.poll(() => maskAlpha(page, [16, 16])).toBeGreaterThan(50);
    await viewerHook(page, series).setIndex(10);
    await expectFrame(page, 10);
    await expect(tissue.locator('[data-guide="labelmap-frame"]')).toHaveText("Mask of frame 11");
    await expect.poll(() => maskAlpha(page, [16, 16])).toBe(0);
    await dab(page, [48, 32]);
    await expect.poll(() => maskAlpha(page, [48, 32])).toBeGreaterThan(50);
    // Between annotated frames: no mask, and none to paint.
    await viewerHook(page, series).setIndex(11);
    await expectFrame(page, 11);
    await expect(tissue.locator('[data-guide="labelmap-unavailable"]')).toHaveText(
      "Annotated frames only (Page Up/Down).",
    );
    await expect.poll(() => maskAlpha(page, [48, 32])).toBe(0);
    await expect(tissue.locator('[data-guide="labelmap-frame-count"]')).toHaveText(
      "2 frames with a mask",
    );
    await tissue.locator('[data-guide="labelmap-frame-previous"]').click();
    await expectFrame(page, 10);
    await expect.poll(() => maskAlpha(page, [48, 32])).toBeGreaterThan(50);
    await expectSynced(page);
    await expect
      .poll(
        async () =>
          (await project.annotations(series))
            .filter(({ row }) => row.task === "tissue@1")
            .map(({ row, payload }) => [
              row.frame,
              (payload as { selector?: { frame?: number } }).selector?.frame,
            ])
            .sort(),
        { timeout: 30_000 },
      )
      .toEqual([
        [10, 10],
        [20, 20],
      ]);
    await expectNoViolations(page);
  });

  await test.step("after a reload, the box and the interval sit on the same frames", async () => {
    await page.reload();
    await unlockHere(page);
    await viewerReady(page);
    // The address kept the frame the player showed (from 1), so the reload opens on it.
    expect(new URL(page.url()).searchParams.get("frame")).toBe("11");
    await expectFrame(page, 10);
    await showTask(page, "Questions");
    const field = page.locator('[data-guide="task-phases"]');
    await expect(field.locator('[data-guide="temporal-interval-span"]')).toHaveText(
      "0:01.000 – 0:02.000 (frames 11–21)",
    );
    await field.getByRole("button", { name: "Show the end of Dissection" }).click();
    await expectFrame(page, 20);
    await field.getByRole("button", { name: "Show the start of Dissection" }).click();
    await expectFrame(page, 10);
    await expect
      .poll(async () => (await drawnShapes(page, "stack")).shapes.map((s) => s.selector.frame))
      .toEqual([10]);
    await viewer.hover();
    await page.keyboard.press("ArrowDown");
    await expectFrame(page, 11);
    expect((await drawnShapes(page, "stack")).shapes).toEqual([]);
    await expectNoViolations(page);
    // A jump while playing pauses and lands on its frame: the interval's start, then a step. The
    // player plays outside annotation mode, where the interval is in the side bar's Answers.
    await page.locator('[data-guide="view-mode"]').click();
    await openPanel(page, "answers");
    // The steps and jumps made while annotating are in the session's process log (spec §12).
    await expect
      .poll(
        async () =>
          (await project.logEvents()).some(
            (event) => event.type === "navigate" && event.what === "frame",
          ),
        { timeout: 30_000 },
      )
      .toBe(true);
    const play = page.locator('[data-guide="video-play"]');
    await play.click();
    await expect(play).toHaveAccessibleName("Pause");
    await expect.poll(async () => (await frameShown(page)).index).toBeGreaterThan(13);
    await field.getByRole("button", { name: "Show the start of Dissection" }).click();
    await expect(play).toHaveAccessibleName("Play");
    await expectFrame(page, 10);
    await page.waitForTimeout(500);
    await expectFrame(page, 10);
    await play.click();
    await expect.poll(async () => (await frameShown(page)).index).toBeGreaterThan(12);
    await viewer.hover();
    await page.keyboard.press("ArrowDown");
    await expect(play).toHaveAccessibleName("Play");
    // The step lands once the frame being decoded is on screen; then nothing moves.
    await page.waitForTimeout(300);
    const stepped = (await frameShown(page)).index;
    await page.waitForTimeout(500);
    await expectFrame(page, stepped);
    // The masks came back on their frames (view mode: every task shows).
    const tissue = page.locator('[data-guide="task-tissue"]');
    await expect(tissue.locator('[data-guide="labelmap-frame-count"]')).toHaveText(
      "2 frames with a mask",
    );
    // From between the two, the next frame with a mask is the second.
    await viewerHook(page, series).setIndex(12);
    await expectFrame(page, 12);
    await tissue.locator('[data-guide="labelmap-frame-next"]').click();
    await expectFrame(page, 20);
    await expect.poll(() => maskAlpha(page, [16, 16])).toBeGreaterThan(50);
    await expect.poll(() => maskAlpha(page, [48, 32])).toBe(0);
    // Submitted, so the export (which leaves drafts out) takes them: both masks at once.
    // Leaving annotation mode to play submitted the sections on screen; the rest here.
    await annotate(page);
    await submitByLeaving(page, { stay: true });
    await expect
      .poll(
        async () =>
          (await project.annotations(series)).filter(({ row }) => row.status !== "submitted"),
        { timeout: 30_000 },
      )
      .toEqual([]);
  });

  expect(await leaks(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("the export holds the video without its metadata, and the frames in its tables", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-releases"]').click();
  await expect(page.locator('[data-guide="export-page"]')).toBeVisible();
  await page.locator('[data-guide="export-register-bundled-open"]').click();
  const dialog = page.locator('[data-guide="export-register-bundled"]');
  await dialog.locator('[data-guide="export-register-submit"]').click();
  await expect(dialog.getByRole("status")).toContainText("Registered.");
  await dialog.locator('[data-guide="export-register-done"]').click();
  await chooseExportSelection(page);
  await expect(page.locator('[data-guide="export-tree-patient"]')).toHaveCount(1, {
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "Select all shown" }).click();
  const tasks: Locator = page.locator('[data-guide="export-task"]');
  for (const name of ["Instruments", "Phases", "Stages", "Tissue"]) {
    await tasks.getByText(name, { exact: true }).click();
    await expect(tasks.getByRole("checkbox", { name, exact: true })).toBeChecked();
  }
  await page.locator('[data-guide="export-card"]').getByLabel("Title").fill("Video");
  await page.locator('[data-guide="export-licence"]').getByRole("textbox").fill("CC BY 4.0");
  await page.getByRole("button", { name: /^Export 1 patient, .* and 5 annotations$/ }).click();
  await expect(page.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });
  const exports = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/exports", {
      params: { path: { project_id: project.id } },
    }),
    "listing exports",
  );
  const exportId = exports.items[0]?.id ?? "";
  const row = page.locator(`[data-guide="export-row"][data-export="${exportId}"]`);
  await expect(row).toHaveAttribute("data-status", "ready", { timeout: 150_000 });
  await row.locator('[data-guide="export-copy-link"]').click();
  const link = await page
    .getByRole("dialog")
    .locator('[data-guide="export-link-value"] input')
    .inputValue();
  const token = link.split("/x/")[1] ?? "";
  const response = await fetch(`${WEB_URL}/x/${token}/1`, { redirect: "follow" });
  expect(response.status).toBe(200);
  const path = testInfo.outputPath("video.zip");
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  const script =
    "import csv, io, json, sys, zipfile\n" +
    "z = zipfile.ZipFile(sys.argv[1])\n" +
    "videos = [n for n in z.namelist() if n.endswith('.mp4')]\n" +
    "frames = sorted(n for n in z.namelist() if n.startswith('frames/') and n.endswith('.png'))\n" +
    "print(json.dumps({'videos': {n: z.read(n).decode('latin1') for n in videos},\n" +
    "  'frames': [[n, z.read(n)[:8].hex(), json.loads(z.read(n[:-4] + '.json'))] for n in frames],\n" +
    "  'tables': {n: list(csv.DictReader(io.StringIO(z.read(n).decode())))\n" +
    "  for n in z.namelist() if n.startswith('tables/tasks/') and n.endswith('.csv')}}))\n";
  const { videos, tables, frames } = JSON.parse(
    execFileSync("python3", ["-c", script, path], { encoding: "utf8", maxBuffer: 1 << 26 }),
  ) as {
    videos: Record<string, string>;
    tables: Record<string, Record<string, string>[]>;
    frames: [string, string, { frame: number; width: number; height: number }][];
  };
  // The masks as an image sequence: one PNG per annotated frame, in frame order.
  expect(frames.map(([name]) => name.split("/").pop())).toEqual(["000010.png", "000020.png"]);
  for (const [, signature, sidecar] of frames) {
    expect(signature).toBe("89504e470d0a1a0a");
    expect(sidecar).toMatchObject({ width: 64, height: 48 });
  }
  expect(frames.map(([, , sidecar]) => sidecar.frame)).toEqual([10, 20]);
  const [video] = Object.values(videos);
  expect(video?.length).toBe(VIDEO.length);
  expect(IDENTIFYING.filter((word) => video?.includes(word))).toEqual([]);
  const box = tables["tables/tasks/tools.csv"]?.[0];
  expect(box).toMatchObject({ shape: "Box", frame: "10" });
  // A box naming no track starts the one of its own ID.
  expect(box?.track).toBe(box?.annotation);
  const phases = tables["tables/tasks/phases.csv"]?.[0] ?? {};
  expect(phases["intervals.count"]).toBe("1");
  expect(JSON.parse(phases.intervals ?? "[]")).toEqual([
    {
      label: "dissection",
      name: "Dissection",
      start: 10,
      end: 20,
      startTime: 1,
      endTime: 2,
    },
  ]);
  const stages = tables["tables/tasks/stages.csv"]?.[0] ?? {};
  expect(stages["phases.count"]).toBe("2");
  expect(JSON.parse(stages.phases ?? "[]")).toEqual([
    { label: "prep", name: "Preparation", start: 0, end: 0.5, startFrame: 0, endFrame: 4 },
    { label: "cut", name: "Cutting", start: 0.5, end: 3, startFrame: 5, endFrame: 29 },
  ]);
});

test("a box followed through the video, and a mask copied from the previous frame", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await openSeries(page);
  await annotate(page);
  await showTask(page, "Tracked instruments");
  const objects = page.locator('[data-guide="task-objects"]');
  // The boxes on screen, to the nearest pixel (the pointer lands within a pixel's width).
  const boxes = async () =>
    (await drawnShapes(page, "stack")).shapes
      .filter((shape) => shape.task === "objects")
      .map(({ selector }) => ({
        ...selector,
        geometry: {
          type: selector.geometry.type,
          min: (selector.geometry.min ?? []).map(Math.round),
          max: (selector.geometry.max ?? []).map(Math.round),
        },
      }));
  const interpolated = page.locator(
    '[data-guide="shape-overlay"][data-view="stack"] [data-guide="shape"][data-interpolated]',
  );

  await test.step("a box on frame 6, copied to frame 16 and moved there", async () => {
    await viewerHook(page, series).setIndex(5);
    await expectFrame(page, 5);
    await objects.locator('[data-guide="shape-label-hook"]').click();
    await drag(page, [10, 10], [30, 30]);
    await expect.poll(async () => (await boxes()).map((s) => s.frame)).toEqual([5]);
    // The tool down; the box stays selected.
    await page.keyboard.press("Escape");
    await viewerHook(page, series).setIndex(15);
    await expectFrame(page, 15);
    const copy = objects.locator('[data-guide="shape-copy-frame"]');
    await expect(copy).toHaveText("Copy shape from frame 6");
    await copy.click();
    await expect
      .poll(boxes)
      .toEqual([
        { space: "pixel", frame: 15, geometry: { type: "Box", min: [10, 10], max: [30, 30] } },
      ]);
    // Its track has a keyframe here now: nothing left to copy.
    await expect(copy).toHaveCount(0);
    await drag(page, [20, 20], [30, 24]);
    await expect
      .poll(async () => (await boxes())[0]?.geometry)
      .toEqual({ type: "Box", min: [20, 14], max: [40, 34] });
  });

  await test.step("between the keyframes, the box interpolated; moved, a keyframe", async () => {
    await viewerHook(page, series).setIndex(10);
    await expectFrame(page, 10);
    await expect(interpolated).toHaveCount(1);
    await expect
      .poll(boxes)
      .toEqual([
        { space: "pixel", frame: 10, geometry: { type: "Box", min: [15, 12], max: [35, 32] } },
      ]);
    await drag(page, [25, 22], [25, 30]);
    await expect(interpolated).toHaveCount(0);
    await expect
      .poll(async () => (await boxes())[0]?.geometry)
      .toEqual({ type: "Box", min: [15, 20], max: [35, 40] });
    // Before the first keyframe: nothing.
    await viewerHook(page, series).setIndex(2);
    await expectFrame(page, 2);
    await expect.poll(boxes).toEqual([]);
  });

  await test.step("after the last keyframe, the box held; marked out of view there", async () => {
    await viewerHook(page, series).setIndex(20);
    await expectFrame(page, 20);
    await expect(interpolated).toHaveCount(1);
    await expect
      .poll(boxes)
      .toEqual([
        { space: "pixel", frame: 20, geometry: { type: "Box", min: [20, 14], max: [40, 34] } },
      ]);
    const [x, y] = await viewerHook(page, series).clientPointOfImage([30, 24]);
    await page.mouse.click(x, y);
    const out = objects.locator('[data-guide="shape-out-of-view"]');
    await expect(out).toHaveText("Out of view from here");
    await out.click();
    await expect.poll(boxes).toEqual([]);
    await expect(objects.locator('[data-guide="shape-outside"]')).toHaveCount(1);
    // Nor later.
    await viewerHook(page, series).setIndex(25);
    await expectFrame(page, 25);
    await expect.poll(boxes).toEqual([]);
    await viewerHook(page, series).setIndex(20);
    await expectFrame(page, 20);
    await expectSynced(page);
    // On the server: four keyframes of one track, named by the first one's ID, the last one
    // out of view.
    await expect
      .poll(
        async () => {
          const rows = (await project.annotations(series)).filter(
            ({ row }) => row.task === "objects@1",
          );
          const frameOf = (payload: unknown) =>
            (payload as { selector?: { frame?: number } }).selector?.frame ?? -1;
          rows.sort((a, b) => frameOf(a.payload) - frameOf(b.payload));
          const first = rows[0]?.row.id;
          return rows.map(({ payload }) => [
            frameOf(payload),
            (payload as { track?: string }).track === undefined
              ? "own"
              : (payload as { track?: string }).track === first
                ? "first"
                : "other",
            (payload as { outside?: boolean }).outside === true,
          ]);
        },
        { timeout: 30_000 },
      )
      .toEqual([
        [5, "own", false],
        [10, "first", false],
        [15, "first", false],
        [20, "first", true],
      ]);
    await expectNoViolations(page);
  });

  await test.step("the mask of frame 21 copied from frame 11, then undone", async () => {
    await showTask(page, "Tissue");
    const tissue = page.locator('[data-guide="task-tissue"]');
    await expect(tissue.locator('[data-guide="labelmap-frame"]')).toHaveText("Mask of frame 21");
    await expect.poll(() => maskAlpha(page, [16, 16])).toBeGreaterThan(50);
    await expect.poll(() => maskAlpha(page, [48, 32])).toBe(0);
    const copy = tissue.locator('[data-guide="labelmap-copy-frame"]');
    await expect(copy).toHaveText("Copy mask from frame 11");
    await copy.click();
    await expect.poll(() => maskAlpha(page, [48, 32])).toBeGreaterThan(50);
    await expect.poll(() => maskAlpha(page, [16, 16])).toBe(0);
    await page.locator('[data-guide="workspace-viewer"]').hover();
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => maskAlpha(page, [16, 16])).toBeGreaterThan(50);
    await expect.poll(() => maskAlpha(page, [48, 32])).toBe(0);
    await expectSynced(page);
  });

  await test.step("a mask interpolated from frame 23 to frame 29, then undone", async () => {
    // Every frame annotated: two dabs a little apart, on frames 23 and 29, past the box
    // marked out of view (its shape would take the pointer).
    await showTask(page, "Vessels");
    const vessels = page.locator('[data-guide="task-vessels"]');
    const artery = vessels.locator('[data-guide="labelmap-label-artery"]');
    await viewerHook(page, series).setIndex(22);
    await expectFrame(page, 22);
    await artery.click();
    await dab(page, [20, 20]);
    await expect.poll(() => maskAlpha(page, [20, 20])).toBeGreaterThan(50);
    await viewerHook(page, series).setIndex(28);
    await expectFrame(page, 28);
    await dab(page, [26, 20]);
    await expect.poll(() => maskAlpha(page, [26, 20])).toBeGreaterThan(50);
    const interpolate = vessels.locator('[data-guide="labelmap-interpolate-frames"]');
    await expect(interpolate).toHaveText("Interpolate from frame 23");
    await interpolate.click();
    await expect(vessels.locator('[data-guide="labelmap-note"]')).toHaveText(
      "Frames interpolated.",
    );
    // Frames 23 to 29.
    await expect(vessels.locator('[data-guide="labelmap-frame-count"]')).toHaveText(
      "7 frames with a mask",
    );
    await viewerHook(page, series).setIndex(25);
    await expectFrame(page, 25);
    await expect.poll(() => maskAlpha(page, [23, 20])).toBeGreaterThan(50);
    await page.locator('[data-guide="workspace-viewer"]').hover();
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => maskAlpha(page, [23, 20])).toBe(0);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(() => maskAlpha(page, [23, 20])).toBeGreaterThan(50);
    // The brush down.
    await artery.click();
    await expectSynced(page);
  });

  expect(errors).toEqual([]);
});

test("a propagation's masks start the reader's on every frame at once", async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(enableViewerHooks);
  await project.registerProcessor("propagator", PROPAGATOR);
  const [video] = await project.assetsOf(series);
  if (!video) throw new Error("the series has no video");
  // The gallbladder (value 3) at the top centre of frames 1, 11 and 21.
  const voxels = new Uint8Array(64 * 48);
  for (let y = 4; y < 12; y++) for (let x = 28; x < 36; x++) voxels[x + 64 * y] = 3;
  const plaintext = await writeLabelmap({ geometry: pixelGeometry(64, 48), voxels });
  await project.proposeFrames(
    test.info().outputPath("propagation.json"),
    "organs@1",
    series,
    video.id,
    [0, 10, 20].map((frame) => ({
      frame,
      plaintext,
      segments: [{ value: 3, label: "gallbladder" }],
    })),
  );

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await openSeries(page);
  await annotate(page);
  await showTask(page, "Organs");
  const organs = page.locator('[data-guide="task-organs"]');
  const accept = organs.locator('[data-guide="labelmap-proposal-accept"]');

  await test.step("the reader paints frame 21 first, on the job's mask of it", async () => {
    await viewerHook(page, series).setIndex(20);
    await expectFrame(page, 20);
    await expect(organs.locator('[data-guide="labelmap-frame"]')).toHaveText("Mask of frame 21");
    await expect(organs.locator('[data-guide="proposal"]')).toHaveCount(1);
    await organs.locator('[data-guide="labelmap-label-gallbladder"]').click();
    await dab(page, [50, 20]);
    await expect.poll(() => maskAlpha(page, [50, 20])).toBeGreaterThan(50);
    await expect.poll(() => maskAlpha(page, [32, 8])).toBeGreaterThan(50);
    // The brush down.
    await organs.locator('[data-guide="labelmap-label-gallbladder"]').click();
    await expectSynced(page);
  });

  await test.step("the job's masks are accepted on the other frames at once", async () => {
    await viewerHook(page, series).setIndex(0);
    await expectFrame(page, 0);
    await expect(organs.locator('[data-guide="labelmap-frame"]')).toHaveText("Mask of frame 1");
    await expect(accept).toHaveText("Accept");
    await expect(
      organs.locator('[data-guide="labelmap-proposal-classes"] [data-label="gallbladder"] input'),
    ).toBeChecked();
    // The job's masks show by default: hidden on every frame, so that undo shows the frames
    // empty again.
    const show = organs.locator('[data-guide="proposal"] [data-guide="labelmap-proposal-show"]');
    await expect(show).toHaveAttribute("aria-pressed", "true");
    await show.click();
    await expect(show).toHaveAttribute("aria-pressed", "false");
    await accept.click();
    await expect(accept).toHaveCount(0);
    await expect(organs.locator('[data-guide="labelmap-frame-count"]')).toHaveText(
      "3 frames with a mask",
    );
    await expect.poll(() => maskAlpha(page, [32, 8])).toBeGreaterThan(50);
    // One undo step clears every frame started, and redo starts them again.
    await page.locator('[data-guide="workspace-viewer"]').hover();
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => maskAlpha(page, [32, 8])).toBe(0);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(() => maskAlpha(page, [32, 8])).toBeGreaterThan(50);
    await expectSynced(page);
    // On the server: each made from the job's mask of its frame.
    await expect
      .poll(
        async () => {
          const rows = (await project.annotations(series))
            .map(({ row }) => row)
            .filter((row) => row.task === "organs@1");
          const frameOf = new Map(rows.map((row) => [row.id, row.frame]));
          return rows
            .filter((row) => row.provenance.actor.id === project.admin.userId)
            .map((row) => [
              row.frame,
              (row.provenance.derivedFrom ?? []).map((id) => frameOf.get(id)),
            ])
            .sort(([a], [b]) => Number(a) - Number(b));
        },
        { timeout: 30_000 },
      )
      .toEqual([
        [0, [0]],
        [10, [10]],
        [20, [20]],
      ]);
    await expectNoViolations(page);
  });

  await test.step("frame 21 keeps the reader's mask", async () => {
    await viewerHook(page, series).setIndex(10);
    await expectFrame(page, 10);
    await expect.poll(() => maskAlpha(page, [32, 8])).toBeGreaterThan(50);
    await viewerHook(page, series).setIndex(20);
    await expectFrame(page, 20);
    await expect.poll(() => maskAlpha(page, [50, 20])).toBeGreaterThan(50);
    // The job's mask of frame 21 is a proposal still, hidden with the job's others: what is
    // drawn there is the reader's copy of it.
    const show = organs.locator('[data-guide="proposal"] [data-guide="labelmap-proposal-show"]');
    await expect(show).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => maskAlpha(page, [32, 8])).toBeGreaterThan(50);
  });

  await test.step("an address with a frame opens the video on it", async () => {
    // As a hard example of a video's frame links it from the statistics page.
    // The address counts frames from 1, as the player does: frame 11 is index 10.
    await page.goto(`/projects/${project.id}/workspace?item=${series}&asset=${video.id}&frame=11`);
    await unlockHere(page);
    await viewerReady(page);
    await expectFrame(page, 10);
  });

  expect(errors).toEqual([]);
});
