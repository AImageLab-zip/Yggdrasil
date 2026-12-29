/**
 * The TotalSegmentator reference processor on a real CT, opt-in: skipped unless
 * `YGG_TOTALSEG_CT` names a CT volume (NIfTI) of public data. The CT is uploaded through the real
 * ingest, the processor registered with the exact descriptor file its image runs with, a job
 * created as a member's client does, and the Docker image (`YGG_TOTALSEG_IMAGE`, default
 * `ygg-totalseg`) run once against the suite's API; the proposal is shown in the
 * workspace. Timing and the structures found are printed and attached (`totalsegmentator.json`).
 *
 *     docker build -f sdk/python-processor/examples/totalsegmentator/Dockerfile -t ygg-totalseg .
 *     YGG_TOTALSEG_CT=/data/ct.nii.gz pnpm --filter @yggdrasil/web exec playwright test \
 *       e2e/totalsegmentator.spec.ts --retries 0
 *
 * - `YGG_TOTALSEG_DESCRIPTOR`: the example's descriptor file (`descriptor.json`, the `total`
 *   task, or `descriptor-craniofacial.json`).
 * - `YGG_TOTALSEG_LABELS`: the bound task's labels, comma-separated (TotalSegmentator class
 *   names; by default the descriptor output's labels, or six `total` organs).
 * - `YGG_TOTALSEG_PARAMETERS`: the job parameters (JSON; default `{"device": "cpu"}`).
 * - `YGG_TOTALSEG_GPU=1` runs the container with `--gpus all`.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { readVolumeFile } from "../../../packages/cornerstone/src/volumeFile.ts";
import { API_PORT } from "./env.ts";
import { type E2eDescriptor, FreshProject } from "./fresh.ts";
import {
  annotating,
  checkPatientsFirst,
  run as runCommand,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { LOCAL_SERVICES_ARGS } from "./viewer.ts";

const CT = process.env.YGG_TOTALSEG_CT;
const IMAGE = process.env.YGG_TOTALSEG_IMAGE ?? "ygg-totalseg";
const DESCRIPTOR_NAME = process.env.YGG_TOTALSEG_DESCRIPTOR ?? "descriptor.json";
const root = new URL("../../..", import.meta.url).pathname;
const DESCRIPTOR_FILE = `${root}sdk/python-processor/examples/totalsegmentator/${DESCRIPTOR_NAME}`;
const LABELMAP = "ygg.segmentation.labelmap@1";
/** Six `total` structures, as the example's README binds them. */
const TOTAL_LABELS = ["liver", "spleen", "kidney_left", "kidney_right", "aorta", "vertebrae_L1"];
const COLORS = ["#E5484D", "#30A46C", "#0091FF", "#FFB224", "#8E4EC6", "#12A594", "#D6409F"];

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.skip(!CT, "set YGG_TOTALSEG_CT to a public CT volume (NIfTI)");

async function visit(page: Page, _project: FreshProject, path: string) {
  await page.goto(path);
  await unlockHere(page);
}

test("TotalSegmentator on a real CT: run and show its proposal", async ({ page }, testInfo) => {
  test.setTimeout(3 * 60 * 60_000);
  const bytes = readFileSync(DESCRIPTOR_FILE);
  const descriptor = JSON.parse(bytes.toString("utf8")) as E2eDescriptor & {
    outputs: { id: string; labels?: string[] }[];
  };
  const labels =
    process.env.YGG_TOTALSEG_LABELS?.split(",") ?? descriptor.outputs[0]?.labels ?? TOTAL_LABELS;
  const parameters = JSON.parse(process.env.YGG_TOTALSEG_PARAMETERS ?? '{"device": "cpu"}');
  const manifest = {
    manifestVersion: 1,
    modalities: [
      {
        id: "ct",
        plugin: "ygg.volume@1",
        name: "CT",
        formats: ["nifti", "dicom"],
        deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
        layout: "mpr",
      },
    ],
    tasks: [
      {
        id: "structures",
        name: "Structures",
        type: LABELMAP,
        level: "series",
        modality: "ct",
        config: {
          labels: labels.map((id, i) => ({ id, name: id, color: COLORS[i % COLORS.length] })),
        },
      },
    ],
    processors: [
      {
        id: "totalsegmentator",
        trigger: "manual",
        access: "per-job",
        outputs: [{ output: "structures", task: "structures" }],
      },
    ],
  };
  const { project } = await FreshProject.createActive("totalseg", JSON.stringify(manifest), [
    "Modena",
  ]);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  const report: Record<string, unknown> = {
    ct: basename(CT ?? ""),
    image: IMAGE,
    descriptor: DESCRIPTOR_NAME,
    labels,
    parameters,
  };

  await test.step("upload the CT through the real ingest", async () => {
    const started = Date.now();
    await visit(page, project, `/projects/${project.id}`);
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-files"]').click();
    await (await chooser).setFiles(CT ?? "");
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText("1 file", {
      timeout: 120_000,
    });
    await page
      .locator('[data-guide="upload-patient"]')
      .getByRole("textbox", { name: "Pseudonym" })
      .fill("TS-001");
    const status = page.locator('[data-guide="upload-status"]');
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete", { timeout: 1_800_000 });
    report.uploadSeconds = (Date.now() - started) / 1000;
  });

  const { api } = project.admin.session;
  const listed = await api.GET("/v1/projects/{project_id}/series", {
    params: { path: { project_id: project.id } },
  });
  const seriesId = listed.data?.items[0]?.id ?? "";
  expect(seriesId).not.toBe("");

  await test.step("run the processor image once on a job for the series", async () => {
    await project.registerProcessor("totalsegmentator", descriptor, undefined, bytes);
    const jobId = await project.createJob(seriesId, parameters);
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
        ...(process.env.YGG_TOTALSEG_GPU === "1" ? ["--gpus", "all"] : []),
        "-e",
        `YGG_PROCESSOR_URL=http://127.0.0.1:${API_PORT}`,
        "-e",
        `YGG_PROCESSOR_ID=${settings.id}`,
        "-e",
        `YGG_PROCESSOR_TOKEN=${settings.token}`,
        "-e",
        `YGG_PROCESSOR_ROOT=${settings.root}`,
        "-e",
        `YGG_PROCESSOR_DESCRIPTOR=/app/${DESCRIPTOR_NAME}`,
        "-v",
        `${keys}:/secrets/processor-keys.json:ro`,
        "-v",
        `${state}:/state`,
        IMAGE,
        "--once",
        "--wait",
        "30",
      ],
      { timeout: 3 * 60 * 60_000 },
    );
    report.processorSeconds = (Date.now() - started) / 1000;
    await testInfo.attach("processor.log", {
      body: `${run.stdout}\n${run.stderr}`,
      contentType: "text/plain",
    });
    expect(run.status, run.stderr).toBe(0);
    const job = await api.GET("/v1/projects/{project_id}/jobs/{job_id}", {
      params: { path: { project_id: project.id, job_id: jobId } },
    });
    expect(job.data?.status).toBe("succeeded");
    report.job = jobId;
  });

  await test.step("show the proposal in the workspace", async () => {
    await visit(page, project, annotating(`/projects/${project.id}/workspace?item=${seriesId}`));
    const task = page.locator('[data-guide="task-structures"]');
    const item = task.locator('[data-guide="proposal"]');
    await expect(item).toContainText(`${descriptor.name} ${descriptor.version}`, {
      timeout: 120_000,
    });
    // Show needs the volume's geometry: the viewer has loaded the series.
    const show = item.locator('[data-guide="labelmap-proposal-show"]');
    await expect(show).toBeEnabled({ timeout: 600_000 });
    // The panel may still settle while the volume loads: press again until it holds.
    await expect(async () => {
      if ((await show.getAttribute("aria-pressed")) !== "true") await show.click();
      await expect(show).toHaveAttribute("aria-pressed", "true", { timeout: 5_000 });
    }).toPass({ timeout: 300_000 });
    await expect(item.locator('[data-guide="labelmap-proposal-classes"]')).toBeVisible();
    await page.waitForTimeout(3_000);
    await page.screenshot({ path: testInfo.outputPath("proposal.png") });
    const [result] = (await project.annotations(seriesId)).filter(
      ({ row }) => row.provenance.actor.kind === "processor",
    );
    expect(result?.row.status).toBe("proposal");
    const body = result?.payload.body as { segments: unknown; mask: { asset: string } } | undefined;
    report.segments = body?.segments;
    // Voxels per label value, to compare with a direct TotalSegmentator run on the same file.
    const mask = await readVolumeFile(await project.readAsset(body?.mask.asset ?? ""), "nifti");
    const voxels: Record<number, number> = {};
    for (const value of mask.scalars) if (value) voxels[value] = (voxels[value] ?? 0) + 1;
    report.voxels = voxels;
    report.dimensions = mask.geometry.dimensions;
  });

  const text = JSON.stringify(report, null, 2);
  console.log(`totalsegmentator: ${text}`);
  await testInfo.attach("totalsegmentator.json", { body: text, contentType: "application/json" });
});
