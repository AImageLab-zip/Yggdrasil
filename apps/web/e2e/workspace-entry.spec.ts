/**
 * Entering the workspace and finding one's way in it (spec §12):
 *
 * - With no item in the address, a reader who may annotate goes straight to the next item of their
 *   queue, in annotation mode; with nothing left there, the first patient opens in view mode.
 * - The workspace's tour starts by itself the first time an account opens it, can be left at any
 *   step, and stays in the More menu's Guide.
 * - View mode keeps the worklist while items are picked, until the reader hides it, and has no task
 *   panel; annotation mode puts the tasks in its place, and the worklist is a drawer that closes on
 *   a pick unless pinned; the tools are one row of icons above the image, each named by its
 *   tooltip, whose Image entry holds what the image looks like; the top bar's More menu holds the
 *   rest.
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { synthPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotate,
  expectSynced,
  more,
  openPanel,
  operatorSql,
  showWorklist,
  signInWithOtp,
  toolbarMenu,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { LOCAL_SERVICES_ARGS } from "./viewer.ts";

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
      id: "note",
      name: "Note",
      type: "ygg.value.text@1",
      level: "series",
      modality: "photo",
      required: true,
      config: { maxLength: 200 },
    },
  ],
  // Each answer is submitted once complete: an answered item leaves the queue.
  settings: { submission: "auto" },
});

const WIDTH = 96;
const HEIGHT = 64;
const picture = () =>
  synthPng({ width: WIDTH, height: HEIGHT, colourType: 2, bitDepth: 8 }, () => [90, 60, 140]);

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

let project: FreshProject;
let series = "";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("workspace-entry", MANIFEST, ["Modena"]);
  project = created.project;
  const site = created.sites.get("Modena") ?? "";
  ({ series } = await project.createSeries(site, "ENTRY-001", "photo", "ygg.image2d@1"));
  await project.uploadAsset(series, picture(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width: WIDTH, height: HEIGHT },
  });
});

const shell = (page: Page) => page.locator('[data-guide="workspace"]');
const ready = (page: Page) =>
  expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });

async function signIn(page: Page): Promise<void> {
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
}

test("the layout: the worklist or the tasks, a toolbar, a short top bar", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);
  await ready(page);

  const place = page.locator('[data-guide="worklist-place"]');
  const column = page.locator('[data-guide="task-panel-place"]');

  await test.step("View | Annotate swaps the worklist for the tasks; the image stays", async () => {
    await expect(column).toBeHidden();
    const list = await place.boundingBox();
    const viewer = await page.locator('[data-guide="workspace-viewer"]').boundingBox();
    await annotate(page);
    await expect(place).toBeHidden();
    await expect(column.locator('[data-guide="task-note"]')).toBeVisible();
    expect(await column.boundingBox()).toEqual(list);
    expect(await page.locator('[data-guide="workspace-viewer"]').boundingBox()).toEqual(viewer);
    // One cell per task, the current one ringed; the count is its name.
    await expect(page.getByRole("img", { name: "0 of 1 task done" })).toBeVisible();
    await page.locator('[data-guide="view-mode"]').click();
    await expect(shell(page)).not.toHaveAttribute("data-annotating", "true");
    await expect(column).toBeHidden();
    expect(await place.boundingBox()).toEqual(list);
    // One's own answers are the side bar's, closed until asked for.
    await expect(page.locator('[data-guide="task-note"]')).toHaveCount(0);
    const answers = await openPanel(page, "answers");
    await expect(answers.locator('[data-guide="task-overview"]')).toContainText("0 / 1");
    await expect(answers.locator('[data-guide="task-note"]')).toContainText("No answer");
    await expectNoViolations(page);
    await page.locator('[data-guide="rail-answers"]').click();
    await expect(answers).toHaveCount(0);
  });

  await test.step("annotating, the worklist is a drawer that closes on a pick, unless pinned", async () => {
    await annotate(page);
    await expect(place).toBeHidden();
    const worklist = await showWorklist(page);
    await expect(place).not.toHaveAttribute("data-pinned", "true");
    await expectNoViolations(page);
    for (const kind of ["patient", "study", "group"]) {
      const collapsed = worklist.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
      while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
    }
    // A patient's row opens the patient and unfolds what is under it: the list stays, the reader
    // is on their way down it. A series closes it.
    await worklist.locator('[data-guide="worklist-patient"]').first().click();
    await expect(place).toBeVisible();
    await worklist.locator('[data-guide="worklist-series"]').first().click();
    await expect(page).toHaveURL(new RegExp(`item=${series}`));
    await expect(place).toBeHidden();
    await ready(page);
    // Its key opens it, Escape closes it.
    await page.locator('[data-guide="workspace-viewer"]').hover();
    await page.keyboard.press("t");
    await expect(place).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(place).toBeHidden();
    // Pinned, it docks beside the work column and stays after a pick, and across a reload.
    await showWorklist(page);
    await page.locator('[data-guide="pin-worklist"]').click();
    await expect(place).toHaveAttribute("data-pinned", "true");
    await worklist.locator('[data-guide="worklist-patient"]').first().click();
    await worklist.locator('[data-guide="worklist-series"]').first().click();
    await expect(page).toHaveURL(new RegExp(`item=${series}`));
    await expect(place).toBeVisible();
    await page.reload();
    await unlockHere(page);
    await ready(page);
    await expect(place).toHaveAttribute("data-pinned", "true");
    await page.locator('[data-guide="pin-worklist"]').click();
    await page.locator('[data-guide="close-worklist"]').click();
    await expect(place).toBeHidden();
  });

  await test.step("the tools are one row of icons above the image; Image is one entry", async () => {
    const toolbar = page.locator('[data-guide="viewer-toolbar"]');
    const box = await toolbar.boundingBox();
    const viewer = await page.locator('[data-guide="workspace-viewer"]').boundingBox();
    const start = await column.boundingBox();
    // What follows the image: the side bar's open panel, else the side bar.
    const rail = await page
      .locator('[data-guide="rail-panel-place"]')
      .or(page.locator('[data-guide="rail"]'))
      .first()
      .boundingBox();
    // Above the image, across its width only: the image has the full width between the work
    // column and the side bar.
    expect(box?.y).toBe(viewer?.y);
    expect(box?.x).toBe(viewer?.x);
    expect(box?.width).toBe(viewer?.width);
    expect(viewer?.x).toBe((start?.x ?? 0) + (start?.width ?? 0));
    expect((viewer?.x ?? 0) + (viewer?.width ?? 0)).toBe(rail?.x);
    // One short row (36 px tool buttons, `ToolButton.tsx`) at a 1280 px window.
    expect(box?.height).toBeLessThanOrEqual(41);
    // Icons only: a tool's name and key are its tooltip's, on hover.
    const pan = toolbar.locator('[data-guide="stack-tool-pan"]');
    await expect(pan).toHaveText("");
    await expect(page.getByRole("button", { name: /tool names/ })).toHaveCount(0);
    await pan.hover();
    await expect(page.getByRole("tooltip")).toContainText("Pan");
    // Layout, Image, Overlays and Reset the view are pushed to the end of the row.
    const end = await toolbar.locator('[data-guide="viewer-toolbar-end"]').boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0) - ((end?.x ?? 0) + (end?.width ?? 0))).toBeLessThan(8);
    await expect(
      toolbar.locator('[data-guide="viewer-toolbar-end"] [data-guide="stack-image-menu"]'),
    ).toBeVisible();
    await expectNoViolations(page);
    // One entry for what the image looks like, each choice by its name.
    const image = await toolbarMenu(page, "stack-image-menu");
    await expect(image.locator('[data-guide="stack-flip"]')).toHaveText("Mirror the view");
    const details = image.locator('[data-guide="viewer-details"]');
    await expect(details).toHaveAttribute("aria-pressed", "false");
    await details.click();
    expect(await page.evaluate(() => localStorage.getItem("ygg.viewer.details"))).toBe("on");
    await details.click();
    await expectNoViolations(page);
    await page.keyboard.press("Escape");
    // Where the tools do not fit one row they wrap onto another: never a sideways scroll, never a
    // tool out of sight.
    for (const width of [1024, 768]) {
      await page.setViewportSize({ width, height: 720 });
      const bar = await toolbar.boundingBox();
      const fits = await toolbar.evaluate((element) => element.scrollWidth <= element.clientWidth);
      expect(fits, `no sideways scroll at ${width}px`).toBe(true);
      for (const tool of await toolbar.getByRole("button").all()) {
        const cell = await tool.boundingBox();
        expect(
          cell && bar && cell.x >= bar.x && cell.x + cell.width <= bar.x + bar.width + 1,
          `a tool in sight at ${width}px`,
        ).toBe(true);
      }
    }
    await page.setViewportSize({ width: 1280, height: 720 });
  });

  await test.step("the top bar never scrolls sideways; More holds the rest", async () => {
    for (const width of [1280, 1024, 768]) {
      await page.setViewportSize({ width, height: 720 });
      const fits = await page
        .locator('[data-guide="workspace-top-bar"]')
        .evaluate((bar) =>
          [bar, ...bar.querySelectorAll("*")].every(
            (element) => element.scrollWidth <= element.clientWidth + 1 || element.scrollLeft === 0,
          ),
        );
      expect(fits, `no sideways scroll at ${width}px`).toBe(true);
      for (const control of ["toggle-worklist", "mode-switch", "next-item", "workspace-more"]) {
        const box = await page.locator(`[data-guide="${control}"]`).boundingBox();
        expect(box && box.x >= 0 && box.x + box.width <= width, `${control} at ${width}px`).toBe(
          true,
        );
      }
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator('[data-guide="workspace-more"]').click();
    for (const entry of ["open-shortcuts", "focus-mode", "guide-button", "menu-profile"]) {
      await expect(page.locator(`[role="menuitem"][data-guide="${entry}"]`)).toBeVisible();
    }
    await expectNoViolations(page);
    await page.locator('[role="menuitem"][data-guide="focus-mode"]').click();
    await expect(page.locator('[data-guide="tool-palette"]')).toBeVisible();
    await page.keyboard.press("f");
    await expect(page.locator('[data-guide="workspace-top-bar"]')).toBeVisible();
  });
});

test("view mode: going through the patients with the worklist open", async ({ page }) => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("workspace-browse", MANIFEST, ["Modena"]);
  const site = created.sites.get("Modena") ?? "";
  for (const patient of ["BROWSE-001", "BROWSE-002", "BROWSE-003"]) {
    const { series: photo } = await created.project.createSeries(
      site,
      patient,
      "photo",
      "ygg.image2d@1",
    );
    await created.project.uploadAsset(photo, picture(), {
      kind: "asset",
      format: "png",
      mediaType: "image/png",
      image: { width: WIDTH, height: HEIGHT },
    });
  }
  await signInWithOtp(page, created.project.admin.email);
  await unlockWithDeviceKey(page, created.project.admin.device);
  await page.goto(`/projects/${created.project.id}/workspace`);
  await unlockHere(page);
  const place = page.locator('[data-guide="worklist-place"]');
  const search = place.getByRole("searchbox");
  await search.fill("BROWSE");
  for (const kind of ["patient", "study", "group"]) {
    const collapsed = place.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
  }
  const rows = place.getByRole("row");
  const items = place.locator('[data-guide="worklist-series"]');
  await expect(items).toHaveCount(3);
  const shown = await rows.count();
  /** The list is where it was: on screen, filtered, unfolded, its picked row with the focus. */
  const stays = async (row: Locator) => {
    await expect(row).toHaveAttribute("aria-selected", "true");
    await ready(page);
    await expect(place).toBeVisible();
    await expect(row).toBeFocused();
    await expect(rows).toHaveCount(shown);
    await expect(search).toHaveValue("BROWSE");
  };
  for (const n of [0, 1, 2]) {
    await items.nth(n).click();
    await stays(items.nth(n));
  }
  // By keyboard: up to another patient's image, and Enter opens it.
  while (!(await items.nth(1).evaluate((row) => row === document.activeElement))) {
    await page.keyboard.press("ArrowUp");
  }
  await page.keyboard.press("Enter");
  await stays(items.nth(1));
  await expectNoViolations(page);
  // A press on the image leaves the list; its key hides it, and a reload keeps it hidden.
  await page.locator('[data-guide="stack-viewer"]').click();
  await expect(place).toBeVisible();
  await page.keyboard.press("t");
  await expect(place).toBeHidden();
  await page.reload();
  await unlockHere(page);
  await ready(page);
  await expect(place).toBeHidden();
  await page.locator('[data-guide="toggle-worklist"]').click();
  await expect(place).toBeVisible();
});

test("the tour starts by itself the first time, and only then", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  // As an account new to the workspace, on the server and on this device.
  operatorSql(
    "UPDATE users SET guide_tours = array_remove(guide_tours, 'workspace.admin') WHERE email = %s",
    [project.admin.email],
  );
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("ygg-guides:")) localStorage.removeItem(key);
    }
  });
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);
  const guide = page.getByRole("dialog", { name: "Guide" });
  await expect(guide).toBeVisible({ timeout: 30_000 });
  // It can be left at any step.
  await page.keyboard.press("Escape");
  await expect(guide).toHaveCount(0);
  await ready(page);
  await page.reload();
  await unlockHere(page);
  await ready(page);
  await expect(guide).toHaveCount(0);
  // It stays in the More menu.
  await more(page, "guide-button");
  await expect(guide).toBeVisible();
  await page.keyboard.press("Escape");
});

test.describe("with no item in the address", () => {
  // A reader's own browser: the workspace opens the next item by itself (the suite's turns it
  // off, playwright.config.ts).
  test.use({ storageState: { cookies: [], origins: [] } });

  test("the workspace opens the queue's next item in annotation mode, else the first patient", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await signIn(page);
    await page.goto(`/projects/${project.id}/workspace`);
    await unlockHere(page);
    // Straight into the work: the item, annotation mode, its task, and no list to pick from.
    await expect(shell(page)).toHaveAttribute("data-annotating", "true", { timeout: 30_000 });
    await expect(page).toHaveURL(new RegExp(`item=${series}`));
    await expect(page).toHaveURL(/mode=annotate/);
    await ready(page);
    const note = page.locator('[data-guide="task-note"]').getByRole("textbox", { name: "Note" });
    await expect(note).toBeEditable();
    await expect(page.locator('[data-guide="worklist-place"]')).toBeHidden();
    await expect(page.getByText("Pick an item in the worklist.")).toHaveCount(0);

    // Answered, the item leaves the queue: the next visit shows the first patient, to look at.
    await note.fill("answered on entry");
    await expectSynced(page);
    await expect
      .poll(async () =>
        (await project.annotationsOf({ task: "note" })).map(({ row }) => row.status),
      )
      .toEqual(["submitted"]);
    await page.goto(`/projects/${project.id}/workspace`);
    await unlockHere(page);
    await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible({ timeout: 30_000 });
    await ready(page);
    expect(new URL(page.url()).searchParams.get("item")).not.toBeNull();
    await expect(page.getByText("Pick an item in the worklist.")).toHaveCount(0);
    await expect(shell(page)).not.toHaveAttribute("data-annotating", "true");
  });
});
