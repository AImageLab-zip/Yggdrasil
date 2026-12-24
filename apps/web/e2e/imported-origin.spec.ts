/**
 * Annotations moved from another platform with `ygg annotate --answers`: the command checks the
 * file, imports a report and two outlines of a scan with who made them, resumes without sending
 * anything twice and refuses to overwrite. In the workspace the annotator reads "Federico Rizzo,
 * 2 November 2025, from Yggdrasil 3" and, beneath it, who imported it and that the author did not
 * sign it here; starting from the report makes the annotator's own, without the origin.
 */
import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { watchErrors } from "./autosave.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  annotating,
  expectSynced,
  signInWithOtp,
  uniqueEmail,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { openSeries, uploadPhantom, volumeLoaded } from "./phantom.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS } from "./viewer.ts";
import { loginYgg, Ygg } from "./ygg.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "report",
      name: "Report",
      type: "ygg.value.text@1",
      level: "study",
      independent: false,
      config: { multiline: true },
    },
    {
      id: "extent",
      name: "Extent",
      type: "ygg.geometry.polygon@1",
      level: "series",
      modality: "ct",
      independent: false,
      config: { labels: [{ id: "lesion", name: "Lesion", color: "#E5484D" }] },
    },
  ],
});

const REPORT = "No fracture. A small lesion in the left lobe.";
const DATASET = "Yggdrasil 3: FedericoRizzo";
const ORIGIN = {
  system: "Yggdrasil 3",
  authorKind: "person",
  author: "Federico Rizzo",
  created: "2025-11-02T12:14:07Z",
  record: "voice_captions:4711",
};
const square = (x: number) => [
  [
    [x, 10, 16],
    [x + 12, 10, 16],
    [x + 12, 22, 16],
    [x, 22, 16],
    [x, 10, 16],
  ],
];
const answers = (report: string) =>
  [
    {
      task: "report",
      patient: "V3-0001",
      dataset: DATASET,
      body: { text: report },
      origin: { ...ORIGIN, editedBy: ["Elena Vergine"] },
    },
    {
      task: "extent",
      patient: "V3-0001",
      dataset: DATASET,
      body: { label: "lesion" },
      selector: {
        space: "voxel",
        frameOfReference: "series",
        geometry: { type: "MultiPolygon", coordinates: [square(8), square(36)] },
      },
      origin: ORIGIN,
    },
  ]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

test("answers of another platform come in with their author, who signed nothing here", async ({
  browser,
  context,
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const errors = watchErrors(context);
  const { project } = await FreshProject.createActive("imported-origin", MANIFEST, ["Modena"]);
  const annotator = await Account.create(uniqueEmail("origin-annotator"));
  await project.admit(annotator, "annotator");
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await uploadPhantom(page, project, testInfo, "V3-0001");
  await page.goto("/");
  await unlockWithDeviceKey(page, project.admin.device);
  const seriesId = await openSeries(page, project);

  const configDir = testInfo.outputPath("config");
  await loginYgg(project.admin.email, configDir);
  const file = testInfo.outputPath("answers.jsonl");
  const ygg = async (...extra: string[]) => {
    const run = new Ygg(
      ["annotate", "--answers", file, "--project", project.id, ...extra],
      configDir,
    );
    return { code: await run.code(), text: run.text };
  };

  // One wrong line stops everything, by its number.
  writeFileSync(file, `${answers(REPORT)}{"task":"report"}\n`);
  const wrong = await ygg();
  expect(wrong.code).toBe(1);
  expect(wrong.text).toContain("line 3: ");
  expect(wrong.text).toContain("1 problem: nothing was sent.");

  writeFileSync(file, answers(REPORT));
  const dry = await ygg("--dry-run");
  expect(dry.text).toContain("2 answers, 3 annotations, by task and dataset:");
  expect(dry.text).toMatch(new RegExp(`1 {2}report {2}${DATASET}`));
  expect(dry.text).toMatch(new RegExp(`2 {2}extent {2}${DATASET}`));
  expect(dry.text).toContain("Dry run: 3 annotations to import, nothing was sent.");
  expect(dry.code).toBe(0);
  expect(await project.annotationsOf({ task: "report" })).toHaveLength(0);

  const imported = await ygg();
  expect(imported.text).toContain("Imported 3 annotations.");
  expect(imported.code).toBe(0);
  const again = await ygg();
  expect(again.text).toContain("3 annotations already imported.");
  expect(again.text).toContain("Imported 0 annotations.");
  writeFileSync(file, answers("Something else."));
  const differs = await ygg();
  expect(differs.text).toContain("1 annotation differs from what the dataset has there");
  expect(differs.code).toBe(1);
  const [stored, ...more] = await project.annotationsOf({ task: "report" });
  expect(more).toHaveLength(0);
  // The importer's, in the project's log: nobody signed for the author.
  expect(stored?.row.provenance.actor.id).toBe(project.admin.userId);
  expect(stored?.payload).toMatchObject({ body: { text: REPORT }, origin: ORIGIN });

  // The annotator reads who made it, and who imported it.
  const other = await browser.newContext();
  const reader = await other.newPage();
  await reader.addInitScript(enableViewerHooks);
  await signInWithOtp(reader, annotator.email);
  await unlockWithDeviceKey(reader, annotator.device);
  const path = annotating(`/projects/${project.id}/workspace?item=${seriesId}`);
  await reader.goto(path);
  await unlockHere(reader);
  await volumeLoaded(reader);
  const report = reader.locator('[data-guide="task-report"]');
  const extent = reader.locator('[data-guide="task-extent"]');
  const answer = report.locator('[data-guide="imported-answer"]');
  await expect(answer).toBeVisible({ timeout: 30_000 });
  await expect(answer.locator('[data-guide="imported-origin"]')).toHaveText(
    "Federico Rizzo, 2 November 2025, from Yggdrasil 3",
  );
  await expect(answer).toContainText(REPORT);
  await expect(answer.locator('[data-guide="imported-details"]')).toHaveText(
    "Edited by Elena Vergine.",
  );
  await expect(answer.locator('[data-guide="imported-by"]')).toContainText(
    /Imported by .+ on \d+ \w+ \d{4}\. The author did not sign it here\./,
  );
  await expect(report).not.toContainText("Ground truth");
  await answer.scrollIntoViewIfNeeded();
  await reader.screenshot({ path: testInfo.outputPath("report.png") });

  // Starting from it makes the annotator's own answer, which claims no other author.
  await answer.locator('[data-guide="imported-use"]').click();
  await expectSynced(reader);
  await expect.poll(async () => (await project.annotationsOf({ task: "report" })).length).toBe(2);
  const own = (await project.annotationsOf({ task: "report" })).find(
    ({ row }) => row.provenance.actor.id === annotator.userId,
  );
  expect(own?.payload).toEqual({ body: { text: REPORT } });
  expect(own?.row.provenance.derivedFrom).toEqual([stored?.row.id]);

  await expect(extent.locator('[data-guide="imported-origin"]')).toHaveText(
    "Federico Rizzo, 2 November 2025, from Yggdrasil 3 (2 shapes)",
  );
  await reader.locator('[data-guide="task-next"]').click();
  await expect(extent.locator('[data-guide="imported-origin"]')).toBeVisible();
  await reader.screenshot({ path: testInfo.outputPath("extent.png") });
  await other.close();
  expect(errors).toEqual([]);
});
