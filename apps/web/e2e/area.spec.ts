/**
 * The area to annotate (spec §6, manifest `within`): on a histology picture the coordinator (the
 * project's admin: nobody is assigned yet) draws a box that says which part is annotated, and an
 * annotator paints the cells inside it.
 *
 * - Before it is drawn the image is not ready: the queue does not offer it to the annotator, who
 *   has no task to draw the area and whose card says why.
 * - Once drawn, both see the rest dimmed on the cells' task, though the area's own task is
 *   independent; the card and Shift+Z frame it, Shift+Q hides it for a moment.
 * - A stroke outside is kept, with one notice.
 *
 * The project's settings offer it on a drawn task of 2D images: the task that draws the area is
 * added before it, drawn by the project's admins until someone is assigned.
 */
import { type Browser, expect, type Page, test } from "@playwright/test";
import { pixelGeometry, readLabelmap } from "../../../packages/cornerstone/src/labelmapFile.ts";
import { ok } from "../../../scripts/seed/client.ts";
import { ORIENTATION_PNG, orientationPng } from "../../../scripts/seed/synthetic.ts";
import { watchErrors } from "./autosave.ts";
import { expectNoViolations } from "./axe.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  annotating,
  expectSynced,
  openFullEditor,
  showTask,
  signInWithOtp,
  uniqueEmail,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  // The app's default, which `FreshProject` turns off: the area is there as soon as it is drawn.
  settings: { submission: "auto" },
  modalities: [
    {
      id: "histology",
      plugin: "ygg.image2d@1",
      name: "Histology",
      formats: ["png"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "area",
      name: "Area to annotate",
      type: "ygg.geometry.box@1",
      level: "asset",
      modality: "histology",
      required: true,
      assignment: "assigned",
      config: { labels: [{ id: "area", name: "Area", color: "#0091FF" }] },
    },
    {
      id: "cells",
      name: "Cells",
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "histology",
      required: true,
      readers: 2,
      within: "area",
      config: {
        labels: [
          { id: "tumour", name: "Tumour", color: "#E5484D" },
          { id: "stroma", name: "Stroma", color: "#30A46C" },
        ],
        requiredLabels: ["tumour"],
      },
    },
  ],
});

const { width, height }: { width: number; height: number } = ORIENTATION_PNG;
type Pixel = [number, number];
const at = (x: number, y: number): Pixel => [Math.round(width * x), Math.round(height * y)];

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

test("a coordinator marks the area, an annotator sees it and paints inside", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const { project, sites } = await FreshProject.createActive("area", MANIFEST, ["Modena"]);
  const annotator = await Account.create(uniqueEmail("area-annotator"));
  await project.admit(annotator, "annotator");
  const { series } = await project.createSeries(
    sites.get("Modena") ?? "",
    "HIST-001",
    "histology",
    "ygg.image2d@1",
  );
  await project.uploadAsset(series, orientationPng(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width, height },
  });
  const errors: string[][] = [];

  const open = async (browser: Browser, account: Account): Promise<Page> => {
    const context = await browser.newContext();
    errors.push(watchErrors(context));
    const page = await context.newPage();
    await page.addInitScript(enableViewerHooks);
    await signInWithOtp(page, account.email);
    await unlockWithDeviceKey(page, account.device);
    await show(page);
    return page;
  };
  const show = async (page: Page) => {
    await page.goto(annotating(`/projects/${project.id}/workspace?item=${series}`));
    await unlockHere(page);
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
  };
  const drag = async (page: Page, from: Pixel, to: Pixel) => {
    const hook = viewerHook(page, series);
    const [x0, y0] = await hook.clientPointOfImage(from);
    const [x1, y1] = await hook.clientPointOfImage(to);
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    await page.mouse.move(x1, y1, { steps: 6 });
    await page.mouse.up();
  };
  /** The tasks the annotator's queue offers. */
  const queued = async () =>
    ok(
      await annotator.session.api.GET("/v1/projects/{project_id}/annotations/next", {
        params: { path: { project_id: project.id } },
      }),
      "the annotator's queue",
    ).item?.tasks ?? [];
  const shade = (page: Page) => page.locator('[data-guide="area-shade"]');
  const cells = (page: Page) => page.locator('[data-guide="task-cells"]');

  const reader = await open(browser, annotator);
  await test.step("without its area the image is not ready", async () => {
    expect(await queued()).toEqual([]);
    await expect(cells(reader).locator('[data-guide="area-not-ready"]')).toBeVisible();
    await expect(cells(reader).locator('[data-guide="area-draw"]')).toHaveCount(0);
    // Drawing it is the coordinator's: no task of the annotator's.
    await expect(reader.locator('[data-guide="task-area"]')).toHaveCount(0);
    await expect(shade(reader)).toHaveCount(0);
  });

  const coordinator = await open(browser, project.admin);
  await test.step("the coordinator draws it", async () => {
    // It comes first, and says what it is for.
    const task = coordinator.locator('[data-guide="task-area"]');
    await expect(task.locator('[data-guide="area-limits"]')).toContainText("Cells");
    await task.locator('[data-guide="shape-label-area"]').click();
    await drag(coordinator, at(0.25, 0.25), at(0.75, 0.75));
    await expect(coordinator.locator('[data-guide="shape"][data-task="area"]')).toHaveCount(1);
    await expect(shade(coordinator)).toHaveCount(0);
    await expectSynced(coordinator);
    // On the cells' task the coordinator sees what the annotators will.
    await showTask(coordinator, "Cells");
    await expect(shade(coordinator)).toBeVisible();
    await expect(coordinator.locator('[data-guide="shape"][data-task="area"]')).toHaveCount(0);
  });

  await test.step("the annotator is offered the image, the rest of it dimmed", async () => {
    // Once the coordinator's box, saved a moment after it is drawn, is on the server.
    await expect.poll(queued, { timeout: 30_000 }).toEqual(["cells"]);
    await show(reader);
    await expect(shade(reader)).toBeVisible();
    await expect(cells(reader).locator('[data-guide="area-only"]')).toBeVisible();
    await expectNoViolations(reader);
  });

  await test.step("it can be hidden for a moment, and framed", async () => {
    await reader.keyboard.press("Shift+Q");
    await expect(shade(reader)).toHaveCount(0);
    await cells(reader).locator('[data-guide="area-toggle"]').click();
    await expect(shade(reader)).toBeVisible();
    const hook = viewerHook(reader, series);
    const across = async () => {
      const [a] = await hook.clientPointOfImage(at(0.25, 0.5));
      const [b] = await hook.clientPointOfImage(at(0.75, 0.5));
      return b - a;
    };
    const before = await across();
    await cells(reader).locator('[data-guide="area-zoom"]').click();
    await expect.poll(across).toBeGreaterThan(before * 1.4);
  });

  await test.step("strokes inside and outside are kept; outside it says so, once", async () => {
    await cells(reader).locator('[data-guide="labelmap-label-tumour"]').click();
    const size = cells(reader).getByRole("slider", { name: "Diameter" });
    await size.fill("2");
    await size.press("Tab");
    const notice = reader.getByText("That is outside the area to annotate.");
    await drag(reader, at(0.4, 0.5), at(0.6, 0.5));
    await expect(notice).toHaveCount(0);
    // The whole picture again.
    await reader.keyboard.press("r");
    await drag(reader, at(0.1, 0.1), at(0.2, 0.1));
    await expect(notice).toHaveCount(1);
    await drag(reader, at(0.1, 0.9), at(0.2, 0.9));
    await expect(notice).toHaveCount(1);
    await expectSynced(reader);
  });

  // The saved mask, once the last stroke is in: inside, outside, and where nothing was painted.
  await expect
    .poll(
      async () => {
        const [row] = await project.annotationsOf({ task: "cells" });
        if (!row) return null;
        const { mask } = row.payload.body as { mask: { asset: string } };
        const { voxels } = await readLabelmap(
          await project.readAsset(mask.asset),
          pixelGeometry(width, height),
        );
        const painted = ([x, y]: Pixel) => (voxels[x + width * y] ?? 0) !== 0;
        return [at(0.5, 0.5), at(0.15, 0.1), at(0.15, 0.9), at(0.5, 0.9)].map(painted);
      },
      { timeout: 30_000 },
    )
    .toEqual([true, true, true, false]);

  await reader.context().close();
  await coordinator.context().close();
  expect(errors.flat()).toEqual([]);
});

test("the settings add the area to a drawn task of 2D images", async ({ page }) => {
  test.setTimeout(90_000);
  const project = await FreshProject.createShell("area-setup");
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  const card = page.locator('[data-guide="project-card"]').filter({ hasText: project.title });
  await card.locator('[data-guide="project-setup"]').click();
  await openFullEditor(page);
  await page.locator('[data-guide="wizard-step-modalities"]').click();
  await page.getByRole("button", { name: "Add 2D images" }).click();
  await page.locator('[data-guide="wizard-step-tasks"]').click();
  const adder = page.locator('[data-guide="add-task"]');
  await adder.getByRole("button", { name: /Task type$/ }).click();
  await page.getByRole("option", { name: "Outline", exact: true }).click();
  await adder.getByRole("button", { name: "Add task" }).click();
  const task = page.locator('[data-guide="task-0"]');
  await task.getByRole("textbox", { name: "Name", exact: true }).first().fill("Cells");
  await task.locator('[data-guide="task-within"]').getByRole("button").click();
  await page.getByRole("option", { name: "A part I draw on each image" }).click();
  // Its own task comes first; the cells name it.
  await expect(page.locator('[data-guide^="task-row-"]')).toHaveCount(2);
  await page.locator('[data-guide="task-row-1"]').click();
  await expect(page.locator('[data-guide="task-within"]')).toContainText(
    "The part drawn in “Area to annotate”",
  );
  await expectNoViolations(page);
  await page.locator('[data-guide="task-row-0"]').click();
  await expect(page.locator('[data-guide="task-draws-area"]')).toContainText("Cells");
  await expect(page.locator('[data-guide="task-within"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="task-assignment"]')).toContainText("Assigned people");
});
