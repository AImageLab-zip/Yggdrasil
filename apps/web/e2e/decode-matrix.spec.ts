/**
 * The decode matrix: every transfer syntax and photometric interpretation the DICOM
 * loader decodes, multi-frame instances, PNG and JPEG pictures of each colour type, bit depth and
 * coding, and every EXIF orientation (`matrix.ts`), uploaded through the real ingest and opened in
 * the viewer, which must decode each to the values its fixture holds. Then the pictures again with
 * WebCodecs' `ImageDecoder` hidden, as in a browser without it: the fallback decoders (our PNG
 * decoder, libjpeg-turbo in the DICOM decode worker) must give the same values. Everything runs
 * under the strict CSP, with no plaintext Blob, File, object URL or `data:` image.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { FreshProject } from "./fresh.ts";
import { checkPatientsFirst, signInWithOtp, unlockWithDeviceKey } from "./helpers.ts";
import {
  type DicomFixture,
  dicomMatrix,
  displayed,
  displayedSize,
  type Expected,
  HEIGHT,
  ORIENTED,
  orientationMatrix,
  pictureMatrix,
  WIDTH,
} from "./matrix.ts";
import {
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  strictCsp,
  viewerHook,
} from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "images",
      plugin: "ygg.image2d@1",
      name: "Images",
      formats: ["dicom", "png", "jpeg"],
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "single",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";

/** Init script: a browser without WebCodecs' `ImageDecoder` (Safari before 17, for one). */
function hideImageDecoder(): void {
  delete (globalThis as { ImageDecoder?: unknown }).ImageDecoder;
}

/**
 * Records page errors and console errors, but the signed-out 401 and dcmjs' note on implicit-VR
 * pixel data (its dictionary gives Pixel Data the VR "ox", "OB or OW", which it reads as OW):
 * a log line of a library, not an error.
 */
function recordErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const text = message.text();
    const expected =
      text.includes("status of 401 (Unauthorized)") || text === "Invalid vr type ox - using OW";
    if (message.type() === "error" && !expected) errors.push(text);
  });
  return errors;
}

async function prepare(page: Page, { decoder = true } = {}) {
  if (!decoder) await page.addInitScript(hideImageDecoder);
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);
}

/** Expands every patient and study of the worklist. */
async function expand(page: Page) {
  await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
  for (const kind of ["patient", "study", "group"]) {
    const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
  }
}

/** The series of patient `pseudonym`: the worklist searched for it (it is virtualized). */
async function seriesOf(page: Page, pseudonym: string): Promise<Locator> {
  await page.getByRole("searchbox", { name: "Search pseudonyms" }).fill(pseudonym);
  await expect(page.locator('[data-guide="worklist-patient"]')).toHaveCount(1);
  await expand(page);
  return page.locator('[data-guide="worklist-series"]').first();
}

/** Opens the series of `pseudonym` in the stack viewer and returns its hooks. */
async function open(page: Page, pseudonym: string) {
  await (await seriesOf(page, pseudonym)).click();
  await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });
  await expect(page).toHaveURL(/item=/);
  const id = new URL(page.url()).searchParams.get("item") ?? "";
  return viewerHook(page, id);
}

type Hook = ReturnType<typeof viewerHook>;

/** Shows image `index` of the stack (a render only happens when it changes). */
async function show(hook: Hook, index: number) {
  if ((await hook.index()) !== index) await hook.setIndex(index);
}

/** Checks each expected pixel's decoded values, frame by frame. */
async function expectValues(hook: Hook, expected: readonly Expected[], what: string) {
  for (const { pixel, frame: wanted, values, tolerance } of expected) {
    await show(hook, wanted);
    const found = await hook.imageValues(pixel);
    expect(found.length, `${what}: samples at ${pixel}`).toBe(values.length);
    for (const [i, value] of values.entries()) {
      expect(
        Math.abs((found[i] ?? Number.NaN) - value),
        `${what}, frame ${wanted}, pixel ${pixel}: ${found} near ${values}`,
      ).toBeLessThanOrEqual(tolerance);
    }
  }
}

/** The patient key of a fixture's folder or Patient ID (`SRC-<key>`), from a card's text. */
const keyOf = (source: string, keys: readonly string[]) =>
  keys.find((key) => new RegExp(`SRC-${key}(?![0-9])`).test(source));

test("every decode path, with and without ImageDecoder, under the strict CSP and without Blobs", async ({
  page,
}, testInfo) => {
  test.setTimeout(600_000);
  const errors = recordErrors(page);
  await prepare(page);

  const { project } = await FreshProject.createActive("decode", MANIFEST, ["Modena"]);
  const dicom = await dicomMatrix();
  const pictures = (await pictureMatrix()).map((fixture, i) => ({
    ...fixture,
    key: `P${String(i + 1).padStart(2, "0")}`,
  }));
  const oriented = (await orientationMatrix()).map((fixture) => ({
    ...fixture,
    key: `O${fixture.orientation}`,
  }));
  const root = testInfo.outputPath("matrix");
  const files: [string, Uint8Array][] = [
    ...dicom.map(({ key, file }): [string, Uint8Array] => [`SRC-${key}/image.dcm`, file]),
    ...[...pictures, ...oriented].map(({ key, name, file }): [string, Uint8Array] => [
      `SRC-${key}/${name}`,
      file,
    ]),
  ];
  for (const [name, bytes] of files) {
    mkdirSync(`${root}/${name.slice(0, name.indexOf("/"))}`, { recursive: true });
    writeFileSync(`${root}/${name}`, bytes);
  }
  const keys = [...dicom, ...pictures, ...oriented].map(({ key }) => key);

  await test.step("upload every fixture through the real ingest", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-folder"]').click();
    await (await chooser).setFiles(root);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText(`${files.length} files`);
    await expect(page.locator('[data-guide="upload-rejected"]')).toHaveCount(0);
    // More patients than a page holds: show them all.
    const showAll = async (pager: string) => {
      await page
        .locator(`[data-guide="${pager}"]`)
        .getByRole("button", { name: /Rows per page/ })
        .click();
      await page.getByRole("option", { name: "100" }).click();
    };
    await showAll("upload-plan-pager");
    const cards = page.locator('[data-guide="upload-patient"]');
    await expect(cards).toHaveCount(keys.length);
    for (const card of await cards.all()) {
      const source = (await card.locator('[data-guide="upload-real-id"]').textContent()) ?? "";
      const key = keyOf(source, keys);
      expect(key, source).toBeDefined();
      await card.getByRole("textbox", { name: "Pseudonym" }).fill(`DM-${key}`);
    }
    const status = page.locator('[data-guide="upload-status"]');
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete", { timeout: 180_000 });
  });

  const workspace = async (target: Page) => {
    await target.goto("/");
    await unlockWithDeviceKey(target, project.admin.device);
    await target.getByRole("link", { name: project.title }).click();
    await target.locator('[data-guide="project-workspace"]').click();
    await expect(target.locator('[data-guide="worklist-tree"]')).toBeVisible();
  };
  await workspace(page);

  const checkDicom = async ({
    key,
    name,
    transferSyntax,
    frames,
    expected,
    inverted,
  }: DicomFixture) => {
    const what = `${name} (${transferSyntax})`;
    const hook = await open(page, `DM-${key}`);
    expect(await hook.count(), `${what}: images`).toBe(frames);
    await expectValues(hook, expected, what);
    if (expected[0]?.values.length === 1) {
      // Displayed under the image's own window: the lowest stored value (top-left) shows dark,
      // the highest (bottom-right) bright, or the other way round for MONOCHROME1.
      await show(hook, 0);
      const low = (await hook.sampleImage([0, 0])).rgb[0];
      const high = (await hook.sampleImage([WIDTH - 1, HEIGHT - 1])).rgb[0];
      if (inverted) expect(low, `${what}: inverted`).toBeGreaterThan(high);
      else expect(low, `${what}: not inverted`).toBeLessThan(high);
    } else {
      for (const { pixel, values, tolerance } of expected) {
        const { rgb } = await hook.sampleImage(pixel);
        for (const [i, value] of values.entries()) {
          expect(
            Math.abs((rgb[i] ?? 0) - value),
            `${what}: displayed ${rgb} near ${values}`,
          ).toBeLessThanOrEqual(tolerance + 4);
        }
      }
    }
  };

  for (const fixture of dicom) {
    await test.step(`DICOM ${fixture.name}`, () => checkDicom(fixture));
  }

  const checkPictures = async (target: Page, how: string) => {
    for (const { key, name, expected } of pictures) {
      await test.step(`${name}${how}`, async () => {
        const hook = await open(target, `DM-${key}`);
        await expectValues(hook, expected, `${name}${how}`);
      });
    }
    for (const { key, name, orientation } of oriented) {
      await test.step(`${name}: EXIF orientation ${orientation}${how}`, async () => {
        const hook = await open(target, `DM-${key}`);
        const [width, height] = displayedSize(orientation);
        const centre = await hook.sampleImage([ORIENTED.width / 2, ORIENTED.height / 2]);
        for (const [marker, at, colour] of [
          ["red", ORIENTED.redAt, ORIENTED.red],
          ["blue", ORIENTED.blueAt, ORIENTED.blue],
        ] as const) {
          const sample = await hook.sampleImage(at);
          for (const [i, value] of colour.entries()) {
            expect(Math.abs((sample.rgb[i] ?? 0) - value), `${name}: ${marker}`).toBeLessThan(12);
          }
          // Which side of the displayed picture the marker is on, left or right and top or
          // bottom, as the orientation puts it.
          const [u, v] = displayed(orientation, at);
          const right = u > width / 2;
          const below = v > height / 2;
          expect(sample.canvas[0] > centre.canvas[0], `${name}: ${marker} right`).toBe(right);
          expect(sample.canvas[1] > centre.canvas[1], `${name}: ${marker} below`).toBe(below);
        }
      });
    }
  };

  await checkPictures(page, "");

  await test.step("no Blob, File, object URL, data: URL, CSP violation or error", async () => {
    expect(await leaks(page)).toEqual([]);
    expect(errors).toEqual([]);
  });

  const fallback = await page.context().newPage();
  const fallbackErrors = recordErrors(fallback);
  await prepare(fallback, { decoder: false });
  await workspace(fallback);
  expect(await fallback.evaluate(() => typeof globalThis.ImageDecoder)).toBe("undefined");
  await checkPictures(fallback, ", without ImageDecoder");

  await test.step("without ImageDecoder: no Blob, object URL, CSP violation or error", async () => {
    expect(await leaks(fallback)).toEqual([]);
    expect(fallbackErrors).toEqual([]);
  });
});
