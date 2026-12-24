/**
 * Export on the production stack, with the hosting server's export worker
 * that deploy/smoke.sh turns on: an admin registers it and exports a small selection through the
 * UI; signed out, the link opens the app's link page and its part link downloads from the storage
 * host with its inert headers; curl downloads it through the plain-text URL list; revoking stops
 * the link.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { FreshProject } from "../e2e/fresh.ts";
import {
  chooseExportSelection,
  signInWithOtp,
  stateDataChecked,
  unlockWithDeviceKey,
} from "../e2e/helpers.ts";
import { recordCspViolations, smoke } from "./stack.ts";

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
  tasks: [],
});

/** Whether `path` is a valid zip whose entries all read back. */
function validZip(path: string): boolean {
  const script =
    "import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nprint(z.testzip() is None and 'manifest.json' in z.namelist())\n";
  return execFileSync("python3", ["-c", script, path], { encoding: "utf8" }).trim() === "True";
}

function curl(args: string[], cwd: string): string {
  const ca = process.env.NODE_EXTRA_CA_CERTS;
  if (!ca) throw new Error("NODE_EXTRA_CA_CERTS is not set; run through deploy/smoke.sh");
  return execFileSync("curl", ["-fsS", "--cacert", ca, ...args], { cwd, encoding: "utf8" });
}

async function waitReady(project: FreshProject, exportId: string): Promise<void> {
  await expect
    .poll(
      async () =>
        ok(
          await project.admin.session.api.GET("/v1/projects/{project_id}/exports/{export_id}", {
            params: { path: { project_id: project.id, export_id: exportId }, query: { limit: 1 } },
          }),
          "reading the export",
        ).status,
      { timeout: 120_000, intervals: [1000, 2000] },
    )
    .toBe("ready");
}

async function linkOf(page: Page, exportId: string): Promise<string> {
  const row = page.locator(`[data-guide="export-row"][data-export="${exportId}"]`);
  await expect(row).toHaveAttribute("data-status", "ready", { timeout: 30_000 });
  await row.locator('[data-guide="export-copy-link"]').click();
  // In the dialog: the New export panel shows the started export's link too.
  const field = page.getByRole("dialog").locator('[data-guide="export-link-value"] input');
  await expect(field).toHaveValue(/\/x\/ygx_/);
  const link = await field.inputValue();
  await page.locator('[data-guide="export-link-close"]').click();
  return link;
}

test("an admin exports through the UI; the link downloads signed out; revoking stops it", async ({
  browser,
}, testInfo) => {
  test.setTimeout(300_000);
  const { project, sites } = await FreshProject.createActive("smoke-export", MANIFEST, ["Modena"]);
  const { series } = await project.createSeries(
    sites.get("Modena") ?? "",
    "SMOKE-EXP-001",
    "ct",
    "ygg.volume@1",
  );
  await project.uploadAsset(series, new TextEncoder().encode("a small original"));

  const context = await browser.newContext();
  const page = await context.newPage();
  const violations = recordCspViolations(page);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-releases"]').click();
  await expect(page.locator('[data-guide="export-page"]')).toBeVisible();

  // Register this server's worker, after its disclosure.
  await page.locator('[data-guide="export-register-bundled-open"]').click();
  const dialog = page.locator('[data-guide="export-register-bundled"]');
  await expect(dialog.locator('[data-guide="export-bundled-disclosure"]')).toBeVisible();
  await dialog.locator('[data-guide="export-register-submit"]').click();
  await dialog.locator('[data-guide="export-register-done"]').click();

  // Choose the patient and start.
  await chooseExportSelection(page);
  await page
    .locator('[data-guide="export-tree-patient"]')
    .filter({ hasText: "SMOKE-EXP-001" })
    .getByText("SMOKE-EXP-001")
    .click();
  await expect(page.locator('[data-guide="export-disclosure-decrypts"]')).toContainText(
    "The server's worker decrypts it",
  );
  await stateDataChecked(page);
  await page.locator('[data-guide="export-confirm"]').click();
  await expect(page.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });
  const listed = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/exports", {
      params: { path: { project_id: project.id } },
    }),
    "listing exports",
  );
  const exportId = listed.items[0]?.id ?? "";
  expect(listed.items[0]?.operatorVisible).toBe(true);
  await waitReady(project, exportId);
  const link = await linkOf(page, exportId);
  expect(new URL(link).origin).toBe(new URL(smoke.appUrl).origin);
  const token = link.split("/x/")[1] ?? "";

  // Signed out: the link page on the app's host, its part link to the storage host's inert
  // answer.
  const anyone = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
  await anyone.goto(link);
  await expect(anyone).toHaveURL(`${smoke.appUrl}/download#${token}`);
  await expect(anyone.locator('[data-guide="download-part"]')).toHaveCount(1);
  const followed = await anyone.request.get(`${link}/1`, { maxRedirects: 0 });
  expect(followed.status()).toBe(303);
  const location = followed.headers().location ?? "";
  expect(location.startsWith(smoke.s3Url)).toBe(true);
  const download = await anyone.request.get(location);
  expect(download.status()).toBe(200);
  const headers = download.headers();
  expect(headers["content-type"]).toBe("application/octet-stream");
  expect(headers["content-disposition"]).toMatch(
    /^attachment; filename="export-[0-9a-f-]+-part-0001\.zip"$/,
  );
  expect(headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
  expect(headers["x-content-type-options"]).toBe("nosniff");

  // curl, through the plain-text URL list.
  const dir = testInfo.outputPath("curl");
  mkdirSync(dir, { recursive: true });
  const urls = curl([`${link}?format=txt`], dir)
    .trim()
    .split("\n");
  expect(urls).toHaveLength(1);
  curl(["-L", "--remote-name-all", ...urls], dir);
  const files = readdirSync(dir);
  expect(files).toEqual([`export-${exportId}-part-0001.zip`]);
  expect(validZip(`${dir}/${files[0]}`)).toBe(true);
  expect(readFileSync(`${dir}/${files[0]}`).equals(Buffer.from(await download.body()))).toBe(true);

  // Revoke: the link stops.
  const row = page.locator(`[data-guide="export-row"][data-export="${exportId}"]`);
  await row.locator('[data-guide="export-more"]').click();
  await page.locator('[data-guide="export-revoke"]').click();
  await page.locator('[data-guide="export-revoke-confirm"]').click();
  // A revoked release leaves the list (the API keeps it).
  await expect(row).toHaveCount(0);
  expect((await anyone.request.get(`${link}/1`, { maxRedirects: 0 })).status()).toBe(410);
  await anyone.reload();
  await expect(anyone.locator('[data-guide="download-state"]')).toHaveText(
    "Link revoked; files deleted.",
  );
  expect(violations).toEqual([]);
  await context.close();
});
