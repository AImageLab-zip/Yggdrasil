/**
 * The first-time guide to drawing and fixing outlines and selecting to fix (spec §12), on a
 * picture with a polygon task:
 *
 * - An account that has not been through the guide meets it in the middle of the screen as soon
 *   as it annotates. It reads it to its last step, or leaves it with Skip or Escape; either way it
 *   never comes back.
 * - Selecting a polygon, on the image or in the list, arms the polygon tool on it; with the tool
 *   armed and nothing in progress, a click on another polygon selects that one.
 */
import { expect, type Page, test } from "@playwright/test";
import { synthPng } from "../../../scripts/seed/synthetic.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  expectSynced,
  operatorSql,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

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
      id: "teeth",
      name: "Teeth",
      type: "ygg.geometry.polygon@1",
      level: "asset",
      modality: "photo",
      config: { labels: [{ id: "tooth", name: "Tooth", color: "#30A46C" }] },
    },
  ],
});

const WIDTH = 128;
const HEIGHT = 96;
const picture = () =>
  synthPng({ width: WIDTH, height: HEIGHT, colourType: 2, bitDepth: 8 }, () => [120, 40, 50]);

/** Two squares apart, in the picture's pixels. */
const LEFT: [number, number][] = [
  [10, 20],
  [40, 20],
  [40, 60],
  [10, 60],
];
const RIGHT: [number, number][] = [
  [70, 20],
  [110, 20],
  [110, 60],
  [70, 60],
];

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

let project: FreshProject;
let series = "";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("annotation-primer", MANIFEST, ["Modena"]);
  project = created.project;
  const site = created.sites.get("Modena") ?? "";
  ({ series } = await project.createSeries(site, "PRIMER-001", "photo", "ygg.image2d@1"));
  await project.uploadAsset(series, picture(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width: WIDTH, height: HEIGHT },
  });
});

const workspace = () => annotating(`/projects/${project.id}/workspace?item=${series}`);

async function signIn(page: Page): Promise<void> {
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
}

async function openWorkspace(page: Page): Promise<void> {
  await page.goto(workspace());
  await unlockHere(page);
  await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });
}

/** Makes the account one that has not been through the guide, on the server and this device. */
async function asNewToTheGuide(page: Page): Promise<void> {
  operatorSql(
    "UPDATE users SET guide_tours = array_remove(guide_tours, 'primer.polygon') WHERE email = %s",
    [project.admin.email],
  );
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("ygg-guides:")) localStorage.removeItem(key);
    }
  });
}

test("an account meets the guide once, read to its end", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await asNewToTheGuide(page);
  await page.goto(workspace());
  await unlockHere(page);
  const guide = page.getByRole("alertdialog");
  await expect(guide).toBeVisible({ timeout: 30_000 });
  await expect(guide).toContainText("This guide shows once");
  await expect(guide).toContainText("Step 1 of 5");
  // It starts with the outline tool's two gestures.
  await expect(guide).toContainText("Click for corners, or press and drag to trace");
  // It never holds the reader: Skip is there at every step but the last.
  await expect(guide.locator('[data-guide="primer-skip"]')).toBeVisible();
  for (let step = 1; step < 5; step++) {
    await guide.getByRole("button", { name: "Next" }).click();
  }
  // The project submits explicitly (the default): Next item submits.
  await expect(guide).toContainText("Next item (N) submits it");
  await expect(guide.locator('[data-guide="primer-skip"]')).toHaveCount(0);
  await guide.getByRole("button", { name: "Start annotating" }).click();
  await expect(guide).toHaveCount(0);
  // Recorded for the account: not again on this device after a reload.
  await page.reload();
  await unlockHere(page);
  await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});

test("Skip and Escape leave the guide for good", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const guide = page.getByRole("alertdialog");
  const reopened = async () => {
    await page.goto(workspace());
    await unlockHere(page);
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
  };

  await asNewToTheGuide(page);
  await page.goto(workspace());
  await unlockHere(page);
  await expect(guide).toBeVisible({ timeout: 30_000 });
  await guide.locator('[data-guide="primer-skip"]').click();
  await expect(guide).toHaveCount(0);
  await reopened();
  await expect(guide).toHaveCount(0);

  await asNewToTheGuide(page);
  await page.goto(workspace());
  await unlockHere(page);
  await expect(guide).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Escape");
  await expect(guide).toHaveCount(0);
  // Escape left the guide, not annotation mode.
  await expect(page.locator('[data-guide="workspace"][data-annotating]')).toBeVisible();
  await reopened();
  await expect(guide).toHaveCount(0);
});

test("selecting a polygon arms the polygon tool; a click on another selects it", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await signIn(page);
  await openWorkspace(page);
  const hook = viewerHook(page, series);
  const tool = page.locator('[data-guide="palette-tool-polygon"]');
  const selected = page.locator('[data-guide="shape"][data-selected="true"]');
  const click = async (pixel: [number, number]) => {
    const [x, y] = await hook.clientPointOfImage(pixel);
    await page.mouse.click(x, y);
  };

  await page.locator('[data-guide="workspace-viewer"]').hover();
  await page.keyboard.press("g");
  for (const outline of [LEFT, RIGHT]) {
    for (const vertex of outline) await click(vertex);
    await page.keyboard.press("Enter");
  }
  await expect(page.locator('[data-guide="shape"]')).toHaveCount(2, { timeout: 30_000 });
  await expectSynced(page);

  // Escape puts the tool down, then clears the selection.
  await page.keyboard.press("Escape");
  await expect(tool).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Escape");
  await expect(selected).toHaveCount(0);

  // A click on the left square selects it, and the polygon tool is on.
  await click([25, 40]);
  await expect(selected).toHaveCount(1);
  const left = await selected.getAttribute("data-key");
  await expect(tool).toHaveAttribute("aria-pressed", "true");

  // With the tool on and nothing drawn, a click on the right square selects it: no new vertex.
  await click([90, 40]);
  await expect(selected).toHaveCount(1);
  expect(await selected.getAttribute("data-key")).not.toBe(left);
  await expect(tool).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('[data-guide="shape"]')).toHaveCount(2);
});
