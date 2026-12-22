/**
 * What carries a reader through their work (spec §12): "Next item" walks the whole queue whatever
 * the level of its items' tasks, starts over past the last, and says when only the item on screen
 * is left; the number keys show on the one question they answer; an invalid answer keeps its page
 * from counting as done; and a processor's runs on one item are told apart by their settings.
 */
import { expect, type Page, test } from "@playwright/test";
import { synthPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  expectSynced,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { LOCAL_SERVICES_ARGS } from "./viewer.ts";

const single = (options: string[]) => ({
  options: options.map((name) => ({ id: name.toLowerCase(), name })),
});

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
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
      id: "history",
      name: "History",
      type: "ygg.classification.boolean@1",
      level: "patient",
      required: true,
    },
    {
      id: "grade",
      name: "Grade",
      type: "ygg.classification.single@1",
      level: "series",
      modality: "photo",
      config: single(["Low", "High"]),
    },
    {
      id: "quality",
      name: "Quality",
      type: "ygg.classification.ordinal@1",
      level: "series",
      modality: "photo",
      config: {
        scale: ["Poor", "Moderate", "Excellent"].map((name) => ({ id: name.toLowerCase(), name })),
      },
    },
    {
      id: "signs",
      name: "Signs",
      type: "ygg.classification.multi@1",
      level: "series",
      modality: "photo",
      config: { ...single(["Redness", "Swelling", "Scale"]), maxSelected: 2 },
    },
  ],
  processors: [
    {
      id: "classifier",
      trigger: "manual",
      access: "per-job",
      outputs: [{ output: "grade", task: "grade" }],
    },
  ],
  settings: { submission: "auto" },
});

const DESCRIPTOR = {
  id: "ygg.classifier",
  version: "1.0.0",
  name: "Classifier",
  inputs: { level: "series", modalities: ["ygg.image2d@1"] },
  outputs: [{ id: "grade", type: "ygg.classification.single@1" }],
  parameters: {
    type: "object",
    properties: { threshold: { type: "number", title: "Threshold", default: 0.5 } },
  },
  triggers: ["manual"],
  access: "per-job",
};

const picture = () =>
  synthPng({ width: 96, height: 64, colourType: 2, bitDepth: 8 }, () => [90, 60, 140]);

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "default" });

let project: FreshProject;
const items: { patient: string; series: string }[] = [];

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("reader-flow", MANIFEST, ["Modena"]);
  project = created.project;
  await project.registerProcessor("classifier", DESCRIPTOR);
  const site = created.sites.get("Modena") ?? "";
  for (const code of ["FLOW-001", "FLOW-002", "FLOW-003"]) {
    const { patient, series } = await project.createSeries(site, code, "photo", "ygg.image2d@1");
    await project.uploadAsset(series, picture(), {
      kind: "asset",
      format: "png",
      mediaType: "image/png",
      image: { width: 96, height: 64 },
    });
    items.push({ patient, series });
  }
});

const at = (index: number) => items[index]?.series ?? "";
const task = (page: Page, id: string) => page.locator(`[data-guide="task-${id}"]`);

/** Opens item `index` in annotation mode. */
async function openItem(page: Page, index: number): Promise<void> {
  page.on("pageerror", (error) => {
    throw error;
  });
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${at(index)}`));
  await unlockHere(page);
  await expect(page.locator('[data-guide="task-switcher"]')).toBeVisible({ timeout: 30_000 });
}

/** Shows the task page named `name`. */
async function turnTo(page: Page, name: string): Promise<void> {
  await page.locator('[data-guide="task-switcher"]').getByRole("button").click();
  await page.getByRole("option", { name }).click();
}

test("the number keys show on the question they answer; an invalid answer is to fix", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openItem(page, 0);
  await turnTo(page, "Questions · Series");
  const keys = (id: string) => task(page, id).locator("kbd:visible");
  const taking = page.locator('[data-active="true"] kbd:visible');

  // Before any is used, the first question takes them.
  await expect(keys("grade")).toHaveText(["1", "2"]);
  await expect(page.locator("[data-keys]")).toHaveCount(1);
  await expect(keys("quality")).toHaveCount(0);
  await expect(keys("signs")).toHaveCount(0);

  // A short scale shows them too once used, and keeps them away from the image.
  await task(page, "quality").getByText("Excellent", { exact: true }).click();
  await expect(keys("quality")).toHaveText(["1", "2", "3"]);
  await expect(taking).toHaveText(["1", "2", "3"]);
  await expect(keys("grade")).toHaveCount(0);
  await page.locator('[data-guide="task-progress"]').click();
  await expect(keys("quality")).toHaveText(["1", "2", "3"]);
  await page.keyboard.press("2");
  await expect(task(page, "quality").getByRole("radio", { name: "Moderate" })).toBeChecked();
  await expect(task(page, "grade").getByRole("radio", { checked: true })).toHaveCount(0);
  await expectNoViolations(page);

  // Three signs where two are allowed: the page is no longer done, and says why.
  const cells = page.locator('[data-guide="task-steps"]');
  await expect(cells).toHaveAccessibleName("1 of 2 tasks done");
  for (const sign of ["Redness", "Swelling", "Scale"]) {
    await task(page, "signs").getByText(sign, { exact: true }).click();
  }
  await expect(task(page, "signs")).toContainText("Select fewer options.");
  await expect(cells).toHaveAccessibleName("0 of 2 tasks done, 1 to fix");
  await expect(cells.locator('[data-guide="task-cell"][data-invalid] svg')).toBeVisible();
  await page.locator('[data-guide="task-switcher"]').getByRole("button").click();
  await expect(page.getByRole("option", { name: "Questions · Series" })).toContainText("To fix");
  await expectNoViolations(page);
  await page.keyboard.press("Escape");
  await task(page, "signs").getByText("Scale", { exact: true }).click();
  await expect(cells).toHaveAccessibleName("1 of 2 tasks done");
  await expectSynced(page);
});

test("a processor's runs on one item are named by their settings, latest first", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  for (const [choice, parameters] of [
    ["low", {}],
    ["high", { threshold: 0.8 }],
  ] as const) {
    await project.proposeAnswer(
      testInfo.outputPath(`${choice}.json`),
      "grade@1",
      "ygg.classification.single@1",
      { kind: "series", id: at(0) },
      { body: { choice } },
      parameters,
    );
  }
  await openItem(page, 0);
  await turnTo(page, "Questions · Series");
  const proposals = task(page, "grade").locator('[data-guide="proposal"]');
  await expect(proposals).toHaveCount(2);
  await expect(proposals.locator('[data-guide="proposal-run"]')).toHaveText([
    "Threshold: 0.8",
    "Default parameters",
  ]);
  await expect(proposals.first()).toContainText("High");
  await expectNoViolations(page);
});

test("Next item walks the whole queue, starts over, and says when only this item is left", async ({
  page,
}) => {
  test.setTimeout(150_000);
  // Opened from an address, not from the queue.
  await openItem(page, 0);
  const next = async (index: number) => {
    await page.keyboard.press("n");
    await expect(page).toHaveURL(new RegExp(`item=${at(index)}`));
    await expect(task(page, "history")).toBeAttached();
  };
  for (const index of [1, 2, 0, 1]) await next(index);

  // The others answered: the queue has the patient on screen only.
  for (const index of [0, 2]) {
    await project.annotate(
      "history@1",
      "ygg.classification.boolean@1",
      { kind: "patient", id: items[index]?.patient ?? "" },
      { body: { value: false } },
    );
  }
  await page.keyboard.press("n");
  const only = page.locator('[data-guide="queue-only-here"]');
  await expect(only).toHaveText("Only this item is left in your queue.");
  await expect(page).toHaveURL(new RegExp(`item=${at(1)}`));
  await expectNoViolations(page);

  // Answered and pressed at once: nothing required is left, so the optional work comes.
  await turnTo(page, "Questions · Patient");
  await task(page, "history").getByText("Yes", { exact: true }).click();
  await page.keyboard.press("n");
  await expect(page).not.toHaveURL(new RegExp(`item=${at(1)}`));
  await expect(only).toHaveCount(0);
  await expect(page.locator('[data-guide="queue-empty"]')).toHaveCount(0);
});
