/**
 * The README's pictures of the application (`docs/images/`), taken on the E2E stack with public
 * cases: the brain MRI `UPENN-GBM-00003` of TCIA's UPENN-GBM (CC BY 4.0) in its four sequences, the
 * dermoscopy photo `ISIC_0000002` of the ISIC Archive (CC0) outlined with the polygon tool, and the
 * guided setup of a project, whose preview uses the repository's own samples. Nobody's name or
 * address is on the screen. `YGG_README_DATA` names the folder that holds the cases, laid out as
 * for `landing-screenshots.spec.ts`:
 *
 *   YGG_README_DATA=<folder> pnpm --filter @yggdrasil/web exec playwright test readme-pictures \
 *     --global-timeout=1200000   # ends the run and its servers; never kill it from outside
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { FreshProject } from "./fresh.ts";
import {
  annotate,
  checkPatientsFirst,
  expectSynced,
  operatorSql,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

const DATA = process.env.YGG_README_DATA ?? "";
const ROOT = new URL("../../../", import.meta.url).pathname;
const OUTPUT = `${ROOT}docs/images/`;
const BRAIN = `${DATA}/mr-brain/UPENN-GBM-00003`;
const PHOTO = `${DATA}/dermatology/ISIC_0000002/ISIC_0000002.jpg`;

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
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
      id: "grade",
      name: "Enhancement",
      type: "ygg.classification.single@1",
      level: "series",
      modality: "brain",
      config: {
        options: [
          { id: "none", name: "None" },
          { id: "ring", name: "Ring-enhancing" },
          { id: "solid", name: "Solid" },
        ],
      },
    },
    {
      id: "outline",
      name: "Lesion outline",
      type: "ygg.geometry.polygon@1",
      level: "asset",
      modality: "photo",
      config: { labels: [{ id: "lesion", name: "Lesion", color: "#FFB224" }] },
    },
  ],
});

test.skip(!DATA, "set YGG_README_DATA to retake the README's pictures");
test.use({
  actionTimeout: 30_000,
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 1.5,
  colorScheme: "dark",
  launchOptions: { args: LOCAL_SERVICES_ARGS },
});

/** The page, or `clip` of it, as `docs/images/<name>.webp`. */
async function picture(
  page: Page,
  name: string,
  dir: string,
  clip?: { x: number; y: number; width: number; height: number },
): Promise<void> {
  await page.mouse.move(0, 0);
  await page.waitForTimeout(1500);
  const png = `${dir}/${name}.png`;
  await page.screenshot({ path: png, animations: "disabled", clip });
  mkdirSync(OUTPUT, { recursive: true });
  execFileSync("magick", [
    png,
    ...["-strip", "-quality", "82", "-define", "webp:method=6"],
    `${OUTPUT}${name}.webp`,
  ]);
}

/** Runs a command of `landing-data.py` and returns what it printed. */
function data(...args: string[]): string {
  return execFileSync(
    "uv",
    ["run", "--with", "scipy", "python", "apps/web/e2e/landing-data.py", ...args],
    { cwd: ROOT, encoding: "utf8" },
  );
}

async function openWorkspace(page: Page, project: FreshProject): Promise<void> {
  await page.goto(`/projects/${project.id}/workspace`);
  await unlockHere(page);
  await expect(page.locator('[data-guide="worklist-patient"]').first()).toBeVisible();
  for (const kind of ["patient", "study", "group"]) {
    const shut = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await shut.count()) > 0) await shut.first().getByRole("button").click();
  }
}

test("the README's pictures of the workspace", async ({ page }, testInfo) => {
  test.setTimeout(900_000);
  const dir = testInfo.outputPath("pictures");
  mkdirSync(dir, { recursive: true });
  await page.addInitScript(enableViewerHooks);
  const { project, sites } = await FreshProject.createActive("readme", MANIFEST, ["Modena"]);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);

  await test.step("upload the brain MRI, filed as one study", async () => {
    const study = `${dir}/brain`;
    data(
      "one-study",
      study,
      `${BRAIN}/t1=AX T1`,
      `${BRAIN}/t1post=AX T1C POST`,
      `${BRAIN}/t2=SAG T2`,
      `${BRAIN}/flair=AX FLAIR`,
    );
    const files = [0, 1, 2, 3].flatMap((i) =>
      readdirSync(`${study}/${i}`)
        .sort()
        .map((name) => `${study}/${i}/${name}`),
    );
    await page.goto(`/projects/${project.id}/upload`);
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-files"]').click();
    await (await chooser).setFiles(files);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText(`${files.length} file`, {
      timeout: 60_000,
    });
    await page
      .locator('[data-guide="upload-patient"]')
      .getByRole("textbox", { name: "Pseudonym" })
      .fill("NEU-007");
    await page.locator('[data-guide="upload-start"]').click();
    await expect(page.locator('[data-guide="upload-status"]')).toHaveAttribute(
      "data-phase",
      "done",
      { timeout: 300_000 },
    );
  });

  const photo = await test.step("the dermoscopy photo, through the API", async () => {
    const { series } = await project.createSeries(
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
    const [width = 0, height = 0] = execFileSync(
      "magick",
      ["identify", "-format", "%w %h", PHOTO],
      { encoding: "utf8" },
    )
      .split(" ")
      .map(Number);
    await project.uploadAsset(series, readFileSync(PHOTO), {
      kind: "asset",
      format: "jpeg",
      mediaType: "image/jpeg",
      image: { width, height },
    });
    return series;
  });

  await test.step("the four sequences at the tumour", async () => {
    await page.goto(`/projects/${project.id}/data`);
    await unlockHere(page);
    await page.locator('[data-guide="data-worklist"]').getByText("NEU-007").click();
    await page.locator('[data-guide="data-open-patient"]').click();
    const protocol = page.locator('[data-guide="hanging-protocol"]');
    await expect(protocol).toHaveAttribute("data-protocol", "t1-t1c-t2-flair", {
      timeout: 60_000,
    });
    for (const cell of await protocol.locator('[data-guide="hanging-cell"]').all()) {
      await expect(cell.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
        "data-loaded",
        "true",
        { timeout: 300_000 },
      );
    }
    // Up from the middle slice to the tumour, 24 mm higher; the cells follow the T1's slice.
    await protocol.locator('[data-guide="hanging-cell"]').first().hover();
    for (let notch = 0; notch < 24; notch++) await page.mouse.wheel(0, -100);
    await picture(page, "workspace-brain", dir);
  });

  await test.step("the lesion outlined with the polygon tool", async () => {
    await openWorkspace(page, project);
    await page
      .locator('[data-guide="worklist-series"]')
      .filter({ hasText: /dermoscopy/ })
      .click();
    await annotate(page);
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
    await page.waitForTimeout(1000);
    const ring = (JSON.parse(data("outline", PHOTO, "48")) as [number, number][]).slice(0, -1);
    const hook = viewerHook(page, photo);
    await page.locator('[data-guide="workspace-viewer"]').hover();
    await page.keyboard.press("g");
    for (const vertex of ring) {
      const [x, y] = await hook.clientPointOfImage(vertex);
      await page.mouse.click(x, y);
    }
    await page.keyboard.press("Enter");
    await expectSynced(page);
    await expect(page.locator('[data-guide="shape-item"]')).toHaveCount(1);
    await picture(page, "workspace-outline", dir);
  });
});

test("the README's picture of the guided setup", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  const dir = testInfo.outputPath("pictures");
  mkdirSync(dir, { recursive: true });
  await page.route("**/v1/llm", (route) =>
    route.fulfill({ json: { enabled: false, provider: null, host: null, model: null } }),
  );
  const project = await FreshProject.createShell("glioma");
  operatorSql("UPDATE projects SET title = %s WHERE id = %s", ["Glioma MRI", project.id]);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page
    .locator('[data-guide="project-card"]')
    .filter({ hasText: "Glioma MRI" })
    .locator('[data-guide="project-setup"]')
    .click();
  await expect(page.locator(".driver-popover")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator('[data-guide="guided-examples"]').click();
  await page.locator('[data-guide="guided-example"]').first().click();
  await page.waitForTimeout(8000);
  // Without the rail and the footer, which name the test account and the build.
  const main = await page.getByRole("main").boundingBox();
  if (!main) throw new Error("no page");
  await picture(page, "guided-setup", dir, main);
});
