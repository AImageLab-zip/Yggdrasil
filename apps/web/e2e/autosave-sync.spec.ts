/**
 * Background sync of device drafts: drafts reach the server without their item being
 * opened again, and a draft the server cannot take is shown with its reason, never dropped
 * unseen.
 */
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { draftTime, enter, type Place, reopen, watchErrors } from "./autosave.ts";
import { FreshProject } from "./fresh.ts";
import { annotate, expectSynced, showAnswers, showWorklist, syncCloud } from "./helpers.ts";

const manifest = (version: number, tasks: readonly string[]) =>
  JSON.stringify({
    manifestVersion: version,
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
    tasks: tasks.map((id) => ({
      id,
      name: id === "note" ? "Note" : "Extra",
      type: "ygg.value.text@1",
      level: "patient",
      config: { maxLength: 200 },
    })),
  });

// Each test stands alone (its own patient, place or values), so one failing does not skip the rest.
test.describe.configure({ mode: "default" });

let project: FreshProject;
const patients = new Map<string, string>();

test.beforeAll(async () => {
  const created = await FreshProject.createActive("autosave-sync", manifest(1, ["note", "extra"]), [
    "Modena",
  ]);
  project = created.project;
  const site = created.sites.get("Modena") ?? "";
  for (const name of ["SYNC-1", "SYNC-2", "SYNC-3", "SYNC-4", "SYNC-5", "SYNC-6"]) {
    const { patient } = await project.createSeries(site, name, "ct", "ygg.volume@1");
    patients.set(name, patient);
  }
});

const field = (page: Page, task: string, name: string) =>
  page.locator(`[data-guide="task-${task}"]`).getByRole("textbox", { name });

const place = (patient: string): Place => ({
  account: project.admin,
  path: `/projects/${project.id}/workspace?item=${patients.get(patient)}`,
  // Outside annotation mode the note is text: its task's card is there.
  ready: async (page) => {
    await showAnswers(page);
    await expect(page.locator('[data-guide="task-note"]')).toBeVisible({ timeout: 30_000 });
  },
});

const worklistRow = (page: Page, name: string) =>
  page.locator('[data-guide="worklist-tree"]').getByRole("row", { name: new RegExp(name) });

/**
 * Annotation writes fail as a lost connection would (reads still work), for every page of the
 * context (a closing page's `keepalive` save included) until `reachable`.
 */
const WRITES = (url: URL) => /^\/v1\/projects\/[^/]+\/annotations(\/|$)/.test(url.pathname);

async function unreachable(context: BrowserContext): Promise<void> {
  await context.route(WRITES, (route) =>
    route.request().method() === "GET" ? route.fallback() : route.abort(),
  );
}

const reachable = (context: BrowserContext) => context.unroute(WRITES);

/**
 * Ends the page without running any of its code (no `keepalive` save on its way out, which the
 * browser may still send once back online): what is left is in the device drafts.
 */
async function crash(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  const crashed = page.waitForEvent("crash");
  void cdp.send("Page.crash").catch(() => {});
  await crashed;
  await page.close().catch(() => {});
}

/** The live answers of `task` on the server, by patient ID. */
async function notes(task: string): Promise<Record<string, string>> {
  const rows = await project.annotationsOf({ task });
  return Object.fromEntries(
    rows.map(({ row, payload }) => [row.target.id, (payload.body as { text: string }).text]),
  );
}

test("drafts written while the server is unreachable in two items reach it without opening either", async ({
  context,
  page,
}) => {
  test.setTimeout(120_000);
  const errors = watchErrors(context);
  await enter(page, place("SYNC-1"));
  // Annotation writes fail as a lost connection would; the rest of the app still loads.
  await unreachable(context);
  await annotate(page);
  await field(page, "note", "Note").fill("first, unsaved");
  await draftTime(page);
  // The other item, from the worklist: a drawer, closed since the first pick.
  await page.locator('[data-guide="view-mode"]').click();
  await showWorklist(page);
  await worklistRow(page, "SYNC-2").click();
  await expect(page.locator('[data-guide="workspace-patient"]')).toHaveText("SYNC-2");
  await annotate(page);
  await field(page, "note", "Note").fill("second, unsaved");
  await draftTime(page);
  await crash(context, page);
  expect(await notes("note")).toEqual({});
  await reachable(context);

  // Another item: the sync after unlocking sends both drafts.
  const next = await context.newPage();
  await reopen(next, place("SYNC-3"));
  await expect
    .poll(() => notes("note"), { timeout: 30_000 })
    .toEqual({
      [patients.get("SYNC-1") ?? ""]: "first, unsaved",
      [patients.get("SYNC-2") ?? ""]: "second, unsaved",
    });
  await expectSynced(next);
  expect(errors).toEqual([]);
});

test("a draft whose task a manifest edit removed is shown with its reason and can be discarded", async ({
  context,
  page,
}) => {
  test.setTimeout(120_000);
  const errors = watchErrors(context);
  await enter(page, place("SYNC-4"));
  await context.setOffline(true);
  await annotate(page);
  await field(page, "extra", "Extra").fill("orphaned text");
  await draftTime(page);
  await crash(context, page);
  await context.setOffline(false);
  expect(await notes("extra")).toEqual({});
  await project.publish(manifest(2, ["note"]), 2);

  const next = await context.newPage();
  await reopen(next, place("SYNC-4"));
  // The sync cloud shows a problem; its details list the draft.
  await expect(syncCloud(next)).toHaveAttribute("data-state", "problem", { timeout: 30_000 });
  await syncCloud(next).click();
  const list = next.locator('[data-guide="sync-details"] [data-guide="unsaved-drafts"]');
  const item = list.locator('[data-guide="unsaved-draft"]');
  await expect(item).toHaveCount(1, { timeout: 30_000 });
  await expect(item).toContainText("extra");
  await expect(item).toContainText("orphaned text");
  await expect(item.locator('[data-guide="unsaved-draft-reason"]')).toHaveText(
    "Task no longer in the manifest.",
  );
  await item.getByRole("button", { name: "Discard" }).click();
  await expect(list).toHaveCount(0);
  await expectSynced(next);
  await reopen(next, place("SYNC-4"));
  await expectSynced(next);
  expect(await notes("extra")).toEqual({});
  expect(errors).toEqual([]);
});

test("offline, an item not opened before is answered, and saved once the connection is back", async ({
  context,
  page,
}) => {
  test.setTimeout(120_000);
  const errors = watchErrors(context);
  await enter(page, place("SYNC-5"));
  await context.setOffline(true);
  // SYNC-6 was never opened on this device: its annotation list cannot load offline.
  await showWorklist(page);
  await worklistRow(page, "SYNC-6").click();
  await expect(page.locator('[data-guide="workspace-patient"]')).toHaveText("SYNC-6");
  await expect(page.locator('[data-guide="tasks-offline"]')).toBeVisible({ timeout: 30_000 });
  await annotate(page);
  await field(page, "note", "Note").fill("answered offline");
  await draftTime(page);
  expect(await notes("note")).not.toHaveProperty(patients.get("SYNC-6") ?? "");
  await context.setOffline(false);
  await expect
    .poll(() => notes("note"), { timeout: 30_000 })
    .toMatchObject({ [patients.get("SYNC-6") ?? ""]: "answered offline" });
  await expect(page.locator('[data-guide="tasks-offline"]')).toHaveCount(0, { timeout: 30_000 });
  expect(errors).toEqual([]);
});
