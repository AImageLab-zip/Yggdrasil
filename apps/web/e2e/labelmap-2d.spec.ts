/**
 * 2D labelmaps: masks of an asset-level labelmap task lie on the pixel grid of one image
 * (`specs/geometry/volume-v1.md` §6, 2D targets) and show over it in the stack viewer, under the
 * strict Content Security Policy:
 *
 * - a processor proposal on a PNG (written and signed as the registered processor does) shows on
 *   request at exactly the pixels it marks, in its labels' colours, with its segments listed;
 *   the opacity setting changes how it is drawn, and hiding it clears it;
 * - the reader's own saved 2D mask shows at once, and "Show my mask" hides it;
 * - a proposal whose mask is on another grid is refused (`geometry`), and nothing else breaks.
 *
 * And painting them: the brush (sized in pixels on a picture), the brush within a value range and the
 * eraser paint the reader's mask of the image on screen, undo and redo walk the strokes, and the
 * mask is there after a reload and on the server; a proposal's mask is taken as the start of the
 * reader's, edited and submitted; and a 2D stroke survives a closed tab, a crash, going offline
 * and a Lock (the autosave matrix).
 */
import { type BrowserContext, expect, type Locator, type Page, test } from "@playwright/test";
import {
  pixelGeometry,
  readLabelmap,
  writeLabelmap,
} from "../../../packages/cornerstone/src/labelmapFile.ts";
import { ORIENTATION_PNG, orientationPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  accountMenu,
  annotate,
  annotating,
  expectSynced,
  showTask,
  signInWithOtp,
  submitByLeaving,
  unlockAgain,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import {
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  strictCsp,
  viewerHook,
} from "./viewer.ts";

const LABELMAP = "ygg.segmentation.labelmap@1";
const LESION = "#E5484D";
const SCAR = "#30A46C";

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
      id: "lesion",
      name: "Lesion mask",
      type: LABELMAP,
      level: "asset",
      modality: "photo",
      config: {
        labels: [
          { id: "lesion", name: "Lesion", color: LESION },
          { id: "scar", name: "Scar", color: SCAR },
        ],
      },
    },
    {
      id: "outline",
      name: "Outline",
      type: LABELMAP,
      level: "asset",
      modality: "photo",
      config: { labels: [{ id: "lesion", name: "Lesion", color: LESION }] },
    },
  ],
  processors: [
    {
      id: "segmenter",
      trigger: "manual",
      access: "per-job",
      outputs: [
        { output: "lesion", task: "lesion" },
        { output: "outline", task: "outline" },
      ],
    },
  ],
});

const DESCRIPTOR = {
  id: "ygg.segmenter",
  version: "1.0.0",
  name: "Segmenter",
  inputs: { level: "series", modalities: ["ygg.image2d@1"] },
  outputs: [
    { id: "lesion", type: LABELMAP, labels: ["lesion", "scar"] },
    { id: "outline", type: LABELMAP, labels: ["lesion"] },
  ],
  triggers: ["manual"],
  access: "per-job",
};

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";

const { width, height }: { width: number; height: number } = ORIENTATION_PNG;

const viewerState = (page: Page) =>
  expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });
/** Pixels of the picture: its red marker (top left), its blue one (top right), the middle. */
/** Hides a processor's proposal, which shows by default. */
async function hideProposal(proposal: Locator): Promise<void> {
  const show = proposal.locator('[data-guide="labelmap-proposal-show"]');
  await expect(show).toHaveAttribute("aria-pressed", "true");
  await show.click();
  await expect(show).toHaveAttribute("aria-pressed", "false");
}

const RED: [number, number] = [4, 3];
const BLUE: [number, number] = [width - 5, 3];
const MIDDLE: [number, number] = [width / 2, height / 2];
const BOTTOM: [number, number] = [4, height - 3];

/** A mask on the picture's pixel grid: `value` wherever `inside(x, y)`. */
function mask(
  marks: readonly [(x: number, y: number) => boolean, number][],
  w = width,
  h = height,
) {
  const voxels = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (const [inside, value] of marks) if (inside(x, y)) voxels[x + w * y] = value;
    }
  }
  return writeLabelmap({ geometry: pixelGeometry(w, h), voxels });
}

const hex = (color: string) =>
  [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16)) as [number, number, number];

/** Expects the mask layer at `pixel` to be `color` (or clear, for null) at about `alpha`. */
async function expectMask(
  page: Page,
  seriesId: string,
  pixel: [number, number],
  color: string | null,
  alpha?: number,
) {
  const hook = viewerHook(page, seriesId);
  if (color === null) {
    await expect
      .poll(async () => (await hook.labelmapImage(pixel))[3], { message: "clear" })
      .toBe(0);
    return;
  }
  await expect
    .poll(async () => (await hook.labelmapImage(pixel))[3], { message: `${color} drawn` })
    .toBeGreaterThan(0);
  const [r, g, b, a] = await hook.labelmapImage(pixel);
  // The canvas stores premultiplied colour: the channels come back within a step or two.
  const [er, eg, eb] = hex(color);
  for (const [actual, expected] of [
    [r, er],
    [g, eg],
    [b, eb],
  ] as const) {
    expect(Math.abs(actual - expected), `${color} at ${pixel}`).toBeLessThanOrEqual(3);
  }
  if (alpha !== undefined) expect(Math.abs(a - alpha), `alpha at ${pixel}`).toBeLessThanOrEqual(1);
}

test("2D labelmaps: a processor's mask and the reader's on a PNG, segments, opacity and visibility", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    // The reload asks for the session before the keys are unlocked again.
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);

  const { project, sites } = await FreshProject.createActive("labelmap2d", MANIFEST, ["Modena"]);
  await project.registerProcessor("segmenter", DESCRIPTOR);
  const site = sites.get("Modena") ?? "";
  const { series } = await project.createSeries(site, "IMG-001", "photo", "ygg.image2d@1");
  const image = await project.uploadAsset(series, orientationPng(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width, height },
  });
  const target = { kind: "asset" as const, id: image };
  const pixelPayload = (asset: string, segments: { value: number; label: string }[]) => ({
    body: { mask: { asset, encoding: "nifti+gzip" }, segments },
    selector: { space: "pixel" },
  });
  // The processor's proposal: lesion (value 4) over the red marker, scar (9) over the blue one.
  const proposal = await project.propose(
    test.info().outputPath("proposal.json"),
    "lesion@1",
    LABELMAP,
    series,
    await mask([
      [(x, y) => x < 12 && y < 8, 4],
      [(x, y) => x >= width - 12 && y < 8, 9],
    ]),
    (asset) =>
      pixelPayload(asset, [
        { value: 4, label: "lesion" },
        { value: 9, label: "scar" },
      ]),
    target,
  );
  // Another task's, on a turned grid (height × width): readers refuse it.
  const turned = await project.propose(
    test.info().outputPath("turned.json"),
    "outline@1",
    LABELMAP,
    series,
    await mask([[(x, y) => x < 4 && y < 4, 1]], height, width),
    (asset) => pixelPayload(asset, [{ value: 1, label: "lesion" }]),
    target,
  );

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-workspace"]').click();
  await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
  for (const kind of ["patient", "study", "group"]) {
    const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
  }
  await page.locator('[data-guide="worklist-series"]').first().click();
  await viewerState(page);
  expect(new URL(page.url()).searchParams.get("item")).toBe(series);
  await annotate(page);
  await viewerState(page);
  const field = page.locator('[data-guide="task-lesion"]');
  const proposals = field.locator('[data-guide="proposal"]');

  await test.step("the task offers the brush on the image, and lists the proposals", async () => {
    // The labels arm the brush (how it paints is the guide's to say).
    await expect(field.locator('[data-guide="labelmap-label-lesion"]')).toBeEnabled();
    await expect(field.locator('[data-guide="labelmap-unavailable"]')).toHaveCount(0);
    await expect(proposals).toHaveCount(1);
  });

  const first = field.locator(`[data-proposal="${proposal.annotationId}"]`);
  await test.step("a processor's 2D mask shows on its pixels with its segments", async () => {
    await expect(first).toHaveCount(1);
    // Shown at once, as every processor's proposal.
    await expect(first.locator('[data-guide="labelmap-proposal-show"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // Its classes, to keep or leave out when accepting it.
    const classes = first.locator('[data-guide="labelmap-proposal-classes"] li');
    await expect(classes).toHaveText(["Lesion", "Scar"]);
    // Others' masks: 0.55 × 0.8 of full opacity.
    await expectMask(page, series, RED, LESION, 112);
    await expectMask(page, series, BLUE, SCAR, 112);
    await expectMask(page, series, MIDDLE, null);
    await expectMask(page, series, BOTTOM, null);
    await expectNoViolations(page);
  });

  await test.step("the opacity setting redraws the mask; hiding it clears it", async () => {
    const opacity = field.getByRole("slider", { name: "Opacity" });
    await opacity.fill("100");
    await opacity.press("Tab");
    await expectMask(page, series, RED, LESION, 204);
    await opacity.fill("0");
    await opacity.press("Tab");
    await expectMask(page, series, RED, null);
    await opacity.fill("50");
    await opacity.press("Tab");
    await expectMask(page, series, RED, LESION, 102);
    await first.locator('[data-guide="labelmap-proposal-show"]').click();
    await expectMask(page, series, RED, null);
    await expectMask(page, series, BLUE, null);
  });

  await test.step("a mask on another pixel grid is refused", async () => {
    await showTask(page, "Outline");
    const other = page
      .locator('[data-guide="task-outline"]')
      .locator(`[data-proposal="${turned.annotationId}"]`);
    await expect(other.locator('[data-guide="labelmap-proposal-unreadable"]')).toHaveText(
      "Mask unreadable (geometry).",
    );
    await expectMask(page, series, RED, null);
    await other.locator('[data-guide="labelmap-proposal-show"]').click();
  });

  await test.step("the reader's own 2D mask shows at once; Show my mask hides it", async () => {
    // A mask the reader saved (from another device): scar along the bottom rows.
    const own = await project.uploadAsset(
      series,
      await mask([[(_x, y) => y >= height - 4, 2]]),
      { kind: "asset", format: "nifti", mediaType: "application/gzip" },
      "derived",
    );
    await project.annotate(
      "lesion@1",
      LABELMAP,
      target,
      pixelPayload(own, [{ value: 2, label: "scar" }]),
      [own],
    );
    await page.reload();
    await unlockHere(page);
    await viewerState(page);
    // A reload opens the first task not done; the mask's is. The proposal was there when the
    // reader made their own mask: that one alone shows.
    await showTask(page, "Lesion mask");
    await expect(first.locator('[data-guide="labelmap-proposal-show"]')).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await expect(field.locator('[data-guide="labelmap-painted"] [data-painted]')).toHaveAttribute(
      "data-label",
      "scar",
    );
    // The reader's own masks are drawn at the opacity itself (50 % now, kept on this device).
    await expectMask(page, series, BOTTOM, SCAR, 128);
    await expectMask(page, series, RED, null);
    const visible = field.locator('[data-guide="labelmap-visible"]');
    await expect(visible).toHaveAttribute("aria-pressed", "true");
    await visible.click();
    await expectMask(page, series, BOTTOM, null);
    await visible.click();
    await expectMask(page, series, BOTTOM, SCAR, 128);
    await expectNoViolations(page);
  });

  await test.step("no Blob, File, object URL, CSP violation or error", async () => {
    expect(await leaks(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
});

// --- Painting ---------------------------------------------------------------------------

/** The reader's own masks: drawn at the default opacity, 0.55. */
const OWN = 140;

/** A project with the manifest and one PNG series; returns the series, image and processor. */
async function paintProject(label: string) {
  const { project, sites } = await FreshProject.createActive(label, MANIFEST, ["Modena"]);
  await project.registerProcessor("segmenter", DESCRIPTOR);
  const { series } = await project.createSeries(
    sites.get("Modena") ?? "",
    "IMG-001",
    "photo",
    "ygg.image2d@1",
  );
  const image = await project.uploadAsset(series, orientationPng(), {
    kind: "asset",
    format: "png",
    mediaType: "image/png",
    image: { width, height },
  });
  return { project, series, image };
}

/** Opens the workspace of `series` by URL and unlocks it in place. */
async function openWorkspace(page: Page, project: FreshProject, series: string) {
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${series}`));
  await unlockHere(page);
  await viewerState(page);
}

/** Arms `task`'s label `label` (unless armed) in `mode`. */
async function arm(page: Page, task: string, label: string, mode = "brush") {
  // Toggle buttons of a single-selection group are radios.
  const labelButton = page.locator(
    `[data-guide="task-${task}"] [data-guide="labelmap-label-${label}"]`,
  );
  if ((await labelButton.getAttribute("aria-checked")) !== "true") await labelButton.click();
  // The brush's modes are the toolbar's toggles.
  const modeButton = page.locator(`[data-guide="palette-brush-${mode}"]`);
  if ((await modeButton.getAttribute("aria-pressed")) !== "true") await modeButton.click();
}

/** A stroke through image pixels `pixels` (one click for one pixel). */
async function stroke(page: Page, series: string, ...pixels: [number, number][]) {
  const hook = viewerHook(page, series);
  const [first, ...rest] = pixels;
  if (!first) return;
  const [x, y] = await hook.clientPointOfImage(first);
  await page.mouse.move(x, y);
  await expect(page.locator('[data-guide="labelmap-brush"]').first()).toBeVisible();
  await page.mouse.down();
  for (const pixel of rest) {
    const [px, py] = await hook.clientPointOfImage(pixel);
    await page.mouse.move(px, py, { steps: 4 });
  }
  await page.mouse.up();
}

/** Sets the brush diameter in the field of `task`. */
async function brushSize(page: Page, task: string, size: number) {
  const input = page
    .locator(`[data-guide="task-${task}"]`)
    .getByRole("slider", { name: "Diameter" });
  await input.fill(String(size));
  await input.press("Tab");
}

/** The reader's saved mask of task `task` (its ID) on the image, read back from the server. */
async function savedMask(project: FreshProject, task: string) {
  const mine = (await project.annotationsOf({ task })).filter(
    ({ row }) => row.provenance.actor.kind === "user" && row.deletedAt === null,
  );
  const [annotation] = mine;
  if (!annotation) return null;
  const body = annotation.payload.body as { mask: { asset: string } };
  const { voxels } = await readLabelmap(
    await project.readAsset(body.mask.asset),
    pixelGeometry(width, height),
  );
  return { annotation, at: ([x, y]: [number, number]) => voxels[x + width * y] ?? 0 };
}

test("2D labelmaps: paint, within a range, erase, undo, reload; start from a proposal, edit, submit", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);

  const { project, series, image } = await paintProject("paint2d");
  const target = { kind: "asset" as const, id: image };
  // The processor's outline: the red marker.
  const proposal = await project.propose(
    test.info().outputPath("outline.json"),
    "outline@1",
    LABELMAP,
    series,
    await mask([[(x, y) => x < 12 && y < 8, 3]]),
    (asset) => ({
      body: { mask: { asset, encoding: "nifti+gzip" }, segments: [{ value: 3, label: "lesion" }] },
      selector: { space: "pixel" },
    }),
    target,
  );
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await openWorkspace(page, project, series);
  const lesion = page.locator('[data-guide="task-lesion"]');

  await test.step("the brush is sized in pixels on a picture and paints the image's pixels", async () => {
    await arm(page, "lesion", "lesion");
    // No pixel spacing: the diameter is in pixels; and no slices to interpolate between.
    await expect(lesion.locator('[data-guide="labelmap-size"]')).toContainText("px");
    await expect(page.locator('[data-guide="palette-interpolate"]')).toBeDisabled();
    await brushSize(page, "lesion", 1);
    await stroke(page, series, MIDDLE);
    await expectMask(page, series, MIDDLE, LESION, OWN);
    await expectMask(page, series, [MIDDLE[0] + 1, MIDDLE[1]], null);
    // A stroke along row 20, three pixels across.
    await brushSize(page, "lesion", 3);
    await stroke(page, series, [10, 20], [20, 20]);
    for (const pixel of [
      [10, 20],
      [15, 21],
      [20, 19],
    ] as [number, number][]) {
      await expectMask(page, series, pixel, LESION, OWN);
    }
    await expectMask(page, series, [15, 23], null);
    await expectNoViolations(page);
  });

  await test.step("the brush within a value range paints only where the image's value lies in it", async () => {
    // The outline task's proposal covers these pixels: hidden, to see the reader's strokes alone.
    await showTask(page, "Outline");
    await hideProposal(
      page.locator(`[data-guide="task-outline"] [data-proposal="${proposal.annotationId}"]`),
    );
    await showTask(page, "Lesion mask");
    // Grey background (luma 128), not the red marker (87).
    await arm(page, "lesion", "scar");
    const range = lesion.locator('[data-guide="labelmap-range"]');
    await range.locator('[data-guide="labelmap-ranged"]').click();
    await expect(range.getByRole("checkbox", { name: "Value range only" })).toBeChecked();
    await range.getByRole("textbox", { name: "From value" }).fill("120");
    await range.getByRole("textbox", { name: "To value" }).fill("140");
    await range.getByRole("textbox", { name: "To value" }).press("Tab");
    await brushSize(page, "lesion", 9);
    await stroke(page, series, [12, 8]);
    await expectMask(page, series, [13, 9], SCAR, OWN);
    await expectMask(page, series, [12, 8], SCAR, OWN);
    await expectMask(page, series, [11, 7], null);
    await expectMask(page, series, [10, 6], null);
    // The value under the pointer: a picture's, without a unit.
    await expect(range.locator('[data-guide="labelmap-pointer-value"]')).toHaveText("128");
    // Off again: the brush paints every pixel.
    await range.locator('[data-guide="labelmap-ranged"]').click();
    await expect(range.getByRole("textbox", { name: "From value" })).toHaveCount(0);
  });

  await test.step("the eraser clears pixels; undo and redo walk the strokes", async () => {
    await arm(page, "lesion", "lesion", "eraser");
    await brushSize(page, "lesion", 1);
    await stroke(page, series, [15, 20]);
    await expectMask(page, series, [15, 20], null);
    await expectMask(page, series, [14, 20], LESION, OWN);
    await page.keyboard.press("ControlOrMeta+z");
    await expectMask(page, series, [15, 20], LESION, OWN);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expectMask(page, series, [15, 20], null);
    await expectSynced(page);
  });

  await test.step("after a reload the mask is there, and on the server", async () => {
    await page.reload();
    await unlockHere(page);
    await viewerState(page);
    const painted = lesion.locator('[data-guide="labelmap-painted"] [data-painted]');
    await expect(painted).toHaveCount(2);
    await expect(painted.first()).toHaveAttribute("data-label", "lesion");
    await expect(painted.last()).toHaveAttribute("data-label", "scar");
    await expectMask(page, series, MIDDLE, LESION, OWN);
    await expectMask(page, series, [14, 20], LESION, OWN);
    await expectMask(page, series, [15, 20], null);
    await expectMask(page, series, [13, 9], SCAR, OWN);
    const saved = await savedMask(project, "lesion");
    expect(saved?.annotation.row.target).toEqual(target);
    expect(saved?.annotation.payload).toMatchObject({ selector: { space: "pixel" } });
    expect(saved?.at(MIDDLE)).toBe(1);
    expect(saved?.at([14, 20])).toBe(1);
    expect(saved?.at([15, 20])).toBe(0);
    expect(saved?.at([13, 9])).toBe(2);
    expect(saved?.at([11, 7])).toBe(0);
  });

  await test.step("start from the proposal's mask, edit it, submit", async () => {
    // One task at a time: the outline's page.
    await showTask(page, "Outline");
    const outline = page.locator('[data-guide="task-outline"]');
    const row = outline.locator(`[data-proposal="${proposal.annotationId}"]`);
    await row.locator('[data-guide="labelmap-proposal-accept"]').click();
    await expectSynced(page);
    await expectMask(page, series, RED, LESION, OWN);
    // Edit: erase a corner of it, paint a pixel outside it.
    await arm(page, "outline", "lesion", "eraser");
    await stroke(page, series, [0, 0]);
    await arm(page, "outline", "lesion", "brush");
    await stroke(page, series, [30, 4]);
    await expectMask(page, series, [0, 0], null);
    await expectMask(page, series, [30, 4], LESION, OWN);
    // Leaving annotation mode saves the strokes, then submits both masks.
    await submitByLeaving(page, { stay: true });
    await expect
      .poll(async () => (await savedMask(project, "outline"))?.annotation.row.status, {
        timeout: 30_000,
      })
      .toBe("submitted");
    await expect
      .poll(async () => (await savedMask(project, "lesion"))?.annotation.row.status, {
        timeout: 30_000,
      })
      .toBe("submitted");
    const saved = await savedMask(project, "outline");
    expect(saved?.annotation.row.provenance.derivedFrom).toEqual([proposal.annotationId]);
    expect(saved?.at(RED)).toBe(1);
    expect(saved?.at([0, 0])).toBe(0);
    expect(saved?.at([30, 4])).toBe(1);
    await expectNoViolations(page);
  });

  await test.step("no Blob, File, object URL, CSP violation or error", async () => {
    expect(await leaks(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
});

/** A drag through image pixels `pixels`: a fill mode's outline. */
async function drag(page: Page, series: string, ...pixels: [number, number][]) {
  const hook = viewerHook(page, series);
  const [first, ...rest] = pixels;
  if (!first) return;
  const [x, y] = await hook.clientPointOfImage(first);
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (const pixel of rest) {
    const [px, py] = await hook.clientPointOfImage(pixel);
    await page.mouse.move(px, py, { steps: 4 });
  }
  await expect(page.locator('[data-guide="labelmap-fill-outline"]').first()).toBeVisible();
  await page.mouse.up();
  await expect(page.locator('[data-guide="labelmap-fill-outline"]').first()).toBeHidden();
}

test("2D labelmaps: rectangle, circle and lasso fills; each label shown or hidden at its opacity", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);

  const { project, series } = await paintProject("fill2d");
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await openWorkspace(page, project, series);
  const lesion = page.locator('[data-guide="task-lesion"]');

  await test.step("a rectangle fills the pixels between its corners", async () => {
    await arm(page, "lesion", "lesion", "rectangle");
    await expect(lesion.getByRole("slider", { name: "Diameter" })).toHaveCount(0);
    await drag(page, series, [20, 10], [26, 13], [30, 16]);
    for (const pixel of [
      [21, 11],
      [25, 13],
      [29, 15],
    ] as [number, number][]) {
      await expectMask(page, series, pixel, LESION, OWN);
    }
    await expectMask(page, series, [18, 13], null);
    await expectMask(page, series, [25, 18], null);
    await expectNoViolations(page);
  });

  await test.step("a circle fills around its centre; a lasso fills inside its path", async () => {
    await arm(page, "lesion", "scar", "circle");
    await drag(page, series, [45, 16], [49, 16]);
    await expectMask(page, series, [45, 16], SCAR, OWN);
    await expectMask(page, series, [45, 19], SCAR, OWN);
    await expectMask(page, series, [48, 19], null);
    await arm(page, "lesion", "scar", "lasso");
    // A triangle with its right angle at the bottom left.
    await drag(page, series, [4, 14], [4, 28], [18, 28], [4, 14]);
    await expectMask(page, series, [6, 25], SCAR, OWN);
    await expectMask(page, series, [15, 17], null);
    // Undo takes back the lasso alone.
    await page.keyboard.press("ControlOrMeta+z");
    await expectMask(page, series, [6, 25], null);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expectMask(page, series, [6, 25], SCAR, OWN);
    await expectSynced(page);
    const saved = await savedMask(project, "lesion");
    expect(saved?.at([25, 13])).toBe(1);
    expect(saved?.at([18, 13])).toBe(0);
    expect(saved?.at([45, 16])).toBe(2);
    expect(saved?.at([6, 25])).toBe(2);
    expect(saved?.at([15, 17])).toBe(0);
  });

  await test.step("each label can be hidden, or drawn at its own share of the opacity", async () => {
    await lesion.locator('[data-guide="label-display"]').click();
    const dialog = page.getByRole("dialog", { name: "Label display" });
    const lesionRow = dialog.locator('[data-guide="label-display-row"][data-label="lesion"]');
    const scarRow = dialog.locator('[data-guide="label-display-row"][data-label="scar"]');
    // React Aria checkboxes: the label takes the click for the visually hidden input.
    await lesionRow.getByText("Lesion", { exact: true }).click();
    await expect(lesionRow.getByRole("checkbox", { name: "Lesion" })).not.toBeChecked();
    await expectMask(page, series, [25, 13], null);
    await expectMask(page, series, [45, 16], SCAR, OWN);
    const share = scarRow.getByRole("slider", { name: "Opacity of Scar" });
    await share.fill("50");
    await share.press("Tab");
    await expectMask(page, series, [45, 16], SCAR, 70);
    await expectNoViolations(page);
    await page.keyboard.press("Escape");
    // Arming a hidden label shows it again.
    await arm(page, "lesion", "lesion", "brush");
    await expectMask(page, series, [25, 13], LESION, OWN);
  });

  await test.step("no Blob, File, object URL, CSP violation or error", async () => {
    expect(await leaks(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
});

/**
 * The autosave matrix for a 2D stroke: each scenario paints its own pixel and then, without
 * waiting for the upload, (a) closes the page without `beforeunload`, (b) crashes it, (c) goes
 * offline and reloads, or (d) locks. After reopening the stroke is on screen and on the server.
 */
test.describe("2D strokes autosave", () => {
  test.describe.configure({ mode: "serial" });
  let project: FreshProject;
  let series = "";

  test.beforeAll(async () => {
    ({ project, series } = await paintProject("autosave2d"));
  });

  const watch = async (context: BrowserContext) => {
    const errors: string[] = [];
    await context.addInitScript(instrumentPlaintext);
    await context.addInitScript(enableViewerHooks);
    context.on("page", (page) => page.on("pageerror", (error) => errors.push(error.message)));
    return errors;
  };
  const enter = async (page: Page) => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await openWorkspace(page, project, series);
  };
  const paintAt = async (page: Page, pixel: [number, number]) => {
    await arm(page, "lesion", "lesion");
    await stroke(page, series, pixel);
    await expectMask(page, series, pixel, LESION, OWN);
  };
  /** Holds back the mask's upload: its asset slots fail as a lost connection would. */
  const holdUploads = (page: Page) =>
    page.route(
      (url) => /^\/v1\/projects\/[^/]+\/assets$/.test(url.pathname),
      (route) => (route.request().method() === "POST" ? route.abort() : route.fallback()),
    );
  const strokeIsBack = async (page: Page, pixel: [number, number]) => {
    await expectMask(page, series, pixel, LESION, OWN);
    await expectSynced(page);
    await expect
      .poll(async () => (await savedMask(project, "lesion"))?.at(pixel), {
        message: "the server's mask holds the stroke",
        timeout: 30_000,
      })
      .toBe(1);
    expect(await leaks(page)).toEqual([]);
  };
  /** About a second after a stroke: what the device draft may take, the upload not. */
  const draftTime = (page: Page) => page.waitForTimeout(1200);

  test("(a) closing the page without beforeunload keeps the stroke", async ({ context, page }) => {
    test.setTimeout(150_000);
    const errors = await watch(context);
    await enter(page);
    await holdUploads(page);
    await paintAt(page, [10, 12]);
    await draftTime(page);
    await page.close({ runBeforeUnload: false });
    const next = await context.newPage();
    await openWorkspace(next, project, series);
    await strokeIsBack(next, [10, 12]);
    expect(errors).toEqual([]);
  });

  test("(b) a crashed tab keeps the stroke", async ({ context, page }) => {
    test.setTimeout(150_000);
    const errors = await watch(context);
    await enter(page);
    await holdUploads(page);
    await paintAt(page, [20, 12]);
    await draftTime(page);
    const cdp = await context.newCDPSession(page);
    const crashed = page.waitForEvent("crash");
    void cdp.send("Page.crash").catch(() => {});
    await crashed;
    await page.close().catch(() => {});
    const next = await context.newPage();
    await openWorkspace(next, project, series);
    await strokeIsBack(next, [20, 12]);
    expect(errors).toEqual([]);
  });

  test("(c) offline, then reloaded, keeps the stroke", async ({ context, page }) => {
    test.setTimeout(150_000);
    const errors = await watch(context);
    await enter(page);
    // The saved mask (earlier scenarios' strokes) is read before the connection goes.
    await expect(
      page.locator('[data-guide="task-lesion"] [data-guide="labelmap-task"]'),
    ).toHaveAttribute("data-mask", "ready", { timeout: 30_000 });
    await context.setOffline(true);
    await paintAt(page, [30, 12]);
    await draftTime(page);
    await page.reload().catch(() => {});
    await context.setOffline(false);
    await openWorkspace(page, project, series);
    await strokeIsBack(page, [30, 12]);
    expect(errors).toEqual([]);
  });

  test("(d) Lock keeps the stroke", async ({ context, page }) => {
    test.setTimeout(150_000);
    const errors = await watch(context);
    await enter(page);
    await paintAt(page, [40, 12]);
    await accountMenu(page, project.admin.email, "Lock");
    await unlockAgain(page);
    await viewerState(page);
    await strokeIsBack(page, [40, 12]);
    expect(errors).toEqual([]);
  });
});
