/**
 * Anonymizing pictures (spec §7), on a server-encrypted project of three photographs:
 *
 * - an admin turns the mode on in the settings; the Workspace then has View | Annotate | Anonymize;
 * - a box drawn there is black in the picture at once, in every mode and in the worklist, and
 *   the picture shows no uncovered pixel after a reload; "Show what is under" shows it while held;
 * - a processor's box is only a suggestion until somebody covers it, and "Nothing else to hide"
 *   dismisses what is left, checks the picture and opens the next;
 * - a release says how many boxes it applies, can be shared after looking through its pictures, and
 *   its archive holds the covered picture with black pixels there and the same pixels elsewhere,
 *   and the uncovered one byte for byte;
 * - an app that leaves the covers out cannot start a release.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { photoPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  chooseExportSelection,
  expectSynced,
  signInWithOtp,
  stateDataChecked,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS, viewerHook } from "./viewer.ts";

const BOX = "ygg.geometry.box@1";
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
      id: "finding",
      name: "Finding",
      type: "ygg.classification.boolean@1",
      level: "series",
      modality: "photo",
      config: {},
    },
  ],
  processors: [
    {
      id: "finder",
      trigger: "manual",
      access: "per-job",
      outputs: [{ output: "writing", task: "ygg.covers" }],
    },
  ],
});
const DESCRIPTOR = {
  id: "ygg.finder",
  version: "1.0.0",
  name: "Text finder",
  inputs: { level: "series", modalities: ["ygg.image2d@1"] },
  outputs: [{ id: "writing", type: BOX, labels: ["writing"] }],
  triggers: ["manual"],
  access: "per-job",
};
const PHOTO = photoPng();
const [WIDTH, HEIGHT] = [256, 192];
/** What gets covered, in the picture's pixels, and a point in it, one well outside. */
const FROM: [number, number] = [20, 20];
const TO: [number, number] = [90, 50];
const INSIDE: [number, number] = [55, 35];
const OUTSIDE: [number, number] = [200, 150];
/** The middles of the two boxes a processor suggests; one of them gets covered. */
const SUGGESTED: [number, number][] = [
  [220, 30],
  [35, 160],
];

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

let project: FreshProject;
const pictures = new Map<string, { series: string; asset: string }>();
const of = (pseudonym: string) => {
  const picture = pictures.get(pseudonym);
  if (!picture) throw new Error(`no picture of ${pseudonym}`);
  return picture;
};

async function open(browser: Browser, path: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (error) => {
    throw error;
  });
  await page.addInitScript(enableViewerHooks);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(path);
  await unlockHere(page);
  return page;
}

const ready = (page: Page) =>
  expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });

/** What the picture on screen shows at a pixel, once it is what `black` says. */
async function shows(page: Page, series: string, pixel: [number, number], black: boolean) {
  await expect
    .poll(async () => Math.max(...(await viewerHook(page, series).sampleImage(pixel)).rgb) <= 2, {
      message: `${pixel} ${black ? "black" : "visible"}`,
    })
    .toBe(black);
}

async function listed(): Promise<{ id: string; status: string }[]> {
  const { data } = await project.admin.session.api.GET("/v1/projects/{project_id}/covers", {
    params: { path: { project_id: project.id } },
  });
  return (data?.items ?? []).map(({ id, status }) => ({ id, status }));
}

test.beforeAll(async () => {
  test.setTimeout(240_000);
  const created = await FreshProject.createActive("anonymize", MANIFEST, ["Modena"], {
    open: true,
  });
  project = created.project;
  const site = created.sites.get("Modena") ?? "";
  for (const pseudonym of ["ANO-001", "ANO-002", "ANO-003"]) {
    const { series } = await project.createSeries(site, pseudonym, "photo", "ygg.image2d@1");
    const asset = await project.uploadAsset(series, PHOTO, {
      kind: "asset",
      format: "png",
      mediaType: "image/png",
      image: { width: WIDTH, height: HEIGHT },
    });
    pictures.set(pseudonym, { series, asset });
  }
});

test("a project turns the mode on; a box drawn is black everywhere", async ({ browser }) => {
  test.setTimeout(180_000);
  const { series } = of("ANO-001");
  const workspace = `/projects/${project.id}/workspace?item=${series}`;
  const page = await open(browser, workspace);
  await ready(page);
  await expect(page.locator('[data-guide="anonymize-mode"]')).toHaveCount(0);

  await page.goto(`/projects/${project.id}/setup?step=basics`);
  await unlockHere(page);
  const section = page.locator('[data-guide="project-anonymize"]');
  await section.getByText("Anonymize pictures", { exact: true }).click();
  await expect(section.getByText("Check pictures before readers see them")).toBeVisible();
  await expect(section.getByRole("checkbox", { name: "Anonymize pictures" })).toBeEnabled();

  await page.goto(workspace);
  await unlockHere(page);
  await ready(page);
  await shows(page, series, INSIDE, false);
  await page.locator('[data-guide="anonymize-mode"]').click();
  const panel = page.locator('[data-guide="anonymize-panel"]');
  await expect(panel).toBeVisible();
  await expect(panel.locator('[data-guide="anonymize-progress"]')).toContainText("0 of 3 checked");
  // The picture and its place stay.
  await ready(page);
  const hook = viewerHook(page, series);
  const [from, to] = [await hook.clientPointOfImage(FROM), await hook.clientPointOfImage(TO)];
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 });
  await page.mouse.move(...to, { steps: 4 });
  await page.mouse.up();
  const cover = panel.locator('[data-guide="anonymize-cover"]');
  await expect(cover).toHaveCount(1);
  await expect(cover).toContainText("You");
  await shows(page, series, INSIDE, true);
  await shows(page, series, OUTSIDE, false);
  await expect
    .poll(async () => (await listed()).map(({ status }) => status))
    .toEqual(["submitted"]);
  await expectNoViolations(page);

  const peek = panel.locator('[data-guide="anonymize-peek"]');
  await peek.hover();
  await page.mouse.down();
  await shows(page, series, INSIDE, false);
  await page.mouse.up();
  await shows(page, series, INSIDE, true);

  // Nobody lands in this mode: an address without a picture opens the workspace as ever.
  await page.goto(`/projects/${project.id}/workspace?mode=anonymize`);
  await unlockHere(page);
  await expect(page.locator('[data-guide="workspace"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-guide="view-mode"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-guide="anonymize-mode"][data-selected]')).toHaveCount(0);
  await expect(panel).toHaveCount(0);
  await page.goto(`${workspace}&mode=anonymize`);
  await unlockHere(page);
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await ready(page);

  await page.locator('[data-guide="view-mode"]').click();
  await expect(panel).toHaveCount(0);
  await shows(page, series, INSIDE, true);
  await page.reload();
  await unlockHere(page);
  await ready(page);
  await shows(page, series, INSIDE, true);
  await page.close();
});

test("a picture whose boxes cannot be read does not show", async ({ browser }) => {
  test.setTimeout(120_000);
  const { series } = of("ANO-001");
  const page = await open(browser, "/");
  await page.route(/\/covers\?/, (route) => route.fulfill({ status: 500, body: "" }));
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);
  await expect(page.locator('[data-guide="covers-unread"]')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-guide="stack-viewer"]')).toHaveCount(0);
  await page.unroute(/\/covers\?/);
  await page.getByRole("button", { name: "Try again" }).click();
  await ready(page);
  await shows(page, series, INSIDE, true);
  await page.close();
});

test("a processor suggests, a person covers; checking goes on to the next", async ({
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const { series, asset } = of("ANO-002");
  await project.registerProcessor("finder", DESCRIPTOR);
  const box = (min: number[], max: number[]) => ({
    body: { label: "writing" },
    selector: { space: "pixel", geometry: { type: "Box", min, max } },
  });
  await project.proposeAnswers(
    testInfo.outputPath("plan.json"),
    "ygg.covers@1",
    BOX,
    { kind: "asset", id: asset },
    [box([200, 20], [240, 40]), box([10, 150], [60, 170])],
  );
  const page = await open(
    browser,
    `/projects/${project.id}/workspace?item=${series}&mode=anonymize`,
  );
  await ready(page);
  const panel = page.locator('[data-guide="anonymize-panel"]');
  const suggestions = panel.locator('[data-guide="anonymize-suggestion"]');
  await expect(suggestions).toHaveCount(2, { timeout: 30_000 });
  await expect(suggestions.first()).toContainText("writing · Text finder");
  // Nothing is black before somebody says so.
  for (const pixel of SUGGESTED) await shows(page, series, pixel, false);
  await suggestions.first().locator('[data-guide="anonymize-accept"]').click();
  await expect(suggestions).toHaveCount(1);
  await expect(panel.locator('[data-guide="anonymize-cover"]')).toHaveCount(1);
  await expectSynced(page);

  await panel.locator('[data-guide="anonymize-done"]').click();
  // The next of the folder that nobody checked, in the same mode.
  await expect(page).not.toHaveURL(new RegExp(series), { timeout: 30_000 });
  await expect(page).toHaveURL(/mode=anonymize/);
  await expect(panel.locator('[data-guide="anonymize-progress"]')).toContainText("1 of 3 checked");
  expect((await listed()).map(({ status }) => status).sort()).toEqual([
    "accepted",
    "rejected",
    "submitted",
    "submitted",
  ]);
  await page.close();
});

/** The PNG files of an archive with their pixels at `points`, and each one's SHA-256. */
function pictured(path: string, points: readonly [number, number][]) {
  const script =
    "import hashlib, io, json, sys, zipfile\n" +
    "from PIL import Image\n" +
    "z = zipfile.ZipFile(sys.argv[1])\n" +
    "found = []\n" +
    "for name in z.namelist():\n" +
    "    if not name.endswith('.png'): continue\n" +
    "    data = z.read(name)\n" +
    "    image = Image.open(io.BytesIO(data)).convert('RGB')\n" +
    "    found.append({'name': name, 'sha256': hashlib.sha256(data).hexdigest(),\n" +
    "      'pixels': [list(image.getpixel(tuple(p))) for p in json.loads(sys.argv[2])]})\n" +
    "print(json.dumps(found))\n";
  const root = new URL("../../..", import.meta.url).pathname;
  return JSON.parse(
    execFileSync("uv", ["run", "python", "-I", "-c", script, path, JSON.stringify(points)], {
      cwd: root,
      encoding: "utf8",
    }),
  ) as { name: string; sha256: string; pixels: [number, number, number][] }[];
}

async function choosePatients(page: Page, pseudonyms: readonly string[]): Promise<void> {
  await chooseExportSelection(page);
  for (const pseudonym of pseudonyms) {
    await page
      .locator('[data-guide="export-tree-patient"]')
      .filter({ hasText: pseudonym })
      .getByText(pseudonym)
      .click();
  }
}

test("looking through the pictures shares them, black in the archive", async ({
  browser,
}, testInfo) => {
  test.setTimeout(300_000);
  const page = await open(browser, `/projects/${project.id}/releases`);
  await expect(page.locator('[data-guide="export-options"]')).toBeVisible({ timeout: 60_000 });
  await page.getByText("To share with others", { exact: true }).click();
  await expect(page.locator('[data-guide="export-boxes"]')).toHaveText(
    "2 boxes are black in the release, on 2 pictures.",
  );
  await expect(page.locator('[data-guide="export-limits"]')).toContainText("Photos");
  await expect(page.locator('[data-guide="export-limits"]')).not.toContainText("CT or MRI");
  await expect(page.locator('[data-guide="export-looked"]')).toHaveText("1 of 3 looked at");
  const confirm = page.locator('[data-guide="export-confirm"]');
  await expect(confirm).toBeDisabled();
  await expectNoViolations(page);

  await page.locator('[data-guide="export-look"]').getByRole("button").click();
  const panel = page.locator('[data-guide="anonymize-panel"]');
  const progress = panel.locator('[data-guide="anonymize-progress"]');
  await expect(progress).toContainText("1 of 3 looked at", { timeout: 30_000 });
  for (const looked of [2, 3]) {
    await ready(page);
    await panel.locator('[data-guide="anonymize-done"]').click();
    await expect(progress).toContainText(`${looked} of 3 looked at`);
  }
  await panel.locator('[data-guide="anonymize-release"]').click();
  await expect(page.locator('[data-guide="export-looked"]')).toHaveText("3 of 3 looked at", {
    timeout: 30_000,
  });
  await expect(confirm).toBeEnabled({ timeout: 30_000 });
  await confirm.click();
  await expect(page.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });
  const link = await page.locator('[data-guide="export-link-value"] input').first().inputValue();
  const row = page.locator('[data-guide="export-row"]').first();
  await expect(row).toHaveAttribute("data-status", "ready", { timeout: 120_000 });
  await expect(row).toContainText("3 of 3 pictures looked at");

  const file = testInfo.outputPath("export.zip");
  execFileSync("curl", ["-sSfL", "-o", file, link]);
  const found = pictured(file, [INSIDE, OUTSIDE, ...SUGGESTED]);
  expect(found).toHaveLength(3);
  const original = createHash("sha256").update(PHOTO).digest("hex");
  // The picture nobody covered goes out byte for byte.
  expect(found.filter(({ sha256 }) => sha256 === original)).toHaveLength(1);
  const plain = found.find(({ sha256 }) => sha256 === original);
  const black = (pixel: number) =>
    found.filter(({ pixels }) => Math.max(...(pixels[pixel] ?? [1])) === 0);
  expect(black(0)).toHaveLength(1);
  expect([...black(2), ...black(3)]).toHaveLength(1);
  for (const { pixels } of found) expect(pixels[1]).toEqual(plain?.pixels[1]);
  await page.close();
});

test("an app without the covers cannot start a release", async ({ browser }) => {
  test.setTimeout(240_000);
  const page = await open(browser, `/projects/${project.id}/releases`);
  await expect(page.locator('[data-guide="export-options"]')).toBeVisible({ timeout: 60_000 });
  await choosePatients(page, ["ANO-001"]);
  // As an app from before covers would: no `cover` among what it grants.
  await page.route(/\/exports\/[^/]+\/inputs$/, async (route) => {
    const body = route.request().postDataJSON() as { inputs: { kind: string }[] };
    await route.continue({
      postData: JSON.stringify({ inputs: body.inputs.filter(({ kind }) => kind !== "cover") }),
    });
  });
  await stateDataChecked(page);
  await page.locator('[data-guide="export-confirm"]').click();
  await expect(
    page.getByText("Covered parts of the pictures changed meanwhile.", { exact: false }),
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-guide="export-started"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="export-interrupted"]')).toBeVisible();
  await page.close();
});

test("a box removed reopens its picture, and the release says it is out of date", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const { api } = project.admin.session;
  const { data } = await api.GET("/v1/projects/{project_id}/covers", {
    params: { path: { project_id: project.id }, query: { seriesId: of("ANO-001").series } },
  });
  const [cover] = data?.items ?? [];
  if (!cover) throw new Error("no box to remove");
  await api.DELETE("/v1/projects/{project_id}/covers/{cover_id}", {
    params: { path: { project_id: project.id, cover_id: cover.id } },
  });
  const releases = await open(browser, `/projects/${project.id}/releases`);
  await expect(
    releases.locator('[data-guide="export-row"][data-status="ready"]').last(),
  ).toContainText("Boxes on its pictures changed after it started.", { timeout: 60_000 });
  await releases.close();
  const page = await open(browser, `/projects/${project.id}/data?view=folders`);
  await page.locator('[data-guide="folder-new"]').click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("Batch 1");
  await dialog.getByRole("button", { name: /Create|Save/ }).click();
  await expect(page.locator('[data-guide="folder-checked"]')).toHaveText("2 of 3 pictures checked");
  await page.close();
});
