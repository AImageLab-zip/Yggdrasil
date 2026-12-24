/**
 * Boxes imported with `ygg annotate --answers` are a reader's starting point (spec §6): they are in
 * the task's list at once; one press in a box's row gives it another label, which makes the
 * reader's copy. Deleting one, or the copy of one, takes it off that reader's image and out of what
 * they submit, in one undo step, also after a reload and in a second submission. The import itself
 * stays as it is: another reader still sees every box.
 */
import { writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { synthPng } from "../../../scripts/seed/synthetic.ts";
import { watchErrors } from "./autosave.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  annotating,
  expectSynced,
  signInWithOtp,
  submitByLeaving,
  uniqueEmail,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS } from "./viewer.ts";
import { loginYgg, Ygg } from "./ygg.ts";

const WIDTH = 160;
const HEIGHT = 120;
const PATIENT = "PLATE-001";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  settings: { submission: "explicit" },
  modalities: [
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      name: "Photo",
      formats: ["png"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "marks",
      name: "Marks",
      type: "ygg.geometry.box@1",
      level: "asset",
      modality: "photo",
      required: true,
      independent: false,
      derive: "any",
      importedVisibility: "always",
      config: {
        labels: [
          { id: "cover", name: "Cover", color: "#E5484D" },
          { id: "keep", name: "Keep", color: "#30A46C" },
        ],
      },
    },
  ],
});

/** Four boxes in a row, 24 pixels wide. */
const BOXES = [0, 1, 2, 3].map((i) => ({
  task: "marks",
  patient: PATIENT,
  dataset: "Plates",
  body: { label: "cover" },
  selector: {
    space: "pixel",
    geometry: { type: "Box", min: [10 + i * 36, 40], max: [34 + i * 36, 80] },
  },
}));

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

const overlay = (page: Page) => page.locator('[data-guide="shape-overlay"] [data-guide="shape"]');
const count = (page: Page) => page.locator('[data-guide="task-marks"] [data-guide="shape-count"]');

async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await unlockHere(page);
  await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });
}

test("a reader relabels and deletes boxes imported with ygg annotate; nobody else's change", async ({
  browser,
  context,
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const errors = watchErrors(context);
  const { project, sites } = await FreshProject.createActive("imported-shapes", MANIFEST, [
    "Modena",
  ]);
  const { series } = await project.createSeries(
    sites.get("Modena") ?? "",
    PATIENT,
    "photo",
    "ygg.image2d@1",
  );
  await project.uploadAsset(
    series,
    synthPng({ width: WIDTH, height: HEIGHT, colourType: 2, bitDepth: 8 }, (x, y) => [
      60 + (x >> 1),
      70 + (y >> 1),
      90,
    ]),
    {
      kind: "asset",
      format: "png",
      mediaType: "image/png",
      image: { width: WIDTH, height: HEIGHT },
    },
  );
  const reader = await Account.create(uniqueEmail("imported-reader"));
  const other = await Account.create(uniqueEmail("imported-other"));
  await project.admit(reader, "annotator");
  await project.admit(other, "annotator");

  const configDir = testInfo.outputPath("config");
  await loginYgg(project.admin.email, configDir);
  const file = testInfo.outputPath("boxes.jsonl");
  writeFileSync(file, BOXES.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const run = new Ygg(["annotate", "--answers", file, "--project", project.id], configDir);
  expect(await run.code(), run.text).toBe(0);
  const imports = await project.annotationsOf({ task: "marks" });
  expect(imports.map(({ row }) => row.dataset)).toEqual(Array(4).fill("Plates"));

  const path = annotating(`/projects/${project.id}/workspace?item=${series}`);
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, reader.email);
  await unlockWithDeviceKey(page, reader.device);
  await open(page, path);
  const task = page.locator('[data-guide="task-marks"]');
  const row = task.locator('[data-guide="shape-item"][data-selected]');
  await expect(count(page)).toHaveText("4 shapes", { timeout: 30_000 });
  await expect(overlay(page)).toHaveCount(4);

  await test.step("one press in its row gives a box another label", async () => {
    await overlay(page).nth(0).locator("path").first().click();
    await expect(row).toHaveAttribute("data-untouched", "true");
    await row.locator('[data-label="keep"]').click();
    await expect(row).not.toHaveAttribute("data-untouched", "true");
    await expect(row.locator('[data-guide="shape-select"]')).toHaveText("Keep");
    await expect(count(page)).toHaveText("4 shapes");
  });

  await test.step("Delete takes one away; undo gives it back; its copy's deletion too", async () => {
    await overlay(page).and(page.locator('[data-label="Cover"]')).first().locator("path").click();
    await page.keyboard.press("Delete");
    await expect(overlay(page)).toHaveCount(3);
    await expect(count(page)).toHaveText("3 shapes");
    await page.keyboard.press("Control+z");
    await expect(overlay(page)).toHaveCount(4);
    await page.keyboard.press("Control+Shift+z");
    await expect(overlay(page)).toHaveCount(3);
    await overlay(page).and(page.locator('[data-label="Keep"]')).locator("path").click();
    await row.locator('[data-guide="shape-delete"]').click();
    await expect(overlay(page)).toHaveCount(2);
    await expectSynced(page);
  });

  const mine = async () =>
    (await project.annotationsOf({ task: "marks" })).filter(
      ({ row: { deletedAt, provenance } }) =>
        deletedAt === null && provenance.actor.id === reader.userId,
    );

  await test.step("they stay away after a reload, and from both submissions", async () => {
    await open(page, path);
    await expect(count(page)).toHaveText("2 shapes", { timeout: 30_000 });
    await expect(overlay(page)).toHaveCount(2);
    for (let round = 0; round < 2; round += 1) {
      await submitByLeaving(page);
      await expect.poll(async () => (await mine()).length, { timeout: 30_000 }).toBe(2);
      expect((await mine()).map(({ row: { status } }) => status)).toEqual([
        "submitted",
        "submitted",
      ]);
      await open(page, path);
      await expect(overlay(page)).toHaveCount(2);
    }
  });

  await test.step("the import stays, and another reader sees all of it", async () => {
    const left = (await project.annotationsOf({ task: "marks" })).filter(
      ({ row: { dataset, deletedAt } }) => dataset && deletedAt === null,
    );
    expect(left).toHaveLength(4);
    const others = await browser.newContext();
    const theirs = await others.newPage();
    await theirs.addInitScript(enableViewerHooks);
    await signInWithOtp(theirs, other.email);
    await unlockWithDeviceKey(theirs, other.device);
    await open(theirs, path);
    await expect(count(theirs)).toHaveText("4 shapes", { timeout: 30_000 });
    await others.close();
  });
  expect(errors).toEqual([]);
});
