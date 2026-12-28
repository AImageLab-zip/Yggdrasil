/**
 * Signals, on a synthetic two-lead ECG in PhysioNet's WFDB format as the MIT-BIH records
 * are published (`scripts/seed/synthetic.ts` `ecgWfdb`: format 212 at 360 Hz, ten seconds, a
 * header with a base time and date and the age, sex and medication comments PhysioNet keeps, a
 * record named after a patient). The public sample's format is reproduced rather than
 * downloaded, so the suite needs no network:
 *
 * - uploaded through the real ingest: a multi-segment record beside it is refused with its
 *   message, the stored header is renamed,
 *   without its comments and times, its signal file stored byte for byte;
 * - the waveform viewer draws it from memory (never a Blob or URL, under a production CSP);
 *   an interval is marked by dragging and two events by clicking and with the keyboard, each
 *   autosaved as the task's answer; after a reload they are back and one is removed with Delete;
 * - a phase started at the cursor shows on the timeline under the waveform, in seconds, and its
 *   marker moves 10 ms with →;
 * - the export holds the record under its de-identified names and the marks in the task tables.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { ECG, ecgWfdb } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { WEB_URL } from "./env.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  checkPatientsFirst,
  chooseExportSelection,
  expectSynced,
  signInWithOtp,
  stateDataChecked,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import {
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  strictCsp,
} from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ecg",
      plugin: "ygg.signal@1",
      name: "ECG",
      formats: ["dicom", "edf", "wfdb"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "waves",
      name: "Waves",
      type: "ygg.signal.interval@1",
      level: "series",
      modality: "ecg",
      config: { labels: [{ id: "qrs", name: "QRS complex", color: "#E5484D" }] },
    },
    {
      id: "peaks",
      name: "Peaks",
      type: "ygg.signal.event@1",
      level: "series",
      modality: "ecg",
      config: { labels: [{ id: "r", name: "R peak", color: "#0091FF" }] },
    },
    {
      id: "rhythm",
      name: "Rhythm",
      type: "ygg.temporal.phases@1",
      level: "series",
      modality: "ecg",
      config: {
        labels: [
          { id: "sinus", name: "Sinus rhythm", color: "#30A46C" },
          { id: "af", name: "Atrial fibrillation", color: "#E5484D" },
        ],
      },
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

const STORAGE_ORIGIN = "http://127.0.0.1:3900";
const RECORD = ecgWfdb({
  record: "Rossi_Maria",
  comments: ["# 69 F Rossi Maria, Studio Bianchi", "# Aldomet, Inderal"],
});
const IDENTIFYING = ["Rossi", "Maria", "Bianchi", "Aldomet", "14/03/2024", "08:39:12"];
/** About the first QRS complex (wide enough to drag across, 20 pixels), and the second R peak. */
const QRS: [number, number] = [ECG.rPeak - 0.1, ECG.rPeak + 0.1];
const PEAK = ECG.period + ECG.rPeak;
/** One pixel at the default 25 mm/s, and a little more. */
const SLACK = 0.012;

let project: FreshProject;
let series = "";

const canvas = (page: Page): Locator => page.locator('[data-guide="signal-canvas"]');

/** Where time `time` of channel `channel` is in the page, from the viewer's test hooks. */
const clientPoint = (page: Page, time: number, channel = 0) =>
  page.evaluate(
    ([id, time, channel]) => {
      const hooks = (
        globalThis as {
          __yggViewers?: Record<string, { clientPoint(t: number, c: number): [number, number] }>;
        }
      ).__yggViewers;
      const hook = hooks?.[id];
      if (!hook) throw new Error(`no signal hook for ${id}`);
      return hook.clientPoint(time, channel);
    },
    [series, time, channel] as const,
  );

const viewerReady = (page: Page) =>
  expect(page.locator('[data-guide="signal-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });

const saved = (page: Page) => expectSynced(page);

async function openSeries(page: Page): Promise<void> {
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${series}`));
  await unlockHere(page);
  await viewerReady(page);
}

async function body(task: string): Promise<Record<string, unknown[]>> {
  const rows = await project.annotations(series);
  const row = rows.find(({ row }) => row.task.split("@")[0] === task);
  return (row?.payload as { body: Record<string, unknown[]> } | undefined)?.body ?? {};
}

async function arm(page: Page, name: string): Promise<void> {
  await page.locator('[data-guide="signal-arm"]').click();
  await page.getByRole("menuitem", { name }).click();
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  ({ project } = await FreshProject.createActive("signal", MANIFEST, ["Modena"]));
});

test("upload an ECG record, mark intervals and events, reload", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);
  const root = testInfo.outputPath("records");
  mkdirSync(`${root}/PT-001`, { recursive: true });
  writeFileSync(`${root}/PT-001/Rossi_Maria.hea`, RECORD.header);
  writeFileSync(`${root}/PT-001/Rossi_Maria.dat`, RECORD.data);
  writeFileSync(`${root}/PT-001/holter.hea`, "holter/3 2 128 921600\n");

  await test.step("upload through the real ingest: the multi-segment record refused", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-folder"]').click();
    await (await chooser).setFiles(root);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText("2 files");
    const refused = page.locator('[data-guide="upload-rejected-reason"]');
    await expect(refused).toHaveCount(1);
    await expect(refused).toHaveAttribute("data-reason", "signal");
    await expect(refused).toContainText("Convert to continuous EDF or WFDB 16");
    await expect(refused).toContainText("holter.hea");
    await page.getByRole("textbox", { name: "Pseudonym" }).fill("PT-001");
    const status = page.locator('[data-guide="upload-status"]');
    await expectNoViolations(page);
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete", { timeout: 120_000 });
  });

  await test.step("the stored record: header renamed and cleaned, samples as recorded", async () => {
    await page.goto("/");
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-workspace"]').click();
    await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
    for (const kind of ["patient", "study", "group"]) {
      // A patient with one study lists no study; a modality with one series has no folder.
      const row = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`).first();
      if ((await row.count()) > 0) await row.getByRole("button").click();
    }
    await page.locator('[data-guide="worklist-series"]').first().click();
    await expect(page).toHaveURL(/item=/);
    series = new URL(page.url()).searchParams.get("item") ?? "";
    expect(series).not.toBe("");
    // The record's two files upload side by side, so their rows' order is not the upload order.
    const role = (asset: { meta: Record<string, unknown> }) =>
      (asset.meta.signal as { role?: string } | undefined)?.role ?? "";
    const assets = (await project.assetsOf(series)).sort(
      (a, b) => Number(role(b) === "header") - Number(role(a) === "header"),
    );
    expect(assets.map(({ meta }) => meta.signal)).toEqual([
      {
        container: "wfdb",
        role: "header",
        file: "record.hea",
        duration: 10,
        channels: [
          { label: "MLII", unit: "mV", rate: 360, samples: 3600 },
          { label: "V5", unit: "mV", rate: 360, samples: 3600 },
        ],
      },
      { container: "wfdb", role: "data", file: "record.dat" },
    ]);
    const header = Buffer.from(assets[0]?.bytes ?? new Uint8Array()).toString("latin1");
    expect(header).toBe(
      "record 2 360 3600\nrecord.dat 212 200 11 1024 0 0 0 MLII\nrecord.dat 212 200 11 1024 0 0 0 V5\n",
    );
    expect(IDENTIFYING.filter((word) => header.includes(word))).toEqual([]);
    expect(Buffer.from(assets[1]?.bytes ?? new Uint8Array()).equals(Buffer.from(RECORD.data))).toBe(
      true,
    );
  });

  await openSeries(page);
  await expect(canvas(page)).toHaveAttribute("data-channels", "2");
  await page.screenshot({ path: testInfo.outputPath("signal.png") });
  await expectNoViolations(page);

  await test.step("an interval marked by dragging across the first QRS complex", async () => {
    await arm(page, "Waves: QRS complex");
    await expect(canvas(page)).toHaveAttribute("data-armed", "waves:qrs");
    const [x0, y] = await clientPoint(page, QRS[0]);
    const [x1] = await clientPoint(page, QRS[1]);
    await page.mouse.move(x0, y);
    await page.mouse.down();
    await page.mouse.move(x1, y, { steps: 6 });
    await page.mouse.up();
    await expect(canvas(page)).toHaveAttribute("data-marks", "1");
    await saved(page);
    const { intervals = [] } = await body("waves");
    expect(intervals).toHaveLength(1);
    const [interval] = intervals as { label: string; start: number; end: number }[];
    expect(interval?.label).toBe("qrs");
    expect(Math.abs((interval?.start ?? 0) - QRS[0])).toBeLessThan(SLACK);
    expect(Math.abs((interval?.end ?? 0) - QRS[1])).toBeLessThan(SLACK);
    await expect(page.locator('[data-guide="signal-interval"]')).toHaveCount(1);
  });

  await test.step("events: one clicked on an R peak, one at the cursor with Enter", async () => {
    await arm(page, "Peaks: R peak");
    const [x, y] = await clientPoint(page, PEAK, 1);
    await page.mouse.click(x, y);
    await expect(canvas(page)).toHaveAttribute("data-marks", "2");
    // Put the label down, set the cursor by clicking, take it up again and press Enter.
    await page.keyboard.press("Escape");
    await expect(canvas(page)).not.toHaveAttribute("data-armed", /./);
    const [cx, cy] = await clientPoint(page, 2 * ECG.period + ECG.rPeak);
    await page.mouse.click(cx, cy);
    await canvas(page).focus();
    await page.keyboard.press("ArrowRight");
    await arm(page, "Peaks: R peak");
    await canvas(page).focus();
    await page.keyboard.press("Enter");
    await expect(canvas(page)).toHaveAttribute("data-marks", "3");
    await saved(page);
    const { events = [] } = await body("peaks");
    const times = (events as { time: number }[]).map(({ time }) => time);
    expect(times).toHaveLength(2);
    expect(Math.abs((times[0] ?? 0) - PEAK)).toBeLessThan(SLACK);
    // One millimetre of paper (1/25 s) after the clicked cursor.
    expect(Math.abs((times[1] ?? 0) - (2 * ECG.period + ECG.rPeak + 0.04))).toBeLessThan(SLACK);
    await expect(page.locator('[data-guide="signal-event"]')).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expectNoViolations(page);
  });

  await test.step("a phase at the cursor, on the timeline in seconds", async () => {
    const [x, y] = await clientPoint(page, 2);
    await page.mouse.click(x, y);
    const field = page.locator('[data-guide="task-rhythm"]');
    await expect(field.locator('[data-guide="phases-position"]')).toHaveText(/^Cursor 0:0[12]\./);
    await field.getByRole("button", { name: "Start Sinus rhythm here" }).click();
    const marker = page.getByRole("slider", { name: "Rhythm: start of Sinus rhythm" });
    await expect(marker).toHaveCount(1);
    const before = Number(await marker.getAttribute("data-time"));
    expect(Math.abs(before - 2)).toBeLessThan(SLACK);
    await marker.focus();
    await page.keyboard.press("ArrowRight");
    await expect
      .poll(async () => Number(await marker.getAttribute("data-time")))
      .toBeCloseTo(before + 0.01, 5);
    await saved(page);
    await expect
      .poll(async () => {
        const { markers = [], duration } = (await body("rhythm")) as unknown as {
          markers?: { label: string; time: number; frame?: number }[];
          duration?: number;
        };
        return { labels: markers.map((m) => [m.label, m.frame]), duration };
      })
      .toEqual({ labels: [["sinus", undefined]], duration: 10 });
    await expectNoViolations(page);
  });

  await test.step("after a reload the marks are back; one is removed with Delete", async () => {
    await openSeries(page);
    await expect(canvas(page)).toHaveAttribute("data-marks", "3");
    const [x, y] = await clientPoint(page, PEAK, 1);
    await page.mouse.click(x, y);
    await expect(page.locator('[data-guide="signal-mark-item"][data-selected]')).toHaveAttribute(
      "data-task",
      "peaks",
    );
    await page.keyboard.press("Delete");
    await expect(canvas(page)).toHaveAttribute("data-marks", "2");
    await saved(page);
    const { events = [] } = await body("peaks");
    expect(events).toHaveLength(1);
    await expectNoViolations(page);
  });

  expect(await leaks(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("the export holds the record under its names and the marks in the task tables", async ({
  page,
}, testInfo) => {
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
  const tasks: Locator = page.locator('[data-guide="export-task"]');
  for (const name of ["Waves", "Peaks"]) {
    await tasks.getByText(name, { exact: true }).click();
    await expect(tasks.getByRole("checkbox", { name, exact: true })).toBeChecked();
  }
  await page.locator('[data-guide="export-card"]').getByLabel("Title").fill("ECG");
  await page.locator('[data-guide="export-licence"]').getByRole("textbox").fill("CC BY 4.0");
  await stateDataChecked(page);
  await page.getByRole("button", { name: /^Export 1 patient, .* and 2 annotations$/ }).click();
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
  const path = testInfo.outputPath("signals.zip");
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  const script =
    "import csv, io, json, sys, zipfile\n" +
    "z = zipfile.ZipFile(sys.argv[1])\n" +
    "print(json.dumps({'record': {n.rsplit('/', 1)[1]: z.read(n).hex() for n in z.namelist()\n" +
    "    if n.startswith('data/') and n.rsplit('/', 1)[1].startswith('record.')},\n" +
    "  'tables': {n: list(csv.DictReader(io.StringIO(z.read(n).decode())))\n" +
    "    for n in z.namelist() if n.startswith('tables/tasks/') and n.endswith('.csv')}}))\n";
  const { record, tables } = JSON.parse(
    execFileSync("python3", ["-c", script, path], { encoding: "utf8", maxBuffer: 1 << 26 }),
  ) as { record: Record<string, string>; tables: Record<string, Record<string, string>[]> };
  expect(Object.keys(record).sort()).toEqual(["record.dat", "record.hea"]);
  expect(Buffer.from(record["record.dat"] ?? "", "hex").equals(Buffer.from(RECORD.data))).toBe(
    true,
  );
  expect(Buffer.from(record["record.hea"] ?? "", "hex").toString()).toMatch(/^record 2 360 3600\n/);
  const [waves] = tables["tables/tasks/waves.csv"] ?? [];
  expect(waves?.["intervals.count"]).toBe("1");
  expect(JSON.parse(waves?.intervals ?? "[]")).toMatchObject([
    { label: "qrs", name: "QRS complex" },
  ]);
  const [peaks] = tables["tables/tasks/peaks.csv"] ?? [];
  expect(peaks?.["events.count"]).toBe("1");
  expect(JSON.parse(peaks?.events ?? "[]")).toMatchObject([{ label: "r", name: "R peak" }]);
});
