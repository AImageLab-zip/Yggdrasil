/**
 * Pictures larger than one WebGL texture (`packages/cornerstone/src/largeImage.ts`): shown rather
 * than black, their stored pixels on screen once zoomed in, shapes and masks in the stored
 * image's own pixels, whatever the file's samples and orientation. The pictures are long strips,
 * so they are quick to decode: only their longer side counts.
 */
import { expect, type Page, test } from "@playwright/test";
import { pixelGeometry, readLabelmap } from "../../../packages/cornerstone/src/labelmapFile.ts";
import { synthPng } from "../../../scripts/seed/synthetic.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  expectSynced,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [{ id: "photo", plugin: "ygg.image2d@1", name: "Crops", formats: ["png"] }],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "cells",
      name: "Cells",
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "photo",
      config: { labels: [{ id: "glia", name: "Glia", color: "#0091FF" }] },
    },
  ],
});

/** Reports `limit` as the graphics card's largest texture, and records the largest one uploaded. */
function limitTextures(limit: number): void {
  const page = globalThis as { __largestTexture?: number };
  page.__largestTexture = 0;
  const { getParameter } = WebGL2RenderingContext.prototype;
  WebGL2RenderingContext.prototype.getParameter = function (name) {
    return name === this.MAX_TEXTURE_SIZE ? limit : getParameter.call(this, name);
  };
  for (const [method, at] of [
    ["texImage2D", 3],
    ["texStorage2D", 3],
  ] as const) {
    const upload = WebGL2RenderingContext.prototype[method] as (...args: unknown[]) => void;
    (WebGL2RenderingContext.prototype as unknown as Record<string, unknown>)[method] = function (
      ...args: unknown[]
    ) {
      const side = args.length > at + 1 ? Math.max(Number(args[at]), Number(args[at + 1])) : 0;
      if (side > (page.__largestTexture ?? 0)) page.__largestTexture = side;
      return upload.apply(this, args);
    };
  }
}

type Rgb = [number, number, number];

/** Broad bands along the strip, and over its middle columns one pixel red, the next blue. */
const STRIPE = 40;
const picture =
  (width: number) =>
  (x: number): Rgb =>
    Math.abs(x - width / 2) < STRIPE
      ? x % 2 === 0
        ? [250, 20, 20]
        : [20, 20, 250]
      : [60 + Math.floor((x * 160) / width), 200, 90];

const near = (actual: readonly number[], expected: readonly number[], by = 4) =>
  actual.every((value, n) => Math.abs(value - (expected[n] ?? 0)) <= by);

/** Zooms in on image pixel `at` until a pixel covers several of the screen's. */
async function zoomTo(page: Page, series: string, at: [number, number]): Promise<void> {
  const hook = viewerHook(page, series);
  await page.keyboard.down("Control");
  await expect(async () => {
    const [x, y] = await hook.clientPointOfImage(at);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -240);
    const [next] = await hook.clientPointOfImage([at[0] + 1, at[1]]);
    const [here] = await hook.clientPointOfImage(at);
    const [, below] = await hook.clientPointOfImage([at[0] + 1, at[1]]);
    expect(Math.hypot(next - here, below - y)).toBeGreaterThan(6);
  }).toPass({ timeout: 60_000, intervals: [50] });
  await page.keyboard.up("Control");
}

const CASES = [
  { name: "RGB, past this browser's own limit", limit: 0, width: 12_000, colourType: 2 as const },
  { name: "RGBA at a limit of 4096", limit: 4096, width: 5201, colourType: 6 as const },
  { name: "RGB turned by EXIF at 4096", limit: 4096, width: 5200, colourType: 2 as const, turn: 6 },
  { name: "RGB at a limit of 16384", limit: 16_384, width: 17_000, colourType: 2 as const },
];

for (const { name, limit, width, colourType, turn } of CASES) {
  test(`a picture larger than a texture is shown and painted: ${name}`, async ({ page }) => {
    test.setTimeout(150_000);
    const height = 120;
    if (limit > 0) await page.addInitScript(limitTextures, limit);
    await page.addInitScript(enableViewerHooks);
    const { project, sites } = await FreshProject.createActive("large", MANIFEST, ["Modena"]);
    const { series } = await project.createSeries(
      sites.get("Modena") ?? "",
      "CROP-1",
      "photo",
      "ygg.image2d@1",
    );
    const color = picture(width);
    await project.uploadAsset(
      series,
      synthPng({ width, height, colourType, bitDepth: 8 }, (x) =>
        colourType === 6 ? [...color(x), 255] : color(x),
      ),
      {
        kind: "asset",
        format: "png",
        mediaType: "image/png",
        image: { width, height, ...(turn && { orientation: turn }) },
      },
    );
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.goto(annotating(`/projects/${project.id}/workspace?item=${series}`));
    await unlockHere(page);
    const viewer = page.locator('[data-guide="stack-viewer"]');
    await expect(viewer).toHaveAttribute("data-state", "ready", { timeout: 60_000 });
    const hook = viewerHook(page, series);

    await test.step("it shows whole, reduced", async () => {
      for (const x of [Math.round(width * 0.1), Math.round(width * 0.9)]) {
        const { rgb } = await hook.sampleImage([x, 60]);
        expect(near(rgb, color(x)), `${rgb} at ${x}`).toBe(true);
      }
      if (limit > 0) {
        const largest = await page.evaluate(
          () => (globalThis as { __largestTexture?: number }).__largestTexture ?? 0,
        );
        expect(largest).toBeGreaterThan(1000);
        expect(largest).toBeLessThanOrEqual(Math.min(limit, 8192));
      }
    });

    const at: [number, number] = [width / 2 - ((width / 2) % 2), 61];
    await test.step("zoomed in, each stored pixel shows where it lies", async () => {
      await zoomTo(page, series, at);
      await expect
        .poll(async () => near((await hook.sampleImage(at)).rgb, color(at[0])))
        .toBe(true);
      const { rgb } = await hook.sampleImage([at[0] + 1, at[1]]);
      expect(near(rgb, color(at[0] + 1)), `${rgb}`).toBe(true);
    });

    await test.step("a one-pixel stroke changes that pixel of the full-size mask", async () => {
      await page.locator('[data-guide="labelmap-label-glia"]').click();
      const size = page.locator('[data-guide="labelmap-size"]');
      // The brush starts at a hundredth of the picture.
      await expect(size).toContainText(`${Math.round(width / 100)} px`);
      const slider = page.getByRole("slider", { name: "Diameter" });
      await expect(slider).toHaveAttribute("max", String(Math.round(width / 10)));
      await slider.fill("1");
      await slider.press("Tab");
      const [x, y] = await hook.clientPointOfImage(at);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.up();
      await expect.poll(async () => (await hook.labelmapImage(at))[3]).toBeGreaterThan(0);
      expect((await hook.labelmapImage([at[0] + 1, at[1]]))[3]).toBe(0);
      await expectSynced(page);
      const [mine] = await project.annotationsOf({ task: "cells" });
      const body = mine?.payload.body as { mask: { asset: string } } | undefined;
      const { voxels } = await readLabelmap(
        await project.readAsset(body?.mask.asset ?? ""),
        pixelGeometry(width, height),
      );
      expect([...voxels.keys()].filter((n) => voxels[n] !== 0)).toEqual([at[0] + width * at[1]]);
    });
  });
}

test("an image too large for a browser says so", async ({ page }) => {
  const { project, sites } = await FreshProject.createActive("huge", MANIFEST, ["Modena"]);
  const { series } = await project.createSeries(
    sites.get("Modena") ?? "",
    "CROP-1",
    "photo",
    "ygg.image2d@1",
  );
  // Refused by its size, before it is read.
  await project.uploadAsset(
    series,
    synthPng({ width: 8, height: 8, colourType: 2, bitDepth: 8 }, () => [0, 0, 0]),
    {
      kind: "asset",
      format: "png",
      mediaType: "image/png",
      image: { width: 40_000, height: 9000 },
    },
  );
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);
  const said = page.locator('[data-guide="stack-viewer"]').getByRole("alert");
  await expect(said).toContainText("too large for a browser", { timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
});
