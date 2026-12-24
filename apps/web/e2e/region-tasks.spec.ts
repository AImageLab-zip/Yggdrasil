/**
 * Region-level tasks (spec §6): a box task and a required classification whose `regionOf`
 * names it. Drawing a box selects it and shows its region task under it; the answer autosaves
 * like any other (its first server save waits for the box's create), survives a reload and the
 * autosave matrix (tab close, offline, Lock), and Submit refuses a box whose required region
 * task is unanswered, naming the task. The box is marked in the shape list and the viewer until
 * it is answered, and deleting it deletes its region answer.
 *
 * A processor's answer on a box shows under it as a proposal ("Use"); opinions
 * mode lists region answers under their box, read-only; and "Next item" offers the
 * series while a box of the reader's there lacks its required region answer.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { interrupt, type Place, type Scenario, unlockInPlace, watchErrors } from "./autosave.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotate,
  annotating,
  expandShapeLists,
  expectSynced,
  openPanel,
  showTask,
  signInWithOtp,
  submitByLeaving,
  unlockWithDeviceKey,
} from "./helpers.ts";
import {
  axialThroughCentre,
  openSeries,
  type Point3,
  uploadPhantom,
  volumeLoaded,
} from "./phantom.ts";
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
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "extent",
      name: "Extent",
      type: "ygg.geometry.box@1",
      level: "series",
      modality: "ct",
      config: { labels: [{ id: "lesion", name: "Lesion", color: "#FFB224" }] },
    },
    {
      id: "kind",
      name: "Kind",
      type: "ygg.classification.single@1",
      level: "region",
      regionOf: "extent",
      required: true,
      config: {
        options: [
          { id: "cyst", name: "Cyst" },
          { id: "solid", name: "Solid" },
        ],
      },
    },
  ],
  // The processor whose answers the proposal test writes (`FreshProject.proposeAnswer`).
  processors: [
    {
      id: "classifier",
      trigger: "manual",
      access: "per-job",
      outputs: [{ output: "kind", task: "kind" }],
    },
  ],
});

const DESCRIPTOR = {
  id: "ygg.classifier",
  version: "1.0.0",
  name: "Classifier",
  inputs: { level: "series", modalities: ["ygg.volume@1"] },
  outputs: [{ id: "kind", type: "ygg.classification.single@1" }],
  triggers: ["manual"],
  access: "per-job",
};

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
// These tests read the task panel's shape rows: the list expanded.
test.beforeEach(({ context }) => expandShapeLists(context));
test.describe.configure({ mode: "default" });

let project: FreshProject;
let seriesId = "";

test.beforeAll(async ({ browser }, testInfo) => {
  testInfo.setTimeout(180_000);
  ({ project } = await FreshProject.createActive("region-tasks", MANIFEST, ["Modena"]));
  await project.registerProcessor("classifier", DESCRIPTOR);
  const page = await browser.newPage();
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await uploadPhantom(page, project, testInfo, "REGION-001");
  await page.goto("/");
  await unlockWithDeviceKey(page, project.admin.device);
  seriesId = await openSeries(page, project);
  await page.close();
});

const place = (): Place => ({
  account: project.admin,
  path: annotating(`/projects/${project.id}/workspace?item=${seriesId}`),
  ready: async (page) => {
    await volumeLoaded(page);
    // In annotation mode one task at a time, the boxes'; else the side bar's answers.
    if ((await page.locator('[data-guide="workspace"]').getAttribute("data-annotating")) !== null)
      await showTask(page, "Extent");
    else await openPanel(page, "answers");
    await expect(page.locator('[data-guide="task-extent"]')).toBeVisible({ timeout: 30_000 });
  },
});

const series = (page: Page) => page.locator('[data-guide="task-section-series"]');
const saved = (page: Page) => expectSynced(page);
const shapeItem = (page: Page, id: string) =>
  page.locator(`[data-guide="shape-item"][data-annotation="${id}"]`);
/** The option of the region task's own field (a proposal's read-only answer comes after it). */
const kind = (scope: Page | Locator, name: string) =>
  scope
    .locator('[data-guide="region-tasks"] [data-guide="task-kind"]')
    .getByRole("radio", { name })
    .first();

/** Picks an option of the selected box's region task. */
const pick = (page: Page, name: string) =>
  page
    .locator('[data-guide="region-tasks"] [data-guide="task-kind"]')
    .getByText(name, { exact: true })
    .click();

/**
 * Selects box `id` in the viewer, as a reader does (the panel lists only the selected shape):
 * a click inside it, off its handles, with no tool armed.
 */
async function selectBox(page: Page, id: string): Promise<void> {
  const armed = page.locator('[data-guide^="palette-tool-"][aria-pressed="true"]');
  if ((await armed.count()) > 0) await armed.first().click();
  const [, , z] = await volumeHook(page, seriesId).focalPoint("axial");
  if (Math.abs(z) >= 0.05) await axialThroughCentre(page, seriesId);
  const box = page
    .locator(
      `[data-guide="shape-overlay"][data-view="axial"] [data-guide="shape"][data-key$="${id}"]`,
    )
    .first();
  const [cx = 0, cy = 0] = ((await box.getAttribute("data-centre")) ?? "").split(",").map(Number);
  const [corner = "0,0"] = ((await box.getAttribute("data-points")) ?? "").split(" ");
  const [hx = 0, hy = 0] = corner.split(",").map(Number);
  const origin = await page
    .locator('[data-guide="shape-overlay"][data-view="axial"]')
    .first()
    .boundingBox();
  await page.mouse.click(
    (origin?.x ?? 0) + cx * 0.6 + hx * 0.4,
    (origin?.y ?? 0) + cy * 0.6 + hy * 0.4,
  );
  await expect(shapeItem(page, id)).toHaveAttribute("data-selected", "true");
}

/** Draws box `n` on the axial slice z = 0, apart from the others; returns its annotation ID. */
async function drawBox(page: Page, n: number): Promise<string> {
  const x = -70 + 14 * n;
  const corners: [Point3, Point3] = [
    [x, -20, 0],
    [x + 8, -12, 0],
  ];
  // A crosshair click on the plane already through the centre may nudge it a slice away.
  const [, , z] = await volumeHook(page, seriesId).focalPoint("axial");
  if (Math.abs(z) >= 0.05) await axialThroughCentre(page, seriesId);
  await showTask(page, "Extent");
  await page.locator('[data-guide="workspace-viewer"]').hover();
  await page.keyboard.press("o");
  for (const corner of corners) {
    const [cx, cy] = await volumeHook(page, seriesId).clientPoint("axial", corner);
    await page.mouse.click(cx, cy);
  }
  await page.keyboard.press("Escape");
  // A new shape is selected: its region tasks show under it.
  const selected = page.locator('[data-guide="shape-item"][data-selected]');
  await expect(selected).toHaveCount(1);
  const id = (await selected.getAttribute("data-annotation")) ?? "";
  await expect(kind(shapeItem(page, id), "Cyst")).toBeVisible();
  return id;
}

/** The reader's live region answers on the server, by the box they annotate. */
async function answers(): Promise<Record<string, string | undefined>> {
  const rows = await project.annotationsOf({ task: "kind" });
  return Object.fromEntries(
    rows
      .filter(({ row }) => row.deletedAt === null && row.provenance.actor.kind === "user")
      .map(({ row, payload }) => [row.target.id, (payload.body as { choice?: string }).choice]),
  );
}

/** Box `id` is back with its answer, which reaches the server on that box. */
async function isBack(page: Page, id: string, choice: string): Promise<void> {
  await selectBox(page, id);
  await expect(kind(shapeItem(page, id), choice)).toBeChecked();
  await saved(page);
  await expect.poll(async () => (await answers())[id], { timeout: 30_000 }).toBe("cyst");
  const box = await project.annotationsOf({ task: "extent" });
  expect(box.some(({ row }) => row.id === id && row.deletedAt === null)).toBe(true);
}

test("a region answer is saved on its box and back after a reload", async ({ context, page }) => {
  test.setTimeout(120_000);
  await context.addInitScript(enableViewerHooks);
  const errors = watchErrors(context);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(place().path);
  await unlockInPlace(page, place());
  const id = await drawBox(page, 0);
  await pick(page, "Cyst");
  await saved(page);
  await expect.poll(async () => (await answers())[id], { timeout: 30_000 }).toBe("cyst");

  await page.reload();
  await unlockInPlace(page, place());
  await isBack(page, id, "Cyst");
  // Selecting another shape switches the region tasks to it.
  const other = await drawBox(page, 1);
  await expect(kind(shapeItem(page, other), "Cyst")).not.toBeChecked();
  await expect(shapeItem(page, id).locator('[data-guide="region-tasks"]')).toHaveCount(0);
  // Answered, so that a later test of this worker meets no unanswered box.
  await pick(page, "Solid");
  await expect(kind(shapeItem(page, other), "Solid")).toBeChecked();
  await saved(page);
  expect(errors).toEqual([]);
});

const MATRIX: Scenario[] = ["a", "c", "d"];
for (const [n, scenario] of MATRIX.entries()) {
  test(`(${scenario}) a region answer drawn with its box survives the autosave matrix`, async ({
    context,
    page,
  }) => {
    test.setTimeout(150_000);
    await context.addInitScript(enableViewerHooks);
    const errors = watchErrors(context);
    let id = "";
    const back = await interrupt(scenario, context, page, place(), async (page) => {
      id = await drawBox(page, 2 + n);
      await pick(page, "Cyst");
    });
    await isBack(back, id, "Cyst");
    expect(errors).toEqual([]);
  });
}

test("Submit names a required region task left unanswered; deleting the box deletes its answer", async ({
  context,
  page,
}) => {
  test.setTimeout(120_000);
  await context.addInitScript(enableViewerHooks);
  const errors = watchErrors(context);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(place().path);
  await unlockInPlace(page, place());
  const id = await drawBox(page, 6);
  // Marked until answered, in the list and in the viewer.
  await expect(shapeItem(page, id)).toHaveAttribute("data-pending", "true");
  await expect(
    page.locator(`[data-guide="shape"][data-key$="${id}"][data-pending]`).first(),
  ).toBeAttached();

  // Leaving annotation mode submits (explicit submission): refused, so the side bar's Answers opens
  // by itself and the section says why.
  await page.locator('[data-guide="view-mode"]').click();
  await expect(page.locator('[data-guide="rail-panel"][data-panel="answers"]')).toBeVisible();
  await expect(series(page).locator('[data-guide="submit-error"]')).toHaveText(
    /^Answer Kind for Lesion \d+ first\.$/,
  );
  await annotate(page);
  // The box is selected again, its region task shown and flagged.
  await expect(shapeItem(page, id)).toHaveAttribute("data-selected", "true");
  await expect(kind(shapeItem(page, id), "Cyst")).toBeVisible();

  await pick(page, "Cyst");
  await expect(shapeItem(page, id)).not.toHaveAttribute("data-pending");
  await expect(page.locator(`[data-guide="shape"][data-key$="${id}"][data-pending]`)).toHaveCount(
    0,
  );
  await saved(page);
  await expect.poll(async () => (await answers())[id], { timeout: 30_000 }).toBe("cyst");

  // The server deletes a box's region answers with it.
  await shapeItem(page, id).locator('[data-guide="shape-delete"]').click();
  await expect(shapeItem(page, id)).toHaveCount(0);
  await expect.poll(async () => (await answers())[id], { timeout: 30_000 }).toBeUndefined();
  expect(errors).toEqual([]);
});

/** Signs in and opens the workspace with no item open. */
async function openWorkspace(page: Page): Promise<void> {
  await page.goto(annotating(`/projects/${project.id}/workspace`));
  await unlockInPlace(page, {
    ...place(),
    ready: async (page) => {
      await expect(page.locator('[data-guide="next-item"]')).toBeVisible({ timeout: 30_000 });
    },
  });
}

/** The box `id` is on the server (its region answers can target it). */
const boxSaved = (id: string) =>
  expect
    .poll(
      async () =>
        (await project.annotationsOf({ task: "extent" })).some(
          ({ row }) => row.id === id && row.deletedAt === null,
        ),
      { timeout: 30_000 },
    )
    .toBe(true);

test("a processor's answer on a box shows under it; Use adopts it", async ({
  context,
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await context.addInitScript(enableViewerHooks);
  const errors = watchErrors(context);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(place().path);
  await unlockInPlace(page, place());
  const id = await drawBox(page, 7);
  await boxSaved(id);
  const proposal = await project.proposeAnswer(
    testInfo.outputPath("proposal.json"),
    "kind@1",
    "ygg.classification.single@1",
    { kind: "annotation", id },
    { body: { choice: "solid" } },
  );

  await page.reload();
  await unlockInPlace(page, place());
  await selectBox(page, id);
  const item = shapeItem(page, id).locator('[data-guide="region-tasks"] [data-guide="proposal"]');
  await expect(item).toContainText("Classifier 1.0.0", { timeout: 30_000 });
  await expect(kind(shapeItem(page, id), "Solid")).not.toBeChecked();
  await item.locator('[data-guide="proposal-adopt"]').click();
  await expect(kind(shapeItem(page, id), "Solid")).toBeChecked();
  await saved(page);
  await expect.poll(async () => (await answers())[id], { timeout: 30_000 }).toBe("solid");
  const mine = (await project.annotationsOf({ task: "kind" })).find(
    ({ row }) => row.target.id === id && row.provenance.actor.kind === "user",
  );
  expect(mine?.row.provenance.derivedFrom).toEqual([proposal]);
  expect(errors).toEqual([]);
});

test("opinions mode lists each box's region answers under it, read-only", async ({
  context,
  page,
}) => {
  test.setTimeout(150_000);
  await context.addInitScript(enableViewerHooks);
  const errors = watchErrors(context);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(place().path);
  await unlockInPlace(page, place());
  const good = await drawBox(page, 8);
  await pick(page, "Cyst");
  const bad = await drawBox(page, 9);
  await pick(page, "Solid");
  await saved(page);
  await submitByLeaving(page);

  const region = (page: Page, box: string) =>
    page.locator(
      `[data-guide="review-item"][data-annotation="${box}"] [data-guide="review-region-item"]`,
    );
  const opinionsMode = async (page: Page) => {
    // Opinions mode is outside annotation mode.
    const exit = page.locator('[data-guide="view-mode"]');
    if (await exit.isVisible()) await exit.click();
    await openPanel(page, "opinions");
    await expect(region(page, good)).toBeVisible({ timeout: 30_000 });
  };
  await opinionsMode(page);
  await page.reload();
  await unlockInPlace(page, place());
  await opinionsMode(page);
  for (const box of [good, bad]) {
    await expect(region(page, box)).toContainText("Kind");
    await expect(region(page, box).locator('[data-guide="annotation-status"]')).toHaveText(
      "Submitted",
    );
  }
  // Answers read as text.
  await expect(region(page, good).locator('[data-guide="field-answer"]')).toHaveText("Cyst");
  await expect(region(page, bad).locator('[data-guide="field-answer"]')).toHaveText("Solid");
  await expect(page.getByRole("button", { name: /^(Accept|Reject)$/ })).toHaveCount(0);
  const statuses = Object.fromEntries(
    (await project.annotationsOf({ task: "kind" }))
      .filter(({ row }) => row.provenance.actor.kind === "user")
      .map(({ row }) => [row.target.id, row.status]),
  );
  expect([statuses[good], statuses[bad]]).toEqual(["submitted", "submitted"]);
  expect(errors).toEqual([]);
});

test("Next item offers a series while a box there lacks its required region answer", async ({
  context,
  page,
}) => {
  test.setTimeout(150_000);
  await context.addInitScript(enableViewerHooks);
  const errors = watchErrors(context);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  // Every box so far is answered: nothing is queued.
  await openWorkspace(page);
  await page.locator('[data-guide="next-item"]').click();
  await expect(page.locator('[data-guide="queue-empty"]')).toBeVisible();

  await page.goto(place().path);
  await unlockInPlace(page, place());
  const id = await drawBox(page, 10);
  await boxSaved(id);

  // The queue opens the series with the unanswered box.
  await openWorkspace(page);
  await page.locator('[data-guide="next-item"]').click();
  await expect(page).toHaveURL(new RegExp(`item=${seriesId}`));
  await place().ready(page);
  await expect(page.locator('[data-guide="queue-empty"]')).toHaveCount(0);
  // A box lacking the answer is selected: its region task is on screen. Earlier tests
  // may have left others lacking it too.
  await expect(
    page.locator('[data-guide="shape-item"][data-pending="true"][data-selected="true"]'),
  ).toHaveCount(1);
  if ((await shapeItem(page, id).count()) === 0) await selectBox(page, id);
  await expect(shapeItem(page, id)).toHaveAttribute("data-pending", "true");
  await expect(shapeItem(page, id)).toHaveAttribute("data-selected", "true");
  await pick(page, "Cyst");
  await saved(page);
  await expect.poll(async () => (await answers())[id], { timeout: 30_000 }).toBe("cyst");

  // Answered, it is no longer offered.
  await openWorkspace(page);
  await page.locator('[data-guide="next-item"]').click();
  await expect(page.locator('[data-guide="queue-empty"]')).toBeVisible();
  expect(errors).toEqual([]);
});
