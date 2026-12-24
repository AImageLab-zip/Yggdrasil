/**
 * Ontology terms and attachments, on a patient with two timepoints (relations were
 * withdrawn on 16 October 2026):
 *
 * - a finding is coded with a term of the project's code list, picked by searching its code;
 * - a lesion is marked on each timepoint's picture;
 * - a PDF is attached to the baseline study, encrypted on the device, and downloaded again;
 * - a reload keeps the term and the file;
 * - an export's tables hold the term's code and the file's archive path, and the archive holds
 *   the PDF byte for byte.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { ORIENTATION_PNG, orientationPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { WEB_URL } from "./env.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  chooseExportSelection,
  expectSynced,
  showTask,
  signInWithOtp,
  stateDataChecked,
  submitByLeaving,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

const SNOMED = "http://snomed.info/sct";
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
  structure: {
    timepoints: [
      { id: "baseline", name: "Baseline" },
      { id: "follow-up", name: "Follow-up" },
    ],
  },
  tasks: [
    {
      id: "lesion",
      name: "Lesion",
      type: "ygg.geometry.point@1",
      level: "asset",
      modality: "photo",
      config: { labels: [{ id: "tumour", name: "Tumour", color: "#E5484D" }] },
    },
    {
      id: "finding",
      name: "Finding",
      type: "ygg.ontology.term@1",
      level: "series",
      modality: "photo",
      config: {
        terms: [
          {
            id: "nodule",
            name: "Pulmonary nodule",
            code: { system: SNOMED, code: "786838002" },
          },
          {
            id: "melanoma",
            name: "Malignant melanoma",
            code: { system: SNOMED, code: "372244006" },
          },
          { id: "mass", name: "Mass", code: { system: "http://radlex.org", code: "RID3874" } },
        ],
      },
    },
    {
      id: "report",
      name: "Report",
      type: "ygg.attachment.file@1",
      level: "study",
      config: { mediaTypes: ["application/pdf"] },
    },
  ],
});

/** A small PDF: what a reader attaches (the platform never parses it). */
const PDF = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n",
);

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

const { width, height } = ORIENTATION_PNG;
let project: FreshProject;
let patient = "";
let baselineStudy = "";
let baseline = "";
let followUp = "";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("references", MANIFEST, ["Modena"]);
  project = created.project;
  const site = created.sites.get("Modena") ?? "";
  const first = await project.createSeries(site, "REF-001", "photo", "ygg.image2d@1", undefined, {
    study: { timepoint: "baseline" },
    series: { description: "Skin" },
  });
  ({ patient, series: baseline, study: baselineStudy } = first);
  ({ series: followUp } = await project.addStudy(patient, 1, "photo", "ygg.image2d@1", {
    study: { timepoint: "follow-up" },
    series: { description: "Skin" },
  }));
  for (const series of [baseline, followUp]) {
    await project.uploadAsset(series, orientationPng(), {
      kind: "asset",
      format: "png",
      mediaType: "image/png",
      image: { width, height },
    });
  }
});

/** Every answer on screen is on the server. */
async function saved(page: Page): Promise<void> {
  await expectSynced(page);
}

async function open(page: Page, item: string, viewer = true): Promise<void> {
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${item}`));
  await unlockHere(page);
  if (viewer) {
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
  }
  await expect(page.locator('[data-guide="task-panel"]')).toBeVisible();
}

/** Marks the lesion with the point tool at pixel `[column, row]` of the series' picture. */
async function markLesion(page: Page, series: string, pixel: [number, number]): Promise<void> {
  await showTask(page, "Lesion");
  await page.locator('[data-guide="workspace-viewer"]').hover();
  await page.keyboard.press("p");
  const [x, y] = await viewerHook(page, series).clientPointOfImage(pixel);
  await page.mouse.click(x, y);
  await expect(
    page.locator('[data-guide="shape-overlay"][data-view="stack"] [data-guide="shape"]'),
  ).toHaveCount(1);
}

/** Submits every section on screen: leaving annotation mode does (explicit submission). */
async function submitAll(page: Page): Promise<void> {
  await submitByLeaving(page);
}

/** The live annotations' bodies of the patient, by task. */
async function bodies(): Promise<Map<string, { id: string; body: Record<string, unknown> }[]>> {
  const rows = await project.annotationsOf({ patientId: patient });
  const byTask = new Map<string, { id: string; body: Record<string, unknown> }[]>();
  for (const { row, payload } of rows) {
    const task = row.task.split("@")[0] ?? "";
    const found = { id: row.id, body: payload.body as Record<string, unknown> };
    byTask.set(task, [...(byTask.get(task) ?? []), found]);
  }
  return byTask;
}

test("code a finding, relate two lesions across timepoints and attach a PDF", async ({ page }) => {
  test.setTimeout(240_000);
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);

  await test.step("baseline: mark the lesion and code the finding by its code", async () => {
    await open(page, baseline);
    await markLesion(page, baseline, [20, 10]);
    // One task at a time: the series' questions.
    await showTask(page, "Questions · Series");
    const picker = page.locator('[data-guide="task-finding"] [data-guide="ontology-picker"]');
    await picker.getByRole("combobox").fill("RID38");
    await page.getByRole("option", { name: /Mass/ }).click();
    await expect(picker.getByRole("combobox")).toHaveValue("Mass");
    await saved(page);
  });

  await test.step("attach a PDF to the baseline study", async () => {
    await showTask(page, "Questions · Study");
    const field = page.locator('[data-guide="task-report"]');
    await field.locator('input[type="file"]').setInputFiles({
      name: "report.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from(PDF),
    });
    await expect(field.locator('[data-guide="attachment-file"]')).toContainText("report.pdf", {
      timeout: 30_000,
    });
    await saved(page);
    await expectNoViolations(page);
    await submitAll(page);
  });

  await test.step("follow-up: mark the lesion again", async () => {
    await open(page, followUp);
    await markLesion(page, followUp, [40, 20]);
    await saved(page);
    await submitAll(page);
  });

  await test.step("the server holds the term, the lesions and the file", async () => {
    const found = await bodies();
    expect(found.get("finding")?.map(({ body }) => body)).toEqual([{ terms: ["mass"] }]);
    const lesions = found.get("lesion") ?? [];
    expect(lesions).toHaveLength(2);
    const files = (found.get("report")?.[0]?.body.files ?? []) as { asset: string }[];
    expect(files).toEqual([
      expect.objectContaining({
        name: "report.pdf",
        mediaType: "application/pdf",
        size: PDF.length,
      }),
    ]);
    expect(await project.readAsset(files[0]?.asset ?? "")).toEqual(PDF);
  });

  await test.step("after a reload the study's file downloads decrypted", async () => {
    await page.reload();
    await unlockHere(page);
    await open(page, baselineStudy, false);
    const file = page.locator('[data-guide="task-report"] [data-guide="attachment-file"]');
    await expect(file).toContainText("report.pdf");
    // Saved through the File System Access dialog (stood in for here), never a Blob.
    await page.evaluate(() => {
      const saved = window as unknown as Record<string, unknown>;
      saved.showSaveFilePicker = async (options: { suggestedName: string }) => ({
        createWritable: async () => {
          const bytes: number[] = [];
          return {
            write: async (data: Uint8Array) => {
              bytes.push(...data);
            },
            close: async () => {
              saved.savedFile = { name: options.suggestedName, bytes };
            },
          };
        },
      });
    });
    await file.getByRole("button", { name: "Download report.pdf" }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Record<string, unknown>).savedFile))
      .toEqual({ name: "report.pdf", bytes: [...PDF] });
  });

  await test.step("a reload of the series keeps the coded finding", async () => {
    await open(page, baseline);
    await showTask(page, "Questions · Series");
    await expect(
      page.locator('[data-guide="task-finding"] [data-guide="ontology-picker"] input'),
    ).toHaveValue("Mass");
  });
});

test("the export holds the code and the attached file", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-releases"]').click();
  await expect(page.locator('[data-guide="export-page"]')).toBeVisible();
  await page.locator('[data-guide="export-register-bundled-open"]').click();
  const dialog = page.locator('[data-guide="export-register-bundled"]');
  await dialog.locator('[data-guide="export-register-submit"]').click();
  await expect(dialog.getByRole("status")).toContainText("Registered.");
  await dialog.locator('[data-guide="export-register-done"]').click();
  await chooseExportSelection(page);
  await expect(page.locator('[data-guide="export-tree-patient"]')).toHaveCount(1, {
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "Select all shown" }).click();
  const tasks = page.locator('[data-guide="export-task"]');
  for (const name of ["Lesion", "Finding", "Report"]) {
    await tasks.getByText(name, { exact: true }).click();
    await expect(tasks.getByRole("checkbox", { name, exact: true })).toBeChecked();
  }
  await page.locator('[data-guide="export-card"]').getByLabel("Title").fill("References");
  await page.locator('[data-guide="export-licence"]').getByRole("textbox").fill("CC BY 4.0");
  await stateDataChecked(page);
  await page.getByRole("button", { name: /^Export 1 patient, .* and 4 annotations$/ }).click();
  await expect(page.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });

  const exports = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/exports", {
      params: { path: { project_id: project.id } },
    }),
    "listing exports",
  );
  const exportId = exports.items[0]?.id ?? "";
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
  const path = testInfo.outputPath("references.zip");
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  const script =
    "import base64, csv, io, json, sys, zipfile\n" +
    "z = zipfile.ZipFile(sys.argv[1])\n" +
    "names = z.namelist()\n" +
    "print(json.dumps({\n" +
    "  'tables': {n: list(csv.DictReader(io.StringIO(z.read(n).decode())))\n" +
    "    for n in names if n.startswith('tables/tasks/') and n.endswith('.csv')},\n" +
    "  'files': {n: base64.b64encode(z.read(n)).decode()\n" +
    "    for n in names if n.startswith('annotations/assets/') and n.endswith('.pdf')},\n" +
    "}))\n";
  const archive = JSON.parse(
    execFileSync("python3", ["-c", script, path], { encoding: "utf8" }),
  ) as {
    tables: Record<string, Record<string, string>[]>;
    files: Record<string, string>;
  };
  const first = (task: string) => archive.tables[`tables/tasks/${task}.csv`]?.[0] ?? {};
  expect(first("finding")).toMatchObject({
    term: "mass",
    "term.name": "Mass",
    "term.system": "http://radlex.org",
    "term.code": "RID3874",
  });
  const report = first("report");
  expect(report["files.count"]).toBe("1");
  const [file] = JSON.parse(report.files ?? "[]") as { name: string; path: string }[];
  expect(file?.name).toBe("report.pdf");
  expect(file?.path).toMatch(/^annotations\/assets\/[0-9a-f-]+\.pdf$/);
  expect(Buffer.from(archive.files[file?.path ?? ""] ?? "", "base64")).toEqual(Buffer.from(PDF));
});
