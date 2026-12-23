/**
 * The landing page's pictures and its hero video (spec §16), captured from the E2E stack
 * on public research data whose licences allow reuse, credited on the page (`hero.credits` in
 * `apps/landing/src/i18n.ts`):
 *
 * - `ct/LIDC-IDRI-0001/`: a chest CT of TCIA's LIDC-IDRI (CC BY 3.0,
 *   https://doi.org/10.7937/K9/TCIA.2015.LO9QL9SX);
 * - `mr-brain/UPENN-GBM-00003/{t1,t1post,t2,flair}/`: a glioblastoma MRI of TCIA's UPENN-GBM
 *   (CC BY 4.0, https://doi.org/10.7937/TCIA.709X-DN49);
 * - `dermatology/ISIC_0000002/ISIC_0000002.jpg`: a dermoscopy image of the ISIC Archive (CC0).
 *
 * `YGG_LANDING_DATA` names the folder that holds them, in that layout (the MRI's sequences are
 * filed as one study first: the collection files them under a study each). A fresh project gets the
 * CT and the MRI through the real ingest and the photo
 * through the API; a registered processor proposes the lungs (derived by `landing-data.py`). The
 * hero's video is four shots of the viewer, recorded frame by frame and cross-faded by ffmpeg: the
 * CT swept through with the proposal, its volume rendering turned, the MRI scrolled through the
 * tumour, and the lesion outlined with the polygon tool (along `landing-data.py`'s outline). The
 * spec writes the video (WebM and MP4) and WebP pictures (converted by ImageMagick's `magick`) to
 * `apps/landing/src/assets/screenshots/`. It only runs when asked:
 *
 *   YGG_LANDING_SCREENSHOT=1 YGG_LANDING_DATA=<folder> \
 *     pnpm --filter @yggdrasil/web exec playwright test landing-screenshots
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import type { VolumeGeometry } from "@yggdrasil/specs";
import { indexToWorld } from "../../../packages/cornerstone/src/geometry.ts";
import { writeLabelmap } from "../../../packages/cornerstone/src/labelmapFile.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotate,
  checkPatientsFirst,
  chooseExportSelection,
  expectSynced,
  operatorSql,
  signInWithOtp,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { volumeLoaded } from "./phantom.ts";
import { enableViewerHooks, viewerHook, volumeHook } from "./viewer.ts";

const OUTPUT = new URL("../../landing/src/assets/screenshots/", import.meta.url).pathname;
const ROOT = new URL("../../../", import.meta.url).pathname;
const DATA = process.env.YGG_LANDING_DATA ?? "";
const CT = `${DATA}/ct/LIDC-IDRI-0001`;
const BRAIN = `${DATA}/mr-brain/UPENN-GBM-00003`;
const PHOTO = `${DATA}/dermatology/ISIC_0000002/ISIC_0000002.jpg`;
const TITLE = "Showcase: public research data";
const LABELMAP = "ygg.segmentation.labelmap@1";
const POLYGON = "ygg.geometry.polygon@1";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr",
    },
    {
      id: "brain",
      plugin: "ygg.volume@1",
      name: "Brain MRI",
      sequences: [
        { id: "t1", name: "T1" },
        { id: "t1c", name: "T1c" },
        { id: "t2", name: "T2" },
        { id: "flair", name: "FLAIR" },
      ],
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr",
      hangingProtocol: "t1-t1c-t2-flair",
    },
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      name: "Dermoscopy",
      formats: ["png", "jpeg"],
      deid: { profile: "strip-metadata" },
      layout: "single",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "finding",
      name: "Finding",
      type: "ygg.classification.single@1",
      level: "series",
      modality: "ct",
      config: {
        options: [
          { id: "normal", name: "Normal" },
          { id: "nodule", name: "Pulmonary nodule" },
        ],
      },
    },
    {
      id: "lungs",
      name: "Lung segmentation",
      type: LABELMAP,
      level: "series",
      modality: "ct",
      config: {
        labels: [
          { id: "right", name: "Right lung", color: "#30A46C" },
          { id: "left", name: "Left lung", color: "#0091FF" },
        ],
      },
    },
    {
      id: "tumour",
      name: "Tumour",
      type: LABELMAP,
      level: "series",
      modality: "brain",
      config: {
        labels: [
          { id: "core", name: "Enhancing core", color: "#E5484D" },
          { id: "edema", name: "Oedema", color: "#0091FF" },
        ],
      },
    },
    {
      id: "outline",
      name: "Lesion outline",
      type: POLYGON,
      level: "asset",
      modality: "photo",
      config: { labels: [{ id: "lesion", name: "Lesion", color: "#FFB224" }] },
    },
  ],
  processors: [
    {
      id: "lung-seg",
      trigger: "manual",
      access: "per-job",
      outputs: [{ output: "lungs", task: "lungs" }],
    },
  ],
});

const DESCRIPTOR = {
  id: "ygg.lung-seg",
  version: "1.0.0",
  name: "Lung segmentation",
  inputs: { level: "series", modalities: ["ygg.volume@1"] },
  outputs: [{ id: "lungs", type: LABELMAP, labels: ["right", "left"] }],
  triggers: ["manual"],
  access: "per-job",
};

test.skip(
  !process.env.YGG_LANDING_SCREENSHOT || !DATA,
  "set YGG_LANDING_SCREENSHOT=1 and YGG_LANDING_DATA to refresh the pictures",
);

test.use({ viewport: { width: 1600, height: 1000 }, colorScheme: "dark" });

/** A region of the page, in CSS pixels. */
type Clip = { x: number; y: number; width: number; height: number };

/**
 * Saves a PNG of `target` (the page, a region of it, or one element) and converts it to WebP at
 * full size and 800 pixels wide, as `<name>.webp` and `<name>-800.webp` (or at `widths` alone).
 */
async function picture(
  target: Page | Locator,
  name: string,
  dir: string,
  options: { clip?: Clip; fullPage?: boolean; widths?: readonly number[] } = {},
): Promise<void> {
  const png = `${dir}/${name}.png`;
  const { clip, fullPage, widths } = options;
  await target.screenshot({ path: png, animations: "disabled", clip, fullPage });
  mkdirSync(OUTPUT, { recursive: true });
  const convert = (width: number | null, file: string) =>
    execFileSync("magick", [
      png,
      // Shrink only: a picture narrower than `width` keeps its size.
      ...(width ? ["-resize", `${width}x>`] : []),
      "-strip",
      "-quality",
      "80",
      "-define",
      "webp:method=6",
      `${OUTPUT}${file}`,
    ]);
  if (widths) {
    for (const width of widths) convert(width, `${name}.webp`);
    return;
  }
  convert(null, `${name}.webp`);
  convert(800, `${name}-800.webp`);
}

/** The page's main column, under the header (which names the test account). */
const COLUMN: Clip = { x: 320, y: 56, width: 960, height: 760 };

/** The files in `folder`, sorted. */
function files(folder: string): string[] {
  return readdirSync(folder)
    .sort()
    .map((name) => `${folder}/${name}`);
}

/** Runs a command of `landing-data.py` and returns what it printed. */
function landingData(...args: string[]): string {
  return execFileSync(
    "uv",
    ["run", "--with", "scipy", "python", "apps/web/e2e/landing-data.py", ...args],
    { cwd: ROOT, encoding: "utf8" },
  );
}

/** One shot of the hero's video: a folder of PNG frames `000.png`…, at 30 per second. */
interface Shot {
  readonly dir: string;
  frames: number;
}

/**
 * Starts shot `name` of the hero's video, in the workspace's viewer region, and returns a function
 * that takes a frame once the viewer has drawn (held for `repeat` frames).
 */
async function record(
  page: Page,
  shots: Shot[],
  dir: string,
  name: string,
): Promise<(repeat?: number, settle?: number) => Promise<void>> {
  const shot: Shot = { dir: `${dir}/${name}`, frames: 0 };
  mkdirSync(shot.dir, { recursive: true });
  shots.push(shot);
  const clip = (await page.getByRole("main", { name: "Viewer" }).boundingBox()) ?? undefined;
  const file = (n: number) => `${shot.dir}/${String(n).padStart(3, "0")}.png`;
  return async (repeat = 1, settle = 80) => {
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await page.waitForTimeout(settle);
    const first = file(shot.frames);
    await page.screenshot({ path: first, clip });
    shot.frames++;
    for (let i = 1; i < repeat; i++) copyFileSync(first, file(shot.frames++));
  };
}

/** Where a cosine sweep of `amplitude` steps is at frame `frame` of `frames`: 0, out, back to 0. */
const sweep = (amplitude: number, frames: number, frame: number) =>
  Math.round((amplitude * (1 - Math.cos((2 * Math.PI * frame) / frames))) / 2);

/**
 * Encodes `shots` as the hero's looping video, cross-faded one into the next and the last back
 * into the first frame, so the loop has no seam: `<name>.webm` (VP9) and `<name>.mp4` (H.264, for
 * Safari), with the first frame as its poster (`<name>.webp`).
 */
function montage(shots: readonly Shot[], name: string): void {
  const FADE = 0.5;
  const [first] = shots;
  if (!first) throw new Error("no shots");
  const [w, h] = execFileSync("magick", ["identify", "-format", "%w %h", `${first.dir}/000.png`], {
    encoding: "utf8",
  })
    .split(" ")
    .map((n) => Math.floor(Number(n) / 2) * 2);
  const durations = [...shots.map(({ frames }) => frames / 30), FADE + 0.1];
  const inputs = [
    ...shots.flatMap(({ dir }) => ["-framerate", "30", "-i", `${dir}/%03d.png`]),
    ...["-framerate", "30", "-loop", "1", "-t", String(FADE + 0.1), "-i", `${first.dir}/000.png`],
  ];
  const filters = durations.map(
    (_, i) => `[${i}:v]scale=${w}:${h}:flags=lanczos,setsar=1,format=yuv420p[s${i}]`,
  );
  let last = "s0";
  let end = durations[0] ?? 0;
  for (let i = 1; i < durations.length; i++) {
    const offset = end - FADE;
    filters.push(
      `[${last}][s${i}]xfade=transition=fade:duration=${FADE}:offset=${offset.toFixed(3)}[x${i}]`,
    );
    last = `x${i}`;
    end = offset + (durations[i] ?? 0);
  }
  filters.push(`[${last}]trim=end=${(end - 0.1).toFixed(3)}[out]`);
  const encode = (codec: string[], file: string) =>
    execFileSync("ffmpeg", [
      "-y",
      ...inputs,
      ...["-filter_complex", filters.join(";"), "-map", "[out]", "-an", "-r", "30"],
      ...codec,
      `${OUTPUT}${file}`,
    ]);
  encode(["-c:v", "libvpx-vp9", "-crf", "36", "-b:v", "0", "-row-mt", "1"], `${name}.webm`);
  encode(
    ["-c:v", "libx264", "-crf", "26", "-preset", "veryslow", "-movflags", "+faststart"],
    `${name}.mp4`,
  );
  execFileSync("magick", [
    `${first.dir}/000.png`,
    ...["-strip", "-quality", "80", "-define", "webp:method=6"],
    `${OUTPUT}${name}.webp`,
  ]);
}

/** Uploads `paths` (one patient) through the upload page, naming the patient `pseudonym`. */
async function upload(
  page: Page,
  project: FreshProject,
  paths: string[],
  pseudonym: string,
): Promise<void> {
  await page.goto(`/projects/${project.id}/upload`);
  await checkPatientsFirst(page);
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="upload-choose-files"]').click();
  await (await chooser).setFiles(paths);
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText(`${paths.length} file`, {
    timeout: 60_000,
  });
  await page
    .locator('[data-guide="upload-patient"]')
    .getByRole("textbox", { name: "Pseudonym" })
    .fill(pseudonym);
  const status = page.locator('[data-guide="upload-status"]');
  await page.locator('[data-guide="upload-start"]').click();
  await expect(status).toHaveAttribute("data-phase", /done|stopped/, { timeout: 300_000 });
  if ((await status.getAttribute("data-phase")) === "stopped") {
    throw new Error(
      `upload of ${pseudonym} stopped: ${await page.locator('[data-guide="upload-progress"]').innerText()}`,
    );
  }
}

/** Opens the workspace with every patient and study expanded. */
async function openWorkspace(page: Page, project: FreshProject): Promise<void> {
  await page.goto(`/projects/${project.id}/workspace`);
  await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
  for (const kind of ["patient", "study", "group"]) {
    const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
  }
}

/** Dismisses the first-run tour offer: it is for people, not for the pictures. */
async function noTour(page: Page): Promise<void> {
  const dismiss = page.getByRole("button", { name: "No thanks" });
  if (await dismiss.isVisible()) await dismiss.click();
  await page.mouse.move(0, 0);
}

/** Clicks world position `world` in view `plane` of series `id`, moving the crosshairs there. */
async function crosshairsAt(
  page: Page,
  id: string,
  plane: string,
  world: [number, number, number],
): Promise<void> {
  const [x, y] = await volumeHook(page, id).clientPoint(plane, world);
  await page.mouse.move(x - 5, y - 5);
  await page.mouse.click(x, y);
}

/** The quarter of `locator`'s box at column `column` and row `row` (0 or 1). */
async function quarter(locator: Locator, column: 0 | 1, row: 0 | 1): Promise<Clip> {
  const box = await locator.boundingBox();
  if (!box) throw new Error("not on screen");
  const width = Math.floor(box.width / 2);
  const height = Math.floor(box.height / 2);
  return { x: box.x + column * width, y: box.y + row * height, width, height };
}

test("the landing page's pictures", async ({ page }, testInfo) => {
  test.setTimeout(900_000);
  const dir = testInfo.outputPath("pictures");
  mkdirSync(dir, { recursive: true });
  await page.addInitScript(enableViewerHooks);

  const { project, sites } = await FreshProject.createActive("showcase", MANIFEST, ["Modena"]);
  operatorSql("UPDATE projects SET title = %s WHERE id = %s", [TITLE, project.id]);
  await project.registerProcessor("lung-seg", DESCRIPTOR);

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);

  await test.step("upload the CT", async () => {
    await upload(page, project, files(CT), "CHE-014");
  });

  await test.step("upload the brain MRI", async () => {
    const study = `${dir}/brain`;
    landingData(
      "one-study",
      study,
      `${BRAIN}/t1=AX T1`,
      `${BRAIN}/t1post=AX T1C POST`,
      `${BRAIN}/t2=SAG T2`,
      `${BRAIN}/flair=AX FLAIR`,
    );
    await upload(
      page,
      project,
      [0, 1, 2, 3].flatMap((i) => files(`${study}/${i}`)),
      "NEU-007",
    );
  });

  let photoSeries = "";
  await test.step("the dermoscopy image, through the API", async () => {
    const created = await project.createSeries(
      sites.get("Modena") ?? "",
      "DER-031",
      "photo",
      "ygg.image2d@1",
      undefined,
      {
        study: { timepoint: "baseline", label: "baseline" },
        series: { description: "Pigmented lesion, dermoscopy" },
      },
    );
    const [width, height] = execFileSync("magick", ["identify", "-format", "%w %h", PHOTO], {
      encoding: "utf8",
    })
      .split(" ")
      .map(Number);
    await project.uploadAsset(created.series, readFileSync(PHOTO), {
      kind: "asset",
      format: "jpeg",
      mediaType: "image/jpeg",
      image: { width: width ?? 0, height: height ?? 0 },
    });
    photoSeries = created.series;
  });

  await openWorkspace(page, project);
  await page
    .locator('[data-guide="worklist-series"]')
    .filter({ hasText: /images/ })
    .first()
    .click();
  await noTour(page);
  await volumeLoaded(page);
  const ctId = new URL(page.url()).searchParams.get("item") ?? "";
  const geometry = (await project.seriesMeta(ctId)).geometry as VolumeGeometry;

  await test.step("a processor proposes the lungs", async () => {
    writeFileSync(`${dir}/geometry.json`, JSON.stringify(geometry));
    landingData("lungs", CT, `${dir}/geometry.json`, `${dir}/lungs.raw`);
    const voxels = new Uint8Array(readFileSync(`${dir}/lungs.raw`));
    await project.propose(
      testInfo.outputPath("proposal.json"),
      "lungs@1",
      LABELMAP,
      ctId,
      await writeLabelmap({ geometry, voxels }),
      (assetId) => ({
        body: {
          mask: { asset: assetId, encoding: "nifti+gzip" },
          segments: [
            { value: 1, label: "right" },
            { value: 2, label: "left" },
          ],
        },
        selector: { space: "voxel", frameOfReference: "series" },
      }),
    );
  });

  const viewer = page.locator('[data-guide="volume-viewer"]');
  const shots: Shot[] = [];
  // A point in the right lung, a little above the middle of the lungs.
  const [I, J, K] = geometry.dimensions;
  const target: [number, number, number] = [
    ...indexToWorld(geometry, [I * 0.32, J * 0.45, K * 0.62]),
  ];
  await test.step("the CT in MPR, crosshairs in the right lung, the proposal shown", async () => {
    await page.reload();
    await unlockWithDeviceKey(page, project.admin.device).catch(() => undefined);
    await volumeLoaded(page);
    // A press near a reference line drags it, so each click lands away from them: first the
    // axial plane down to the target from the coronal view, then the other two from the axial.
    const hook = volumeHook(page, ctId);
    await crosshairsAt(page, ctId, "coronal", [
      target[0],
      (await hook.focalPoint("coronal"))[1],
      target[2],
    ]);
    await expect.poll(async () => (await hook.focalPoint("axial"))[2]).toBeCloseTo(target[2], -1);
    await crosshairsAt(page, ctId, "axial", target);
    await expect
      .poll(async () => (await hook.focalPoint("sagittal"))[0])
      .toBeCloseTo(target[0], -1);
    const proposal = page.locator('[data-guide="task-lungs"] [data-guide="proposal"]');
    await expect(proposal.locator('[data-guide="labelmap-proposal-show"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page.mouse.move(0, 0);
    await page.waitForTimeout(1500);
    await picture(page, "ct-mpr", dir, { clip: (await viewer.boundingBox()) ?? undefined });
  });

  await test.step("video: the axial view swept up through the lungs and back", async () => {
    const frame = await record(page, shots, dir, "ct");
    const [x, y] = await volumeHook(page, ctId).clientPoint("axial", target);
    await page.mouse.move(x, y);
    // A wheel notch moves one slice; up is towards the head.
    const FRAMES = 120;
    for (let index = 0; index < FRAMES; index++) {
      const step = sweep(40, FRAMES, index) - (index === 0 ? 0 : sweep(40, FRAMES, index - 1));
      for (let notch = 0; notch < Math.abs(step); notch++) {
        await page.mouse.wheel(0, -Math.sign(step) * 100);
      }
      await frame();
    }
    await page.mouse.move(0, 0);
  });

  await test.step("the CT with a volume rendering", async () => {
    await page.getByRole("radio", { name: "Three planes and 3D" }).click();
    // The volume rendering loads the whole series again, slowly in a software renderer.
    await expect(viewer).toHaveAttribute("data-loaded", "true", { timeout: 300_000 });
    await page.waitForTimeout(6000);
    await page.mouse.move(0, 0);
    await picture(page, "ct-3d", dir, { clip: await quarter(viewer, 1, 1) });
  });

  await test.step("video: the volume rendering turned", async () => {
    const frame = await record(page, shots, dir, "ct-3d");
    const box = await quarter(viewer, 1, 1);
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.move(x - 120, y);
    await page.mouse.down();
    // A drag rotates the camera; the software renderer takes a while per frame.
    for (let index = 0; index < 90; index++) {
      await page.mouse.move(x - 120 + index * 3, y, { steps: 2 });
      await frame(1, 250);
    }
    await page.mouse.up();
    await page.mouse.move(0, 0);
  });

  await test.step("the brain MRI in its four-sequence hanging protocol", async () => {
    await openWorkspace(page, project);
    await page
      .locator('[data-guide="worklist-study"]')
      .filter({ hasText: "baseline" })
      .last()
      .click();
    const protocol = page.locator('[data-guide="hanging-protocol"]');
    await expect(protocol).toHaveAttribute("data-protocol", "t1-t1c-t2-flair", { timeout: 30_000 });
    for (const cell of await protocol.locator('[data-guide="hanging-cell"]').all()) {
      await expect(cell.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
        "data-loaded",
        "true",
        { timeout: 300_000 },
      );
    }
    await noTour(page);
    // Up from the middle slice to the tumour, 24 mm higher; the cells follow the T1's slice.
    const t1 = (await protocol.locator('[data-guide="hanging-cell"]').first().boundingBox()) ?? {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
    };
    await page.mouse.move(t1.x + t1.width / 2, t1.y + t1.height / 2);
    for (let notch = 0; notch < 24; notch++) await page.mouse.wheel(0, -100);
    await page.mouse.move(0, 0);
    await page.waitForTimeout(1500);
    await picture(page, "workspace-brain", dir);
    await picture(page, "brain-grid", dir, { clip: (await protocol.boundingBox()) ?? undefined });
  });

  await test.step("video: the four sequences scrolled through the tumour", async () => {
    const t1 = page.locator('[data-guide="hanging-cell"]').first();
    const box = (await t1.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let notch = 0; notch < 12; notch++) await page.mouse.wheel(0, 100);
    const frame = await record(page, shots, dir, "mri");
    const FRAMES = 90;
    for (let index = 0; index < FRAMES; index++) {
      const step = sweep(26, FRAMES, index) - (index === 0 ? 0 : sweep(26, FRAMES, index - 1));
      for (let notch = 0; notch < Math.abs(step); notch++) {
        await page.mouse.wheel(0, -Math.sign(step) * 100);
      }
      await frame(1, 150);
    }
    await page.mouse.move(0, 0);
  });

  await test.step("video: the lesion outlined with the polygon tool", async () => {
    await openWorkspace(page, project);
    await page
      .locator('[data-guide="worklist-series"]')
      .filter({ hasText: /dermoscopy/ })
      .click();
    await noTour(page);
    await annotate(page);
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
    await page.waitForTimeout(1000);
    const frame = await record(page, shots, dir, "photo");
    await frame(12);
    const hook = viewerHook(page, photoSeries);
    const ring = (JSON.parse(landingData("outline", PHOTO, "48")) as [number, number][]).slice(
      0,
      -1,
    );
    await page.locator('[data-guide="workspace-viewer"]').hover();
    await page.keyboard.press("g");
    for (const vertex of ring) {
      const [x, y] = await hook.clientPointOfImage(vertex);
      await page.mouse.click(x, y);
      await frame(2);
    }
    await page.keyboard.press("Enter");
    await page.mouse.move(0, 0);
    await expectSynced(page);
    await frame(36);
    montage(shots, "hero");
  });

  await test.step("the skin photo with its outline", async () => {
    await picture(page, "workspace-photo", dir);
    // The photo alone: the viewer letterboxes it at its 4:3 aspect.
    const box = await page.locator('[data-guide="stack-viewer"]').boundingBox();
    if (!box) throw new Error("no photo viewer");
    const height = Math.floor(box.width * 0.75);
    await picture(page, "photo-view", dir, {
      clip: {
        x: box.x,
        y: box.y + Math.floor((box.height - height) / 2),
        width: box.width,
        height,
      },
    });
  });

  await test.step("the export page, with this server's export worker registered", async () => {
    await page.goto(`/projects/${project.id}/export`);
    await page.locator('[data-guide="export-register-bundled-open"]').click();
    const dialog = page.locator('[data-guide="export-register-bundled"]');
    await dialog.locator('[data-guide="export-register-submit"]').click();
    await expect(dialog.getByRole("status")).toContainText("Registered.");
    await dialog.locator('[data-guide="export-register-done"]').click();
    await chooseExportSelection(page);
    await expect(page.locator('[data-guide="export-tree-patient"]')).toHaveCount(3, {
      timeout: 30_000,
    });
  });

  for (const scheme of ["light", "dark"] as const) {
    await test.step(`the processors and export pages (${scheme})`, async () => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`/projects/${project.id}/processors`);
      await expect(page.getByText("Succeeded").last()).toBeVisible({ timeout: 30_000 });
      await noTour(page);
      await picture(page, `processors-${scheme}`, dir, { clip: { ...COLUMN, height: 520 } });
      await page.goto(`/projects/${project.id}/export`);
      await chooseExportSelection(page);
      await expect(page.locator('[data-guide="export-tree-patient"]')).toHaveCount(3, {
        timeout: 30_000,
      });
      await noTour(page);
      await picture(page, `export-${scheme}`, dir, { clip: COLUMN });
    });
  }

  await test.step("a slice of the CT, for the privacy diagram", async () => {
    landingData("slice", CT, String(target[2]), `${dir}/ct-slice.png`);
    execFileSync("magick", [
      `${dir}/ct-slice.png`,
      "-gravity",
      "center",
      "-crop",
      "420x420+0-10",
      "-resize",
      "208x",
      "-quality",
      "82",
      `${OUTPUT}ct-slice.webp`,
    ]);
  });
});
