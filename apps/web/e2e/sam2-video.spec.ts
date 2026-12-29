/**
 * The SAM 2 video propagation example on a real video, opt-in: skipped unless `YGG_SAM2_VIDEO`
 * names a video file (MP4 or WebM) of public data. The video is uploaded through the real
 * ingest, a reader masks an object on its first frame, runs the processor from the workspace
 * (its client grants the job the video and that mask), the Docker image (`YGG_SAM2_IMAGE`,
 * default `ygg-sam2-video`) runs once against the suite's API, and the reader starts from its
 * masks on every frame at once. Timing and the frames written are printed and attached
 * (`sam2-video.json`).
 *
 *     docker build -f sdk/python-processor/examples/sam2-video/Dockerfile -t ygg-sam2-video .
 *     YGG_SAM2_VIDEO=/data/clip.mp4 pnpm --filter @yggdrasil/web exec playwright test \
 *       e2e/sam2-video.spec.ts --retries 0
 *
 * - `YGG_SAM2_POINT`: `x,y`, a pixel of the first frame inside the object to follow (the frame's
 *   centre by default); the prompt is a blob of brush dabs around it.
 * - `YGG_SAM2_FRAMES`: the job's `frames` parameter (default 30).
 * - `YGG_SAM2_GPU=1` runs the container with `--gpus all`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { API_PORT } from "./env.ts";
import { type E2eDescriptor, FreshProject } from "./fresh.ts";
import {
  annotate,
  checkPatientsFirst,
  expectSynced,
  run as runCommand,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

const VIDEO = process.env.YGG_SAM2_VIDEO;
const IMAGE = process.env.YGG_SAM2_IMAGE ?? "ygg-sam2-video";
const FRAMES = process.env.YGG_SAM2_FRAMES ?? "30";
const root = new URL("../../..", import.meta.url).pathname;
const DESCRIPTOR_FILE = `${root}sdk/python-processor/examples/sam2-video/descriptor.json`;

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "clip",
      plugin: "ygg.video@1",
      name: "Video",
      formats: ["mp4", "webm"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "visit", name: "Visit" }] },
  tasks: [
    {
      id: "objects",
      name: "Objects",
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "clip",
      config: { labels: [{ id: "object", name: "Object", color: "#30A46C" }] },
    },
  ],
  processors: [
    {
      id: "sam2",
      trigger: "manual",
      access: "per-job",
      inputs: [{ input: "prompt", task: "objects" }],
      outputs: [{ output: "masks", task: "objects" }],
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.skip(!VIDEO, "set YGG_SAM2_VIDEO to a video file (MP4 or WebM) of public data");

async function openSeries(page: Page, project: FreshProject, series: string): Promise<void> {
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);
  await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 120_000,
  });
}

test("SAM 2 carries a reader's mask through a real video", async ({ page }, testInfo) => {
  test.setTimeout(2 * 60 * 60_000);
  await page.addInitScript(enableViewerHooks);
  const { project } = await FreshProject.createActive("sam2", MANIFEST, ["Modena"]);
  const report: Record<string, unknown> = { video: basename(VIDEO ?? ""), image: IMAGE };

  await test.step("upload the video through the real ingest", async () => {
    const folder = testInfo.outputPath("upload");
    mkdirSync(`${folder}/SAM-001`, { recursive: true });
    writeFileSync(`${folder}/SAM-001/clip${extname(VIDEO ?? "")}`, readFileSync(VIDEO ?? ""));
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.goto(`/projects/${project.id}`);
    await unlockHere(page);
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-folder"]').click();
    await (await chooser).setFiles(folder);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText("1 series", {
      timeout: 120_000,
    });
    await page.getByRole("textbox", { name: "Pseudonym" }).fill("SAM-001");
    const status = page.locator('[data-guide="upload-status"]');
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete", { timeout: 1_800_000 });
  });

  const [listed] = await project.seriesList();
  const series = listed?.id ?? "";
  expect(series).not.toBe("");
  const [video] = await project.assetsOf(series);
  const size = (video?.meta as { video?: { width: number; height: number } } | undefined)?.video;
  const [x, y] = process.env.YGG_SAM2_POINT?.split(",").map(Number) ?? [
    Math.round((size?.width ?? 0) / 2),
    Math.round((size?.height ?? 0) / 2),
  ];
  report.size = size;
  report.point = [x, y];

  await test.step("a reader masks the object on the first frame", async () => {
    const bytes = readFileSync(DESCRIPTOR_FILE);
    const descriptor = JSON.parse(bytes.toString("utf8")) as E2eDescriptor;
    await project.registerProcessor("sam2", descriptor, undefined, bytes);
    await openSeries(page, project, series);
    await annotate(page);
    const objects = page.locator('[data-guide="task-objects"]');
    await objects.locator('[data-guide="labelmap-label-object"]').click();
    const hook = viewerHook(page, series);
    // A blob of dabs around the point: the brush is 10 pixels across.
    for (let dy = -12; dy <= 12; dy += 6) {
      for (let dx = -12; dx <= 12; dx += 6) {
        const [cx, cy] = await hook.clientPointOfImage([(x ?? 0) + dx, (y ?? 0) + dy]);
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        await page.mouse.move(cx + 1, cy, { steps: 2 });
        await page.mouse.up();
      }
    }
    await objects.locator('[data-guide="labelmap-label-object"]').click();
    await expectSynced(page);
  });

  await test.step("run it from the workspace; the image processes the job", async () => {
    await page.locator('[data-guide="run-processor-open"]').click();
    const dialog = page.locator('[data-guide="run-dialog"]');
    const frames = dialog.getByRole("textbox", { name: "frames" });
    await frames.fill(FRAMES);
    await frames.press("Tab");
    await dialog.locator('[data-guide="run-submit"]').click();
    await expect(dialog).toBeHidden();
    const state = testInfo.outputPath("state");
    mkdirSync(state, { recursive: true });
    const keys = testInfo.outputPath("processor-keys.json");
    const settings = project.processorSettings(keys);
    const uid = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
    const started = Date.now();
    const run = await runCommand(
      "docker",
      [
        "run",
        "--rm",
        "--network",
        "host",
        "--user",
        uid,
        ...(process.env.YGG_SAM2_GPU === "1" ? ["--gpus", "all"] : []),
        "-e",
        `YGG_PROCESSOR_URL=http://127.0.0.1:${API_PORT}`,
        "-e",
        `YGG_PROCESSOR_ID=${settings.id}`,
        "-e",
        `YGG_PROCESSOR_TOKEN=${settings.token}`,
        "-e",
        `YGG_PROCESSOR_ROOT=${settings.root}`,
        "-v",
        `${keys}:/secrets/processor-keys.json:ro`,
        "-v",
        `${state}:/state`,
        IMAGE,
        "--once",
        "--wait",
        "30",
      ],
      { timeout: 2 * 60 * 60_000 },
    );
    report.processorSeconds = (Date.now() - started) / 1000;
    await testInfo.attach("processor.log", {
      body: `${run.stdout}\n${run.stderr}`,
      contentType: "text/plain",
    });
    expect(run.status, run.stderr).toBe(0);
    const written = (await project.annotations(series)).filter(
      ({ row }) => row.provenance.actor.kind === "processor" && row.frame !== null,
    );
    report.frames = written.map(({ row }) => row.frame).sort((a, b) => Number(a) - Number(b));
    expect(written.length).toBeGreaterThan(0);
  });

  await test.step("the reader starts from its masks on every frame at once", async () => {
    await openSeries(page, project, series);
    await annotate(page);
    const [first] = report.frames as number[];
    await viewerHook(page, series).setIndex(first ?? 1);
    const objects = page.locator('[data-guide="task-objects"]');
    const start = objects.locator('[data-guide="labelmap-proposal-accept"]');
    await expect(start).toBeVisible({ timeout: 120_000 });
    await start.click();
    // Every frame at once: no frame is left to accept.
    await expect(start).toHaveCount(0, { timeout: 60_000 });
    await expectSynced(page);
    const mine = (await project.annotations(series)).filter(
      ({ row }) => row.provenance.actor.kind === "user" && row.frame !== null,
    );
    // The prompt, and one mask per frame the job wrote.
    expect(mine.length).toBe((report.frames as number[]).length + 1);
    await page.screenshot({ path: testInfo.outputPath("started.png") });
  });

  const text = JSON.stringify(report, null, 2);
  console.log(`sam2-video: ${text}`);
  await testInfo.attach("sam2-video.json", { body: text, contentType: "application/json" });
});
