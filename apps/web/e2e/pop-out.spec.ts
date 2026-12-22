/**
 * The pop-out window (spec §12): Pop out moves the task panel and the tool palette to a Document
 * Picture-in-Picture window. What is typed there autosaves as on the page, keys reach the
 * workspace's shortcuts, and the zones come back, unchanged, when the window closes, on the same
 * button (which travels with the tools), or on a Lock (which closes the window).
 */
import { expect, type Page, test } from "@playwright/test";
import { FreshProject } from "./fresh.ts";
import {
  accountMenu,
  annotate,
  clickClosing,
  signInWithOtp,
  unlockAgain,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic", options: [] },
      layout: "mpr",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "note",
      name: "Note",
      type: "ygg.value.text@1",
      level: "patient",
      config: { maxLength: 200 },
    },
  ],
});

test.use({ viewport: { width: 1440, height: 900 } });

const field = (page: Page) =>
  page.locator('[data-guide="task-note"]').getByRole("textbox", { name: "Note" });
const popOutButton = (page: Page) => page.locator('[data-guide="pop-out"]');

async function texts(project: FreshProject): Promise<(string | undefined)[]> {
  const rows = await project.annotationsOf({ task: "note" });
  return rows.map(({ payload }) => (payload.body as { text?: string }).text);
}

/** Picks Pop out the task panel in the top bar's More menu and returns the window it opened. */
async function popOut(page: Page): Promise<Page> {
  const opened = page.context().waitForEvent("page");
  await page.locator('[data-guide="workspace-more"]').click();
  await popOutButton(page).click();
  const pip = await opened;
  await expect(pip.locator('[data-guide="pop-out-window"]')).toBeVisible();
  return pip;
}

test("the task panel and tools pop out, autosave there, and come back", async ({ page }) => {
  const { project, sites } = await FreshProject.createActive("pop-out", MANIFEST, ["Modena"]);
  const site = sites.get("Modena") ?? "";
  const { patient } = await project.createSeries(site, "POP-001", "ct", "ygg.volume@1");
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(`/projects/${project.id}/workspace?item=${patient}`);
  await unlockHere(page);
  await annotate(page);
  await expect(page.locator('[data-guide="task-note"]')).toBeVisible({ timeout: 30_000 });
  await field(page).fill("typed on the page");

  const pip = await popOut(page);
  // The zones moved, not copied: the page no longer has them, the window has them as they were.
  await expect(field(page)).toHaveCount(0);
  await expect(page.locator('[data-guide="task-panel-place"]')).toBeHidden();
  await expect(pip.locator('[data-guide="viewer-toolbar"]')).toBeVisible();
  await expect(field(pip)).toHaveValue("typed on the page");
  await field(pip).fill("typed in the pop-out");
  await expect.poll(() => texts(project), { timeout: 30_000 }).toEqual(["typed in the pop-out"]);
  // Keys typed in the window reach the workspace's shortcuts: ? opens the cheat sheet.
  await pip.locator('[data-guide="viewer-toolbar"]').click({ position: { x: 400, y: 10 } });
  await pip.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
  await page.keyboard.press("Escape");

  // The button travels with the tools: in the window, it puts them back.
  await clickClosing(pip, popOutButton(pip));
  await expect(field(page)).toHaveValue("typed in the pop-out");
  // The More menu offers the pop-out again.
  await page.locator('[data-guide="workspace-more"]').click();
  await expect(popOutButton(page)).toBeVisible();
  await page.keyboard.press("Escape");

  // Closing the window does too.
  const again = await popOut(page);
  await again.close();
  await expect(field(page)).toHaveValue("typed in the pop-out");

  // A Lock closes the window; after unlocking, the panel is on the page with its work.
  const locked = await popOut(page);
  await field(locked).fill("typed before a Lock");
  const lockClosed = locked.waitForEvent("close");
  await accountMenu(page, project.admin.email, "Lock");
  await lockClosed;
  await unlockAgain(page);
  await expect(field(page)).toHaveValue("typed before a Lock", { timeout: 30_000 });
  await expect.poll(() => texts(project), { timeout: 30_000 }).toEqual(["typed before a Lock"]);
});
