/**
 * Interactive processors: smart segment with the SDK's region-grow test processor
 * (`sdk/python-processor/examples/region-grow`, `ygg-processor serve`) against the suite's API.
 *
 * The task on screen opens a session (the processor loads the series). S arms
 * the tool on the labelmap task; a drag around the orientation phantom's right marker on the axial
 * slice through its centre, and clicks there (a right click outside it), get a mask of that slice
 * back (sealed both ways under the session key; the server relays ciphertext), shown as a preview
 * that Escape discards and Enter accepts into the label: one undoable change, autosaved. On a
 * polygon task the accepted outline is a polygon of the reader's. Leaving annotation mode ends the
 * session, which completes the job.
 *
 * Its 3D variant (`region_grow:handle_volume`, `descriptor-volume.json`) answers with volume
 * results: a click on the marker grows the whole marker, shown on the slices next to the one
 * clicked too; Backspace takes the click back, a lasso adds what it encloses, Escape starts over,
 * and Enter keeps the object on every slice of the reader's mask.
 *
 * Two readers share one processor, which serves one session: no session while the question on
 * screen has no use for the tool; the second reader is told they are next, not that the processor
 * is off; the first one's session gives way once quiet for a minute, their object stays on screen,
 * and their next click waits for its turn and adds to that object.
 *
 * A processor that starts only once a session waits for it (`cluster/` in yggdrasil4models): the
 * reader reads that it is starting, never that none answers, and the tool is ready once it is.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { API_PORT } from "./env.ts";
import { Account, type E2eDescriptor, FreshProject } from "./fresh.ts";
import { expectSynced, showTask, signInWithOtp, unlockWithDeviceKey } from "./helpers.ts";
import { axialThroughCentre, maskAt, openSeries, type Point3, uploadPhantom } from "./phantom.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, volumeHook } from "./viewer.ts";

const root = new URL("../../..", import.meta.url).pathname;
const EXAMPLE = `${root}sdk/python-processor/examples/region-grow`;
const DESCRIPTOR_FILE = `${EXAMPLE}/descriptor.json`;
const VOLUME_DESCRIPTOR_FILE = `${EXAMPLE}/descriptor-volume.json`;
const REGION = { id: "region", name: "Region", color: "#3E63DD" };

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
  tasks: [
    {
      id: "organ",
      name: "Organ",
      type: "ygg.segmentation.labelmap@1",
      level: "series",
      modality: "ct",
      config: { labels: [REGION] },
    },
    {
      id: "outline",
      name: "Outline",
      type: "ygg.geometry.polygon@1",
      level: "series",
      modality: "ct",
      config: { labels: [REGION] },
    },
  ],
  processors: [
    {
      id: "grow",
      trigger: "interactive",
      access: "per-job",
      outputs: [
        { output: "mask", task: "organ" },
        { output: "outline", task: "outline" },
      ],
    },
  ],
});

/** The same, with a required question, which opens first and which no processor helps with. */
const WITH_QUESTION = JSON.stringify({
  ...JSON.parse(MANIFEST),
  tasks: [
    {
      id: "quality",
      name: "Quality",
      type: "ygg.classification.single@1",
      level: "series",
      modality: "ct",
      required: true,
      config: {
        options: [
          { id: "good", name: "Good" },
          { id: "poor", name: "Poor" },
        ],
      },
    },
    ...JSON.parse(MANIFEST).tasks,
  ],
});

/** The right marker's centre on the axial slice z = 0 (`phantom.ts`). */
const RIGHT: Point3 = [-35, 0, 0];

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/**
 * A fresh project with the phantom, the region-grow processor serving `handler` with `descriptor`
 * (registered as the manifest's `grow`), and the series open in annotation mode, its axial plane
 * through the centre. `stop` ends the processor and attaches its log. `onDemand`: the processor runs
 * only once `start` is called.
 */
async function setUp(
  page: Page,
  testInfo: TestInfo,
  descriptor: string,
  handler: string,
  manifest = MANIFEST,
  { onDemand = false }: { onDemand?: boolean } = {},
) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });
  await page.addInitScript(enableViewerHooks);

  const { project } = await FreshProject.createActive("assist", manifest, ["Modena"]);
  const bytes = readFileSync(descriptor);
  await project.registerProcessor(
    "grow",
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
  const saved = async (seriesId: string, task: string) =>
    (await project.annotations(seriesId)).filter(({ row }) => row.task.startsWith(`${task}@`));

  let log = "";
  let processor: ChildProcess | undefined;
  const start = () => {
    processor = spawn("uv", ["run", "ygg-processor", "serve", handler, "--wait", "5"], {
      cwd: EXAMPLE,
      env: {
        ...process.env,
        YGG_PROCESSOR_URL: `http://127.0.0.1:${API_PORT}`,
        YGG_PROCESSOR_ID: settings.id,
        YGG_PROCESSOR_TOKEN: settings.token,
        YGG_PROCESSOR_KEYS: keys,
        YGG_PROCESSOR_DESCRIPTOR: descriptor,
        YGG_PROCESSOR_ROOT: settings.root,
        YGG_PROCESSOR_STATE: testInfo.outputPath("processor-state.json"),
        YGG_PROCESSOR_WORK_DIR: work,
      },
    });
    for (const stream of [processor.stdout, processor.stderr]) {
      stream?.on("data", (data: Buffer) => {
        log += data.toString();
      });
    }
  };
  if (!onDemand) start();
  const stop = async () => {
    processor?.kill("SIGINT");
    await testInfo.attach("processor.log", { body: log, contentType: "text/plain" });
  };
  try {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await uploadPhantom(page, project, testInfo, "AI-001");
    await page.goto("/");
    await unlockWithDeviceKey(page, project.admin.device);
    const seriesId = await openSeries(page, project, true);
    await axialThroughCentre(page, seriesId);
    return { errors, project, seriesId, jobs, saved, start, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

test("smart segment: a preview from a box or clicks, Escape discards, Enter accepts", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const { errors, seriesId, jobs, saved, stop } = await setUp(
    page,
    testInfo,
    DESCRIPTOR_FILE,
    "region_grow:handle",
  );
  try {
    const organ = page.locator('[data-guide="task-organ"]');
    const panel = organ.locator('[data-guide="smart-segment-panel"]');
    const status = panel.locator('[data-guide="smart-segment-status"]');
    const result = panel.locator('[data-guide="smart-segment-result"]');

    await test.step("the item opens a session; S arms the tool on the labelmap task", async () => {
      // Before the tool is armed, the processor already has the session.
      await expect
        .poll(async () => (await jobs()).map((job) => job.session), { timeout: 30_000 })
        .toEqual([true]);
      await expect(page.locator('[data-guide="palette-smart-segment"]')).toBeVisible();
      await page.keyboard.press("s");
      await expect(page.locator('[data-guide="palette-smart-segment"]')).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(status).toHaveAttribute("data-status", "ready", { timeout: 60_000 });
      await expect(status).toHaveText("Ready");
      await expectNoViolations(page);
    });

    await test.step("a box around the marker: a preview, which Escape discards", async () => {
      const hook = volumeHook(page, seriesId);
      const [x0, y0] = await hook.clientPoint("axial", [RIGHT[0] - 6, RIGHT[1] - 6, 0]);
      const [x1, y1] = await hook.clientPoint("axial", [RIGHT[0] + 6, RIGHT[1] + 6, 0]);
      await page.mouse.move(x0, y0);
      await page.mouse.down();
      await page.mouse.move(x1, y1, { steps: 5 });
      await page.mouse.up();
      await expect(page.locator('[data-guide="assist-box"]').first()).toBeVisible();
      await expect(result).toHaveAttribute("data-result", "preview", { timeout: 30_000 });
      await expect(panel.locator('[data-guide="smart-segment-latency"]')).toHaveText(/^[\d,]+ ms$/);
      await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBeGreaterThan(50);
      // Shown, not kept.
      expect(await saved(seriesId, "organ")).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(result).toHaveCount(0);
      await expect(page.locator('[data-guide="assist-box"]')).toHaveCount(0);
      await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBe(0);
      // The tool stays armed.
      await expect(status).toHaveAttribute("data-status", "ready");
    });

    await test.step("leaving the task with a preview asks; Escape stays, Discard goes on", async () => {
      const [x, y] = await volumeHook(page, seriesId).clientPoint("axial", RIGHT);
      await page.mouse.click(x, y);
      await expect(result).toHaveAttribute("data-result", "preview", { timeout: 30_000 });
      // The slice is named by the number the view's counter shows.
      const slice = page.locator('[data-guide="volume-axial"] [data-guide="volume-position"]');
      await expect(result).toHaveText(`Slice ${/\d+/.exec(await slice.innerText())?.[0]}`);
      const question = page.getByRole("alertdialog", { name: "Keep the smart segment result?" });
      await page.keyboard.press("Alt+ArrowDown");
      await expect(question).toBeVisible();
      await expectNoViolations(page);
      await page.keyboard.press("Escape");
      await expect(question).toHaveCount(0);
      await expect(organ).toBeVisible();
      await expect(result).toHaveAttribute("data-result", "preview");
      await page.keyboard.press("Alt+ArrowDown");
      await question.getByRole("button", { name: "Discard" }).click();
      await expect(page.locator('[data-guide="task-outline"]')).toBeVisible();
      await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBe(0);
      expect(await saved(seriesId, "organ")).toEqual([]);
      // Back: nothing to keep, nothing asked.
      await page.keyboard.press("Alt+ArrowUp");
      await expect(organ).toBeVisible();
      await expect(question).toHaveCount(0);
      await page.keyboard.press("s");
      await expect(status).toHaveText("Ready");
    });

    await test.step("clicks refine the preview; Enter accepts it as one change", async () => {
      const [x, y] = await volumeHook(page, seriesId).clientPoint("axial", RIGHT);
      await page.mouse.click(x, y);
      await expect(result).toHaveAttribute("data-result", "preview", { timeout: 30_000 });
      // A right click is a point outside the object.
      const [bx, by] = await volumeHook(page, seriesId).clientPoint("axial", [0, -40, 0]);
      await page.mouse.click(bx, by, { button: "right" });
      await expect(page.locator('[data-guide="assist-point"]')).toHaveCount(2);
      await expect(page.locator('[data-guide="assist-point"][data-positive="false"]')).toHaveCount(
        1,
      );
      await expect(status).toHaveText("Ready", { timeout: 30_000 });
      await expect(result).toHaveAttribute("data-result", "preview");
      await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBeGreaterThan(50);
      await page.keyboard.press("Enter");
      await expect(result).toHaveCount(0);
      await expect(page.locator('[data-guide="assist-point"]')).toHaveCount(0);
      await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBeGreaterThan(50);
      await expectSynced(page);
      const [mask] = await saved(seriesId, "organ");
      expect(mask?.row.provenance.actor.kind).toBe("user");
      // One undo takes it away, redo puts it back.
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBe(0);
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBeGreaterThan(50);
      await expectSynced(page);
      await expectNoViolations(page);
    });

    await test.step("on a polygon task, the accepted outline is a polygon of the reader's", async () => {
      const outline = page.locator('[data-guide="task-outline"]');
      // Another task: the panel turns to it, and the toolbar's button arms it there.
      await showTask(page, "Outline");
      await page.locator('[data-guide="palette-smart-segment"]').click();
      await expect(organ.locator('[data-guide="smart-segment-panel"]')).toHaveCount(0);
      const outlinePanel = outline.locator('[data-guide="smart-segment-panel"]');
      await expect(outlinePanel.locator('[data-guide="smart-segment-status"]')).toHaveAttribute(
        "data-status",
        "ready",
      );
      const [x, y] = await volumeHook(page, seriesId).clientPoint("axial", RIGHT);
      await page.mouse.click(x, y);
      const accept = outlinePanel.locator('[data-guide="smart-segment-accept"]');
      await expect(accept).toBeVisible({ timeout: 30_000 });
      await accept.click();
      await expectSynced(page);
      await expect
        .poll(async () => (await saved(seriesId, "outline")).length, { timeout: 20_000 })
        .toBe(1);
      const [polygon] = await saved(seriesId, "outline");
      const payload = polygon?.payload as
        | { selector?: { geometry?: { type?: string } } }
        | undefined;
      expect(payload?.selector?.geometry?.type).toBe("Polygon");
    });

    await test.step("leaving annotation mode ends the session, which completes its job", async () => {
      await page.locator('[data-guide="view-mode"]').click();
      await expect(page.locator('[data-guide="smart-segment-panel"]')).toHaveCount(0);
      await expect
        .poll(async () => (await jobs()).map((job) => `${job.session}:${job.status}`), {
          timeout: 30_000,
        })
        .toEqual(["true:succeeded"]);
    });
  } finally {
    await stop();
  }
  expect(errors).toEqual([]);
});

test("smart segment in 3D: one object across slices, undo, a lasso, Enter keeps it all", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const { errors, seriesId, jobs, saved, stop } = await setUp(
    page,
    testInfo,
    VOLUME_DESCRIPTOR_FILE,
    "region_grow:handle_volume",
  );
  try {
    const organ = page.locator('[data-guide="task-organ"]');
    const panel = organ.locator('[data-guide="smart-segment-panel"]');
    const status = panel.locator('[data-guide="smart-segment-status"]');
    const result = panel.locator('[data-guide="smart-segment-result"]');
    const hook = volumeHook(page, seriesId);
    const click = async (world: Point3, button: "left" | "right" = "left") => {
      const [x, y] = await hook.clientPoint("axial", world);
      await page.mouse.click(x, y, { button });
    };

    await test.step("S arms the tool; the processor answers in 3D", async () => {
      await expect
        .poll(async () => (await jobs()).map((job) => job.session), { timeout: 30_000 })
        .toEqual([true]);
      await page.keyboard.press("s");
      await expect(status).toHaveAttribute("data-status", "ready", { timeout: 60_000 });
      await expect(status).toHaveText("Ready");
      await expect(panel.locator('[data-guide="smart-segment-prompts"]')).toBeVisible();
      await expectNoViolations(page);
    });

    let z = 0;
    await test.step("a click grows the whole marker, shown on the next slice too", async () => {
      await click(RIGHT);
      await expect(result).toHaveAttribute("data-result", "preview", { timeout: 30_000 });
      await expect(result).toHaveText(/^[\d,]+ voxels in 3D$/);
      await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBeGreaterThan(50);
      // One slice up or down: the marker is 16 mm deep, the slices 5 mm apart.
      const [x, y] = await hook.clientPoint("axial", RIGHT);
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, 100);
      await expect.poll(async () => (await hook.focalPoint("axial"))[2]).not.toBeCloseTo(0, 1);
      z = (await hook.focalPoint("axial"))[2];
      expect(Math.abs(z)).toBeLessThanOrEqual(8);
      await expect
        .poll(async () => (await maskAt(page, seriesId, [RIGHT[0], RIGHT[1], z]))[3])
        .toBeGreaterThan(50);
      expect(await saved(seriesId, "organ")).toEqual([]);
    });

    const here: Point3 = [RIGHT[0], RIGHT[1], 0];
    await test.step("Backspace takes the click back; a lasso adds what it encloses", async () => {
      here[2] = z;
      await expect(panel.locator('[data-guide="smart-segment-undo"]')).toBeVisible();
      await page.keyboard.press("Backspace");
      await expect(panel.locator('[data-guide="smart-segment-undo"]')).toHaveCount(0);
      await expect.poll(async () => (await maskAt(page, seriesId, here))[3]).toBe(0);
      const lasso = panel
        .locator('[data-guide="smart-segment-prompts"]')
        .getByRole("radio", { name: "Lasso" });
      await lasso.click();
      await expect(lasso).toBeChecked();
      // A square around a point of the body, away from the markers.
      const corners: Point3[] = [
        [-10, -30, z],
        [10, -30, z],
        [10, -10, z],
        [-10, -10, z],
      ];
      const [first, ...rest] = await Promise.all(corners.map((c) => hook.clientPoint("axial", c)));
      if (!first) throw new Error("no corner");
      await page.mouse.move(first[0], first[1]);
      await page.mouse.down();
      for (const [x, y] of [...rest, first]) await page.mouse.move(x, y, { steps: 4 });
      await page.mouse.up();
      await expect(result).toHaveAttribute("data-result", "preview", { timeout: 30_000 });
      await expect
        .poll(async () => (await maskAt(page, seriesId, [0, -20, z]))[3])
        .toBeGreaterThan(50);
      // Escape starts over: nothing shown, nothing kept.
      await page.keyboard.press("Escape");
      await expect(result).toHaveCount(0);
      await expect.poll(async () => (await maskAt(page, seriesId, [0, -20, z]))[3]).toBe(0);
      await panel
        .locator('[data-guide="smart-segment-prompts"]')
        .getByRole("radio", { name: "Clicks and box" })
        .click();
    });

    await test.step("Enter keeps the object on every slice of the reader's mask", async () => {
      await click(here);
      await expect(result).toHaveAttribute("data-result", "preview", { timeout: 30_000 });
      await page.keyboard.press("Enter");
      await expect(result).toHaveCount(0);
      await expectSynced(page);
      await expect.poll(async () => (await saved(seriesId, "organ")).length).toBe(1);
      // Kept on the slice clicked and on the centre slice, where nothing was clicked.
      await expect.poll(async () => (await maskAt(page, seriesId, here))[3]).toBeGreaterThan(50);
      const [x, y] = await hook.clientPoint("axial", here);
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, -100);
      await expect.poll(async () => (await hook.focalPoint("axial"))[2]).toBeCloseTo(0, 1);
      await expect.poll(async () => (await maskAt(page, seriesId, RIGHT))[3]).toBeGreaterThan(50);
      await expectNoViolations(page);
    });

    await test.step("leaving annotation mode ends the session", async () => {
      await page.locator('[data-guide="view-mode"]').click();
      await expect
        .poll(async () => (await jobs()).map((job) => `${job.session}:${job.status}`), {
          timeout: 30_000,
        })
        .toEqual(["true:succeeded"]);
    });
  } finally {
    await stop();
  }
  expect(errors).toEqual([]);
});

test("a processor that starts on demand reads as starting until it is ready", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const { errors, start, stop } = await setUp(
    page,
    testInfo,
    DESCRIPTOR_FILE,
    "region_grow:handle",
    MANIFEST,
    { onDemand: true },
  );
  const panel = page.locator('[data-guide="task-organ"]');
  const status = panel.locator('[data-guide="smart-segment-status"]');
  const slow = panel.locator('[data-guide="smart-segment-slow-start"]');
  try {
    await page.keyboard.press("s");
    await expect(status).toHaveText("Starting the processor…", { timeout: 30_000 });
    await expect(slow).toHaveText(
      "Starting can take one or two minutes. Use Region grow (L) meanwhile.",
      { timeout: 20_000 },
    );
    await expect(panel.locator('[data-guide="smart-segment-no-processor"]')).toHaveCount(0);
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.screenshot({ path: testInfo.outputPath("starting.png") });
    await expectNoViolations(page);
    start();
    await expect(status).toHaveText("Ready", { timeout: 60_000 });
    await expect(slow).toHaveCount(0);
  } finally {
    await stop();
  }
  expect(errors).toEqual([]);
});

test("two readers, one processor: who waits is told so, and a quiet session gives way", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(420_000);
  const { errors, project, seriesId, jobs, saved, stop } = await setUp(
    page,
    testInfo,
    VOLUME_DESCRIPTOR_FILE,
    "region_grow:handle_volume",
    WITH_QUESTION,
  );
  const context = await browser.newContext();
  const second = await context.newPage();
  await second.addInitScript(enableViewerHooks);
  const panelOf = (of: Page) => of.locator('[data-guide="task-organ"]');
  const status = (of: Page) => panelOf(of).locator('[data-guide="smart-segment-status"]');
  const result = (of: Page) => panelOf(of).locator('[data-guide="smart-segment-result"]');
  const busy = (of: Page) => panelOf(of).locator('[data-guide="smart-segment-busy"]');
  const click = async () => {
    const [x, y] = await volumeHook(page, seriesId).clientPoint("axial", RIGHT);
    await page.mouse.click(x, y);
  };
  try {
    await test.step("a question opens no session; the mask task does", async () => {
      await expect(page.locator('[data-guide="task-quality"]')).toBeVisible();
      await page.waitForTimeout(3_000);
      expect(await jobs()).toEqual([]);
      await showTask(page, "Organ");
      await expect.poll(async () => (await jobs()).length, { timeout: 30_000 }).toBe(1);
      await page.keyboard.press("s");
      await expect(status(page)).toHaveAttribute("data-status", "ready", { timeout: 60_000 });
      await click();
      await expect(result(page)).toHaveAttribute("data-result", "preview", { timeout: 30_000 });
    });
    const object = (await result(page).textContent()) ?? "";

    await test.step("the second reader reads that they are next", async () => {
      const reader = await Account.create(`assist-${Date.now()}@example.org`);
      await project.admit(reader, "admin");
      await signInWithOtp(second, reader.email);
      await unlockWithDeviceKey(second, reader.device);
      await openSeries(second, project, true);
      await showTask(second, "Organ");
      await second.keyboard.press("s");
      await expect(status(second)).toHaveAttribute("data-status", "busy", { timeout: 30_000 });
      await expect(busy(second)).toHaveText(
        "The processor is busy with another reader. You are next. Use Region grow (L) meanwhile.",
      );
      await expect(
        panelOf(second).locator('[data-guide="smart-segment-no-processor"]'),
      ).toHaveCount(0);
      await second.screenshot({ path: testInfo.outputPath("busy.png") });
      await expectNoViolations(second);
    });

    await test.step("the quiet session gives way; its object stays on screen", async () => {
      await expect(status(second)).toHaveAttribute("data-status", "ready", { timeout: 120_000 });
      await expect(status(page)).toHaveText(
        "Ended (another reader was waiting). Prompt to restart.",
      );
      await expect(result(page)).toHaveText(object);
      // The sentence keeps inside the panel.
      expect(
        await panelOf(page)
          .locator('[data-guide="smart-segment-panel"]')
          .evaluate((panel) => panel.scrollWidth - panel.clientWidth),
      ).toBe(0);
      await page.screenshot({ path: testInfo.outputPath("yielded.png") });
    });

    await test.step("the next click waits its turn, then goes on from that object", async () => {
      await click();
      await expect(status(page)).toHaveAttribute("data-status", "busy", { timeout: 30_000 });
      await expect(result(page)).toHaveText(object);
      await second.close();
      await expect(status(page)).toHaveText("Ready", { timeout: 60_000 });
      await expect(result(page)).toHaveText(object);
      await page.keyboard.press("Enter");
      await expect(result(page)).toHaveCount(0);
      await expectSynced(page);
      await expect.poll(async () => (await saved(seriesId, "organ")).length).toBe(1);
    });
  } finally {
    await context.close();
    await stop();
  }
  expect(errors).toEqual([]);
});
