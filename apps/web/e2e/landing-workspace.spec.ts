/**
 * The landing page's recording of the workspace (`apps/landing/public/workspace/`), taken in the
 * real application on the E2E stack with a public case: ToothFairy3F_009 of ToothFairy3
 * (CC BY-NC-SA 4.0, https://ditto.ing.unimore.it/toothfairy3/).
 *
 * The scan goes in through the real ingest. The mask is the dataset's own reference labels, written
 * as a processor's proposal named "Reference labels" (no model made it), with one tooth taken out
 * of one slice (`landing-workspace.py`). On tape: the open case, the mask shown, the slices
 * scrolled, the mask accepted, the missing tooth painted back with the brush, and the 3D view
 * turned. Every frame is a screenshot of the app after a real mouse event; the pointer is drawn
 * over it afterwards (a screenshot has none), waits are shortened, and the picture zooms in while
 * the brush works. Nobody's name or address is on the screen.
 *
 *   YGG_LANDING_WORKSPACE=<ToothFairy3 folder> YGG_LANDING_PYTHON=<python with numpy, nibabel, Pillow> \
 *     pnpm --filter @yggdrasil/web exec playwright test landing-workspace --no-deps
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import type { VolumeGeometry } from "@yggdrasil/specs";
import { indexToWorld } from "../../../packages/cornerstone/src/geometry.ts";
import { writeLabelmap } from "../../../packages/cornerstone/src/labelmapFile.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotate,
  keepLooseFilesTogether,
  operatorSql,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { volumeLoaded } from "./phantom.ts";
import { enableViewerHooks, volumeHook } from "./viewer.ts";

const DATA = process.env.YGG_LANDING_WORKSPACE ?? "";
const PYTHON = process.env.YGG_LANDING_PYTHON ?? "python3";
const SCRIPT = new URL("landing-workspace.py", import.meta.url).pathname;
const OUTPUT = new URL("../../landing/public/workspace/", import.meta.url).pathname;
const FPS = 25;
const LABELMAP = "ygg.segmentation.labelmap@1";
/** The mask's classes, in the order of `CLASSES` in `landing-workspace.py`. */
const LABELS = [
  { id: "incisors", name: "Incisors", color: "#5EB0EF" },
  { id: "canines", name: "Canines", color: "#FFB224" },
  { id: "premolars", name: "Premolars", color: "#E93D82" },
  { id: "molars", name: "Molars", color: "#30A46C" },
  { id: "canals", name: "Nerve canals", color: "#E5484D" },
  { id: "jaw", name: "Lower jaw", color: "#8E4EC6" },
];

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "cbct",
      plugin: "ygg.volume@1",
      name: "CBCT",
      formats: ["nifti"],
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr-3d",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "structures",
      name: "Teeth and jaw",
      type: LABELMAP,
      level: "series",
      modality: "cbct",
      config: { labels: LABELS },
    },
  ],
  processors: [
    {
      id: "reference",
      trigger: "manual",
      access: "per-job",
      outputs: [{ output: "structures", task: "structures" }],
    },
  ],
});

const DESCRIPTOR = {
  id: "ygg.reference",
  version: "3.0.0",
  name: "Reference labels",
  inputs: { level: "series", modalities: ["ygg.volume@1"] },
  outputs: [{ id: "structures", type: LABELMAP, labels: LABELS.map(({ id }) => id) }],
  triggers: ["manual"],
  access: "per-job",
};

test.skip(!DATA, "set YGG_LANDING_WORKSPACE to record the landing page's workspace loop");
test.use({
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
  launchOptions: { args: ["--use-angle=gl-egl", "--ignore-gpu-blocklist", "--enable-gpu"] },
});

type Point = readonly [number, number];
interface Frame {
  /** Where the pointer is drawn; null: hidden (the brush has its own circle). */
  pointer: Point | null;
  /** The button went down here. */
  click?: boolean;
  /** Names a moment, for the zoom's keys. */
  mark?: string;
}

/** Takes the frames, moving the real mouse. */
class Tape {
  readonly frames: Frame[] = [];
  at: Point = [820, 470];
  drawn = true;
  private pending: Partial<Frame> = {};

  constructor(
    private readonly page: Page,
    private readonly dir: string,
  ) {}

  mark(name: string): void {
    this.pending.mark = name;
  }

  async frame(settle = 40): Promise<void> {
    await this.page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    await this.page.waitForTimeout(settle);
    const name = `${this.dir}/${String(this.frames.length).padStart(4, "0")}.png`;
    await this.page.screenshot({ path: name });
    this.frames.push({ pointer: this.drawn ? this.at : null, ...this.pending });
    this.pending = {};
  }

  async hold(seconds: number): Promise<void> {
    for (let i = 0; i < Math.round(seconds * FPS); i++) await this.frame(20);
  }

  /** Along `path`, eased at both ends, calling `each` at every step. */
  async glide(path: readonly Point[], seconds: number, each?: () => Promise<void>): Promise<void> {
    const points = [this.at, ...path];
    const lengths = points.slice(1).map((p, i) => {
      const from = points[i] ?? p;
      return Math.hypot(p[0] - from[0], p[1] - from[1]);
    });
    const total = lengths.reduce((sum, l) => sum + l, 0);
    const steps = Math.round(seconds * FPS);
    for (let s = 1; s <= steps; s++) {
      const x = s / steps;
      let left = total * (x * x * (3 - 2 * x));
      let k = 0;
      while (k < lengths.length - 1 && left > (lengths[k] ?? 0)) left -= lengths[k++] ?? 0;
      const [a, b] = [points[k] ?? this.at, points[k + 1] ?? this.at];
      const share = lengths[k] ? Math.min(1, left / (lengths[k] ?? 1)) : 1;
      this.at = [a[0] + (b[0] - a[0]) * share, a[1] + (b[1] - a[1]) * share];
      await this.page.mouse.move(this.at[0], this.at[1]);
      await each?.();
      await this.frame();
    }
  }

  async click(): Promise<void> {
    await this.page.mouse.down();
    await this.page.mouse.up();
    this.pending.click = true;
  }
}

test("the landing page's workspace loop", async ({ page }, testInfo) => {
  test.setTimeout(1_200_000);
  const dir = testInfo.outputPath("case");
  const shots = testInfo.outputPath("frames");
  mkdirSync(shots, { recursive: true });
  execFileSync(PYTHON, ["-I", SCRIPT, "case", DATA, dir], { stdio: "inherit" });
  const found = JSON.parse(readFileSync(`${dir}/case.json`, "utf8")) as {
    slice: number;
    stroke: [number, number][];
    brush: number;
  };
  await page.addInitScript(enableViewerHooks);
  await page.addInitScript(() => {
    localStorage.setItem(
      "ygg-task-sections",
      JSON.stringify({ "labelmap-display": false, "labelmap-range": false, proposals: true }),
    );
  });
  const { project } = await FreshProject.createActive("toothfairy", MANIFEST, ["Modena"]);
  operatorSql("UPDATE projects SET title = %s WHERE id = %s", ["ToothFairy3", project.id]);
  await project.registerProcessor("reference", DESCRIPTOR);

  await test.step("the scan through the real ingest, the labels as a proposal", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.goto(`/projects/${project.id}/upload`);
    await keepLooseFilesTogether(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-files"]').click();
    await (await chooser).setFiles([`${dir}/scan.nii.gz`]);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText("1 file", {
      timeout: 60_000,
    });
    await page
      .locator('[data-guide="upload-patient"]')
      .getByRole("textbox", { name: "Pseudonym" })
      .fill("F-009");
    await page.locator('[data-guide="upload-review"]').click();
    const status = page.locator('[data-guide="upload-status"]');
    await expect(status).toHaveAttribute("data-phase", "review");
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveAttribute("data-phase", "done", { timeout: 300_000 });
  });
  const series = (await project.seriesList())[0]?.id ?? "";
  const geometry = (await project.seriesMeta(series)).geometry as VolumeGeometry;
  await project.proposeMask(
    testInfo.outputPath("plan.json"),
    "structures@1",
    series,
    await writeLabelmap({ geometry, voxels: new Uint8Array(readFileSync(`${dir}/mask.raw`)) }),
    LABELS.map(({ id }, i) => [i + 1, id] as const),
  );

  const hook = volumeHook(page, series);
  const row = page.locator('[data-guide="worklist-series"]').first();
  const show = page.locator('[data-guide="labelmap-proposal-show"]');
  const expand = async () => {
    for (const kind of ["patient", "study", "group"]) {
      const shut = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
      while ((await shut.count()) > 0) await shut.first().getByRole("button").click();
    }
  };
  await page.goto(`/projects/${project.id}/workspace`);
  await unlockHere(page);
  await expect(page.locator('[data-guide="worklist-patient"]')).toBeVisible();
  await expand();
  await expect(row).toBeVisible();
  const centre = async (locator: ReturnType<Page["locator"]>): Promise<Point> => {
    const box = await locator.boundingBox();
    if (!box) throw new Error("not on the screen");
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  const tape = new Tape(page, shots);
  await page.mouse.move(...tape.at);
  await page.waitForTimeout(1500);

  await test.step("open the case", async () => {
    await tape.hold(0.3);
    const [, y] = await centre(row);
    await tape.glide([[150, y]], 0.8);
    await tape.click();
    // Its proposal, shown by default, is hidden before the scan is on the screen.
    for (let i = 0; i < 4; i++) await tape.frame(0);
    await volumeLoaded(page);
    await expect(show).toBeVisible();
    if ((await show.getAttribute("aria-pressed")) === "true") await show.click();
    await page.mouse.move(...tape.at);
    await page.waitForTimeout(2500);
    tape.mark("open");
    await tape.hold(0.4);
  });

  await test.step("show the mask", async () => {
    await tape.glide([await centre(show)], 0.7);
    await tape.click();
    await tape.frame();
    await page.waitForTimeout(2500); // the 3D surfaces are built
    tape.mark("mask");
    await tape.hold(0.5);
  });

  const world = (i: number, j: number) =>
    [...indexToWorld(geometry, [i, j, found.slice])] as [number, number, number];
  const slice = async () =>
    Math.round(((await hook.focalPoint("axial"))[2] - (geometry.origin[2] ?? 0)) / 0.3);
  const scrollTo = async (target: number) => {
    for (let n = 0; n < 60; n++) {
      const now = await slice();
      if (now === target) return;
      await page.mouse.wheel(0, now > target ? 100 : -100);
      await page.waitForTimeout(15);
    }
  };

  await test.step("scroll the slices", async () => {
    await tape.glide([[545, 330]], 0.6);
    const from = await slice();
    const steps = Math.round(1.9 * FPS);
    for (let s = 1; s <= steps; s++) {
      // Down 34 slices and back up.
      await scrollTo(from - Math.round(17 * (1 - Math.cos((2 * Math.PI * s) / steps))));
      await tape.frame();
    }
  });

  await test.step("annotate: accept the mask, then the slice with the missing tooth", async () => {
    await tape.glide([await centre(page.locator('[data-guide="annotate-mode"]'))], 0.6);
    await annotate(page);
    await tape.frame();
    await page.waitForTimeout(1500);
    const accept = page.locator('[data-guide="labelmap-proposal-accept"]');
    await tape.glide([await centre(accept)], 0.8);
    await tape.click();
    await tape.frame();
    await page.waitForTimeout(2500);
    await tape.glide([await centre(page.locator('[data-guide="labelmap-label-molars"]'))], 0.5);
    await tape.click();
    await tape.hold(0.15);
    tape.mark("zoom");
    const start = found.stroke[0] ?? [0, 0];
    await tape.glide([(await hook.clientPoint("axial", world(...start))) as Point], 0.7);
    // Out of the picture by now: the brush, at the size for this tooth.
    const brush = page.locator('[data-guide="palette-brush-brush"]');
    if ((await brush.getAttribute("aria-pressed")) !== "true") await brush.click();
    // The proposal was shown by hand, so it stays drawn over the accepted copy: put it away.
    if ((await show.getAttribute("aria-pressed")) === "true") await show.click();
    await page.getByRole("slider", { name: "Diameter" }).fill(String(found.brush));
    await page.mouse.move(...tape.at);
    await scrollTo(found.slice);
    await page.waitForTimeout(800);
    tape.drawn = false;
    tape.mark("slice");
    await tape.hold(0.5);
  });

  await test.step("paint the tooth back", async () => {
    const path: Point[] = [];
    for (const [i, j] of found.stroke) {
      path.push((await hook.clientPoint("axial", world(i, j))) as Point);
    }
    await page.mouse.down();
    await tape.glide(path, 2.2);
    await page.mouse.up();
    await page.waitForTimeout(1200);
    tape.mark("painted");
    await tape.hold(0.5);
  });

  await test.step("turn the 3D view", async () => {
    tape.mark("out");
    await tape.glide([[930, 560]], 0.7);
    tape.drawn = true;
    await page.mouse.down();
    await tape.glide([[1090, 545]], 1.4);
    await page.mouse.up();
    await tape.hold(0.6);
  });

  writeFileSync(
    `${shots}/frames.json`,
    JSON.stringify({ fps: FPS, scale: 2, frames: tape.frames }),
  );
  execFileSync(PYTHON, ["-I", SCRIPT, "film", shots, OUTPUT], { stdio: "inherit" });
});
