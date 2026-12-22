/**
 * Smart segment through a video (frame results, contracts 1.55.0), with the SDK's stand-in
 * tracker (`sdk/python-processor/examples/region-grow`, `region_grow:handle_frames`,
 * `descriptor-frames.json`: a point adds a square, a box adds itself, the same on every frame) on
 * the 64 × 48 MP4 of 30 frames at 10 frames per second (`packages/deid/tests/video/frames.mp4`).
 *
 * The video's per-frame mask task (asset level, one frame per second annotated: frames 1, 11
 * and 21) is bound to the processor. On screen in annotation mode, it opens a session; S arms
 * the tool; a box on frame 1 shows the object on every frame (frame 21 too); a right click takes
 * part of it away and Backspace takes that back; Escape starts over; Enter keeps the object in
 * the reader's mask of each annotated frame (three masks, made at once), as one undo step.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { deidentifyMp4 } from "../../../packages/deid/src/video/index.ts";
import { expectNoViolations } from "./axe.ts";
import { API_PORT } from "./env.ts";
import { type E2eDescriptor, FreshProject } from "./fresh.ts";
import {
  annotate,
  expectSynced,
  showTask,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

const root = new URL("../../..", import.meta.url).pathname;
const EXAMPLE = `${root}sdk/python-processor/examples/region-grow`;
const DESCRIPTOR_FILE = `${EXAMPLE}/descriptor-frames.json`;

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
      id: "organs",
      name: "Organs",
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "lap",
      frameRate: 1,
      config: { labels: [{ id: "liver", name: "Liver", color: "#0091FF" }] },
    },
  ],
  processors: [
    {
      id: "tracker",
      trigger: "interactive",
      access: "per-job",
      outputs: [{ output: "mask", task: "organs" }],
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/** A repository file, in a buffer of its own. */
const fixture = (path: string) =>
  new Uint8Array(readFileSync(new URL(`../../../${path}`, import.meta.url)));

test("smart segment through a video: one object on every frame, kept on each annotated frame", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });
  await page.addInitScript(enableViewerHooks);

  const { project, sites } = await FreshProject.createActive("video-assist", MANIFEST, ["Modena"]);
  const video = await deidentifyMp4(fixture("packages/deid/tests/video/frames.mp4"));
  const { codec, samples, duration } = video.track;
  const { series } = await project.createSeries(
    sites.get("Modena") ?? "",
    "VSS-001",
    "lap",
    "ygg.video@1",
  );
  const assetId = await project.uploadAsset(series, video.bytes, {
    kind: "asset",
    format: "mp4",
    mediaType: "video/mp4",
    video: {
      width: video.track.width,
      height: video.track.height,
      codec,
      frames: samples.length,
      duration,
      frameRate: samples.length / duration,
    },
  });
  const bytes = readFileSync(DESCRIPTOR_FILE);
  await project.registerProcessor(
    "tracker",
    JSON.parse(bytes.toString("utf8")) as E2eDescriptor,
    undefined,
    bytes,
  );
  const keys = testInfo.outputPath("processor-keys.json");
  const settings = project.processorSettings(keys);
  const work = testInfo.outputPath("work");
  mkdirSync(work, { recursive: true });
  const { api } = project.admin.session;
  const jobs = async () =>
    (
      await api.GET("/v1/projects/{project_id}/jobs", {
        params: { path: { project_id: project.id } },
      })
    ).data?.items ?? [];
  const masks = async () =>
    (await project.annotations(series))
      .map(({ row }) => row)
      .filter((row) => row.task === "organs@1" && row.deletedAt === null);

  let log = "";
  const processor: ChildProcess = spawn(
    "uv",
    ["run", "ygg-processor", "serve", "region_grow:handle_frames", "--wait", "5"],
    {
      cwd: EXAMPLE,
      env: {
        ...process.env,
        YGG_PROCESSOR_URL: `http://127.0.0.1:${API_PORT}`,
        YGG_PROCESSOR_ID: settings.id,
        YGG_PROCESSOR_TOKEN: settings.token,
        YGG_PROCESSOR_KEYS: keys,
        YGG_PROCESSOR_DESCRIPTOR: DESCRIPTOR_FILE,
        YGG_PROCESSOR_ROOT: settings.root,
        YGG_PROCESSOR_STATE: testInfo.outputPath("processor-state.json"),
        YGG_PROCESSOR_WORK_DIR: work,
      },
    },
  );
  processor.stdout?.on("data", (data: Buffer) => {
    log += data.toString();
  });
  processor.stderr?.on("data", (data: Buffer) => {
    log += data.toString();
  });

  const hook = viewerHook(page, series);
  /** The mask layer's opacity at pixel `at` of the frame on screen. */
  const maskAlpha = async (at: [number, number]) => (await hook.labelmapImage(at))[3];
  const showFrame = async (frame: number) => {
    // Setting the frame on screen again renders nothing, which the hook reports as a failure.
    if ((await hook.index()) !== frame) await hook.setIndex(frame);
    await expect.poll(() => hook.index()).toBe(frame);
  };
  const organs = page.locator('[data-guide="task-organs"]');
  const panel = organs.locator('[data-guide="smart-segment-panel"]');
  const status = panel.locator('[data-guide="smart-segment-status"]');
  const result = panel.locator('[data-guide="smart-segment-result"]');

  try {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.goto(`/projects/${project.id}/workspace?item=${series}`);
    await unlockHere(page);
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
    await annotate(page);
    await showTask(page, "Organs");

    await test.step("the video opens a session; S arms the tool on the mask task", async () => {
      await expect
        .poll(async () => (await jobs()).map((job) => job.session), { timeout: 30_000 })
        .toEqual([true]);
      await showFrame(0);
      await page.locator('[data-guide="workspace-viewer"]').hover();
      await page.keyboard.press("s");
      await expect(page.locator('[data-guide="palette-smart-segment"]')).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(status).toHaveAttribute("data-status", "ready", { timeout: 60_000 });
      await expectNoViolations(page);
    });

    await test.step("a box on frame 1 shows the object on every frame", async () => {
      const [x0, y0] = await hook.clientPointOfImage([8, 8]);
      const [x1, y1] = await hook.clientPointOfImage([24, 20]);
      await page.mouse.move(x0, y0);
      await page.mouse.down();
      await page.mouse.move(x1, y1, { steps: 6 });
      await page.mouse.up();
      await expect(page.locator('[data-guide="assist-box"]').first()).toBeVisible();
      await expect(result).toHaveAttribute("data-result", "preview", { timeout: 30_000 });
      await expect(result).toHaveText(/px on 30 frames$/);
      await expect.poll(() => maskAlpha([16, 14])).toBeGreaterThan(50);
      // Another frame, never prompted: the object is there too, and the box is not drawn.
      await showFrame(20);
      await expect.poll(() => maskAlpha([16, 14])).toBeGreaterThan(50);
      await expect(page.locator('[data-guide="assist-box"]')).toHaveCount(0);
      // Shown, not kept.
      expect(await masks()).toEqual([]);
    });

    await test.step("a right click takes a square away; Backspace takes it back", async () => {
      const [x, y] = await hook.clientPointOfImage([16, 14]);
      await page.mouse.click(x, y, { button: "right" });
      await expect(page.locator('[data-guide="assist-point"][data-positive="false"]')).toHaveCount(
        1,
      );
      await expect.poll(() => maskAlpha([16, 14])).toBe(0);
      await expect(status).toHaveText("Ready", { timeout: 30_000 });
      await page.keyboard.press("Backspace");
      await expect.poll(() => maskAlpha([16, 14])).toBeGreaterThan(50);
      await expect(page.locator('[data-guide="assist-point"]')).toHaveCount(0);
    });

    await test.step("Escape starts over: nothing shown, nothing kept", async () => {
      await expect(status).toHaveText("Ready", { timeout: 30_000 });
      await page.keyboard.press("Escape");
      await expect(result).toHaveCount(0);
      await expect.poll(() => maskAlpha([16, 14])).toBe(0);
      await expect(status).toHaveAttribute("data-status", "ready");
    });

    await test.step("Enter keeps the object on every annotated frame, as one undo step", async () => {
      await showFrame(10);
      const [x, y] = await hook.clientPointOfImage([40, 30]);
      await page.mouse.click(x, y);
      await expect(result).toHaveAttribute("data-result", "preview", { timeout: 30_000 });
      await expect(status).toHaveText("Ready", { timeout: 30_000 });
      await page.keyboard.press("Enter");
      await expect(result).toHaveCount(0, { timeout: 30_000 });
      await expectSynced(page);
      // Three masks, on the frames one second apart, made by the reader.
      await expect
        .poll(
          async () => (await masks()).map((row) => row.frame).sort((a, b) => (a ?? 0) - (b ?? 0)),
          {
            timeout: 30_000,
          },
        )
        .toEqual([0, 10, 20]);
      for (const row of await masks()) {
        expect(row.provenance.actor.kind).toBe("user");
        expect(row.target).toEqual({ kind: "asset", id: assetId });
      }
      await showFrame(0);
      await expect.poll(() => maskAlpha([40, 30])).toBeGreaterThan(50);
      await showFrame(20);
      await expect.poll(() => maskAlpha([40, 30])).toBeGreaterThan(50);
      // One undo takes every frame's away, redo puts them back.
      await page.locator('[data-guide="workspace-viewer"]').hover();
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => maskAlpha([40, 30])).toBe(0);
      await showFrame(0);
      await expect.poll(() => maskAlpha([40, 30])).toBe(0);
      // Not as empty masks: no frame counts, and the annotations are gone.
      await expect(organs.locator('[data-guide="labelmap-frame-count"]')).toHaveText(
        "no frame has a mask yet",
      );
      await expect(organs.locator('[data-guide="labelmap-frame-next"]')).toHaveCount(0);
      await expect.poll(masks, { timeout: 30_000 }).toEqual([]);
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await expect.poll(() => maskAlpha([40, 30])).toBeGreaterThan(50);
      await expect(organs.locator('[data-guide="labelmap-frame-count"]')).toHaveText(
        "3 frames with a mask",
      );
      await expectSynced(page);
      await expect.poll(async () => (await masks()).length, { timeout: 30_000 }).toBe(3);
      await expectNoViolations(page);
    });

    await test.step("leaving with a result not accepted asks; Keep takes it on every frame", async () => {
      const [x, y] = await hook.clientPointOfImage([10, 34]);
      await page.mouse.click(x, y);
      await expect(result).toHaveAttribute("data-result", "preview", { timeout: 30_000 });
      const before = (await masks()).map((row) => row.revision);
      await page.locator('[data-guide="view-mode"]').click();
      const question = page.getByRole("alertdialog", { name: "Keep the smart segment result?" });
      await expect(question).toBeVisible();
      await question.getByRole("button", { name: "Keep" }).click();
      await expect(page.locator('[data-guide="smart-segment-panel"]')).toHaveCount(0);
      await expect
        .poll(async () => (await masks()).map((row) => row.revision), { timeout: 30_000 })
        .not.toEqual(before);
    });

    await test.step("leaving annotation mode ended the session", async () => {
      await expect
        .poll(async () => (await jobs()).map((job) => `${job.session}:${job.status}`), {
          timeout: 30_000,
        })
        .toEqual(["true:succeeded"]);
    });
  } finally {
    processor.kill("SIGINT");
    await testInfo.attach("processor.log", { body: log, contentType: "text/plain" });
  }
  expect(errors).toEqual([]);
});
