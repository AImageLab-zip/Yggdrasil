/**
 * Long names in the workspace (spec §12), in English and Italian, on a laptop's and a tablet's
 * width: a name that takes several lines makes its own place taller and nothing else moves.
 *
 * - The labels: each row's buttons (hide, clear) stay beside its own name.
 * - The panel's header: a task's name stays inside its box, clear of the progress cells.
 * - The worklist: a series' name stays inside its row, clear of the next one.
 */
import { expect, type Locator, test } from "@playwright/test";
import { ORIENTATION_PNG, orientationPng } from "../../../scripts/seed/synthetic.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  expectNoSidewaysScroll,
  expectSynced,
  showWorklist,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

const label = (id: string, name: string, color: string) => ({ id, name, color });
const TASK = "Structures of the upper abdomen, outlined for the planning of the resection";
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
      id: "structures",
      name: TASK,
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "photo",
      config: {
        labels: [
          label("vein", "Portal vein, main trunk and right branch", "#E5484D"),
          label("liver", "Liver, right lobe including the caudate process", "#0091FF"),
          label("spleen", "Spleen", "#30A46C"),
          label("kidney", "Kidney", "#FFB224"),
        ],
      },
    },
    {
      id: "bones",
      name: "Bones",
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "photo",
      config: { labels: [label("bone", "Bone", "#8E4EC6")] },
    },
  ],
});
const SERIES = "Maximum-intensity projection, frontal, of the whole arterial phase";

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

let project: FreshProject;
let series = "";

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const created = await FreshProject.createActive("long-names", MANIFEST, ["Modena", "Ferrara"]);
  project = created.project;
  const site = created.sites.get("Modena") ?? "";
  const first = await project.createSeries(site, "LONG-001", "photo", "ygg.image2d@1", undefined, {
    series: { description: SERIES },
  });
  series = first.series;
  const second = await project.addSeries(first.study, "photo", "ygg.image2d@1", {
    description: "Photo",
  });
  const next = await project.createSeries(site, "LONG-002", "photo", "ygg.image2d@1");
  for (const id of [series, second, next.series]) {
    await project.uploadAsset(id, orientationPng(), {
      kind: "asset",
      format: "png",
      mediaType: "image/png",
      image: { width: ORIENTATION_PNG.width, height: ORIENTATION_PNG.height },
    });
  }
});

interface Box {
  readonly top: number;
  readonly bottom: number;
}
const boxes = (locator: Locator): Promise<Box[]> =>
  locator.evaluateAll((elements) =>
    elements.map((element) => {
      const { top, bottom } = element.getBoundingClientRect();
      return { top, bottom };
    }),
  );
const middle = ({ top, bottom }: Box) => (top + bottom) / 2;
/** Whether `inner` lies in `outer`, within half a pixel. */
const within = (inner: Box, outer: Box) =>
  inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;

test("long names: each row keeps its buttons, and no name covers what follows it", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  const panel = page.locator('[data-guide="workspace-task-panel"]');
  // The other task is in the panel too, hidden.
  const task = panel.locator('[data-guide="task-structures"]');
  const labels = task.locator('[data-guide="labelmap-labels"]');

  for (const [n, [locale, width]] of (
    [
      ["en", 1440],
      ["en", 1024],
      ["it", 1440],
      ["it", 1024],
    ] as const
  ).entries()) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 768 });
    await page.evaluate((locale) => localStorage.setItem("ygg-locale", locale), locale);
    await page.goto(annotating(`/projects/${project.id}/workspace?item=${series}`));
    await unlockHere(page);
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
    await expect(page.locator("html")).toHaveAttribute("lang", locale);

    if (n === 0) {
      // The label on several lines painted once: its row also has its size and its Clear button.
      await labels.locator('[data-label="liver"]').click();
      const hook = viewerHook(page, series);
      const [x0, y0] = await hook.clientPointOfImage([12, 16]);
      const [x1, y1] = await hook.clientPointOfImage([24, 16]);
      await page.mouse.move(x0, y0);
      await page.mouse.down();
      await page.mouse.move(x1, y1, { steps: 6 });
      await page.mouse.up();
      await expectSynced(page);
    }

    await test.step(`${locale}, ${width} px: the labels' buttons`, async () => {
      await expect(task.locator('[data-guide="labelmap-clear-label"]')).toHaveCount(1);
      const rows = await boxes(labels.locator("button[data-label]"));
      const eyes = await boxes(task.locator('[data-guide="labelmap-label-visible"]'));
      expect(rows).toHaveLength(4);
      expect(eyes).toHaveLength(4);
      // The first two names take more than one line.
      expect((rows[1] as Box).bottom - (rows[1] as Box).top).toBeGreaterThan(36);
      rows.forEach((row, i) => {
        expect(Math.abs(middle(eyes[i] as Box) - middle(row)), `row ${i + 1}`).toBeLessThan(1.5);
        if (i > 0) expect(row.top).toBeGreaterThanOrEqual((rows[i - 1] as Box).bottom - 0.5);
      });
      const [clear] = await boxes(task.locator('[data-guide="labelmap-clear-label"]'));
      expect(Math.abs(middle(clear as Box) - middle(rows[1] as Box))).toBeLessThan(1.5);
    });

    await test.step(`${locale}, ${width} px: the task's name`, async () => {
      const switcher = panel.locator('[data-guide="task-switcher"]');
      const [name] = await boxes(switcher.getByRole("button").getByText(TASK));
      const [button] = await boxes(switcher.getByRole("button"));
      const [cells] = await boxes(panel.locator('[data-guide="task-steps"]'));
      const [column] = await boxes(panel);
      expect(within(name as Box, button as Box)).toBe(true);
      expect((button as Box).top).toBeGreaterThanOrEqual((column as Box).top);
      expect((button as Box).bottom).toBeLessThanOrEqual((cells as Box).top);
    });

    await test.step(`${locale}, ${width} px: the worklist's rows`, async () => {
      const worklist = await showWorklist(page);
      const rows = worklist.locator('[data-guide="worklist-tree"] [role="row"]');
      // The first patient, its folder of two photos, and the next patient.
      await expect(rows).toHaveCount(5);
      const named = worklist.locator('[data-guide="worklist-series"]').first();
      await expect(async () => {
        const all = await boxes(rows);
        const [row] = await boxes(named);
        const [name] = await boxes(named.getByText(SERIES).first());
        expect(within(name as Box, row as Box)).toBe(true);
        all.slice(1).forEach((row, i) => {
          expect(row.top).toBeGreaterThanOrEqual((all[i] as Box).bottom - 0.5);
        });
      }).toPass({ timeout: 5_000 });
      await expectNoSidewaysScroll(page);
    });
  }
});
