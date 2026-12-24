/**
 * Ground truth is no proposal (the owner, 9 December 2026, IOP-Compass): a task that takes its
 * processor's outputs as they are (`autoAccept`, as an importer run writes a dataset's outlines)
 * shows them as shapes made and accepted for everyone. The task panel has no "Ground truth and
 * proposals" section, for the admin and for an annotator alike: it appears only for something
 * that waits for a decision. The task's list has the shapes from the start: an annotator clicks one
 * on the image and gives it another label in its row, which makes their own copy of it.
 */
import { expect, type Page, test } from "@playwright/test";
import { type Place, unlockInPlace, watchErrors } from "./autosave.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  annotating,
  expectSynced,
  signInWithOtp,
  uniqueEmail,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { openSeries, uploadPhantom, volumeLoaded } from "./phantom.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS } from "./viewer.ts";

const BOX = "ygg.geometry.box@1";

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
      id: "extent",
      name: "Extent",
      type: BOX,
      level: "series",
      modality: "ct",
      independent: false,
      autoAccept: true,
      config: {
        labels: [
          { id: "lesion", name: "Lesion", color: "#E5484D" },
          { id: "cyst", name: "Cyst", color: "#30A46C" },
        ],
      },
    },
  ],
  processors: [
    {
      id: "importer",
      trigger: "manual",
      access: "per-job",
      outputs: [{ output: "lesions", task: "extent" }],
    },
  ],
});

const DESCRIPTOR = {
  id: "ygg.importer",
  version: "1.0.0",
  name: "Importer",
  inputs: { level: "series", modalities: ["ygg.volume@1"] },
  outputs: [{ id: "lesions", type: BOX, labels: ["lesion"] }],
  triggers: ["manual"],
  access: "per-job",
};

const box = (min: number[], max: number[]) => ({
  space: "voxel",
  frameOfReference: "series",
  geometry: { type: "Box", min, max },
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/** The task panel and the viewer of `seriesId` for `account`: shapes, and no proposals. */
async function seesGroundTruth(page: Page, account: Account, path: string) {
  const place: Place = {
    account,
    path,
    ready: async (ready) => {
      await volumeLoaded(ready);
      await expect(ready.locator('[data-guide="task-extent"]')).toBeVisible({ timeout: 30_000 });
    },
  };
  await page.addInitScript(enableViewerHooks);
  await page.goto(place.path);
  await unlockInPlace(page, place);
  const task = page.locator('[data-guide="task-extent"]');
  // Drawn as answers, never dashed as proposals.
  const shapes = page.locator('[data-guide="shape-overlay"] [data-guide="shape"]');
  await expect.poll(() => shapes.count(), { timeout: 30_000 }).toBeGreaterThan(0);
  await expect(page.locator('[data-guide="shape"][data-proposal]')).toHaveCount(0);
  // Nothing to decide: no proposals section, no "Use", no "Use all".
  await expect(task.locator('[data-guide="proposal"]')).toHaveCount(0);
  await expect(task.locator('[data-guide="proposal-group"]')).toHaveCount(0);
  await expect(task.locator('[data-guide="proposals-adopt-all"]')).toHaveCount(0);
  await expect(task).not.toContainText("Ground truth");
  // They are in the task's list and count from the start.
  await expect(task.locator('[data-guide="shape-count"]')).toHaveText("2 shapes");
  await expect(task).not.toContainText("No shapes yet");
}

/** Clicks a box on the axial view and gives it the label Cyst in its row, by keyboard. */
async function relabelsOne(page: Page, project: FreshProject, outputs: readonly string[]) {
  const task = page.locator('[data-guide="task-extent"]');
  const box = page
    .locator('[data-guide="shape-overlay"][data-view="axial"] [data-guide="shape"]')
    .first();
  await box.locator("path").first().click();
  const row = task.locator('[data-guide="shape-item"][data-selected]');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute("data-untouched", "true");
  await row.locator('[data-guide="shape-relabel"] button').click();
  await page.getByRole("option", { name: "Cyst" }).click();
  // The reader's copy, still selected; the other shape stays as it came.
  await expect(row).toContainText("Cyst");
  await expect(row).not.toHaveAttribute("data-untouched", "true");
  await expect(task.locator('[data-guide="shape-count"]')).toHaveText("2 shapes");
  await expectSynced(page);
  const mine = (await project.annotationsOf({ task: "extent" })).filter(
    ({ row: { deletedAt, provenance } }) => deletedAt === null && provenance.actor.kind === "user",
  );
  expect(mine).toHaveLength(1);
  const [source, ...others] = mine[0]?.row.provenance.derivedFrom ?? [];
  expect(outputs).toContain(source);
  expect(others).toEqual([]);
}

test("auto-accepted outlines read as ground truth for the admin and an annotator", async ({
  browser,
  context,
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const errors = watchErrors(context);
  const { project } = await FreshProject.createActive("ground-truth", MANIFEST, ["Modena"]);
  await project.registerProcessor("importer", DESCRIPTOR);
  const annotator = await Account.create(uniqueEmail("gt-annotator"));
  await project.admit(annotator, "annotator");
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await uploadPhantom(page, project, testInfo, "GT-001");
  await page.goto("/");
  await unlockWithDeviceKey(page, project.admin.device);
  const seriesId = await openSeries(page, project);
  await project.proposeAnswers(
    testInfo.outputPath("outlines.json"),
    "extent@1",
    BOX,
    { kind: "series", id: seriesId },
    [box([8, 8, 14], [20, 20, 18]), box([40, 40, 14], [52, 52, 18])].map((selector) => ({
      body: { label: "lesion" },
      selector,
    })),
  );
  // The task takes them as they are: submitted, not proposals.
  const outputs = (await project.annotationsOf({ task: "extent" })).filter(
    ({ row }) => row.provenance.actor.kind === "processor",
  );
  expect(outputs.map(({ row }) => row.status)).toEqual(["submitted", "submitted"]);

  const path = annotating(`/projects/${project.id}/workspace?item=${seriesId}`);
  await seesGroundTruth(page, project.admin, path);

  const other = await browser.newContext();
  const annotatorPage = await other.newPage();
  await signInWithOtp(annotatorPage, annotator.email);
  await unlockWithDeviceKey(annotatorPage, annotator.device);
  await seesGroundTruth(annotatorPage, annotator, path);
  await relabelsOne(
    annotatorPage,
    project,
    outputs.map(({ row }) => row.id),
  );
  await other.close();
  expect(errors).toEqual([]);
});
