/**
 * Annotation mode (spec §12): the work column shows answers read-only until the reader enters it
 * (View | Annotate, Shift+A), in the same place in both modes; the mode lives in the URL across a
 * reload, and is left with View or Esc. Leaving saves, and in a project with explicit submission
 * submits; a Lock while annotating keeps the work and the mode. Each span of annotation mode is
 * one annotation session on the server, which the revisions written in it name.
 */
import { expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  accountMenu,
  annotate,
  expectSynced,
  openPanel,
  signInWithOtp,
  syncCloud,
  unlockAgain,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";

const manifest = (submission: "auto" | "explicit") =>
  JSON.stringify({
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
    settings: { submission },
  });

const field = (page: Page) =>
  page.locator('[data-guide="task-note"]').getByRole("textbox", { name: "Note" });
/** The note as text, outside annotation mode. */
const answer = (page: Page) => page.locator('[data-guide="task-note"] [data-guide="field-answer"]');
const shell = (page: Page) => page.locator('[data-guide="workspace"]');

async function open(page: Page, project: FreshProject, patient: string): Promise<void> {
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(`/projects/${project.id}/workspace?item=${patient}`);
  await unlockHere(page);
  // Outside annotation mode the side bar's Answers shows them, read-only.
  await openPanel(page, "answers");
  await expect(page.locator('[data-guide="task-note"]')).toBeVisible({ timeout: 30_000 });
}

/** The project's notes on the server: their text and status. */
async function notes(project: FreshProject): Promise<[string | undefined, string][]> {
  const rows = await project.annotationsOf({ task: "note" });
  return rows.map(({ row, payload }) => [(payload.body as { text?: string }).text, row.status]);
}

async function create(label: string, submission: "auto" | "explicit") {
  const { project, sites } = await FreshProject.createActive(label, manifest(submission), [
    "Modena",
  ]);
  const site = sites.get("Modena") ?? "";
  const { patient } = await project.createSeries(site, "MODE-001", "ct", "ygg.volume@1");
  return { project, patient };
}

test("view, annotate, leave and reload", async ({ page }) => {
  const { project, patient } = await create("mode-auto", "auto");
  await open(page, project, patient);
  // Viewing: the worklist at the start, no task panel, and the answer is text.
  const column = page.locator('[data-guide="task-panel-place"]');
  const worklist = page.locator('[data-guide="worklist-place"]');
  const place = await worklist.boundingBox();
  await expect(column).toBeHidden();
  await expect(field(page)).toHaveCount(0);
  await expect(answer(page)).toHaveText("No answer");

  await annotate(page);
  await expect(page).toHaveURL(/mode=annotate/);
  // The task, editable, takes the worklist's place.
  await expect(worklist).toBeHidden();
  expect(await column.boundingBox()).toEqual(place);
  await expect(page.locator('[data-guide="viewer-toolbar"]')).toBeVisible();
  await expect(page.locator('[data-guide="next-item"]')).toBeVisible();
  await field(page).fill("annotated in annotation mode");

  // The mode is in the URL: a reload keeps it.
  await expect
    .poll(() => notes(project), { timeout: 30_000 })
    .toEqual([["annotated in annotation mode", "submitted"]]);
  await page.reload();
  await unlockHere(page);
  await expect(shell(page)).toHaveAttribute("data-annotating", "true", { timeout: 30_000 });
  await expect(field(page)).toHaveValue("annotated in annotation mode");
  await expect(field(page)).toBeEditable();

  // Esc leaves once the focus is out of the field; Shift+A enters again; View leaves.
  // Out of any field: the panel's progress bar takes no focus.
  await page.locator('[data-guide="task-progress"]').click();
  await page.keyboard.press("Escape");
  await expect(shell(page)).not.toHaveAttribute("data-annotating", "true");
  await expect(page).not.toHaveURL(/mode=annotate/);
  // The worklist is back, and Answers shows the answer as text again.
  await openPanel(page, "answers");
  await expect(worklist).toBeVisible();
  await expect(column).toBeHidden();
  await expect(answer(page)).toHaveText("annotated in annotation mode");
  await page.keyboard.press("Shift+A");
  await expect(shell(page)).toHaveAttribute("data-annotating", "true");
  await page.locator('[data-guide="view-mode"]').click();
  await expect(page.locator('[data-guide="workspace"][data-annotating]')).toHaveCount(0);
  await expect(answer(page)).toHaveText("annotated in annotation mode");
});

test("explicit submission: leaving annotation mode submits", async ({ page }) => {
  const { project, patient } = await create("mode-explicit", "explicit");
  await open(page, project, patient);
  await annotate(page);
  await field(page).fill("submitted on leaving");
  await expect
    .poll(() => notes(project), { timeout: 30_000 })
    .toEqual([["submitted on leaving", "draft"]]);
  await page.locator('[data-guide="view-mode"]').click();
  await expect
    .poll(() => notes(project), { timeout: 30_000 })
    .toEqual([["submitted on leaving", "submitted"]]);
});

test("a Lock while annotating keeps the work and the mode", async ({ page }) => {
  const { project, patient } = await create("mode-lock", "explicit");
  await open(page, project, patient);
  await annotate(page);
  await field(page).fill("kept across a Lock");
  await accountMenu(page, project.admin.email, "Lock");
  await unlockAgain(page);
  await expect(field(page)).toHaveValue("kept across a Lock", { timeout: 30_000 });
  await expect(shell(page)).toHaveAttribute("data-annotating", "true");
  await expect
    .poll(() => notes(project), { timeout: 30_000 })
    .toEqual([["kept across a Lock", "draft"]]);
});

test("the sync cloud: saved, kept on the device while offline, saved once back", async ({
  context,
  page,
}) => {
  const { project, patient } = await create("mode-sync", "auto");
  await open(page, project, patient);
  // No Submit button and no status chips: the top bar's cloud says where the work stands.
  await expectSynced(page);
  await annotate(page);
  await expect(page.getByRole("button", { name: "Submit" })).toHaveCount(0);

  await context.setOffline(true);
  await field(page).fill("typed offline");
  await expect(syncCloud(page)).toHaveAttribute("data-state", "offline", { timeout: 30_000 });
  await syncCloud(page).click();
  await expect(page.locator('[data-guide="sync-details-state"]')).toHaveText(
    "Offline. Changes sync when back online.",
  );
  await expectNoViolations(page);
  await page.keyboard.press("Escape");

  await context.setOffline(false);
  await expectSynced(page);
  await expect
    .poll(() => notes(project), { timeout: 30_000 })
    .toEqual([["typed offline", "submitted"]]);
  await expect(page.locator('[data-guide="annotation-status"]')).toHaveCount(0);
});

test("a span of annotation mode is one session: revisions name it, leaving ends it and stores its log", async ({
  page,
}) => {
  const { project, patient } = await create("mode-session", "auto");
  await open(page, project, patient);
  await annotate(page);
  await field(page).fill("written in a session");
  await expect
    .poll(async () => (await project.annotationsOf({ task: "note" }))[0]?.row.session, {
      timeout: 30_000,
    })
    .toBeTruthy();
  const [note] = await project.annotationsOf({ task: "note" });
  const session = note?.row.session ?? "";
  await page.locator('[data-guide="view-mode"]').click();
  // Ended: the server refuses its heartbeats.
  await expect
    .poll(async () => {
      const { response } = await project.admin.session.api.POST(
        "/v1/projects/{project_id}/annotation-sessions/{session_id}/heartbeat",
        {
          params: { path: { project_id: project.id, session_id: session } },
          body: { activeSeconds: 0 },
        },
      );
      return response.status;
    })
    .toBe(409);
  // Its process log reached the server, encrypted, once the session ended (spec §12).
  await expect
    .poll(
      async () => {
        const { data } = await project.admin.session.api.GET(
          "/v1/projects/{project_id}/annotation-log",
          { params: { path: { project_id: project.id } } },
        );
        return (data?.batches ?? [])
          .filter((batch) => batch.sessionId === session)
          .map((batch) => batch.seq);
      },
      { timeout: 30_000 },
    )
    .toEqual([0]);
  // Entering again starts another.
  await annotate(page);
  await field(page).fill("written in the next one");
  await expect
    .poll(async () => (await project.annotationsOf({ task: "note" }))[0]?.row.session, {
      timeout: 30_000,
    })
    .not.toBe(session);
});

/** The sealed process log batches this browser keeps for the server (`crypto/logBatches.ts`). */
function keptBatches(page: Page): Promise<{ session: string; seq: number; epoch: number }[]> {
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("ygg-process-log", 1);
        // As the worker creates it, should this be the first to open it.
        req.onupgradeneeded = () =>
          req.result.createObjectStore("entries", { keyPath: ["userId", "projectId", "id"] });
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const all = db.transaction("entries").objectStore("entries").getAll();
          all.onerror = () => reject(all.error);
          all.onsuccess = () => {
            db.close();
            resolve(
              (
                all.result as { session: string; seq: number; epoch: number; sealed: unknown }[]
              ).map(({ session, seq, epoch, sealed }) => {
                // Sealed bytes only, never the events.
                if (!(sealed instanceof Uint8Array)) throw new Error("not sealed bytes");
                return { session, seq, epoch };
              }),
            );
          };
        };
      }),
  );
}

test("a log batch the server cannot take yet waits on the device and is sent on the next open", async ({
  page,
}) => {
  const { project, patient } = await create("mode-log-kept", "auto");
  await open(page, project, patient);
  await annotate(page);
  await field(page).fill("written while the log cannot be stored");
  await expect
    .poll(async () => (await project.annotationsOf({ task: "note" }))[0]?.row.session, {
      timeout: 30_000,
    })
    .toBeTruthy();
  const [note] = await project.annotationsOf({ task: "note" });
  const session = note?.row.session ?? "";
  const batchesOf = async () => {
    const { data } = await project.admin.session.api.GET(
      "/v1/projects/{project_id}/annotation-log",
      { params: { path: { project_id: project.id } } },
    );
    return (data?.batches ?? []).filter((b) => b.sessionId === session).map((b) => b.seq);
  };
  // The server cannot take log batches for now.
  const logRoute = "**/annotation-sessions/*/log/*";
  let refused = 0;
  await page.route(logRoute, (route) => {
    refused++;
    return route.fulfill({ status: 503, body: "" });
  });
  await page.locator('[data-guide="view-mode"]').click();
  await expect
    .poll(() => keptBatches(page), { timeout: 30_000 })
    .toEqual([{ session, seq: 0, epoch: 1 }]);
  await expect.poll(() => refused).toBeGreaterThan(0);
  expect(await batchesOf()).toEqual([]);

  // The page closes before it could store it; the next open sends it.
  await page.unroute(logRoute);
  await page.reload();
  await unlockHere(page);
  await expect.poll(batchesOf, { timeout: 30_000 }).toEqual([0]);
  await expect.poll(() => keptBatches(page), { timeout: 30_000 }).toEqual([]);
});
