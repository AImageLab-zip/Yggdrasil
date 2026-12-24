/**
 * Stacked processors (contracts 1.34.0, spec §10): a classifier that reads a segmenter's
 * submitted output, both run by the SDK against the suite's API.
 *
 * - The threshold example writes `teeth` (a labelmap task); the classify-from-segmentation
 *   example reads it through its input `segmentation`, which the manifest binds to `teeth`, and
 *   writes `burden`. Both run on upload.
 * - The Processors page shows the chain in one line and what the classifier waits for.
 * - Uploading a CT starts the segmenter only; the upload page says the classifier waits.
 * - "Run on every series" leaves out the series without a segmentation and says why.
 * - A member corrects the segmentation's proposal (starts from it, unchanged: a confirmation,
 *   submitted as theirs): the classifier's automatic job starts on that series (once), and its
 *   proposal, the answer for the volume of that segmentation, appears in the task panel.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { expect, type TestInfo, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { API_PORT } from "./env.ts";
import { type E2eDescriptor, FreshProject } from "./fresh.ts";
import {
  expectNoSidewaysScroll,
  expectSynced,
  showAnswers,
  signInWithOtp,
  submitByLeaving,
  unlockHere,
  unlockWithDeviceKey,
  verticalScrollers,
} from "./helpers.ts";
import { openSeries, uploadPhantom } from "./phantom.ts";
import { LOCAL_SERVICES_ARGS } from "./viewer.ts";

const root = new URL("../../..", import.meta.url).pathname;
const EXAMPLES = `${root}sdk/python-processor/examples`;
const SEGMENTER = `${EXAMPLES}/threshold`;
const CLASSIFIER = `${EXAMPLES}/classify-from-segmentation`;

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
      id: "teeth",
      name: "Teeth",
      type: "ygg.segmentation.labelmap@1",
      level: "series",
      modality: "ct",
      config: { labels: [{ id: "foreground", name: "Tooth", color: "#E5484D" }] },
    },
    {
      id: "burden",
      name: "Burden",
      type: "ygg.classification.single@1",
      level: "series",
      modality: "ct",
      config: {
        options: [
          { id: "none", name: "None" },
          { id: "small", name: "Small" },
          { id: "large", name: "Large" },
        ],
      },
    },
  ],
  processors: [
    {
      id: "threshold",
      trigger: "on-upload",
      access: "per-job",
      outputs: [{ output: "mask", task: "teeth" }],
    },
    {
      id: "burden",
      trigger: "on-upload",
      access: "per-job",
      inputs: [{ input: "segmentation", task: "teeth" }],
      outputs: [{ output: "burden", task: "burden" }],
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

interface Configured {
  readonly id: string;
  readonly token: string;
  readonly root: string;
  readonly keys: string;
  readonly folder: string;
}

/** Registers `entry` with the example's exact descriptor file and fresh keys. */
async function register(
  project: FreshProject,
  entry: string,
  folder: string,
  testInfo: TestInfo,
): Promise<Configured> {
  const bytes = readFileSync(`${folder}/descriptor.json`);
  const descriptor = JSON.parse(bytes.toString("utf8")) as E2eDescriptor;
  await project.registerProcessor(entry, descriptor, [], bytes);
  const keys = testInfo.outputPath(`${entry}-keys.json`);
  return { ...project.processorSettings(keys), keys, folder };
}

/** `ygg-processor run module:process --once` from the example's folder. */
function runOnce(module: string, processor: Configured, testInfo: TestInfo) {
  const work = testInfo.outputPath(`work-${module}`);
  mkdirSync(work, { recursive: true });
  const run = spawnSync("uv", ["run", "ygg-processor", "run", module, "--once", "--wait", "10"], {
    cwd: processor.folder,
    env: {
      ...process.env,
      YGG_PROCESSOR_URL: `http://127.0.0.1:${API_PORT}`,
      YGG_PROCESSOR_ID: processor.id,
      YGG_PROCESSOR_TOKEN: processor.token,
      YGG_PROCESSOR_KEYS: processor.keys,
      YGG_PROCESSOR_DESCRIPTOR: `${processor.folder}/descriptor.json`,
      YGG_PROCESSOR_ROOT: processor.root,
      YGG_PROCESSOR_STATE: testInfo.outputPath(`state-${module.replace(":", "-")}.json`),
      YGG_PROCESSOR_WORK_DIR: work,
    },
    encoding: "utf8",
    timeout: 180_000,
  });
  if (run.status !== 0) throw new Error(`ygg-processor ${module} failed:\n${run.stderr}`);
  return run.stderr;
}

test("stacked processors: a confirmed segmentation starts the classifier that reads it", async ({
  page,
}, testInfo) => {
  test.setTimeout(360_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });

  const { project } = await FreshProject.createActive("stacked", MANIFEST, ["Modena"]);
  const segmenter = await register(project, "threshold", SEGMENTER, testInfo);
  const classifier = await register(project, "burden", CLASSIFIER, testInfo);
  const { api } = project.admin.session;
  const jobsOf = async (processorId: string) =>
    (
      await api.GET("/v1/projects/{project_id}/jobs", {
        params: { path: { project_id: project.id }, query: { processor: processorId } },
      })
    ).data?.items ?? [];

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);

  await test.step("the pipeline draws the chain: upload, segmenter, Teeth, then the classifier", async () => {
    await page.goto(`/projects/${project.id}/processors`);
    await unlockHere(page);
    const nodes = page.locator('[data-guide="pipeline-node"]');
    await expect(nodes).toHaveCount(5);
    // Reading order: the trigger, the segmenter, its task, the classifier, its task.
    expect(await nodes.evaluateAll((all) => all.map((n) => n.getAttribute("data-node")))).toEqual([
      "upload:ct",
      "processor:threshold",
      "task:teeth",
      "processor:burden",
      "task:burden",
    ]);
    await page.locator('[data-node="processor:burden"]').click();
    const inspector = page.locator('[data-guide="pipeline-inspector"]');
    await expect(inspector.locator("h3")).toHaveText("Segmentation burden");
    // What it waits for, in one line; its few settings below.
    await expect(inspector.locator('[data-guide="pipeline-step-waits"]')).toHaveText(
      "Starts once an item has submitted annotations of Teeth.",
    );
    await expect(inspector.locator('[data-guide="pipeline-step"]')).toBeVisible();
    // A card of the graph selects it.
    await page.locator('[data-node="task:teeth"]').click();
    await expect(page.locator('[data-node="task:teeth"]')).toHaveAttribute("aria-selected", "true");
    await expect(inspector.locator("h3")).toHaveText("Teeth");
    await expectNoViolations(page);
    // The pipeline and its card panel fill the window: nothing scrolls, sideways or down.
    await page.locator('[data-node="processor:burden"]').click();
    for (const [width, height] of [
      [1280, 800],
      [1440, 900],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect(inspector.locator("h3")).toHaveText("Segmentation burden");
      await expectNoSidewaysScroll(page);
      await expect
        .poll(() => verticalScrollers(page), {
          message: await inspector.evaluate(
            (node) => `inspector ${node.scrollHeight}/${node.clientHeight}, window ${innerHeight}`,
          ),
        })
        .toEqual([]);
    }
    await page.setViewportSize({ width: 1280, height: 720 });
  });

  await test.step("uploading a CT starts the segmenter; the classifier waits", async () => {
    await page.goto("/");
    await unlockHere(page);
    await uploadPhantom(page, project, testInfo, "STK-001");
    await expect(page.locator('[data-guide="upload-jobs"] li')).toHaveText([
      "Threshold segmentation: 1 job started.",
      "Segmentation burden: waiting for submitted annotations of Teeth.",
    ]);
    await page.screenshot({ path: testInfo.outputPath("upload-waiting.png"), fullPage: true });
    expect(await jobsOf(classifier.id)).toEqual([]);
  });

  await test.step("run on every series: the one without a segmentation is skipped", async () => {
    await page.goto(`/projects/${project.id}/processors`);
    await unlockHere(page);
    await page.locator('[data-node="processor:burden"]').click();
    await page
      .locator('[data-guide="pipeline-inspector"]')
      .getByRole("button", { name: "Run on every series" })
      .click();
    const dialog = page.locator('[data-guide="run-all-dialog"]');
    await expect(dialog.locator('[data-guide="run-all-plan"]')).toContainText("1 series");
    await dialog.locator('[data-guide="run-all-submit"]').click();
    await expect(dialog.locator('[data-guide="run-all-skipped"]')).toHaveText(
      "1 series skipped: no submitted annotations of Teeth.",
    );
    await expect(dialog.locator('[data-guide="run-all-done"]')).toHaveText("0 jobs queued.");
    await expectNoViolations(page);
    await page.screenshot({ path: testInfo.outputPath("run-all-skipped.png") });
    await dialog.getByRole("button", { name: "Close" }).click();
    expect(await jobsOf(classifier.id)).toEqual([]);
  });

  await test.step("the segmenter writes its proposal; confirming it starts the classifier", async () => {
    await testInfo.attach("segmenter.log", {
      body: runOnce("threshold:process", segmenter, testInfo),
      contentType: "text/plain",
    });
    await page.goto("/");
    await openSeries(page, project, true);
    const proposal = page.locator('[data-guide="task-teeth"] [data-guide="proposal"]');
    await expect(proposal).toContainText("Threshold segmentation 1.0.0", { timeout: 30_000 });
    // The member's own mask, a copy of the proposal, submitted on leaving annotation mode.
    await proposal.locator('[data-guide="labelmap-proposal-accept"]').click();
    await expect(page.locator('[data-guide="labelmap-painted"]')).toBeVisible({
      timeout: 30_000,
    });
    await expectSynced(page);
    await submitByLeaving(page, { stay: true });
    // The ready pass after the submission: one automatic job on the series.
    await expect
      .poll(async () => (await jobsOf(classifier.id)).map((job) => job.trigger), {
        timeout: 60_000,
      })
      .toEqual(["on-upload"]);
  });

  await test.step("the classifier reads the submitted segmentation and proposes its answer", async () => {
    await testInfo.attach("classifier.log", {
      body: runOnce("classify:process", classifier, testInfo),
      contentType: "text/plain",
    });
    const [job] = await jobsOf(classifier.id);
    expect(job?.status).toBe("succeeded");
    await page.reload();
    await unlockHere(page);
    await showAnswers(page);
    const proposal = page.locator('[data-guide="task-burden"] [data-guide="proposal"]');
    await expect(proposal).toContainText("Segmentation burden 1.0.0", { timeout: 30_000 });
    // It read the member's submitted mask (over a millilitre), not an empty list.
    await expect(proposal).toContainText("Large");
    await page
      .locator('[data-guide="task-burden"]')
      .screenshot({ path: testInfo.outputPath("classifier-proposal.png") });
    // Still one automatic job: the next pass does not start it again.
    await page.goto(`/projects/${project.id}/processors?view=jobs`);
    await unlockHere(page);
    await expect(page.locator('[data-guide="jobs-panel"]')).toBeVisible();
    expect((await jobsOf(classifier.id)).length).toBe(1);
  });

  expect(errors).toEqual([]);
});
