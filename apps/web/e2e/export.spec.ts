/**
 * Export from the web app (spec §14), with the hosting server's export worker the suite
 * runs (`ygg-export-worker bundled`, playwright.config.ts):
 *
 * - an admin registers the bundled worker after reading what it means, chooses 2 of 4 patients,
 *   one task and one label, submitted only, reads the disclosure and starts the export; the page
 *   is closed and the admin signs out; the export becomes ready; the archive, fetched signed out
 *   through the copied link (the link page, then its part link), holds exactly the chosen
 *   originals and annotations and the dataset card; no Blob, File or object URL held plaintext
 *   while the export was created;
 * - the project's audit view lists `export.operator-visible` for the bundled worker's exports;
 *   an institution-run worker, registered from its descriptor file and public keys, shows the
 *   other wording and its export has no such event;
 * - a protected link: Replace link with a code; the link page asks
 *   for it, refuses a wrong one and downloads with the right one; the curl command shown (the
 *   code in `X-Ygg-Link-Code`) downloads the same archive, and curl without it is refused;
 * - Revoke: the link page then says the link was revoked and the parts are gone from storage
 *   (listed under `exports/{project}/{export}/` only: the bucket is shared); an expired export
 *   (its expiry moved into the past in the database) says it expired;
 * - an internal release: its link sends to sign-in and back, serves a member (Download, and curl
 *   with the command shown), and refuses its files without a session and to somebody else;
 * - the readers' process log, off by default, ticked: part 1 holds `annotation_log.jsonl` with the
 *   events of the exported patient and of none (another patient's left out), and its schema;
 * - an annotator and a viewer see no Export entry, the Export page is not found for them, and
 *   their API calls are refused.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { expectNoViolations } from "./axe.ts";
import { apiEnv, WEB_URL } from "./env.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  accountMenu,
  chooseExportSelection,
  enterEmailCode,
  holdDeviceKey,
  signInWithOtp,
  stateDataChecked,
  uniqueEmail,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { instrumentPlaintext, leaks } from "./viewer.ts";

const root = new URL("../../..", import.meta.url).pathname;
const SHIPPED_DESCRIPTOR = `${root}sdk/python-processor/src/yggdrasil_processor/export/export-worker.json`;
const BOX = "ygg.geometry.box@1";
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
      id: "lesion",
      name: "Lesion",
      type: BOX,
      level: "series",
      modality: "ct",
      config: {
        labels: [
          { id: "tumour", name: "Tumour", color: "#E5484D" },
          { id: "edema", name: "Edema", color: "#30A46C" },
        ],
      },
    },
    {
      id: "grade",
      name: "Grade",
      type: SINGLE,
      level: "series",
      modality: "ct",
      config: {
        options: [
          { id: "low", name: "Low" },
          { id: "high", name: "High" },
        ],
      },
    },
  ],
});

/** Runs one SQL statement on the E2E database, as the operator (or a test hook) could. */
function operatorSql(statement: string, params: readonly string[]): void {
  const script =
    "import json, sys, psycopg\n" +
    "with psycopg.connect(sys.argv[1]) as db:\n" +
    "    db.execute(sys.argv[2], json.loads(sys.argv[3]))\n";
  execFileSync(
    "uv",
    [
      "run",
      "python",
      "-c",
      script,
      apiEnv.YGG_DATABASE_URL ?? "",
      statement,
      JSON.stringify(params),
    ],
    { cwd: root, stdio: ["ignore", "ignore", "inherit"] },
  );
}

/** The object keys under one export's prefix of the shared bucket (never the whole bucket). */
function storedParts(projectId: string, exportId: string): string[] {
  const script =
    "import asyncio, json, sys\n" +
    "from ygg_api.settings import get_settings\n" +
    "from ygg_api.storage import Storage\n" +
    "storage = Storage.from_settings(get_settings())\n" +
    "print(json.dumps(asyncio.run(storage.list_keys(sys.argv[1]))))\n";
  const out = execFileSync(
    "uv",
    ["run", "python", "-c", script, `exports/${projectId}/${exportId}/`],
    { cwd: root, env: { ...process.env, ...apiEnv }, encoding: "utf8" },
  );
  return JSON.parse(out.trim().split("\n").at(-1) ?? "[]") as string[];
}

/**
 * A zip's entry names with each entry's bytes as hex SHA-256, its manifest, its card (Markdown
 * and JSON) and its CSV tables' rows.
 */
function readZip(path: string): {
  names: string[];
  sha256: Record<string, string>;
  manifest: { files: { path: string }[] } & Record<string, unknown>;
  card: string;
  cardJson: {
    annotationProtocol: {
      tasks: { task: string; annotations: number; labels: { id: string }[] }[];
    };
    excluded: { tasks: string[]; labels: { task: string; labels: string[] }[]; statuses: string[] };
  };
  tables: Record<string, Record<string, string>[]>;
} {
  const script =
    "import csv, hashlib, io, json, sys, zipfile\n" +
    "z = zipfile.ZipFile(sys.argv[1])\n" +
    "assert z.testzip() is None\n" +
    "names = z.namelist()\n" +
    "tables = {n: list(csv.DictReader(io.StringIO(z.read(n).decode())))\n" +
    "  for n in names if n.startswith('tables/') and n.endswith('.csv')}\n" +
    "print(json.dumps({'names': names,\n" +
    "  'sha256': {n: hashlib.sha256(z.read(n)).hexdigest() for n in names},\n" +
    "  'manifest': json.loads(z.read('manifest.json')),\n" +
    "  'card': z.read('dataset-card.md').decode(),\n" +
    "  'cardJson': json.loads(z.read('dataset-card.json')),\n" +
    "  'tables': tables}))\n";
  return JSON.parse(execFileSync("python3", ["-c", script, path], { encoding: "utf8" }));
}

function yggProcessor(args: string[]): string {
  const run = spawnSync("uv", ["run", "ygg-processor", ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (run.status !== 0) throw new Error(`ygg-processor ${args[0]} failed:\n${run.stderr}`);
  return run.stdout.trim();
}

function sha256(bytes: Uint8Array): string {
  return execFileSync("sha256sum", { input: bytes, encoding: "utf8" }).split(" ")[0] ?? "";
}

async function signIn(browser: Browser, account: Account, instrument = false): Promise<Page> {
  const context = await browser.newContext();
  if (instrument) await context.addInitScript(instrumentPlaintext);
  const page = await context.newPage();
  await signInWithOtp(page, account.email);
  await unlockWithDeviceKey(page, account.device);
  return page;
}

async function openExportPage(page: Page, project: FreshProject): Promise<void> {
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-releases"]').click();
  await expect(page.locator('[data-guide="export-page"]')).toBeVisible();
}

async function waitForStatus(project: FreshProject, exportId: string, status: string) {
  await expect
    .poll(
      async () => {
        const row = ok(
          await project.admin.session.api.GET("/v1/projects/{project_id}/exports/{export_id}", {
            params: { path: { project_id: project.id, export_id: exportId }, query: { limit: 1 } },
          }),
          "reading the export",
        );
        return row.status;
      },
      { timeout: 120_000, intervals: [500, 1000, 2000] },
    )
    .toBe(status);
}

async function newestExport(project: FreshProject): Promise<string> {
  const page = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/exports", {
      params: { path: { project_id: project.id } },
    }),
    "listing exports",
  );
  const id = page.items[0]?.id;
  if (!id) throw new Error("no export");
  return id;
}

/** Opens the New release form's folded "Format and delivery" group, unless it is open. */
async function openOptions(page: Page): Promise<void> {
  const options = page.locator('[data-guide="export-options"]');
  if ((await options.getAttribute("open")) === null) await options.locator("summary").click();
}

/** Ticks or unticks a React Aria checkbox: its label takes the click for the hidden input. */
async function toggle(scope: Locator, name: string, checked: boolean): Promise<void> {
  await scope.getByText(name, { exact: true }).click();
  await expect(scope.getByRole("checkbox", { name, exact: true })).toBeChecked({ checked });
}

async function choosePatients(page: Page, pseudonyms: readonly string[]): Promise<void> {
  // A new release starts on "Everything": the patient tree is under "A selection".
  const scope = page.locator('[data-guide="export-scope"]').getByRole("button");
  if (!((await scope.textContent()) ?? "").includes("A selection")) {
    await chooseExportSelection(page);
  }
  await page.getByRole("button", { name: "Clear the choice" }).click();
  for (const pseudonym of pseudonyms) {
    await page
      .locator('[data-guide="export-tree-patient"]')
      .filter({ hasText: pseudonym })
      .getByText(pseudonym)
      .click();
  }
}

/** Opens the Copy link dialog of `exportId` and returns the link it shows. */
async function copyLink(page: Page, exportId: string, { internal = false } = {}): Promise<string> {
  const row = page.locator(`[data-guide="export-row"][data-export="${exportId}"]`);
  await expect(row).toHaveAttribute("data-status", "ready", { timeout: 30_000 });
  await row.locator('[data-guide="export-copy-link"]').click();
  // In the dialog: the New export panel shows the link of an export started here too.
  const dialog = page.getByRole("dialog");
  const field = dialog.locator('[data-guide="export-link-value"] input');
  await expect(field).toHaveValue(/\/x\/ygx_[A-Za-z0-9_-]{43}$/);
  const link = await field.inputValue();
  const command = dialog.locator('[data-guide="export-link-curl"] input');
  if (internal) {
    await expect(dialog).toContainText("Only members of this project can open it.");
    await expect(dialog).not.toContainText("Anyone with the link");
    await expect(command).toHaveCount(0);
  } else {
    await expect(command).toHaveValue(`curl -L -C - -o export.zip '${link}'`);
  }
  await page.locator('[data-guide="export-link-close"]').click();
  return link;
}

test("export: a server-encrypted project releases without a word of export workers", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const { project, sites } = await FreshProject.createActive("export-open", MANIFEST, ["Modena"], {
    open: true,
  });
  const site = sites.get("Modena") ?? "";
  const { series } = await project.createSeries(site, "OPN-001", "ct", "ygg.volume@1");
  await project.uploadAsset(series, new TextEncoder().encode("original of OPN-001"));

  const page = await signIn(browser, project.admin);
  await openExportPage(page, project);
  // The installation's exporter sets itself up: the form is there with nothing pressed.
  await expect(page.locator('[data-guide="export-options"]')).toBeVisible({ timeout: 60_000 });
  await openOptions(page);
  await expect(page.locator('[data-guide="export-formats"]')).toBeVisible();
  await expect(page.locator('[data-guide="export-workers"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="export-worker-select"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="export-page"]')).not.toContainText(/worker/i);

  await chooseExportSelection(page);
  await expect(page.locator('[data-guide="export-tree-patient"]')).toHaveCount(1, {
    timeout: 30_000,
  });
  await choosePatients(page, ["OPN-001"]);
  await stateDataChecked(page);
  await page.locator('[data-guide="export-confirm"]').click();
  await expect(page.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });
  await waitForStatus(project, await newestExport(project), "ready");
  await expect(page.locator('[data-guide="export-page"]')).not.toContainText(/worker/i);
  await expect(page.locator('[data-guide="export-operator-visible"]')).toHaveCount(0);
});

test("export: choose, disclose, start, download signed out, revoke and expire", async ({
  browser,
}, testInfo) => {
  test.setTimeout(420_000);
  const { project, sites } = await FreshProject.createActive("export", MANIFEST, ["Modena"]);
  const site = sites.get("Modena") ?? "";

  // Four patients, each with a CT series of one original; on each series a tumour box and an
  // edema box (submitted) and a second tumour box left a draft.
  const originals = new Map<string, { patient: string; asset: string; bytes: Uint8Array }>();
  const expected = new Set<string>();
  for (const n of [1, 2, 3, 4]) {
    const pseudonym = `EXP-00${n}`;
    const { patient, series } = await project.createSeries(site, pseudonym, "ct", "ygg.volume@1");
    const bytes = new TextEncoder().encode(`original of ${pseudonym} ${"x".repeat(100 * n)}`);
    const asset = await project.uploadAsset(series, bytes);
    originals.set(pseudonym, { patient, asset, bytes });
    const target = { kind: "series" as const, id: series };
    const tumour = await project.annotate("lesion@1", BOX, target, { body: { label: "tumour" } });
    await project.annotate("lesion@1", BOX, target, { body: { label: "edema" } });
    const draft = { body: { label: "tumour" } };
    await project.annotate("lesion@1", BOX, target, draft, [], project.admin, "draft");
    // A classification of another task, which the export leaves out.
    await project.annotate("grade@1", SINGLE, target, { body: { choice: "high" } });
    if (n <= 2) expected.add(tumour);
  }

  const page = await signIn(browser, project.admin, true);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await test.step("register the hosting server's worker after its disclosure", async () => {
    await openExportPage(page, project);
    await expect(page.locator('[data-guide="export-workers-empty"]')).toBeVisible();
    await page.locator('[data-guide="export-register-bundled-open"]').click();
    const dialog = page.locator('[data-guide="export-register-bundled"]');
    await expect(dialog.locator('[data-guide="export-bundled-disclosure"]')).toContainText(
      "who can see exported data while packaging",
    );
    await expect(dialog.locator('[data-guide="export-register-record"]')).toContainText(
      "Descriptor SHA-256",
    );
    await dialog.locator('[data-guide="export-register-submit"]').click();
    await expect(dialog.getByRole("status")).toContainText("Registered.");
    await dialog.locator('[data-guide="export-register-done"]').click();
    await expect(page.locator('[data-guide="export-worker-deployment"]')).toHaveText(
      "This server's worker",
    );
  });

  await test.step("choose 2 of 4 patients, one task and label, submitted only", async () => {
    await chooseExportSelection(page);
    await expect(page.locator('[data-guide="export-tree-patient"]')).toHaveCount(4, {
      timeout: 30_000,
    });
    await choosePatients(page, ["EXP-001", "EXP-002"]);
    await toggle(page.locator('[data-guide="export-task"]'), "Lesion", true);
    await toggle(page.locator('[data-guide="export-task-labels"]'), "Edema", false);
    await page.locator('[data-guide="export-submitted-only"]').click();
    await expect(page.locator('[data-guide="export-counts"]')).toHaveText(
      "2 patients · 2 studies · 2 series · 2 images · 2 annotations",
    );
    await page.locator('[data-guide="export-card"]').getByLabel("Title").fill("Tumour boxes");
    await page.locator('[data-guide="export-licence"]').getByRole("textbox").fill("CC BY 4.0");
    // The form with content, in both themes (the a11y sweep sees the page without a worker).
    await expectNoViolations(page);
  });

  await test.step("the disclosure, then Confirm naming the counts", async () => {
    await expect(page.locator('[data-guide="export-disclosure-decrypts"]')).toHaveText(
      "The server's worker decrypts it: the operator can see the data while packaging.",
    );
    await expect(page.locator('[data-guide="export-disclosure-stored"]')).toContainText(
      "Unencrypted on this server until",
    );
    await expect(page.locator('[data-guide="export-disclosure-stored"]')).toContainText(
      "link holders and the operator can read it.",
    );
    // Not without the statement that the data was checked.
    await expect(page.locator('[data-guide="export-confirm"]')).toBeDisabled();
    await stateDataChecked(page);
    await page
      .getByRole("button", {
        name: "Export 2 patients, 2 studies, 2 series, 2 images and 2 annotations",
      })
      .click();
    await expect(page.locator('[data-guide="export-started"]')).toContainText(
      "Runs on the server; you can close this page.",
      { timeout: 60_000 },
    );
    expect(await leaks(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
  const first = await newestExport(project);

  // The admin signs out and closes the page; the export goes on.
  await accountMenu(page, project.admin.email, "Sign out");
  await page.context().close();
  await waitForStatus(project, first, "ready");

  const admin = await signIn(browser, project.admin);
  await openExportPage(admin, project);
  await expect(
    admin
      .locator(`[data-guide="export-row"][data-export="${first}"]`)
      .locator('[data-guide="export-checked"]'),
  ).toContainText(/^Checked by /);
  const link = await copyLink(admin, first);
  const token = link.split("/x/")[1] ?? "";

  const anyone = await (await browser.newContext()).newPage();
  await test.step("signed out, the link page shows the part, its SHA-256 and curl", async () => {
    await anyone.goto(link.replace(/^https?:\/\/[^/]+/, WEB_URL));
    await expect(anyone).toHaveURL(new RegExp(`/download#${token}$`));
    await expect(anyone.locator('[data-guide="download-summary"]')).toContainText("in 1 part");
    await expect(anyone.locator('[data-guide="download-part"]')).toHaveCount(1);
    await expect(anyone.locator('[data-guide="download-part-link"]')).toHaveAttribute(
      "href",
      `/x/${token}/1`,
    );
    await expect(anyone.locator('[data-guide="export-link-curl"] input')).toHaveValue(
      `curl -L -C - -o export.zip '${WEB_URL}/x/${token}'`,
    );
    await expectNoViolations(anyone);
  });

  await test.step("the archive holds exactly the choice and the dataset card", async () => {
    const response = await fetch(`${WEB_URL}/x/${token}/1`, { redirect: "follow" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    const zip = new Uint8Array(await response.arrayBuffer());
    // The checksum sits under "Verify the file": in the text, folded.
    const shown = (await anyone.locator('[data-guide="download-part"]').textContent()) ?? "";
    expect(shown).toContain(sha256(zip));
    const path = testInfo.outputPath("export.zip");
    writeFileSync(path, zip);
    const archive = readZip(path);
    const chosen = ["EXP-001", "EXP-002"].map((p) => originals.get(p));
    const patients = new Set(chosen.map((o) => o?.patient));
    for (const name of archive.names.filter((n) => n.startsWith("data/"))) {
      expect(patients.has(name.split("/")[1])).toBe(true);
    }
    for (const original of chosen) {
      const file = archive.names.find(
        (n) => n.includes(`/${original?.asset}`) && !n.endsWith(".json"),
      );
      expect(file).toBeDefined();
      expect(archive.sha256[file ?? ""]).toBe(sha256(original?.bytes ?? new Uint8Array()));
    }
    const annotations = archive.names.filter((n) => n.startsWith("annotations/"));
    expect(new Set(annotations)).toEqual(
      new Set([...expected].map((id) => `annotations/lesion/${id}.json`)),
    );
    expect(archive.names).toContain("dataset-card.md");
    expect(archive.card).toContain("Tumour boxes");
    expect(archive.card).toContain("Yggdrasil by AImageLab");
    expect(archive.manifest.files.map((f) => f.path)).toEqual(
      expect.arrayContaining([...annotations, "dataset-card.md", "tables/tasks/lesion.csv"]),
    );
    // The table and the card hold the selected task only.
    expect(Object.keys(archive.tables)).toEqual(["tables/tasks/lesion.csv"]);
    const rows = archive.tables["tables/tasks/lesion.csv"] ?? [];
    expect(new Set(rows.map((row) => row.annotation))).toEqual(expected);
    for (const row of rows) {
      expect(row).toMatchObject({ task: "lesion", status: "submitted", label: "tumour" });
      expect(row["label.name"]).toBe("Tumour");
    }
    const protocol = archive.cardJson.annotationProtocol;
    expect(protocol.tasks.map((t) => [t.task, t.annotations])).toEqual([["lesion", 2]]);
    expect(protocol.tasks[0]?.labels.map((l) => l.id)).toEqual(["tumour"]);
    expect(archive.cardJson.excluded.tasks).toEqual(["grade"]);
    expect(archive.cardJson.excluded.labels).toEqual([{ task: "lesion", labels: ["edema"] }]);
    expect(archive.card).toContain("Tasks not exported: `grade`");
  });

  await test.step("an institution-run worker: the other wording, no operator event", async () => {
    const keysFile = testInfo.outputPath("export-worker-keys.json");
    yggProcessor(["keygen", "--keys", keysFile]);
    const publicKeys = yggProcessor(["public-keys", "--keys", keysFile]);
    await admin.locator('[data-guide="export-register-external-open"]').click();
    const dialog = admin.locator('[data-guide="export-register-external"]');
    await dialog.locator('[data-guide="pairing-mode"]').click();
    const chooser = admin.waitForEvent("filechooser");
    await dialog.locator('[data-guide="export-register-file"]').click();
    await (await chooser).setFiles(SHIPPED_DESCRIPTOR);
    await expect(dialog.getByRole("textbox", { name: "Descriptor (JSON)" })).toHaveValue(
      readFileSync(SHIPPED_DESCRIPTOR, "utf8"),
    );
    await dialog.getByRole("textbox", { name: "Public keys" }).fill(publicKeys);
    await dialog.locator('[data-guide="export-register-submit"]').click();
    await expect(dialog.locator('[data-guide="export-worker-settings"] textarea')).toHaveValue(
      /YGG_EXPORT_WORKER_ID=.*\nYGG_EXPORT_WORKER_TOKEN=yggp_.*\nYGG_EXPORT_WORKER_ROOT=[0-9a-f]{64}/,
    );
    await dialog.locator('[data-guide="export-register-done"]').click();

    await openOptions(admin);
    await admin.locator('[data-guide="export-worker-select"]').click();
    await admin
      .getByRole("option", { name: /^Yggdrasil/ })
      .last()
      .click();
    await choosePatients(admin, ["EXP-003"]);
    await admin
      .locator('[data-guide="export-destination"]')
      .getByText("Worker storage", { exact: true })
      .click();
    await expect(admin.locator('[data-guide="export-disclosure-decrypts"]')).toHaveText(
      /^Decrypted by .+, run by your institution\.$/,
    );
    await expect(admin.locator('[data-guide="export-disclosure-stored"]')).toHaveText(
      "Stored by the worker. No copy on this server.",
    );
    await stateDataChecked(admin);
    await admin.locator('[data-guide="export-confirm"]').click();
    await expect(admin.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });
    const second = await newestExport(project);
    const row = admin.locator(`[data-guide="export-row"][data-export="${second}"]`);
    await expect(row.locator('[data-guide="export-operator-visible"]')).toHaveCount(0);
    await row.locator('[data-guide="export-cancel"]').click();
    await admin.locator('[data-guide="export-cancel-confirm"]').click();
    // A cancelled release leaves the list (the API keeps it).
    await expect(row).toHaveCount(0);

    const audit = ok(
      await project.admin.session.api.GET("/v1/projects/{project_id}/audit", {
        params: { path: { project_id: project.id }, query: { limit: 1000 } },
      }),
      "reading the audit chain",
    );
    const visible = audit
      .filter((event) => event.action === "export.operator-visible")
      .map((event) => event.objectId);
    expect(visible).toEqual([first]);
    expect(audit.some((e) => e.action === "export.create" && e.objectId === second)).toBe(true);
  });

  await test.step("no audit view for the admin: the disclosure stays in the API", async () => {
    await admin.locator('[data-guide="export-page"]').waitFor();
    await admin.locator('[data-guide="nav-overview"]').click();
    await expect(admin.locator('[data-guide="project-figures"]')).toBeVisible();
    await expect(admin.locator('[data-guide="project-key-changes"]')).toHaveCount(0);
    await expect(admin.locator('[data-guide="audit-log"]')).toHaveCount(0);
    await admin.locator('[data-guide="project-releases"]').click();
  });

  let protectedToken = "";
  let protectedCode = "";
  await test.step("a protected link: the code is asked for, checked and sent", async () => {
    const zip = new Uint8Array(await (await fetch(`${WEB_URL}/x/${token}/1`)).arrayBuffer());
    const row = admin.locator(`[data-guide="export-row"][data-export="${first}"]`);
    await row.locator('[data-guide="export-more"]').click();
    await admin.locator('[data-guide="export-replace-link"]').click();
    const replace = admin.locator('[data-guide="export-replace-dialog"]');
    await replace.getByText("Require a code", { exact: true }).click();
    await admin.locator('[data-guide="export-replace-confirm"]').click();
    const field = admin.locator('[data-guide="export-link-value"] input');
    await expect(field).toHaveValue(/\/x\/ygx_[A-Za-z0-9_-]{43}$/);
    const replaced = await field.inputValue();
    protectedToken = replaced.split("/x/")[1] ?? "";
    expect(protectedToken).not.toBe(token);
    const codeField = admin.locator('[data-guide="export-link-code"] input');
    await expect(codeField).toHaveValue(/^([0-9A-HJKMNP-TV-Z]{5}-){3}[0-9A-HJKMNP-TV-Z]{5}$/);
    protectedCode = await codeField.inputValue();
    const command = await admin.locator('[data-guide="export-link-curl"] input').inputValue();
    expect(command).toBe(
      `curl -H 'X-Ygg-Link-Code: ${protectedCode}' -L -C - -o export.zip '${replaced}'`,
    );
    await expect(admin.locator('[data-guide="export-link-copy-both"]')).toBeVisible();
    await expectNoViolations(admin);
    await admin.locator('[data-guide="export-link-close"]').click();
    await expect(row.locator('[data-guide="export-link-protected"]')).toBeVisible();
    // The sealed copy holds the code: Copy link shows it again.
    await row.locator('[data-guide="export-copy-link"]').click();
    await expect(admin.locator('[data-guide="export-link-code"] input')).toHaveValue(protectedCode);
    await admin.locator('[data-guide="export-link-close"]').click();

    // The old link stops; the new one asks for its code.
    await anyone.goto(`${WEB_URL}/x/${token}`);
    await expect(anyone.locator('[data-guide="download-state"]')).toHaveAttribute(
      "data-state",
      "unknown",
    );
    await anyone.goto(`${WEB_URL}/x/${protectedToken}`);
    await expect(anyone).toHaveURL(new RegExp(`/download#${protectedToken}$`));
    const state = anyone.locator('[data-guide="download-state"]');
    await expect(state).toHaveAttribute("data-state", "code");
    await expectNoViolations(anyone);
    const code = anyone.getByRole("textbox", { name: "Code" });
    await code.fill("ABCDE-FGHJK-MNPQR-STVWX");
    await anyone.getByRole("button", { name: "Open" }).click();
    await expect(state).toHaveAttribute("data-state", "codeWrong");
    await expect(state).toHaveText("Wrong code.");
    await expect(anyone.locator('[data-guide="download-summary"]')).toHaveCount(0);
    // The right code, typed in lower case: the parts, the SHA-256 and a working download.
    await code.fill(protectedCode.toLowerCase());
    await anyone.getByRole("button", { name: "Open" }).click();
    await expect(anyone.locator('[data-guide="download-summary"]')).toContainText("in 1 part");
    await expect(anyone.locator('[data-guide="download-part"]')).toContainText(sha256(zip));
    const download = anyone.waitForEvent("download");
    await anyone.locator('[data-guide="download-part-link"]').click();
    const saved = await (await download).path();
    expect(sha256(new Uint8Array(readFileSync(saved)))).toBe(sha256(zip));
    await expectNoViolations(anyone);

    // curl: refused without the code, the shown command downloads the archive.
    const dir = testInfo.outputPath("curl");
    mkdirSync(dir, { recursive: true });
    const refused = spawnSync("curl", ["-fsS", "-L", "-o", "refused.zip", replaced], { cwd: dir });
    expect(refused.status).not.toBe(0);
    const fetched = spawnSync("sh", ["-c", command], { cwd: dir, encoding: "utf8" });
    expect(fetched.status, fetched.stderr).toBe(0);
    expect(sha256(new Uint8Array(readFileSync(`${dir}/export.zip`)))).toBe(sha256(zip));
  });

  await test.step("revoke: the link page says so and the parts are gone", async () => {
    expect(storedParts(project.id, first).length).toBe(1);
    const row = admin.locator(`[data-guide="export-row"][data-export="${first}"]`);
    await row.locator('[data-guide="export-more"]').click();
    await admin.locator('[data-guide="export-revoke"]').click();
    await expect(admin.locator('[data-guide="export-revoke-dialog"]')).toContainText(
      "files are deleted",
    );
    await admin.locator('[data-guide="export-revoke-confirm"]').click();
    // A revoked release leaves the list (the API keeps it).
    await expect(row).toHaveCount(0);
    // A protected link says nothing without its code, then that it was revoked.
    await anyone.goto(`${WEB_URL}/x/${protectedToken}`);
    await anyone.getByRole("textbox", { name: "Code" }).fill(protectedCode);
    await anyone.getByRole("button", { name: "Open" }).click();
    await expect(anyone.locator('[data-guide="download-state"]')).toHaveText(
      "Link revoked; files deleted.",
    );
    await expect.poll(() => storedParts(project.id, first), { timeout: 60_000 }).toEqual([]);
  });

  await test.step("an internal release: members only; an expired export says so", async () => {
    await openOptions(admin);
    await admin.locator('[data-guide="export-worker-select"]').click();
    await admin
      .getByRole("option", { name: /^Yggdrasil/ })
      .first()
      .click();
    await choosePatients(admin, ["EXP-004"]);
    // This browser's form draft (the first export's was another browser's) takes no task.
    await expect(
      admin.locator('[data-guide="export-task"]').getByRole("checkbox", { name: "Lesion" }),
    ).not.toBeChecked();
    // For the project's own work: nothing to state, once that is chosen.
    const confirm = admin.locator('[data-guide="export-confirm"]');
    await expect(admin.getByRole("radio", { name: "For our own work" })).not.toBeChecked();
    await expect(admin.getByRole("radio", { name: "To share with others" })).not.toBeChecked();
    await expect(confirm).toBeDisabled();
    await admin.getByText("For our own work", { exact: true }).click();
    await expect(admin.locator('[data-guide="data-check"]')).toHaveCount(0);
    await expect(admin.locator('[data-guide="export-internal-text"]')).toHaveText(
      "It may contain personal data. Keep it inside the project's team.",
    );
    await expect(admin.locator('[data-guide="export-disclosure-stored"]')).toContainText(
      "members of this project and the operator can read it.",
    );
    await expectNoViolations(admin);
    await confirm.click();
    await expect(admin.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });
    const third = await newestExport(project);
    await waitForStatus(project, third, "ready");
    const expiring = (await copyLink(admin, third, { internal: true })).replace(
      /^https?:\/\/[^/]+/,
      WEB_URL,
    );
    const thirdToken = expiring.split("/x/")[1] ?? "";
    // It is marked in the list, on its download page and in the archive.
    const mark = "Internal, not checked: may contain personal data";
    const internal = admin.locator(`[data-guide="export-row"][data-export="${third}"]`);
    await expect(internal.locator('[data-guide="export-internal"]')).toHaveText(mark);
    await expect(internal.locator('[data-guide="export-checked"]')).toHaveCount(0);

    // Signed out: its files are refused, and its page sends to sign-in, then comes back.
    expect((await fetch(`${WEB_URL}/x/${thirdToken}/1`)).status).toBe(401);
    const viewer = await Account.create(uniqueEmail("export-internal-viewer"));
    await project.admit(viewer, "viewer");
    const member = await (await browser.newContext()).newPage();
    await member.goto(expiring);
    await expect(member).toHaveURL(/\/sign-in\?/);
    await holdDeviceKey(member, viewer.device);
    await enterEmailCode(member, viewer.email);
    await expect(member).toHaveURL(new RegExp(`/download#${thirdToken}$`));
    await expect(member.locator('[data-guide="export-internal"]')).toHaveText(mark);
    const download = member.waitForEvent("download");
    await member.locator('[data-guide="download-part-link"]').click();
    const saved = await (await download).path();
    expect(readZip(saved).manifest).toMatchObject({ internal: mark });
    // The member's command for curl, which has no session: a part's short-lived address.
    await member.locator('[data-guide="download-curl"] summary').click();
    await member.locator('[data-guide="download-part-command"]').click();
    const shown = member.locator('[data-guide="export-link-curl"] input');
    await expect(shown).toHaveValue(/^curl -f -C - -o export-[0-9a-f-]+-part-0001\.zip 'http/);
    await expectNoViolations(member);
    const dir = testInfo.outputPath("curl-internal");
    mkdirSync(dir, { recursive: true });
    const command = await shown.inputValue();
    const fetched = spawnSync("sh", ["-c", command], { cwd: dir, encoding: "utf8" });
    expect(fetched.status, fetched.stderr).toBe(0);
    expect(readFileSync(`${dir}/export-${third}-part-0001.zip`).equals(readFileSync(saved))).toBe(
      true,
    );
    // Somebody else's account: told nothing of the project.
    const outsider = await (await browser.newContext()).newPage();
    await signInWithOtp(outsider, (await Account.create(uniqueEmail("export-outsider"))).email);
    await outsider.goto(expiring);
    await expect(outsider.locator('[data-guide="download-state"]')).toHaveText(
      "Only members of its project can open this release.",
    );
    await expect(outsider.locator('[data-guide="download-page"]')).not.toContainText(project.title);
    await outsider.context().close();

    operatorSql("UPDATE exports SET expires_at = now() - interval '1 minute' WHERE id = %s", [
      third,
    ]);
    await member.reload();
    await expect(member.locator('[data-guide="download-state"]')).toHaveText(
      "Link expired; files deleted.",
    );
    await member.context().close();
    await anyone.goto(`${WEB_URL}/x/ygx_${"A".repeat(43)}`);
    await expect(anyone.locator('[data-guide="download-state"]')).toHaveText(
      "Unknown link. Check it was copied whole.",
    );
  });
});

test("export: annotators and viewers see nothing of it", async ({ browser }) => {
  test.setTimeout(180_000);
  const { project } = await FreshProject.createActive("export-roles", MANIFEST, ["Modena"]);
  for (const role of ["annotator", "viewer"]) {
    const member = await Account.create(uniqueEmail(`export-${role}`));
    await project.admit(member, role);
    for (const path of [
      "/v1/projects/{project_id}/exports",
      "/v1/projects/{project_id}/export-workers",
    ] as const) {
      const refused = await member.session.api.GET(path, {
        params: { path: { project_id: project.id } },
      });
      expect(refused.response.status).toBe(403);
    }
    const page = await signIn(browser, member);
    await page.getByRole("link", { name: project.title }).click();
    await expect(page.getByRole("heading", { name: project.title })).toBeVisible();
    await expect(page.locator('[data-guide="project-releases"]')).toHaveCount(0);
    await page.goto(`/projects/${project.id}/export`);
    await unlockHere(page);
    // With data, the page says who makes releases; without, there is nothing to release.
    await expect(
      page
        .locator('[data-guide="releases-restricted"]')
        .or(page.getByRole("heading", { name: "Page not found" })),
    ).toBeVisible();
    await expect(page.locator('[data-guide="export-page"]')).toHaveCount(0);
    await page.context().close();
  }
});

test("export: the readers' process log, when the admin asks for it", async ({
  browser,
}, testInfo) => {
  test.setTimeout(300_000);
  const { project, sites } = await FreshProject.createActive("export-log", MANIFEST, ["Modena"]);
  const site = sites.get("Modena") ?? "";
  const patients: string[] = [];
  for (const pseudonym of ["LOG-001", "LOG-002"]) {
    const { patient, series } = await project.createSeries(site, pseudonym, "ct", "ygg.volume@1");
    await project.uploadAsset(series, new TextEncoder().encode(`original of ${pseudonym}`));
    await project.annotate(
      "lesion@1",
      BOX,
      { kind: "series", id: series },
      {
        body: { label: "tumour" },
      },
    );
    patients.push(patient);
  }
  // An annotator's session: the device, a visit to each patient, an undo on none.
  const reader = await Account.create(uniqueEmail("export-log-reader"));
  await project.admit(reader, "annotator");
  const at = "2026-10-25T09:00:00.000Z";
  const session = await project.logSession(reader, [
    { at, type: "device", input: "fine", hover: true },
    { at, type: "item-open", item: { patient: patients[0] } },
    { at, type: "item-open", item: { patient: patients[1] } },
    { at, type: "undo" },
  ]);

  const page = await signIn(browser, project.admin);
  await openExportPage(page, project);
  await page.locator('[data-guide="export-register-bundled-open"]').click();
  const register = page.locator('[data-guide="export-register-bundled"]');
  await register.locator('[data-guide="export-register-submit"]').click();
  await expect(register.getByRole("status")).toContainText("Registered.");
  await register.locator('[data-guide="export-register-done"]').click();

  await chooseExportSelection(page);
  await expect(page.locator('[data-guide="export-tree-patient"]')).toHaveCount(2, {
    timeout: 30_000,
  });
  await choosePatients(page, ["LOG-001"]);
  // Off by default.
  const processLog = page.getByRole("checkbox", { name: /process log/ });
  await expect(processLog).not.toBeChecked();
  await page.locator('[data-guide="export-process-log"]').click();
  await expect(processLog).toBeChecked();
  await stateDataChecked(page);
  await page.locator('[data-guide="export-confirm"]').click();
  await expect(page.locator('[data-guide="export-started"]')).toContainText(
    "Runs on the server; you can close this page.",
    { timeout: 60_000 },
  );
  const exportId = await newestExport(project);
  await waitForStatus(project, exportId, "ready");
  const token = (await copyLink(page, exportId)).split("/x/")[1] ?? "";

  const response = await fetch(`${WEB_URL}/x/${token}/1`, { redirect: "follow" });
  expect(response.status).toBe(200);
  const path = testInfo.outputPath("export-log.zip");
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  const script =
    "import json, sys, zipfile\n" +
    "z = zipfile.ZipFile(sys.argv[1])\n" +
    "print(json.dumps({'names': z.namelist(),\n" +
    "  'lines': [json.loads(l) for l in z.read('annotation_log.jsonl').decode().splitlines()],\n" +
    "  'roles': {f['path']: f['role'] for f in json.loads(z.read('manifest.json'))['files']}}))\n";
  const archive = JSON.parse(
    execFileSync("python3", ["-c", script, path], { encoding: "utf8" }),
  ) as {
    names: string[];
    lines: {
      session: string;
      seq: number;
      reader: string;
      discarded: boolean;
      event: { type: string; item?: unknown };
    }[];
    roles: Record<string, string>;
  };
  // The events of the exported patient and those of none; the other patient's left out.
  expect(archive.lines.map((line) => [line.seq, line.event.type])).toEqual([
    [0, "device"],
    [0, "item-open"],
    [0, "undo"],
  ]);
  expect(archive.lines[1]?.event.item).toEqual({ patient: patients[0] });
  for (const line of archive.lines) {
    expect(line).toMatchObject({ session, reader: reader.userId, discarded: false });
  }
  expect(archive.names).toContain("annotation_log.schema.json");
  expect(archive.roles["annotation_log.jsonl"]).toBe("process-log");
  expect(archive.roles["annotation_log.schema.json"]).toBe("process-log");
});
