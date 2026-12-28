/**
 * Correction, a task's second stage (spec §6): a patient-level single choice with one reader and
 * a correction stage. The reader answers; another annotator, no reader of the patient, gets it
 * from "Next item", finds the reader's answer under "To correct", starts
 * from it, changes it and submits by leaving: the server stores a correction derived from the
 * reading. The reader is offered nothing to correct, and the admin sees the correction, marked as
 * such, in opinions mode, with no Accept or Reject anywhere. In a folder with names,
 * those are the item's readers: the others find their annotations to correct once each has
 * answered, also on a task that is not independent, where every annotator sees the readings (the
 * server says who corrects the item).
 */
import { type Browser, expect, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { expectNoViolations } from "./axe.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  annotating,
  openPanel,
  showAnswers,
  signInWithOtp,
  submitByLeaving,
  uniqueEmail,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";

const SINGLE = "ygg.classification.single@1";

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
      id: "grade",
      name: "Grade",
      type: SINGLE,
      level: "patient",
      required: true,
      correction: true,
      config: {
        options: [
          { id: "low", name: "Low" },
          { id: "high", name: "High" },
        ],
      },
    },
  ],
});

/** The same, on a task that is not independent: everyone sees the readings. */
const SHOWN = JSON.stringify({
  ...JSON.parse(MANIFEST),
  tasks: [{ ...JSON.parse(MANIFEST).tasks[0], independent: false }],
});

test.describe.configure({ mode: "serial" });

let project: FreshProject;
let patientId = "";
let reader: Account;
let corrector: Account;
let readingId = "";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("correction", MANIFEST, ["Modena"]);
  project = created.project;
  const siteId = created.sites.get("Modena") ?? "";
  ({ patient: patientId } = await project.createSeries(siteId, "CORR-001", "ct", "ygg.volume@1"));
  reader = await Account.create(uniqueEmail("reader"));
  corrector = await Account.create(uniqueEmail("corrector"));
  await project.admit(reader, "annotator");
  await project.admit(corrector, "annotator");
  readingId = await project.annotate(
    "grade@1",
    SINGLE,
    { kind: "patient", id: patientId },
    { body: { choice: "high" } },
    [],
    reader,
  );
});

const grade = (page: Page) => page.locator('[data-guide="task-grade"]');
const corrections = (page: Page) => grade(page).locator('[data-guide="corrections"]');

async function openItem(browser: Browser, account: Account, annotate = true): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (error) => {
    throw error;
  });
  await signInWithOtp(page, account.email);
  await unlockWithDeviceKey(page, account.device);
  const path = `/projects/${project.id}/workspace?item=${patientId}`;
  await page.goto(annotate ? annotating(path) : path);
  await unlockHere(page);
  await showAnswers(page);
  await expect(grade(page)).toBeVisible({ timeout: 30_000 });
  return page;
}

test("another annotator corrects the reader's answer", async ({ browser }) => {
  test.setTimeout(180_000);
  // The queue offers the read patient to the corrector.
  const next = ok(
    await corrector.session.api.GET("/v1/projects/{project_id}/annotations/next", {
      params: { path: { project_id: project.id } },
    }),
    "the corrector's next item",
  );
  expect(next.item?.target.id).toBe(patientId);
  expect(next.item?.tasks).toEqual(["grade"]);

  const page = await openItem(browser, corrector);
  const item = corrections(page).locator('[data-guide="proposal"]');
  await expect(item).toHaveCount(1, { timeout: 30_000 });
  await expect(item).toContainText("Reader 1");
  // The reading as one line of text, not a second copy of the question.
  await expect(item.locator('[data-guide="field-answer"]')).toHaveText("High");
  await expectNoViolations(page);
  await item.getByRole("button", { name: "Use" }).click();
  // The corrector's own answer starts as the reading, and is then corrected.
  const own = grade(page).locator('[role="radiogroup"]').first();
  await expect(own.getByRole("radio", { name: "High" })).toBeChecked();
  await own.getByText("Low", { exact: true }).click();
  await submitByLeaving(page, { stay: true });
  await page.context().close();

  await expect
    .poll(
      async () => {
        const rows = await project.annotationsOf({ task: "grade" });
        const mine = rows.find(
          ({ row }) =>
            row.provenance.actor.kind === "user" && row.provenance.actor.id === corrector.userId,
        );
        return mine
          ? {
              correction: mine.row.correction,
              status: mine.row.status,
              derivedFrom: mine.row.provenance.derivedFrom,
              body: mine.payload.body,
            }
          : null;
      },
      { timeout: 30_000 },
    )
    .toEqual({
      correction: true,
      status: "submitted",
      derivedFrom: [readingId],
      body: { choice: "low" },
    });
});

test("the reader corrects nothing; the admin sees the correction among the opinions", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const one = await openItem(browser, reader);
  await expect(grade(one)).toBeVisible();
  await expect(corrections(one)).toHaveCount(0);
  await one.context().close();

  const admin = await openItem(browser, project.admin, false);
  await openPanel(admin, "opinions");
  const items = admin.locator('[data-guide="review-item"]');
  await expect(items).toHaveCount(2, { timeout: 30_000 });
  await expect(items.locator('[data-guide="annotation-correction"]')).toHaveCount(1);
  await expect(admin.getByRole("button", { name: /^(Accept|Reject)$/ })).toHaveCount(0);
  await expectNoViolations(admin);
  await admin.context().close();
});

async function theNamesDoNotCorrect(
  browser: Browser,
  manifest: string,
  slug: string,
): Promise<void> {
  const created = await FreshProject.createActive(slug, manifest, ["Modena"]);
  const divided = created.project;
  const siteId = created.sites.get("Modena") ?? "";
  const { patient } = await divided.createSeries(siteId, "CORR-002", "ct", "ygg.volume@1");
  const first = await Account.create(uniqueEmail("first"));
  const second = await Account.create(uniqueEmail("second"));
  const other = await Account.create(uniqueEmail("other"));
  for (const account of [first, second, other]) await divided.admit(account, "annotator");
  await divided.folder("Batch 1", [first, second], [patient]);
  const read = (account: Account) =>
    divided.annotate(
      "grade@1",
      SINGLE,
      { kind: "patient", id: patient },
      { body: { choice: "high" } },
      [],
      account,
    );
  await read(first);

  const open = async (account: Account): Promise<Page> => {
    const page = await (await browser.newContext()).newPage();
    await signInWithOtp(page, account.email);
    await unlockWithDeviceKey(page, account.device);
    // The panel offers the readings to correct once the server said who corrects the item.
    const stages = page.waitForResponse(
      (response) => response.url().includes("/annotations/stages") && response.ok(),
      { timeout: 60_000 },
    );
    const annotations = page.waitForResponse(
      (response) => response.url().includes("/annotations?") && response.ok(),
      { timeout: 60_000 },
    );
    await page.goto(annotating(`/projects/${divided.id}/workspace?item=${patient}`));
    await unlockHere(page);
    await expect(grade(page)).toBeVisible({ timeout: 30_000 });
    await Promise.all([stages, annotations]);
    return page;
  };
  // One of the folder's two readers has answered: nobody corrects yet, though the task takes one
  // reader.
  const early = await open(other);
  await expect(corrections(early)).toHaveCount(0);
  await early.context().close();

  await read(second);
  const mine = await open(other);
  const item = corrections(mine).locator('[data-guide="proposal"]');
  await expect(item).toHaveCount(2, { timeout: 30_000 });
  await mine.context().close();
}

test("in a folder with names, the others correct once each of them has read", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await theNamesDoNotCorrect(browser, MANIFEST, "folder-names");
});

test("on a task that is not independent, too", async ({ browser }) => {
  test.setTimeout(240_000);
  await theNamesDoNotCorrect(browser, SHOWN, "folder-shown");
});
