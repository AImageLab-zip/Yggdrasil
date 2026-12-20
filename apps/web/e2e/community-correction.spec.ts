/**
 * Community correction (issue #121, contracts 1.65.0): a patient-level single choice open to it
 * (`derive: "any"`, not independent). One annotator answers; another finds the answer under
 * "Others' work", starts from it, changes it and submits: the server stores a reading of theirs
 * (no correction) derived from the first, which stays as it was. The worklist says how many
 * others worked on the patient, never who.
 */
import { expect, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  annotating,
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
      independent: false,
      derive: "any",
      config: {
        options: [
          { id: "low", name: "Low" },
          { id: "high", name: "High" },
        ],
      },
    },
  ],
});

test("an annotator builds on another's answer; the first stays theirs", async ({ browser }) => {
  test.setTimeout(240_000);
  const created = await FreshProject.createActive("community", MANIFEST, ["Modena"]);
  const project = created.project;
  const siteId = created.sites.get("Modena") ?? "";
  const { patient } = await project.createSeries(siteId, "COMM-001", "ct", "ygg.volume@1");
  const first = await Account.create(uniqueEmail("first"));
  const second = await Account.create(uniqueEmail("second"));
  await project.admit(first, "annotator");
  await project.admit(second, "annotator");
  const firstId = await project.annotate(
    "grade@1",
    SINGLE,
    { kind: "patient", id: patient },
    { body: { choice: "high" } },
    [],
    first,
  );

  // The work summary counts the first annotator's work for the second, without a name.
  const work = ok(
    await second.session.api.GET("/v1/projects/{project_id}/annotations/work", {
      params: { path: { project_id: project.id } },
    }),
    "the second annotator's work",
  );
  expect(work.others).toBe(true);
  const item = work.items.find((row) => row.task === "grade" && row.target.id === patient);
  expect(item?.others).toBe(1);

  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (error) => {
    throw error;
  });
  await signInWithOtp(page, second.email);
  await unlockWithDeviceKey(page, second.device);
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${patient}`));
  await unlockHere(page);
  await showAnswers(page);
  const grade = page.locator('[data-guide="task-grade"]');
  await expect(grade).toBeVisible({ timeout: 30_000 });
  // The worklist marks the patient: one other worked on it. It is a drawer over the tasks:
  // Escape closes it again.
  await page.getByRole("button", { name: "Show the worklist" }).click();
  await expect(page.locator('[data-guide="worklist-others"]').first()).toHaveAttribute(
    "data-count",
    "1",
    {
      timeout: 30_000,
    },
  );
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-guide="worklist-place"]')).toBeHidden();
  const card = grade.locator('[data-guide="corrections"]');
  await expect(card).toContainText("Others' work", { timeout: 30_000 });
  await card.locator('[data-guide="proposal"]').getByRole("button", { name: "Use" }).click();
  const own = grade.locator('[role="radiogroup"]').first();
  await expect(own.getByRole("radio", { name: "High" })).toBeChecked();
  await own.getByText("Low", { exact: true }).click();
  await submitByLeaving(page, { stay: true });
  await page.context().close();

  await expect
    .poll(
      async () => {
        const rows = await project.annotationsOf({ task: "grade" });
        const theirs = rows.find(
          ({ row }) =>
            row.provenance.actor.kind === "user" && row.provenance.actor.id === second.userId,
        );
        const original = rows.find(({ row }) => row.id === firstId);
        return theirs && original
          ? {
              correction: theirs.row.correction,
              derivedFrom: theirs.row.provenance.derivedFrom,
              body: theirs.payload.body,
              original: original.payload.body,
            }
          : null;
      },
      { timeout: 30_000 },
    )
    .toEqual({
      correction: false,
      derivedFrom: [firstId],
      body: { choice: "low" },
      original: { choice: "high" },
    });
});
