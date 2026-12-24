/**
 * A cone-beam CT as large as those of version 3 (551 × 551 × 650 voxels, stored unsigned with an
 * intercept of -1000): it opens beside its mask, shows and tells the file's Hounsfield values, is
 * painted, saved on its own geometry and shown again after a reload. The slices repeat, so the
 * file is small; in the page it is as large as a patient's.
 *
 * A scan the page or the graphics card has no room for says so, with its size and what to do.
 */
import { once } from "node:events";
import { createGzip } from "node:zlib";
import { expect, type Page, test } from "@playwright/test";
import { readLabelmap } from "../../../packages/cornerstone/src/labelmapFile.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  expectSynced,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import type { Point3 } from "./phantom.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, volumeHook } from "./viewer.ts";

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    { id: "cbct", plugin: "ygg.volume@1", name: "CBCT", formats: ["nifti"], layout: "mpr" },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "canal",
      name: "Canal",
      type: "ygg.segmentation.labelmap@1",
      level: "series",
      modality: "cbct",
      config: { labels: [{ id: "left", name: "Left", color: "#E5484D" }] },
    },
  ],
});

type Size = readonly [number, number, number];

/** How a file stores its Hounsfield values. */
interface Storage {
  readonly datatype: 4 | 512;
  readonly intercept: number;
}

const AIR = -1000;
const TISSUE = 40;
const BONE = 1500;

/** Air, soft tissue in the middle half of each slice, and bone in its middle tenth. */
function hounsfield([I, J]: Size, i: number, j: number): number {
  const off = Math.max(Math.abs(i / I - 0.5), Math.abs(j / J - 0.5));
  return off < 0.05 ? BONE : off < 0.25 ? TISSUE : AIR;
}

/** A gzipped NIfTI-1 file of `size` voxels of 1 mm whose slices are all the same. */
async function scan(size: Size, { datatype, intercept }: Storage): Promise<Uint8Array> {
  const [I, J, K] = size;
  const header = new DataView(new ArrayBuffer(352));
  header.setInt32(0, 348, true);
  for (const [n, value] of [3, I, J, K, 1, 1, 1, 1].entries()) {
    header.setInt16(40 + 2 * n, value, true);
    header.setFloat32(76 + 4 * n, 1, true);
  }
  header.setInt16(70, datatype, true);
  header.setInt16(72, 16, true);
  header.setFloat32(108, 352, true);
  header.setFloat32(112, 1, true);
  header.setFloat32(116, intercept, true);
  header.setUint32(344, 0x6e2b3100);
  const slice = new Uint16Array(I * J);
  // The bits an int16 or a uint16 has for the value.
  for (let n = 0; n < slice.length; n++) {
    slice[n] = hounsfield(size, n % I, Math.floor(n / I)) - intercept;
  }
  const gzip = createGzip();
  const parts: Buffer[] = [];
  gzip.on("data", (part: Buffer) => parts.push(part));
  const done = once(gzip, "end");
  gzip.write(new Uint8Array(header.buffer));
  for (let k = 0; k < K; k++) {
    if (!gzip.write(new Uint8Array(slice.buffer))) await once(gzip, "drain");
  }
  gzip.end();
  await done;
  return new Uint8Array(Buffer.concat(parts));
}

/** A project whose one series is `file`, open in the workspace's annotation mode. */
async function open(page: Page, file: Uint8Array) {
  const { project, sites } = await FreshProject.createActive("bigvol", MANIFEST, ["Modena"]);
  const site = sites.get("Modena") ?? "";
  const { series } = await project.createSeries(site, "CBCT-1", "cbct", "ygg.volume@1");
  await project.uploadAsset(series, file, {
    kind: "asset",
    format: "nifti",
    mediaType: "application/gzip",
  });
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${series}`));
  await unlockHere(page);
  return { project, series };
}

/** The world position (LPS mm) of a voxel of `scan`: RAS spacing 1 from a zero origin. */
const world = ([i, j, k]: Size): Point3 => [-i, -j, k];

const SIZE: Size = [551, 551, 650];

test("a large cone-beam CT opens, is painted, saved and shown again", async ({ page }) => {
  test.setTimeout(420_000);
  await page.addInitScript(enableViewerHooks);
  const { project, series } = await open(
    page,
    await scan(SIZE, { datatype: 512, intercept: -1000 }),
  );
  const [I, J, K] = SIZE;
  const hook = volumeHook(page, series);
  const canal = page.locator('[data-guide="task-canal"]');
  const shown = async () => {
    await expect(page.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
      "data-loaded",
      "true",
      { timeout: 120_000 },
    );
  };
  await shown();
  // The slice the axial plane opens on.
  const k = Math.round((await hook.focalPoint("axial"))[2]);
  expect(Math.abs(k - K / 2)).toBeLessThanOrEqual(1);
  const middle = [I >> 1, J >> 1, k] as const;

  await test.step("the planes show the file's values", async () => {
    // A CT opens on its whole range.
    expect(await hook.voi("axial")).toEqual({ lower: AIR, upper: BONE });
    const grey = (value: number) => (255 * (value - AIR)) / (BONE - AIR);
    for (const [i, value] of [
      [middle[0], BONE],
      [Math.round(I * 0.35), TISSUE],
      [Math.round(I * 0.1), AIR],
    ] as const) {
      const [r] = (await hook.sampleWorld("axial", world([i, middle[1], middle[2]]))).rgb;
      expect(Math.abs(r - grey(value)), `${r} for ${value} HU`).toBeLessThanOrEqual(2);
    }
  });

  await test.step("a stroke is painted, and saved on the scan's geometry", async () => {
    await canal.locator('[data-guide="labelmap-label-left"]').click();
    // The value under the pointer is told while the brush keeps to a range.
    await canal.locator('[data-guide="labelmap-ranged"]').click();
    for (const [i, value] of [
      [Math.round(I * 0.35), TISSUE],
      [middle[0], BONE],
    ] as const) {
      const [x, y] = await hook.clientPoint("axial", world([i, middle[1], middle[2]]));
      await page.mouse.move(x, y);
      const told = canal.locator('[data-guide="labelmap-pointer-value"]');
      await expect(told).toHaveText(new RegExp(`^${value.toLocaleString("en-GB")} HU$`));
    }
    await page.mouse.down();
    await page.mouse.up();
    await expect
      .poll(async () => (await hook.labelmapSample("axial", world(middle)))[3], {
        timeout: 60_000,
      })
      .toBeGreaterThan(100);
    await expectSynced(page, 120_000);
    const [mine] = await project.annotationsOf({ task: "canal" });
    const body = mine?.payload.body as { mask: { asset: string } } | undefined;
    const { geometry, voxels } = await readLabelmap(
      await project.readAsset(body?.mask.asset ?? ""),
    );
    expect(geometry.dimensions).toEqual([...SIZE]);
    expect(geometry.origin.map((value) => value + 0)).toEqual([0, 0, 0]);
    expect(voxels[middle[0] + I * (middle[1] + J * middle[2])]).toBe(1);
  });

  await test.step("after a reload the mask is where it was painted", async () => {
    await page.reload();
    await unlockHere(page);
    await shown();
    await expect
      .poll(async () => (await hook.labelmapSample("axial", world(middle)))[3], {
        timeout: 60_000,
      })
      .toBeGreaterThan(100);
  });
});

/** Reports the graphics card as one drawing 3D textures of at most 256 voxels a side. */
function smallCard(): void {
  const { getParameter } = WebGL2RenderingContext.prototype;
  WebGL2RenderingContext.prototype.getParameter = function (name) {
    return name === this.MAX_3D_TEXTURE_SIZE ? 256 : getParameter.call(this, name);
  };
}

/** Refuses 3D textures of more than 256 kB, as Chromium does those of more than 1 GiB. */
function smallTextures(): void {
  const { texStorage3D } = WebGL2RenderingContext.prototype;
  WebGL2RenderingContext.prototype.texStorage3D = function (target, levels, format, w, h, d) {
    // More levels than a texture has: refused with INVALID_OPERATION and no storage.
    const refused = w * h * d > 2 ** 18;
    texStorage3D.call(this, target, refused ? 32 : levels, format, w, h, d);
  };
}

/** Reports a graphics card without memory for 3D textures. */
function fullCard(): void {
  let refused = false;
  const { getError, texStorage3D } = WebGL2RenderingContext.prototype;
  WebGL2RenderingContext.prototype.texStorage3D = function (...args) {
    refused = true;
    texStorage3D.apply(this, args);
  };
  WebGL2RenderingContext.prototype.getError = function () {
    if (!refused) return getError.call(this);
    refused = false;
    return this.OUT_OF_MEMORY;
  };
}

for (const { name, card, says, retry } of [
  { name: "wider than the graphics card draws", card: smallCard, says: "graphics card", retry: 0 },
  {
    name: "of more bytes than a texture holds",
    card: smallTextures,
    says: "graphics card",
    retry: 0,
  },
  { name: "without memory on the graphics card", card: fullCard, says: "enough memory", retry: 1 },
]) {
  test(`a scan ${name} says so, with its size`, async ({ page }) => {
    await page.addInitScript(card);
    await open(page, await scan([300, 40, 30], { datatype: 4, intercept: 0 }));
    const said = page.locator('[data-guide="volume-viewer"]').getByRole("alert");
    await expect(said).toContainText(says, { timeout: 60_000 });
    await expect(said).toContainText("300 × 40 × 30 voxels");
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(retry);
  });
}
