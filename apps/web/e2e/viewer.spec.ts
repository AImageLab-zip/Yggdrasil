/**
 * The decrypting loaders (from the Cornerstone3D loaders spike, docs/spikes/cs3d-loaders.md): files uploaded through the real ingest
 * display in the stack viewer, under a Content Security Policy without `blob:` or
 * `'unsafe-eval'`, and no plaintext ever becomes a Blob, a File or an object URL.
 *
 * - A CT series encoded as JPEG-LS lossless: the DICOM image loader decodes it in its worker
 *   with a WASM codec.
 * - Two PNG pictures whose EXIF orientation (6 and 7) the de-identifier moved into the asset's
 *   metadata: the viewer turns the camera so the markers land where the orientation says.
 * - A colour JPEG Baseline DICOM: decoded by libjpeg-turbo in the decode worker, never through a
 *   Blob or a `data:` URL, with its colours right.
 */
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { epochSecret, ready } from "@yggdrasil/crypto";
import {
  COLOUR_JPEG,
  colourJpegDicom,
  ctSeries,
  ORIENTATION_PNG,
  orientationPng,
  type PixelEncoding,
} from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject, openRowMeta } from "./fresh.ts";
import { checkPatientsFirst, signInWithOtp, unlockWithDeviceKey } from "./helpers.ts";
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
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic" },
      layout: "stack",
    },
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      name: "Clinical photo",
      formats: ["png", "jpeg"],
      deid: { profile: "strip-metadata" },
      layout: "single",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";

interface CharLs {
  JpegLSEncoder: new () => {
    getDecodedBuffer(frame: object): Uint8Array;
    encode(): void;
    getEncodedBuffer(): Uint8Array;
    delete(): void;
  };
}

/** JPEG-LS lossless, encoded with the CharLS build the DICOM image loader decodes with. */
async function jpegLs(): Promise<PixelEncoding> {
  const require = createRequire(import.meta.url);
  const factory = require("@cornerstonejs/codec-charls/wasmjs") as () => Promise<CharLs>;
  const charls = await factory();
  return {
    transferSyntax: "1.2.840.10008.1.2.4.80",
    encode(pixels, columns, rows) {
      const encoder = new charls.JpegLSEncoder();
      const frame = { width: columns, height: rows, bitsPerSample: 12, componentCount: 1 };
      encoder.getDecodedBuffer(frame).set(pixels);
      encoder.encode();
      const bitstream = Uint8Array.from(encoder.getEncodedBuffer());
      encoder.delete();
      return bitstream;
    },
  };
}

/** The grey level (0–255) of a CT value under the DICOM window (centre 40, width 400). */
const hu = (value: number) => Math.min(255, Math.max(0, (255 * (value + 160)) / 400));

function expectRgb(actual: readonly number[], expected: readonly number[], what: string) {
  for (const [i, value] of expected.entries()) {
    expect(Math.abs((actual[i] ?? 0) - value), `${what}: ${actual} near ${expected}`).toBeLessThan(
      8,
    );
  }
}

const viewerState = (page: Page) =>
  expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });

test("uploaded JPEG-LS DICOM and EXIF-oriented PNGs display under a strict CSP, without Blobs", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    // Before signing in, the app's session check answers 401, which Chrome logs.
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);

  const { project } = await FreshProject.createActive("viewer", MANIFEST, ["Modena"]);
  const ct = ctSeries("Doe^Jane", {
    patientId: "MRN-90",
    description: "CT JPEG-LS",
    encoding: await jpegLs(),
  });
  const files: [string, Uint8Array][] = [
    ...ct.files.map((bytes, i): [string, Uint8Array] => [`ct-${i}.dcm`, bytes]),
    ["rotated.png", orientationPng(6)],
    ["transposed.png", orientationPng(7)],
  ];
  const paths = files.map(([name, bytes]) => {
    const path = testInfo.outputPath(name);
    writeFileSync(path, bytes);
    return path;
  });

  await test.step("upload through the real ingest", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-files"]').click();
    await (await chooser).setFiles(paths);
    // Two plugins scan in turn (DICOM, then the pictures), each first starting its pool of
    // ingest workers, which the dev server feeds module by module: on a loaded runner that alone
    // can outlast the default 10 s.
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText("18 files", {
      timeout: 60_000,
    });
    const cards = page.locator('[data-guide="upload-patient"]');
    await expect(cards).toHaveCount(2);
    for (const [index, card] of (await cards.all()).entries()) {
      await card.getByRole("textbox", { name: "Pseudonym" }).fill(`VIEW-00${index + 1}`);
    }
    const status = page.locator('[data-guide="upload-status"]');
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete", { timeout: 60_000 });
  });

  // Which picture series carries which orientation, from its decrypted asset metadata.
  await ready();
  if (!project.epoch) throw new Error("no epoch key");
  const secret = await epochSecret(project.id, project.epoch);
  const { api } = project.admin.session;
  const assets =
    (
      await api.GET("/v1/projects/{project_id}/assets", {
        params: { path: { project_id: project.id } },
      })
    ).data?.items ?? [];
  const orientationOf = new Map<string, number>();
  for (const asset of assets) {
    const meta = openRowMeta(project.id, secret, "asset", asset) as {
      image?: { orientation?: number };
    };
    if (meta.image && asset.seriesId)
      orientationOf.set(asset.seriesId, meta.image.orientation ?? 1);
  }
  expect([...orientationOf.values()].sort()).toEqual([6, 7]);

  await page.goto("/");
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-workspace"]').click();
  await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
  const openSeries = async (row: Locator) => {
    await row.click();
    await viewerState(page);
    const id = new URL(page.url()).searchParams.get("item") ?? "";
    return { id, hook: viewerHook(page, id) };
  };
  // Expand every patient and study.
  for (const kind of ["patient", "study", "group"]) {
    const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
  }
  const seriesRows = page.locator('[data-guide="worklist-series"]');

  await test.step("the JPEG-LS CT, decoded by the WASM codec in the decode worker", async () => {
    const { hook } = await openSeries(seriesRows.filter({ hasText: "16 images" }));
    await expect(page.locator('[data-guide="stack-position"]')).toHaveText("Image 8 of 16");
    expect((await hook.sampleImage([1, 1])).rgb[0], "air").toBeLessThan(5);
    expect((await hook.sampleImage([32, 46])).rgb[0], "spine").toBeGreaterThan(250);
    expect((await hook.sampleImage([38, 27])).rgb[0], "lesion").toBeCloseTo(hu(120), -1);
    await hook.setIndex(0);
    await expect(page.locator('[data-guide="stack-position"]')).toHaveText("Image 1 of 16");
    expect((await hook.sampleImage([32, 46])).rgb[0], "spine, first slice").toBeGreaterThan(250);
    await expectNoViolations(page);
  });

  await test.step("PNGs turned by their EXIF orientation", async () => {
    const rows = seriesRows.filter({ hasText: "1 image" });
    await expect(rows).toHaveCount(2);
    const { width, height, red, blue } = ORIENTATION_PNG;
    for (const row of await rows.all()) {
      const { id, hook } = await openSeries(row);
      const orientation = orientationOf.get(id);
      const redMark = await hook.sampleImage([4, 3]);
      const blueMark = await hook.sampleImage([width - 5, 3]);
      const middle = await hook.sampleImage([width / 2, height / 2]);
      expectRgb(redMark.rgb, red, "red marker");
      expectRgb(blueMark.rgb, blue, "blue marker");
      // Orientations 6 and 7 put the stored top row on the right-hand side; 6 puts its first
      // column at the top, 7 at the bottom.
      expect(redMark.canvas[0], `red on the right (orientation ${orientation})`).toBeGreaterThan(
        middle.canvas[0],
      );
      expect(blueMark.canvas[0], `blue on the right (orientation ${orientation})`).toBeGreaterThan(
        middle.canvas[0],
      );
      if (orientation === 6) expect(redMark.canvas[1]).toBeLessThan(blueMark.canvas[1]);
      else expect(redMark.canvas[1]).toBeGreaterThan(blueMark.canvas[1]);
    }
  });

  await test.step("no Blob, File, object URL, CSP violation or error", async () => {
    expect(await leaks(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
});

const CAPTURE_MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "capture",
      plugin: "ygg.image2d@1",
      name: "Colour capture",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic" },
      layout: "single",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [],
});

test("a colour JPEG Baseline DICOM displays under the CSP without a Blob or a data: URL", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);

  const { project } = await FreshProject.createActive("colour", CAPTURE_MANIFEST, ["Modena"]);
  const path = testInfo.outputPath("capture.dcm");
  // PX: a modality the 2D plugin ingests (colour panoramic and intra-oral images are common).
  writeFileSync(path, colourJpegDicom("Doe^Jane", { patientId: "MRN-91", modality: "PX" }));

  await test.step("upload through the real ingest", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-files"]').click();
    await (await chooser).setFiles([path]);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText("1 file");
    await page.getByRole("textbox", { name: "Pseudonym" }).fill("COLOUR-001");
    const status = page.locator('[data-guide="upload-status"]');
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete", { timeout: 60_000 });
  });

  await test.step("the viewer shows its four colours", async () => {
    await page.goto("/");
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-workspace"]').click();
    await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
    for (const kind of ["patient", "study", "group"]) {
      const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
      if (kind === "patient") await expect(collapsed.first()).toBeVisible();
      while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
    }
    await page.locator('[data-guide="worklist-series"]').first().click();
    await viewerState(page);
    const hook = viewerHook(page, new URL(page.url()).searchParams.get("item") ?? "");
    const { width, height, quadrants } = COLOUR_JPEG;
    const centres = [
      [width / 4, height / 4],
      [(3 * width) / 4, height / 4],
      [width / 4, (3 * height) / 4],
      [(3 * width) / 4, (3 * height) / 4],
    ] as const;
    for (const [i, [x, y]] of centres.entries()) {
      expectRgb((await hook.sampleImage([x, y])).rgb, quadrants[i] ?? [], `quadrant ${i}`);
    }
  });

  await test.step("no Blob, File, object URL, data: URL, CSP violation or error", async () => {
    expect(await leaks(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
});
