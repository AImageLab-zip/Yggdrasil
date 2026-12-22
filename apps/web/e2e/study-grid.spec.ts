/**
 * A study opens with its series together (spec §5, §12):
 *
 * - a brain MRI study, uploaded T2, T1, T1c, FLAIR: the Data page's tiles follow the manifest's
 *   sequences (T1, T1c, T2, FLAIR); "Open in the workspace" on the patient opens the study in its
 *   `t1-t1c-t2-flair` protocol, cells in that order, the study's report task beside it; the
 *   worklist's modality row opens the same grid while it expands; the report box grows with its
 *   text instead of scrolling;
 * - five intra-oral photographs (five series of `ygg.image2d@1`, which has no protocol of its
 *   own) show in the automatic grid from their modality row, the task panel offering each
 *   series' tasks; a photograph opens alone, its polygon labelled at its centre with its FDI
 *   code (on by default, the task setting none), which the reader turns off and on; the task's shape list
 *   is collapsed, with its count, until the reader expands it.
 */
import { gzipSync } from "node:zlib";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  ORIENTATION_PNG,
  orientationPhantom,
  orientationPng,
} from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  showWorklist,
  signInWithOtp,
  toolbarMenu,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { LOCAL_SERVICES_ARGS } from "./viewer.ts";

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

const MRI_MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "mri",
      plugin: "ygg.volume@1",
      name: "Brain MRI",
      formats: ["nifti"],
      deid: { profile: "ps3.15-basic" },
      sequences: [
        { id: "t1", name: "T1" },
        { id: "t1c", name: "T1c" },
        { id: "t2", name: "T2" },
        { id: "flair", name: "FLAIR" },
      ],
      layout: "mpr",
      hangingProtocol: "t1-t1c-t2-flair",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "report",
      name: "Report",
      type: "ygg.value.text@1",
      level: "study",
      config: { multiline: true },
    },
  ],
});

const PHOTO_MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "iop",
      plugin: "ygg.image2d@1",
      name: "Intra-oral photograph",
      formats: ["png"],
      deid: { profile: "strip-metadata" },
      layout: "single",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "teeth",
      name: "Teeth",
      type: "ygg.geometry.polygon@1",
      level: "asset",
      modality: "iop",
      config: {
        labels: [
          { id: "11", name: "Tooth 11", color: "#E5484D" },
          { id: "21", name: "Tooth 21", color: "#0091FF" },
        ],
        // No `labelsOnShapes`: labels show on shapes by default (specs 1.70.0).
        requiredLabels: [],
      },
    },
  ],
});

async function signIn(page: Page, project: FreshProject) {
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
}

/** The worklist row of the patient `pseudonym`, expanded (the worklist shown first). */
async function expandPatient(page: Page, pseudonym: string) {
  await showWorklist(page);
  const row = page.locator('[data-guide="worklist-patient"]', { hasText: pseudonym });
  await expect(row).toBeVisible({ timeout: 30_000 });
  if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
  await expect(row).toHaveAttribute("aria-expanded", "true");
}

const cellsOf = (page: Page): Locator =>
  page.locator('[data-guide="hanging-protocol"] [data-guide="hanging-cell"]');

test("a brain MRI study opens in its protocol from the Data page and from its worklist row", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const { project, sites } = await FreshProject.createActive("study-grid", MRI_MANIFEST, [
    "Modena",
  ]);
  const site = sites.get("Modena") ?? "";
  // Uploaded out of the manifest's order: T2 first.
  const first = await project.createSeries(site, "MRI-001", "mri", "ygg.volume@1", undefined, {
    series: { sequence: "t2" },
  });
  const ids: Record<string, string> = { t2: first.series };
  for (const sequence of ["t1", "t1c", "flair"]) {
    ids[sequence] = await project.addSeries(first.study, "mri", "ygg.volume@1", { sequence });
  }
  for (const id of Object.values(ids)) {
    await project.uploadAsset(id, gzipSync(orientationPhantom("sform-las")), {
      kind: "asset",
      format: "nifti",
      mediaType: "application/gzip",
    });
  }
  const inOrder = [ids.t1, ids.t1c, ids.t2, ids.flair];

  await signIn(page, project);
  await page.goto(`/projects/${project.id}/data`);
  await unlockHere(page);

  await test.step("the Data page's tiles follow the manifest's sequences", async () => {
    await page.locator('[data-guide="data-worklist"]').getByText("MRI-001").click();
    const tiles = page.locator(
      '[data-guide="data-patient"] [data-guide="patient-overview-series"]',
    );
    await expect(tiles).toHaveCount(4);
    await expect(tiles).toHaveText([/^T1(?!c)/, /^T1c/, /^T2/, /^FLAIR/]);
  });

  await test.step("Open in the workspace opens the study in its protocol, not the overview", async () => {
    await page.locator('[data-guide="data-open-patient"]').click();
    await expect(page).toHaveURL(new RegExp(`/workspace\\?item=${first.study}`));
    const protocol = page.locator('[data-guide="hanging-protocol"]');
    await expect(protocol).toHaveAttribute("data-protocol", "t1-t1c-t2-flair", { timeout: 30_000 });
    await expect(cellsOf(page).locator('[data-guide="hanging-cell-label"]')).toHaveText([
      "T1",
      "T1c",
      "T2",
      "FLAIR",
    ]);
    expect(
      await cellsOf(page).evaluateAll((cells) => cells.map((cell) => cell.dataset.series)),
    ).toEqual(inOrder);
    await expect(page.locator('[data-guide="patient-overview"]')).toHaveCount(0);
    await expect(page.locator('[data-guide="no-tasks"]')).toHaveCount(0);
  });

  await test.step("the worklist's modality row opens the grid while it expands", async () => {
    // Leave the study for the patient's overview, then come back by the modality row.
    await showWorklist(page);
    await page.locator('[data-guide="worklist-patient"]', { hasText: "MRI-001" }).click();
    await expect(page.locator('[data-guide="patient-overview"]')).toBeVisible();
    await expandPatient(page, "MRI-001");
    const folder = page.locator('[data-guide="worklist-group"]', { hasText: "Brain MRI" });
    await expect(folder).toContainText("4");
    // Still open from the study the Data page opened: close it by its arrow first.
    if ((await folder.getAttribute("aria-expanded")) === "true") {
      await folder.getByRole("button").first().click();
    }
    await expect(folder).toHaveAttribute("aria-expanded", "false");
    await folder.click();
    await expect(folder).toHaveAttribute("aria-expanded", "true");
    await expect(folder).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(new RegExp(`item=${first.study}`));
    await expect(page).toHaveURL(/entry=mri/);
    await expect(page.locator('[data-guide="hanging-protocol"]')).toHaveAttribute(
      "data-protocol",
      "t1-t1c-t2-flair",
      { timeout: 30_000 },
    );
    expect(
      await cellsOf(page).evaluateAll((cells) => cells.map((cell) => cell.dataset.series)),
    ).toEqual(inOrder);
    // The series under it follow the sequences too.
    await expect(page.locator('[data-guide="worklist-series"]')).toHaveText([
      /^T1(?!c)/,
      /^T1c/,
      /^T2/,
      /^FLAIR/,
    ]);
    // One series alone, when the reader wants it.
    await cellsOf(page).nth(2).locator('[data-guide="hanging-cell-open"]').click();
    await expect(page).toHaveURL(new RegExp(`item=${ids.t2}`));
    await expect(page.locator('[data-guide="hanging-protocol"]')).toHaveCount(0);
  });

  await test.step("the report box grows with its text instead of scrolling", async () => {
    await page.goto(annotating(`/projects/${project.id}/workspace?item=${first.study}`));
    await unlockHere(page);
    const box = page.getByRole("textbox", { name: "Report" });
    await expect(box).toBeVisible({ timeout: 30_000 });
    const size = () =>
      box.evaluate((area: HTMLTextAreaElement) => ({
        height: area.getBoundingClientRect().height,
        scroll: area.scrollHeight,
        client: area.clientHeight,
        overflow: getComputedStyle(area).overflowY,
      }));
    const empty = await size();
    await box.fill(
      Array.from({ length: 24 }, (_, n) => `Finding ${n + 1}: no abnormality.`).join("\n"),
    );
    await expect.poll(async () => (await size()).height).toBeGreaterThan(empty.height * 3);
    const full = await size();
    expect(full.scroll).toBe(full.client);
    expect(full.overflow).toBe("hidden");
    // Text inserted from outside the keyboard (as dictation keeps it) grows it too.
    await box.evaluate((area: HTMLTextAreaElement) => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      set?.call(area, `${area.value}\n${"More text. ".repeat(80)}`);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await expect.poll(async () => (await size()).height).toBeGreaterThan(full.height);
    const more = await size();
    expect(more.scroll).toBe(more.client);
    await expectNoViolations(page);
  });
});

test("five intra-oral photographs show together, open alone, labelled and listed on demand", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const { project, sites } = await FreshProject.createActive("photo-grid", PHOTO_MANIFEST, [
    "Modena",
  ]);
  const site = sites.get("Modena") ?? "";
  const views = ["Frontal", "Right", "Left", "Upper", "Lower"];
  const first = await project.createSeries(site, "IOP-001", "iop", "ygg.image2d@1", undefined, {
    series: { description: views[0] },
  });
  const series = [first.series];
  for (const description of views.slice(1)) {
    series.push(await project.addSeries(first.study, "iop", "ygg.image2d@1", { description }));
  }
  const assets: string[] = [];
  for (const id of series) {
    assets.push(
      await project.uploadAsset(id, orientationPng(), {
        kind: "asset",
        format: "png",
        mediaType: "image/png",
        image: { width: ORIENTATION_PNG.width, height: ORIENTATION_PNG.height },
      }),
    );
  }
  // Tooth 11 outlined on the frontal photograph.
  await project.annotate(
    "teeth@1",
    "ygg.geometry.polygon@1",
    { kind: "asset", id: assets[0] ?? "" },
    {
      body: { label: "11" },
      selector: {
        space: "pixel",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [16, 8],
              [40, 8],
              [40, 26],
              [16, 26],
              [16, 8],
            ],
          ],
        },
      },
    },
  );

  await signIn(page, project);
  await page.goto(`/projects/${project.id}/workspace`);
  await unlockHere(page);

  await test.step("the modality row shows the five photographs in a grid", async () => {
    await expandPatient(page, "IOP-001");
    const folder = page.locator('[data-guide="worklist-group"]', {
      hasText: "Intra-oral photograph",
    });
    await folder.click();
    await expect(folder).toHaveAttribute("aria-expanded", "true");
    const protocol = page.locator('[data-guide="hanging-protocol"]');
    await expect(protocol).toHaveAttribute("data-protocol", "auto-grid", { timeout: 30_000 });
    await expect(cellsOf(page)).toHaveCount(5);
    await expect(cellsOf(page).locator('[data-guide="hanging-cell-label"]')).toHaveText(views);
    for (const cell of await cellsOf(page).all()) {
      await expect(cell.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
        "data-state",
        "ready",
        { timeout: 30_000 },
      );
    }
    await expect(page).toHaveURL(new RegExp(`item=${first.study}`));
    await expectNoViolations(page);
  });

  await test.step("in annotation mode, the task panel offers each photograph's tasks", async () => {
    await page.goto(annotating(`/projects/${project.id}/workspace?item=${first.study}&entry=iop`));
    await unlockHere(page);
    await expect(page.locator('[data-guide="hanging-protocol"]')).toHaveAttribute(
      "data-protocol",
      "auto-grid",
      { timeout: 30_000 },
    );
    // The tasks are on each photograph: the panel offers them, never "No tasks".
    const offered = page.locator('[data-guide="series-tasks-open"]');
    await expect(offered).toHaveText(views);
    await expect(page.locator('[data-guide="no-tasks"]')).toHaveCount(0);
    await expect(cellsOf(page).first().locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
  });

  await test.step("a photograph opens alone, its polygon labelled with its FDI code", async () => {
    await cellsOf(page).first().locator('[data-guide="stack-viewer"]').click();
    await expect(page).toHaveURL(new RegExp(`item=${series[0]}`));
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
    const label = page.locator('[data-guide="shape-overlay"] [data-guide="shape-label"]');
    await expect(label).toHaveText("11", { timeout: 30_000 });
    expect(await label.evaluate((text) => getComputedStyle(text).pointerEvents)).toBe("none");
  });

  await test.step("the reader turns the labels off and on, remembered by the browser", async () => {
    // In the toolbar's Overlays entry.
    const toggle = page.locator('[data-guide="overlays-labels"]');
    const label = page.locator('[data-guide="shape-overlay"] [data-guide="shape-label"]');
    await toolbarMenu(page, "overlays-menu");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await toggle.click();
    await expect(label).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem("ygg-labels-on-shapes"))).toBe("off");
    await page.reload();
    await unlockHere(page);
    await expect(page.locator('[data-guide="shape-overlay"] [data-guide="shape"]')).toHaveCount(1, {
      timeout: 30_000,
    });
    await expect(label).toHaveCount(0);
    await toolbarMenu(page, "overlays-menu");
    await page.locator('[data-guide="overlays-labels"]').click();
    await page.keyboard.press("Escape");
    await expect(label).toHaveText("11");
  });

  await test.step("the shape list is collapsed with its count, and expands", async () => {
    const disclosure = page.locator('[data-guide="shape-list-toggle"]');
    await expect(disclosure).toHaveText("Shapes (1)", { timeout: 30_000 });
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator('[data-guide="shape-item"]')).toHaveCount(0);
    await disclosure.click();
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator('[data-guide="shape-item"]')).toHaveCount(1);
    await expectNoViolations(page);
  });
});
