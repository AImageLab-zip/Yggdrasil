/**
 * Dataset snapshots (spec §14): an admin makes snapshot "v1.0" on the Snapshots page; a
 * reader's annotation is then revised; a second snapshot "v1.1" is made and the two compared (the
 * annotation at another revision); the admin exports "v1.0" (from its row, with the hosting
 * server's worker) and the archive holds the annotation's old revision, its answer as it was,
 * and names the snapshot in the export manifest and the dataset card. The page passes axe.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { expectNoViolations } from "./axe.ts";
import { WEB_URL } from "./env.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, stateDataChecked, unlockWithDeviceKey } from "./helpers.ts";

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

test("snapshot, revise, compare, export the snapshot: it holds the old revision", async ({
  browser,
}, testInfo) => {
  test.setTimeout(360_000);
  const { project, sites } = await FreshProject.createActive("snapshot", MANIFEST, ["Modena"]);
  const site = sites.get("Modena") ?? "";
  const { series } = await project.createSeries(site, "SNAP-001", "ct", "ygg.volume@1");
  await project.uploadAsset(series, new TextEncoder().encode("original of SNAP-001"));
  const target = { kind: "series" as const, id: series };
  const grade = await project.annotate("grade@1", SINGLE, target, { body: { choice: "low" } });

  const page = await (await browser.newContext()).newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-releases"]').click();
  await page.locator('[data-guide="releases-view-snapshots"]').click();
  await expect(page.locator('[data-guide="snapshots-page"]')).toBeVisible();

  const make = async (name: string) => {
    const form = page.locator('[data-guide="snapshots-new"]');
    await form.getByLabel("Name").fill(name);
    await page.locator('[data-guide="snapshots-make"]').click();
    await expect(page.locator('[data-guide="snapshots-made"]')).toContainText(
      `Snapshot ${name} sealed: 1 patient, 1 annotation.`,
      { timeout: 60_000 },
    );
    const row = page.locator('[data-guide="snapshots-row"]').filter({ hasText: name });
    // The signature check passes silently: no badge, no warning.
    await expect(row.locator('[data-guide="snapshots-check"][data-state="verified"]')).toHaveCount(
      1,
      { timeout: 30_000 },
    );
    await expect(row.locator('[data-guide="snapshots-unverified"]')).toHaveCount(0);
    await expect(row.locator('[data-guide="snapshots-counts"]')).toHaveText(
      "1 patient · 1 study · 1 series · 1 file · 1 annotation",
    );
  };

  await test.step("make v1.0", async () => {
    await make("v1.0");
    await expectNoViolations(page);
  });

  await test.step("a reader's answer changes; v1.1 holds the new revision", async () => {
    await project.revise(grade, "grade@1", target, { body: { choice: "high" } }, 2);
    await make("v1.1");
    const diff = page.locator('[data-guide="snapshots-diff"]');
    await expect(diff).toBeVisible({ timeout: 30_000 });
    const annotations = diff.locator('[data-kind="annotation"]');
    // Earlier, later, added, removed, other revision, other status.
    await expect(annotations.getByRole("gridcell")).toHaveText(["1", "1", "0", "0", "1", "0"]);
    await expect(
      page.locator('[data-guide="snapshots-diff-tasks"] [data-task="grade"]').getByRole("gridcell"),
    ).toHaveText(["1", "1", "0", "0", "1"]);
    await expectNoViolations(page);
  });

  await test.step("export v1.0 with the hosting server's worker", async () => {
    await page
      .locator('[data-guide="snapshots-row"]')
      .filter({ hasText: "v1.0" })
      .locator('[data-guide="snapshots-export"]')
      .click();
    await expect(page.locator('[data-guide="export-page"]')).toBeVisible();
    await page.locator('[data-guide="export-register-bundled-open"]').click();
    const dialog = page.locator('[data-guide="export-register-bundled"]');
    await dialog.locator('[data-guide="export-register-submit"]').click();
    await expect(dialog.getByRole("status")).toContainText("Registered.");
    await dialog.locator('[data-guide="export-register-done"]').click();
    const source = page.locator('[data-guide="export-source"]');
    await expect(source).toContainText("Snapshot v1.0");
    await expect(page.locator('[data-guide="export-selection"]')).toHaveCount(0);
    await expect(page.locator('[data-guide="export-counts"]')).toHaveText(
      "1 patient · 1 study · 1 series · 1 image · 1 annotation",
      { timeout: 30_000 },
    );
    await expectNoViolations(page);
    await stateDataChecked(page);
    await page
      .getByRole("button", {
        name: "Export 1 patient, 1 study, 1 series, 1 image and 1 annotation",
      })
      .click();
    await expect(page.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });
  });

  const listed = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/exports", {
      params: { path: { project_id: project.id } },
    }),
    "listing exports",
  );
  const exportId = listed.items[0]?.id ?? "";
  expect(listed.items[0]?.snapshot).toBeTruthy();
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
  const path = testInfo.outputPath("snapshot.zip");
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));

  await test.step("the archive holds the annotation as the snapshot froze it", async () => {
    const script =
      "import json, sys, zipfile\n" +
      "z = zipfile.ZipFile(sys.argv[1])\n" +
      "print(json.dumps({'doc': json.loads(z.read(sys.argv[2])),\n" +
      "  'manifest': json.loads(z.read('manifest.json')),\n" +
      "  'card': z.read('dataset-card.md').decode()}))\n";
    const archive = JSON.parse(
      execFileSync("python3", ["-c", script, path, `annotations/grade/${grade}.json`], {
        encoding: "utf8",
      }),
    );
    expect(archive.doc.revision).toBe(1);
    expect(archive.doc.body.value).toEqual({ choice: "low" });
    expect(archive.manifest.snapshot).toMatchObject({ name: "v1.0", consensus: true });
    expect(archive.card).toContain("Dataset snapshot **v1.0**");
  });
  expect(errors).toEqual([]);
  await page.context().close();
});
