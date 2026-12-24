/**
 * Multiple annotators per item (spec §6): a patient-level single choice asks for two
 * readers, independent (the default). Two annotators answer the same patient: the second sees
 * nothing of the first's answer until submitting their own (the server lists none), then sees
 * both in Opinions. An admin (the third member) sees both opinions in opinions mode, each with its
 * reader's colour, and records the consensus the majority vote gives; it names its two inputs.
 * The export (the hosting server's worker) holds the two opinions and the consensus, the
 * consensus's document and table row naming its rule and inputs. Last, with the task made
 * `assigned`, the admin assigns an annotator on the People page (sent at once), and the other
 * sees it read-only, with a line that says who it is for and no tools. Then the task
 * splits its items (balanced, one reader each): the server gives each new patient one of the two
 * annotators, the queue offers each only theirs, and the People page lists the items per
 * annotator.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { expectNoViolations } from "./axe.ts";
import { WEB_URL } from "./env.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  annotating,
  chooseExportSelection,
  expectSynced,
  openPanel,
  signInWithOtp,
  stateDataChecked,
  submitByLeaving,
  uniqueEmail,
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
      id: "grade",
      name: "Grade",
      type: "ygg.classification.single@1",
      level: "patient",
      required: true,
      readers: 2,
      config: {
        options: [
          { id: "low", name: "Low" },
          { id: "high", name: "High" },
        ],
      },
    },
  ],
});

test.describe.configure({ mode: "serial" });

let project: FreshProject;
let patientId = "";
let seriesId = "";
let siteId = "";
let first: Account;
let second: Account;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("readers", MANIFEST, ["Modena"]);
  project = created.project;
  siteId = created.sites.get("Modena") ?? "";
  ({ patient: patientId, series: seriesId } = await project.createSeries(
    siteId,
    "READ-001",
    "ct",
    "ygg.volume@1",
  ));
  first = await Account.create(uniqueEmail("reader-1"));
  second = await Account.create(uniqueEmail("reader-2"));
  await project.admit(first, "annotator");
  await project.admit(second, "annotator");
});

const grade = (page: Page) => page.locator('[data-guide="task-grade"]');

async function openItem(browser: Browser, account: Account): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (error) => {
    throw error;
  });
  await signInWithOtp(page, account.email);
  await unlockWithDeviceKey(page, account.device);
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${patientId}`));
  await unlockHere(page);
  await expect(grade(page)).toBeVisible({ timeout: 30_000 });
  return page;
}

/** Picks `choice` for the grade, waits for the server save, then submits by leaving. */
async function answer(page: Page, choice: string): Promise<void> {
  await grade(page).getByText(choice, { exact: true }).click();
  await expectSynced(page);
  await submitByLeaving(page);
}

/** The IDs of the grade annotations `account` is shown by the API. */
async function seenBy(account: Account): Promise<string[]> {
  const listed = ok(
    await account.session.api.GET("/v1/projects/{project_id}/annotations", {
      params: { path: { project_id: project.id }, query: { task: "grade" } },
    }),
    "listing annotations",
  );
  return listed.items.map((row) => row.id);
}

let opinions: string[] = [];
let consensusId = "";

test("two readers answer independently, then see each other's opinions", async ({ browser }) => {
  test.setTimeout(180_000);
  const one = await openItem(browser, first);
  await answer(one, "High");
  await one.context().close();
  const [firstId] = await seenBy(first);
  expect(firstId).toBeDefined();

  // The second reader is shown nothing of the first's answer before submitting their own.
  expect(await seenBy(second)).toEqual([]);
  const two = await openItem(browser, second);
  await expect(grade(two).getByRole("radio", { name: "High" })).not.toBeChecked();
  await answer(two, "High");
  const seen = await seenBy(second);
  expect(seen).toHaveLength(2);
  opinions = seen;

  // Opinions mode lists both, read-only, each with its reader's colour.
  // Opinions mode is outside annotation mode.
  await two.locator('[data-guide="view-mode"]').click();
  await openPanel(two, "opinions");
  const items = two.locator('[data-guide="review-item"]');
  await expect(items).toHaveCount(2, { timeout: 30_000 });
  await expect(items.locator('[data-guide="review-reader-colour"]')).toHaveCount(2);
  await expect(two.locator('[data-guide="consensus-record"]')).toHaveCount(0);
  await two.context().close();
});

test("a third member sees both opinions and records their consensus", async ({ browser }) => {
  test.setTimeout(120_000);
  const page = await openItem(browser, project.admin);
  // Opinions mode is outside annotation mode.
  await page.locator('[data-guide="view-mode"]').click();
  await openPanel(page, "opinions");
  await expect(page.locator('[data-guide="review-item"]')).toHaveCount(2, { timeout: 30_000 });
  const card = page.locator('[data-guide="consensus"][data-task="grade"]');
  await expect(card.locator('[data-guide="consensus-none"]')).toBeVisible();
  await expect(card).toContainText("Rule: Majority vote");
  await expect(
    card.locator('[data-guide="consensus-computed"] [data-guide="field-answer"]'),
  ).toHaveText("High");
  await expectNoViolations(page);
  await card.locator('[data-guide="consensus-record"]').click();
  const recorded = card.locator('[data-guide="consensus-recorded"]');
  await expect(recorded).toBeVisible({ timeout: 30_000 });
  // The write can be taken back for a few seconds.
  await expect(card.locator('[data-guide="consensus-undo"]')).toBeVisible();
  await expect(recorded.locator('[data-guide="field-answer"]')).toHaveText("High");
  await expect(recorded.locator('[data-guide="consensus-inputs"]')).toContainText(first.email);
  await expect(recorded.locator('[data-guide="consensus-inputs"]')).toContainText(second.email);
  // Recorded from the opinions as they are: nothing left to record.
  await expect(card.locator('[data-guide="consensus-record"]')).toHaveCount(0);
  await expectNoViolations(page);

  const rows = await project.annotationsOf({ task: "grade" });
  const made = rows.find(({ row }) => row.consensus === "majority-vote");
  expect(made?.payload.body).toEqual({ choice: "high" });
  expect(new Set(made?.row.provenance.derivedFrom)).toEqual(new Set(opinions));
  consensusId = made?.row.id ?? "";
  // Progress counts the readers only.
  const progress = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/annotations/progress", {
      params: { path: { project_id: project.id } },
    }),
    "reading progress",
  );
  const task = progress.tasks.find((entry) => entry.task === "grade");
  expect([task?.completed, task?.byStatus.submitted]).toEqual([1, 2]);
  await page.context().close();
});

test("the export holds both opinions and the consensus", async ({ browser }, testInfo) => {
  test.setTimeout(240_000);
  const page = await (await browser.newContext()).newPage();
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-releases"]').click();
  await page.locator('[data-guide="export-register-bundled-open"]').click();
  const dialog = page.locator('[data-guide="export-register-bundled"]');
  await dialog.locator('[data-guide="export-register-submit"]').click();
  await expect(dialog.getByRole("status")).toContainText("Registered.");
  await dialog.locator('[data-guide="export-register-done"]').click();
  await chooseExportSelection(page);
  await expect(page.locator('[data-guide="export-tree-patient"]')).toHaveCount(1, {
    timeout: 30_000,
  });
  await page
    .locator('[data-guide="export-tree-patient"]')
    .filter({ hasText: "READ-001" })
    .getByText("READ-001")
    .click();
  const task = page.locator('[data-guide="export-task"]');
  await task.getByText("Grade", { exact: true }).click();
  await expect(task.getByRole("checkbox", { name: "Grade", exact: true })).toBeChecked();
  await expect(page.locator('[data-guide="export-counts"]')).toContainText("3 annotations");
  await stateDataChecked(page);
  await page.getByRole("button", { name: /^Export 1 patient/ }).click();
  await expect(page.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });

  const exportId = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/exports", {
      params: { path: { project_id: project.id } },
    }),
    "listing exports",
  ).items[0]?.id;
  const row = page.locator(`[data-guide="export-row"][data-export="${exportId}"]`);
  await expect(row).toHaveAttribute("data-status", "ready", { timeout: 150_000 });
  await row.locator('[data-guide="export-copy-link"]').click();
  const link = await page
    .getByRole("dialog")
    .locator('[data-guide="export-link-value"] input')
    .inputValue();
  const token = link.split("/x/")[1] ?? "";
  const response = await fetch(`${WEB_URL}/x/${token}/1`, { redirect: "follow" });
  expect(response.status).toBe(200);
  const path = testInfo.outputPath("readers.zip");
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));

  const script =
    "import csv, io, json, sys, zipfile\n" +
    "z = zipfile.ZipFile(sys.argv[1])\n" +
    "docs = {n: json.loads(z.read(n)) for n in z.namelist() if n.startswith('annotations/grade/')}\n" +
    "rows = list(csv.DictReader(io.StringIO(z.read('tables/tasks/grade.csv').decode())))\n" +
    "print(json.dumps({'docs': docs, 'rows': rows}))\n";
  const archive = JSON.parse(execFileSync("python3", ["-c", script, path], { encoding: "utf8" }));
  const docs = archive.docs as Record<string, Record<string, unknown>>;
  expect(new Set(Object.keys(docs))).toEqual(
    new Set([...opinions, consensusId].map((id) => `annotations/grade/${id}.json`)),
  );
  const consensus = docs[`annotations/grade/${consensusId}.json`];
  expect(consensus?.consensus).toBe("majority-vote");
  const provenance = consensus?.provenance as { derivedFrom?: string[] } | undefined;
  expect(new Set(provenance?.derivedFrom)).toEqual(new Set(opinions));
  // Each document names who signed it, the export worker having verified it: the
  // readers their opinions, the admin the consensus.
  const signer = (id: string) =>
    (docs[`annotations/grade/${id}.json`]?.signedBy as { id?: string } | undefined)?.id;
  expect(signer(consensusId)).toBe(`urn:uuid:${project.admin.userId}`);
  expect(new Set(opinions.map(signer))).toEqual(
    new Set([first, second].map((reader) => `urn:uuid:${reader.userId}`)),
  );
  const rows = archive.rows as Record<string, string>[];
  expect(rows).toHaveLength(3);
  expect(rows.filter((r) => r.consensus === "majority-vote").map((r) => r.annotation)).toEqual([
    consensusId,
  ]);
  expect(new Set(rows.map((r) => r.choice))).toEqual(new Set(["high"]));
  await page.context().close();
});

test("an admin assigns a task's annotators on the People page", async ({ browser }) => {
  test.setTimeout(120_000);
  const assigned = JSON.parse(MANIFEST);
  assigned.manifestVersion = 2;
  assigned.tasks[0].assignment = "assigned";
  // Drawn, and nobody is assigned to it.
  assigned.tasks.push({
    id: "lesion",
    name: "Lesion",
    type: "ygg.geometry.polygon@1",
    level: "series",
    modality: "ct",
    assignment: "assigned",
    config: { labels: [{ id: "lesion", name: "Lesion", color: "#E5484D" }] },
  });
  await project.publish(JSON.stringify(assigned), 2);
  const page = await (await browser.newContext()).newPage();
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-members"]').click();
  await page.locator('[data-guide="members-view-readers"]').click();
  const task = page.locator('[data-guide="assignment-task"][data-task="grade"]');
  await expect(task).toBeVisible({ timeout: 30_000 });
  await task.getByText(first.email, { exact: true }).click();
  await expect(task.getByRole("checkbox", { name: first.email })).toBeChecked();
  await expect
    .poll(async () => {
      const listed = ok(
        await project.admin.session.api.GET("/v1/projects/{project_id}/assignments", {
          params: { path: { project_id: project.id } },
        }),
        "listing assignments",
      );
      return listed.items;
    })
    .toEqual([{ task: "grade", userIds: [first.userId] }]);
  await expectNoViolations(page);
  // The second reader is no longer offered the task.
  const next = ok(
    await second.session.api.GET("/v1/projects/{project_id}/annotations/next", {
      params: { path: { project_id: project.id } },
    }),
    "reading the queue",
  );
  expect(next.item).toBeNull();
  await page.context().close();

  // On the item itself both tasks are there to read: a line says who they are for, and nothing
  // is offered that the server would refuse.
  const reader = await openItem(browser, second);
  const line = (task: string) =>
    reader.locator(`[data-guide="task-${task}"] [data-guide="task-assigned"]`);
  await expect(line("grade")).toHaveText(
    "For the annotators assigned to this task. You can look at it, but not change it.",
  );
  await expect(grade(reader).getByRole("radio")).toHaveCount(0);
  await reader.goto(annotating(`/projects/${project.id}/workspace?item=${seriesId}&task=lesion`));
  await unlockHere(reader);
  await expect(line("lesion")).toHaveText(
    "Nobody is assigned to this task yet. You can look at it, but not change it.",
    { timeout: 30_000 },
  );
  await expect(reader.locator('[data-guide="palette-shapes"] button')).toHaveCount(0);
  // Nor is it counted as work of theirs.
  await expect(reader.locator('[data-guide="task-progress"]')).toHaveCount(0);
  await expectNoViolations(reader);
  await reader.context().close();
});

test("a split task gives each item its reader, listed on the People page", async ({ browser }) => {
  test.setTimeout(120_000);
  const split = JSON.parse(MANIFEST);
  split.manifestVersion = 3;
  split.tasks[0].readers = 1;
  split.tasks[0].split = { design: "balanced", seed: 3 };
  await project.publish(JSON.stringify(split), 3);
  for (const pseudonym of ["READ-002", "READ-003", "READ-004"]) {
    await project.createSeries(siteId, pseudonym, "ct", "ygg.volume@1");
  }

  // The queue offers each annotator only their own items, never the same one.
  const queue = async (account: Account): Promise<string[]> => {
    const found: string[] = [];
    let after: string | undefined;
    for (;;) {
      const next = ok(
        await account.session.api.GET("/v1/projects/{project_id}/annotations/next", {
          params: { path: { project_id: project.id }, query: after ? { after } : {} },
        }),
        "reading the queue",
      );
      if (!next.item) return found;
      found.push(next.item.target.id);
      after = next.item.after;
    }
  };
  const mine = await queue(first);
  const theirs = await queue(second);
  expect(mine.length + theirs.length).toBe(3);
  expect(mine.filter((item) => theirs.includes(item))).toEqual([]);

  const page = await (await browser.newContext()).newPage();
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-members"]').click();
  await page.locator('[data-guide="members-view-readers"]').click();
  const loads = page.locator('[data-guide="split-loads"][data-task="grade"]');
  await expect(loads).toBeVisible({ timeout: 30_000 });
  // READ-001 keeps both readers, who had answered it; the three new items are shared.
  await expect(loads.getByRole("listitem")).toHaveCount(2);
  for (const reader of [first, second]) {
    const email = reader.email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Two readers of the same name: each named with their email.
    await expect(loads.getByText(new RegExp(`\\(${email}\\): [23] items, 1 done$`))).toBeVisible();
  }
  await expectNoViolations(page);
  await page.context().close();
});
