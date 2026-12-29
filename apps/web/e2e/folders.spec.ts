/**
 * Folders of patients (spec §6): an admin divides six patients between two readers on the Data
 * page, two of them for both; each reader finds their own folders first in the workspace, looks at
 * the other's without annotating there, and sees who has already read a patient. Then a folder
 * loses its reader and is deleted, and its patients stay.
 */
import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { photoPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  annotating,
  expectSynced,
  signInWithOtp,
  uniqueEmail,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { LOCAL_SERVICES_ARGS } from "./viewer.ts";

const SINGLE = "ygg.classification.single@1";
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
      id: "finding",
      name: "Finding",
      type: SINGLE,
      level: "series",
      modality: "photo",
      required: true,
      config: {
        options: [
          { id: "normal", name: "Normal" },
          { id: "lesion", name: "Lesion" },
        ],
      },
    },
  ],
});
const PSEUDONYMS = ["MO-0031", "MO-0032", "MO-0033", "MO-0034", "MO-0035", "MO-0036"];

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

let project: FreshProject;
let anna: Account;
let marco: Account;
const seriesOf = new Map<string, string>();

async function named(role: string, givenName: string, familyName: string): Promise<Account> {
  const account = await Account.create(uniqueEmail(role));
  ok(
    await account.session.api.PUT("/v1/me/profile", {
      body: { givenName, familyName, affiliation: "research", institution: "E2E Institute" },
    }),
    `the profile of ${givenName}`,
  );
  // The terms too, so that no welcome form asks for another name.
  const me = ok(await account.session.api.GET("/v1/me"), "the account");
  ok(
    await account.session.api.POST("/v1/me/terms", { body: { version: me.termsVersion } }),
    "the terms",
  );
  return account;
}

/** `fresh`: a browser of the reader's own, where the workspace opens an item by itself. */
async function open(
  browser: Browser,
  account: Account,
  path: string,
  { fresh = false } = {},
): Promise<Page> {
  const context = await browser.newContext(
    fresh ? { storageState: { cookies: [], origins: [] } } : {},
  );
  const page = await context.newPage();
  page.on("pageerror", (error) => {
    throw error;
  });
  await signInWithOtp(page, account.email);
  await unlockWithDeviceKey(page, account.device);
  await page.goto(path);
  await unlockHere(page);
  return page;
}

/** The project's folders as the server lists them to its admin: readers and size, in order. */
async function listed() {
  const { items } = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/folders", {
      params: { path: { project_id: project.id } },
    }),
    "the folders",
  );
  return items.map(({ readers, patients }) => ({
    readers: readers.map(({ userId }) => userId),
    patients,
  }));
}

const folder = (page: Page, name: string): Locator =>
  page.locator('[data-guide="worklist-folder"]').filter({ hasText: name });

test.beforeAll(async () => {
  test.setTimeout(240_000);
  const created = await FreshProject.createActive("folders", MANIFEST, ["Modena"]);
  project = created.project;
  anna = await named("anna", "Anna", "Bianchi");
  marco = await named("marco", "Marco", "Verdi");
  await project.admit(anna, "annotator");
  await project.admit(marco, "annotator");
  for (const pseudonym of PSEUDONYMS) {
    const { series } = await project.createSeries(
      created.sites.get("Modena") ?? "",
      pseudonym,
      "photo",
      "ygg.image2d@1",
    );
    await project.uploadAsset(series, photoPng(), {
      kind: "asset",
      format: "png",
      mediaType: "image/png",
      image: { width: 256, height: 192 },
    });
    seriesOf.set(pseudonym, series);
  }
});

test("an admin divides the patients between two readers, some for both", async ({ browser }) => {
  test.setTimeout(180_000);
  const page = await open(browser, project.admin, `/projects/${project.id}/data?view=folders`);
  await expect(page.locator('[data-guide="folders-empty"]')).toBeVisible({ timeout: 30_000 });
  await expectNoViolations(page);
  await page.locator('[data-guide="folder-divide"]').click();
  const dialog = page.getByRole("dialog", { name: "Divide patients" });
  await expect(dialog).toContainText("6 patients in no folder");
  await dialog.getByText("Anna Bianchi", { exact: true }).click();
  await dialog.getByText("Marco Verdi", { exact: true }).click();
  await dialog.getByRole("textbox", { name: "Patients two people read" }).fill("2");
  await dialog.getByRole("textbox", { name: "Patients two people read" }).press("Tab");
  // The result shows before anything is made.
  const result = dialog.locator('[data-guide="divide-result"] tbody tr');
  await expect(result).toHaveText([
    /^Batch 1Anna Bianchi2$/,
    /^Batch 2Marco Verdi2$/,
    /^Read by two.*2$/,
  ]);
  expect(await listed()).toEqual([]);
  await expectNoViolations(page);
  await dialog.locator('[data-guide="divide-apply"]').click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });

  await expect(page.locator('[data-guide="folder-row"]')).toHaveCount(4);
  const both = [anna.userId, marco.userId];
  const folders = await listed();
  expect(folders.slice(0, 2)).toEqual([
    { readers: [anna.userId], patients: 2 },
    { readers: [marco.userId], patients: 2 },
  ]);
  expect(folders[2]?.patients).toBe(2);
  expect(new Set(folders[2]?.readers)).toEqual(new Set(both));
  await expectNoViolations(page);
  await page.context().close();
});

test("a reader has their folders first, answers there, and only looks at the other's", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const page = await open(browser, anna, annotating(`/projects/${project.id}/workspace`));
  // Next item: a patient of hers.
  const answer = page.locator('[data-guide="task-finding"]');
  await page.locator('[data-guide="next-item"]').first().click({ timeout: 60_000 });
  await expect(answer).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-guide="folder-notice"]')).toHaveCount(0);
  await answer.getByText("Normal", { exact: true }).click();
  await expectSynced(page);

  await page.locator('[data-guide="view-mode"]').click();
  const tree = page.locator('[data-guide="worklist-tree"]');
  await expect(tree.locator('[data-guide="worklist-section-own"]')).toHaveText("Your folders");
  await expect(folder(page, "Batch 1")).toHaveAttribute("aria-expanded", "true");
  await expect(folder(page, "Read by two")).toHaveAttribute("data-kind", "own");
  const theirs = tree.locator('[data-guide="worklist-folder"][data-kind="others"]');
  await expect(theirs).toContainText("Marco Verdi");
  await expect(theirs).toHaveAttribute("aria-expanded", "false");
  await expectNoViolations(page);

  // Marco's folder: she sees his patients and their images, and no question takes an answer.
  await theirs.click();
  await expect(theirs).toHaveAttribute("aria-expanded", "true");
  await theirs.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.locator('[data-guide="annotate-mode"]').click();
  await expect(page.locator('[data-guide="folder-notice"]')).toHaveText(
    "Batch 2 is read by Marco Verdi. You can look, not annotate.",
    { timeout: 30_000 },
  );
  await expect(answer.getByRole("radio")).toHaveCount(0);
  await expectNoViolations(page);
  // The way on is her own next patient.
  await page.locator('[data-guide="next-item"]').click();
  await expect(page.locator('[data-guide="folder-notice"]')).toHaveCount(0, { timeout: 30_000 });
  await expect(answer.getByRole("radio", { name: "Normal" })).toBeEnabled();
  await page.context().close();
});

test("a patient says who has already read it, never the answer", async ({ browser }) => {
  test.setTimeout(180_000);
  // Anna finishes everything she reads.
  for (;;) {
    const { item } = ok(
      await anna.session.api.GET("/v1/projects/{project_id}/annotations/next", {
        params: { path: { project_id: project.id } },
      }),
      "Anna's next item",
    );
    if (!item) break;
    await project.annotate(
      "finding@1",
      SINGLE,
      { kind: "series", id: item.target.id },
      { body: { choice: "lesion" } },
      [],
      anna,
    );
  }
  const page = await open(browser, marco, `/projects/${project.id}/workspace`);
  const shared = folder(page, "Read by two");
  await expect(shared).toHaveAttribute("data-kind", "own", { timeout: 60_000 });
  await expect(shared).toContainText("0 of 2");
  await expect(folder(page, "Batch 1")).toContainText("2 of 2");
  const read = page.locator('[data-guide="worklist-read-by"]');
  await expect(read).toHaveText(["Read by Anna Bianchi", "Read by Anna Bianchi"]);
  await expect(page.locator('[data-guide="worklist-tree"]')).not.toContainText("Lesion");
  await page.context().close();
});

test("the workspace opens on a patient: a reader's own, or the first there is", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const image = (page: Page) => page.locator('[data-guide="stack-viewer"]');
  const path = `/projects/${project.id}/workspace`;
  // Marco: the first patient of his first folder, ready to answer.
  const his = await open(browser, marco, path, { fresh: true });
  await expect(image(his)).toHaveAttribute("data-state", "ready", { timeout: 60_000 });
  await expect(his).toHaveURL(/mode=annotate/);
  const answer = his.locator('[data-guide="task-finding"]');
  await expect(answer.getByRole("radio", { name: "Normal" })).toBeEnabled();
  await his.locator('[data-guide="view-mode"]').click();
  const row = his.locator('[data-guide="worklist-patient"]').first();
  await expect(folder(his, "Batch 2")).toHaveAttribute("aria-expanded", "true");
  await expect(row).toHaveAttribute("aria-expanded", "true");
  await his.context().close();
  // The admin is on no folder: nothing waits for them, and the first patient is there to see.
  const theirs = await open(browser, project.admin, path, { fresh: true });
  await expect(image(theirs)).toHaveAttribute("data-state", "ready", { timeout: 60_000 });
  await expect(theirs).toHaveURL(/item=/);
  await expect(theirs).not.toHaveURL(/mode=annotate/);
  await expect(folder(theirs, "Batch 1")).toHaveAttribute("aria-expanded", "true");
  await theirs.context().close();
});

test("a folder without its last reader opens to everybody; deleting it keeps the patients", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const page = await open(browser, project.admin, `/projects/${project.id}`);
  await page.locator('[data-guide="project-readers-folders"]').click();
  const row = page.locator('[data-guide="folder-row"]').filter({ hasText: "2 of 2" }).first();
  await expect(row).toContainText("Anna Bianchi", { timeout: 30_000 });
  await row.locator('[data-guide="folder-readers"]').click();
  const readers = page.getByRole("dialog", { name: "Who reads Batch 1" });
  await readers.getByText("Anna Bianchi", { exact: true }).click();
  await expect(readers.locator('[data-guide="folder-opens"]')).toContainText(
    "it opens to every reader",
  );
  await expectNoViolations(page);
  await readers.getByRole("button", { name: "Set readers" }).click();
  await expect(readers).toHaveCount(0);
  await expect(row).toContainText("Open to every reader");

  await row.locator('[data-guide="folder-actions"]').click();
  await page.getByRole("menuitem", { name: "Delete folder" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete Batch 1?" });
  await expect(confirm).toContainText("Its 2 patients stay in the project");
  await confirm.getByRole("button", { name: "Delete folder" }).click();
  await expect(page.locator('[data-guide="folder-row"]')).toHaveCount(3);

  // The two are in no folder now: pick one and move it.
  await page.locator('[data-guide="folder-row"]').last().click();
  const pane = page.locator('[data-guide="folder-patients"]');
  await expect(pane.locator('[data-guide="folder-patient"]')).toHaveCount(2);
  await pane.locator('[data-guide="folder-patient"]').first().click();
  await pane.locator('[data-guide="folder-move"]').click();
  await page.getByRole("menuitem", { name: "Batch 2" }).click();
  await expect(pane.locator('[data-guide="folder-patient"]')).toHaveCount(1);
  expect((await listed()).map(({ patients }) => patients)).toEqual([3, 2]);
  expect(await project.annotationsOf({ task: "finding" })).toHaveLength(4);
  await page.context().close();
});
