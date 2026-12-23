import { readFileSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { niftiVolume, photoPng } from "@yggdrasil/scripts/synthetic";
import { validate } from "@yggdrasil/specs";
import { expectNoViolations } from "./axe.ts";
import { type E2eDescriptor, FreshProject } from "./fresh.ts";
import {
  annotate,
  expectNoSidewaysScroll,
  expectSynced,
  more,
  openPanel,
  operatorSql,
  pickLayout,
  setUpKeys,
  showTask,
  showWorklist,
  signInWithOtp,
  submitByLeaving,
  syncCloud,
  toolbarMenu,
  uniqueEmail,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import {
  ADA,
  adaNextItem,
  adaStatuses,
  BRUNO,
  CHIARA,
  clearAdaAnnotations,
  SEED_SLUG,
  SEED_TITLE,
  signInSeeded,
} from "./seeded.ts";
import {
  type DrawnShape,
  drawnShapes,
  enableViewerHooks,
  instrumentPlaintext,
  leaks,
  viewerHook,
  volumeHook,
} from "./viewer.ts";

// Seeded accounts sign in here; one at a time (seeded.ts).
test.describe.configure({ mode: "serial" });

const card = (page: Page) =>
  page.locator('[data-guide="project-card"]').filter({ hasText: SEED_TITLE });

test("a seeded member opens the project and sees its decrypted texts and secret", async ({
  page,
}) => {
  // Six axe passes (two themes each): slow when the whole suite runs in parallel.
  test.setTimeout(60_000);
  await signInSeeded(page, CHIARA);
  // The table's row: status and role; no site, no protection.
  const badges = card(page);
  await expect(badges).toContainText("Active");
  await expect(badges).toContainText("Annotator");
  await expect(badges).not.toContainText("Site: Bologna");
  await expect(badges.locator('[data-guide="project-encryption"]')).toHaveCount(0);
  await expect(page.getByRole("columnheader", { name: "Role" })).toBeVisible();
  // The page never scrolls sideways.
  for (const width of [1280, 1440, 1920, 375]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(card(page).first()).toBeVisible();
    await expectNoSidewaysScroll(page);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  // The slim footer: the version and the links, under every page but the workspace.
  const footer = page.locator('[data-guide="footer"]:visible');
  await expect(footer).toHaveCount(1);
  await expect(footer.locator('[data-guide="footer-security"]')).toHaveAttribute(
    "href",
    /\/security\/advisories\/new$/,
  );
  await expect(footer.locator('[data-guide="footer-source"]')).toBeVisible();
  // Annotators do not set projects up.
  await expect(card(page).locator('[data-guide="project-setup"]')).toHaveCount(0);

  await card(page).getByRole("link", { name: SEED_TITLE }).click();
  await expect(page.getByRole("heading", { name: SEED_TITLE })).toBeVisible();
  // No protection mode inside a project: the settings say it where it is chosen.
  await expect(page.locator('[data-guide="project-badges"]')).toContainText("Annotator");
  await expect(page.locator('[data-guide="project-encryption"]')).toHaveCount(0);
  // The landing: the workspace first, each required task's progress from the server's counts
  // within her sites, and the pages an annotator opens; no tabs. The one required task reads CT
  // series, and Bologna has only photos: a task with no targets there says nothing.
  await expect(page.getByRole("link", { name: "Open the workspace" })).toBeVisible();
  const progress = page.locator('[data-guide="project-progress"]');
  await expect(progress).toContainText("No items to annotate in your sites yet.");
  await expect(progress.locator('[data-guide="project-progress-task"]')).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(page.locator('[data-guide="project-statistics"]')).toBeVisible();
  await expect(page.locator('[data-guide="project-members"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="project-protocol"]')).toContainText(
    "Synthetic demo protocol",
  );
  await expect(page.locator('[data-guide="project-notes"]')).toContainText("Seeded by make seed");
  // No signed history, keys or audit log on the page: the decrypted protocol above proves the
  // key, and only an alert would show. Project secrets are for admins.
  await expect(page.locator('[data-guide="project-details"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="project-secrets"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="log-alert"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="project-key-changes"]')).toHaveCount(0);

  await expectNoViolations(page);

  // The audit chain is out of the UI, and in the API for admins only.
  const projectId = new URL(page.url()).pathname.split("/")[2];
  expect((await page.request.get(`/v1/projects/${projectId}/audit`)).status()).toBe(403);
  // In-app navigation: a reload would ask an untrusted browser to unlock again.
  await page.getByRole("link", { name: "Projects" }).click();
  await expect(card(page)).toBeVisible();
  await expectNoViolations(page);
});

test("a pending invitee sees the invitation and no project data", async ({ page }) => {
  const email = uniqueEmail("invitee");
  // A project whose admin has no app open: an open one would let them in.
  const project = await FreshProject.create("pending");
  const projectId = project.id;
  await project.invite(email);
  await signInWithOtp(page, email);
  await setUpKeys(page);

  const invitation = page.locator('[data-guide="invitation"]').filter({ hasText: project.title });
  await expect(invitation).toContainText("Waiting for access");
  await expect(invitation).toContainText("Viewer");
  // With no project yet, the invitation is the page's main content, not "No projects yet".
  await expect(page.getByText("No projects yet")).toHaveCount(0);
  await expect(page.locator('[data-guide="project-card"]')).toHaveCount(0);
  await expectNoViolations(page);

  await page.goto(`/projects/${projectId}`);
  await expect(page.locator('[data-guide="project-waiting"]')).toBeVisible();
  await expect(page.locator('[data-guide="project-protocol"]')).toHaveCount(0);

  // The gated pages show the same state and ask for the project once, not in a loop.
  for (const sub of ["statistics", "workspace"]) {
    let asked = 0;
    const count = (request: { url(): string }) => {
      if (new URL(request.url()).pathname === `/v1/projects/${projectId}`) asked++;
    };
    page.on("request", count);
    await page.goto(`/projects/${projectId}/${sub}`);
    await expect(page.locator('[data-guide="project-waiting"]')).toBeVisible();
    await page.waitForTimeout(2_000);
    page.off("request", count);
    expect(asked).toBeLessThanOrEqual(3);
  }
});

// --- Data access: the seed's rows decrypt in the page's worker -----------------------

interface SeedIndex {
  readonly patients: { pseudonym: string; site: string; meta: unknown }[];
  readonly studies: unknown[];
  readonly series: { id: string; description: string | undefined; meta: unknown }[];
  readonly unreadable: number;
  readonly assets: {
    seriesId: string;
    id: string;
    size: number;
    chunkSize: number;
    meta: unknown;
  }[];
}

/** Syncs the seed project's index and lists every series' assets, in the page's crypto worker. */
function seedIndex(page: Page): Promise<SeedIndex> {
  return page.evaluate(async (slug) => {
    // The dev server serves the modules the app already loaded: the same worker and keys.
    const load = (path: string) => import(/* @vite-ignore */ path);
    const [sync, assets] = await Promise.all([
      load(`${"/src/data/sync.ts"}`),
      load(`${"/src/data/assets.ts"}`),
    ]);
    const sites = new Map<string, string>();
    const projects = (await (await fetch("/v1/projects")).json()) as { id: string; slug: string }[];
    const project = projects.find((p) => p.slug === slug);
    if (!project) throw new Error("no seed project");
    for (const site of await (await fetch(`/v1/projects/${project.id}/sites`)).json()) {
      sites.set(site.id, site.name);
    }
    type Options = { queryKey: unknown[]; queryFn: (context: unknown) => Promise<unknown> };
    // As TanStack Query would, with the retries the queries ask for: other specs and the app's
    // own sync move the seed project's log, so a log fetch can be `log-stale` once.
    const client = {
      ensureQueryData: async (o: Options): Promise<unknown> => {
        for (let attempt = 1; ; attempt++) {
          try {
            return await o.queryFn({ client, queryKey: o.queryKey });
          } catch (error) {
            if (attempt === 3) throw error;
          }
        }
      },
      getQueryData: () => undefined,
    };
    const query = sync.projectIndexQuery(project.id) as Options;
    const index = await query.queryFn({ client, queryKey: query.queryKey });
    const { patients, studies, series, unreadable } = index as {
      patients: Map<string, { siteId: string; meta: { pseudonym: string } }>;
      studies: Map<string, { meta: unknown }>;
      series: Map<string, { id: string; meta: { description?: string } }>;
      unreadable: Map<string, unknown>;
    };
    const listed = [];
    for (const one of series.values()) {
      const assetsQuery = assets.seriesAssetsQuery(project.id, one.id) as Options;
      const result = (await assetsQuery.queryFn({ client, queryKey: assetsQuery.queryKey })) as {
        assets: { row: { id: string; size: number; chunkSize: number }; meta: unknown }[];
        unreadable: unknown[];
      };
      if (result.unreadable.length > 0) throw new Error("an asset did not decrypt");
      for (const { row, meta } of result.assets) {
        listed.push({
          seriesId: one.id,
          id: row.id,
          size: row.size,
          chunkSize: row.chunkSize,
          meta,
        });
      }
    }
    return {
      patients: [...patients.values()].map((p) => ({
        pseudonym: p.meta.pseudonym,
        site: sites.get(p.siteId) ?? "",
        meta: p.meta,
      })),
      studies: [...studies.values()].map((s) => s.meta),
      series: [...series.values()].map((s) => ({
        id: s.id,
        description: s.meta.description,
        meta: s.meta,
      })),
      unreadable: unreadable.size,
      assets: listed,
    };
  }, SEED_SLUG);
}

/** Plaintext `[start, end)` of an asset through the project's asset loader. */
function readAsset(
  page: Page,
  asset: SeedIndex["assets"][number],
  start: number,
  end: number,
): Promise<number[]> {
  return page.evaluate(
    async ({ slug, asset, start, end }) => {
      const loader = await import(/* @vite-ignore */ `${"/src/data/assets.ts"}`);
      const projects = (await (await fetch("/v1/projects")).json()) as {
        id: string;
        slug: string;
      }[];
      const projectId = projects.find((p) => p.slug === slug)?.id ?? "";
      const rows = await (
        await fetch(`/v1/projects/${projectId}/assets?seriesId=${asset.seriesId}`)
      ).json();
      const row = rows.items.find((r: { id: string }) => r.id === asset.id);
      return [...(await loader.assetLoader(projectId).read(row, start, end))];
    },
    { slug: SEED_SLUG, asset, start, end },
  );
}

function expectEntityMeta(documents: unknown[]): void {
  for (const document of documents) {
    expect(validate("urn:ygg:schema:data:entity-meta:1", document).ok).toBe(true);
  }
}

test("the seed's rows decrypt into entity metadata for Ada, at both sites", async ({ page }) => {
  await signInSeeded(page, ADA);
  const index = await seedIndex(page);
  expect(index.unreadable).toBe(0);
  expect(index.patients.map((p) => [p.pseudonym, p.site]).sort()).toEqual([
    ["SEED-001", "Modena"],
    ["SEED-002", "Bologna"],
    ["SEED-003", "Modena"],
  ]);
  expect(index.patients.find((p) => p.pseudonym === "SEED-001")?.meta).toMatchObject({
    form: { sex: { choice: "female" }, age: { value: 54 } },
  });
  expect(index.studies).toHaveLength(3);
  expect(index.series.map((s) => s.description).sort()).toEqual([
    "Synthetic CT phantom",
    "Synthetic FLAIR",
    "Synthetic MR volume",
    "Synthetic T1",
    "Synthetic T1 post-contrast",
    "Synthetic T2",
    "Synthetic lesion photo",
  ]);
  // 16 CT slices, one NIfTI, one photo, and 12 slices of each of the four brain sequences.
  expect(index.assets).toHaveLength(66);
  expectEntityMeta([
    ...index.patients.map((p) => p.meta),
    ...index.studies,
    ...index.series.map((s) => s.meta),
    ...index.assets.map((a) => a.meta),
  ]);
});

test("reading chunk k of an asset fetches only the header and that chunk", async ({ page }) => {
  await signInSeeded(page, ADA);
  const index = await seedIndex(page);
  const mr = index.assets.find((a) => (a.meta as { format: string }).format === "nifti");
  if (!mr) throw new Error("no NIfTI asset");
  const ranges: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("X-Amz-Signature")) ranges.push(request.headers().range ?? "none");
  });

  const chunk = mr.chunkSize;
  const second = 37 + (chunk + 16);
  // The NIfTI volume spans two chunks; read 100 bytes of chunk 1.
  const bytes = await readAsset(page, mr, chunk, chunk + 100);
  expect(ranges).toEqual(["bytes=0-36", `bytes=${second}-${mr.size - 1}`]);
  expect(bytes).toEqual([...niftiVolume().subarray(chunk, chunk + 100)]);

  // Cached chunks fetch nothing; chunk 0 fetches only its own bytes.
  ranges.length = 0;
  await readAsset(page, mr, chunk + 10, chunk + 20);
  expect(ranges).toEqual([]);
  const head = await readAsset(page, mr, 0, 352);
  expect(ranges).toEqual([`bytes=37-${second - 1}`]);
  expect(head).toEqual([...niftiVolume().subarray(0, 352)]);
});

test("Chiara's rows are Bologna's only, and her photo decrypts", async ({ page }) => {
  await signInSeeded(page, CHIARA);
  const index = await seedIndex(page);
  expect(index.unreadable).toBe(0);
  expect(index.patients.map((p) => [p.pseudonym, p.site])).toEqual([["SEED-002", "Bologna"]]);
  expect(index.series.map((s) => s.description)).toEqual(["Synthetic lesion photo"]);
  expect(index.assets.map((a) => a.meta)).toEqual([
    { kind: "asset", format: "png", mediaType: "image/png", image: { width: 256, height: 192 } },
  ]);
  expectEntityMeta([...index.patients.map((p) => p.meta), ...index.studies]);
  const [photo] = index.assets;
  if (!photo) throw new Error("no photo");
  const png = photoPng();
  expect(await readAsset(page, photo, 0, png.length)).toEqual([...png]);
});

// --- Workspace: the viewer shell and the worklist over the decrypted index ---------

/** From the project list to the seed project's workspace, by in-app navigation. */
async function openWorkspace(page: Page): Promise<void> {
  await card(page).getByRole("link", { name: SEED_TITLE }).click();
  await page.locator('[data-guide="project-workspace"]').click();
  await expect(
    page.locator('[data-guide="workspace-top-bar"]').getByRole("link", { name: SEED_TITLE }),
  ).toBeVisible();
  await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
}

const worklistRow = (page: Page, name: string) =>
  page.locator('[data-guide="worklist-tree"]').getByRole("row", { name: new RegExp(name) });

/** Expands a worklist row with its chevron. */
async function expand(page: Page, name: string): Promise<void> {
  await worklistRow(page, name).getByRole("button").click();
  await expect(worklistRow(page, name)).toHaveAttribute("aria-expanded", "true");
}

/** The open item's ID, from the URL. */
async function seriesId(page: Page): Promise<string> {
  const id = new URL(page.url()).searchParams.get("item");
  if (!id) throw new Error("no item open");
  return id;
}

/** Waits for the stack viewer to show its images. */
async function openViewer(page: Page) {
  const viewer = page.locator('[data-guide="stack-viewer"]');
  await expect(viewer).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
  return viewer;
}

/** The grey level (0–255) of a CT value under the DICOM window (centre 40, width 400). */
const hu = (value: number) => Math.min(255, Math.max(0, (255 * (value + 160)) / 400));

function expectRgb(actual: [number, number, number], expected: [number, number, number]) {
  for (const [i, value] of expected.entries()) {
    expect(Math.abs((actual[i] ?? 0) - value), `${actual} near ${expected}`).toBeLessThan(8);
  }
}

test("Ada browses the seed project in the workspace: worklist, viewer, focus mode, cheat sheet", async ({
  page,
}) => {
  await page.addInitScript(enableViewerHooks);
  await page.addInitScript(instrumentPlaintext);
  await signInSeeded(page, ADA);
  await openWorkspace(page);
  const tree = page.locator('[data-guide="worklist-tree"]');
  await expect(tree.getByRole("row")).toHaveCount(3);
  await expect(worklistRow(page, "SEED-001")).toContainText("Modena");
  await expect(worklistRow(page, "SEED-002")).toContainText("Bologna");
  await expect(page.locator('[data-guide="worklist-count"]')).toHaveText("3 patients");
  await expect(page.locator('[data-guide="worklist-unreadable"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="rail"]')).toBeVisible();
  // The workspace is a dark reading room whatever the app theme.
  await expect(page.locator('[data-guide="workspace"]')).toHaveAttribute("data-theme", "dark");
  await expect(page.locator('[data-guide="footer"]')).toHaveCount(0);
  await expectNoViolations(page);

  // Site filter: Ada belongs to no single site.
  await page.locator('[data-guide="worklist-site"]').getByRole("button").click();
  await page.getByRole("option", { name: "Bologna" }).click();
  await expect(tree.getByRole("row")).toHaveCount(1);
  await expect(page.locator('[data-guide="worklist-count"]')).toHaveText("1 of 3 patients");
  await page.locator('[data-guide="worklist-site"]').getByRole("button").click();
  await page.getByRole("option", { name: "All sites" }).click();
  await page.getByRole("searchbox", { name: "Search pseudonyms" }).fill("001");
  await expect(tree.getByRole("row")).toHaveCount(1);
  await page.getByRole("searchbox", { name: "Search pseudonyms" }).fill("");

  // Open the CT series: patient (→ study, with several) → series.
  await expand(page, "SEED-001");
  const closed = page.locator(
    '[data-guide="worklist-study"][aria-expanded="false"], [data-guide="worklist-group"][aria-expanded="false"]',
  );
  while ((await closed.count()) > 0) await closed.first().getByRole("button").click();
  await worklistRow(page, "Synthetic CT phantom").click();
  await expect(page).toHaveURL(/\/workspace\?item=/);
  await expect(page.locator('[data-guide="workspace-patient"]')).toHaveText("SEED-001");
  await openPanel(page, "info");
  await expect(page.locator('[data-guide="item-summary"]')).toContainText("Synthetic CT phantom");
  await expect(page.locator('[data-guide="undo"]')).toBeDisabled();
  await expect(page.locator('[data-guide="redo"]')).toBeDisabled();

  // The manifest's layout for CT is MPR: three planes of the volume.
  const mpr = page.locator('[data-guide="volume-viewer"]');
  await expect(mpr).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
  await expect(mpr.locator('[data-guide="volume-plane"]')).toHaveText([
    "Axial",
    "Sagittal",
    "Coronal",
  ]);
  await expect(mpr.locator('[data-guide="volume-voi"]').first()).toHaveText("W 400 L 40");
  await pickLayout(page, "Image by image");

  // The stack viewer shows the decrypted CT; pixel checks under the DICOM window
  // (centre 40, width 400). The middle image (8 of 16) is slice 7, z = −5 mm.
  const viewer = await openViewer(page);
  await expect(viewer.locator('[data-guide="stack-position"]')).toHaveText("Image 8 of 16");
  await expect(viewer.locator('[data-guide="stack-voi"]')).toHaveText("W 400 L 40");
  await expect(viewer.locator('[data-guide="stack-scale"]')).toContainText(/\d+ mm/);
  const ct = viewerHook(page, await seriesId(page));
  expect((await ct.sampleImage([1, 1])).rgb[0], "air").toBeLessThan(5);
  expect((await ct.sampleImage([32, 46])).rgb[0], "spine (700 HU)").toBeGreaterThan(250);
  expect((await ct.sampleImage([38, 27])).rgb[0], "lesion (120 HU)").toBeCloseTo(hu(120), -1);
  const tissue = (await ct.sampleImage([20, 32])).rgb[0];
  expect(Math.abs(tissue - hu(40)), "soft tissue (40 ± 10 HU)").toBeLessThan(10);
  // Radiological convention: patient right on the screen's left, anterior at the top.
  const right = await ct.sampleImage([10, 32]);
  const left = await ct.sampleImage([50, 32]);
  expect(right.canvas[0]).toBeLessThan(left.canvas[0]);
  expect((await ct.sampleImage([32, 10])).canvas[1]).toBeLessThan(right.canvas[1]);
  for (const [edge, letter] of [
    ["top", "A"],
    ["bottom", "P"],
    ["left", "R"],
    ["right", "L"],
  ] as const) {
    await expect(viewer.locator(`[data-guide="stack-orientation-${edge}"]`)).toHaveText(letter);
  }
  await expectNoViolations(page);

  // Keys move through the stack; a window preset is undone and redone.
  await viewer.locator('[data-guide="stack-canvas"]').click();
  await page.keyboard.press("ArrowDown");
  await expect(viewer.locator('[data-guide="stack-position"]')).toHaveText("Image 9 of 16");
  // The presets are the toolbar's Image entry's, each by its name.
  await toolbarMenu(page, "stack-image-menu");
  await page.locator('[data-guide="stack-window-lung"]').click();
  await page.keyboard.press("Escape");
  await expect(viewer.locator('[data-guide="stack-voi"]')).toHaveText("W 1500 L -600");
  await expect(page.locator('[data-guide="undo"]')).toBeEnabled();
  await viewer.locator('[data-guide="stack-canvas"]').click();
  await page.keyboard.press("Control+z");
  await expect(viewer.locator('[data-guide="stack-voi"]')).toHaveText("W 400 L 40");
  await page.keyboard.press("Control+Shift+z");
  await expect(viewer.locator('[data-guide="stack-voi"]')).toHaveText("W 1500 L -600");
  await page.keyboard.press("r");
  await expect(viewer.locator('[data-guide="stack-voi"]')).toHaveText("W 400 L 40");
  // A crosshair cursor over the image.
  await expect(viewer.locator('[data-guide="stack-canvas"] canvas').first()).toHaveCSS(
    "cursor",
    "crosshair",
  );
  // At this zoom an image pixel spans many screen pixels: nearest-neighbour sampling.
  expect(await ct.interpolation()).toBe("NEAREST");
  // Dragging with the primary button changes the window; R resets it.
  const canvas = await viewer.locator('[data-guide="stack-canvas"]').boundingBox();
  if (!canvas) throw new Error("no canvas");
  const centre = { x: canvas.x + canvas.width / 2, y: canvas.y + canvas.height / 2 };
  await page.mouse.move(centre.x - 60, centre.y - 40);
  await page.mouse.down();
  await page.mouse.move(centre.x, centre.y, { steps: 5 });
  await page.mouse.up();
  await expect(viewer.locator('[data-guide="stack-voi"]')).not.toHaveText("W 400 L 40");
  await page.keyboard.press("r");
  await expect(viewer.locator('[data-guide="stack-voi"]')).toHaveText("W 400 L 40");
  // No magnifier and no "Actual size" any more.
  await expect(page.locator('[data-guide="stack-tool-magnify"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="stack-actual-size"]')).toHaveCount(0);
  // The Zoom tool: a click zooms in around the point; Alt+click zooms out.
  const zoomText = viewer.locator('[data-guide="stack-zoom"]');
  const percent = async () => Number((await zoomText.textContent())?.replace(/\D/g, ""));
  const fitted = await percent();
  await page.keyboard.press("z");
  await expect(page.locator('[data-guide="stack-tool-zoom"]')).toBeChecked();
  const spot = { x: centre.x + 30, y: centre.y - 20 };
  await page.mouse.click(spot.x, spot.y);
  await expect.poll(percent).toBeGreaterThanOrEqual(fitted * 2 - 1);
  expect(await percent()).toBeLessThanOrEqual(fitted * 2 + 1);
  await page.keyboard.down("Alt");
  await page.mouse.click(spot.x, spot.y);
  await page.keyboard.up("Alt");
  await expect.poll(async () => Math.abs((await percent()) - fitted)).toBeLessThanOrEqual(1);
  // Mirror the view: right and left swap, and swap back on the second press. The button is a
  // toggle, pressed while the view is mirrored.
  const flip = page.locator('[data-guide="stack-flip"]');
  await toolbarMenu(page, "stack-image-menu");
  await expect(flip).toHaveAttribute("aria-pressed", "false");
  await flip.click();
  await expect(viewer.locator('[data-guide="stack-orientation-left"]')).toHaveText("L");
  await expect(flip).toHaveAttribute("aria-pressed", "true");
  await flip.click();
  await expect(viewer.locator('[data-guide="stack-orientation-left"]')).toHaveText("R");
  await expect(flip).toHaveAttribute("aria-pressed", "false");
  // Fitting keeps a mirror.
  await flip.click();
  await page.locator('[data-guide="stack-fit"]').click();
  await expect(viewer.locator('[data-guide="stack-orientation-left"]')).toHaveText("L");
  await expect(flip).toHaveAttribute("aria-pressed", "true");
  // The entry closed, the keys are the viewer's again: R resets the view, the mirror too.
  await page.keyboard.press("Escape");
  await page.keyboard.press("r");
  await expect(viewer.locator('[data-guide="stack-orientation-left"]')).toHaveText("R");
  await toolbarMenu(page, "stack-image-menu");
  await expect(flip).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Escape");
  await page.keyboard.press("w");
  // The uncompressed instances went to Cornerstone as ArrayBuffers only.
  expect(await leaks(page)).toEqual([]);

  // Focus mode: F hides everything but the viewer and the floating palette.
  await page.keyboard.press("f");
  await expect(page.locator('[data-guide="workspace-top-bar"]')).toBeHidden();
  await expect(page.locator('[data-guide="workspace-worklist"]')).toBeHidden();
  await expect(page.locator('[data-guide="rail"]')).toBeHidden();
  await expect(page.locator('[data-guide="tool-palette"]')).toBeVisible();
  await expectNoViolations(page);
  await page.keyboard.press("f");
  await expect(page.locator('[data-guide="workspace-top-bar"]')).toBeVisible();
  await expect(page.locator('[data-guide="viewer-toolbar"]')).toBeVisible();

  // The cheat sheet lists every registered shortcut.
  await page.keyboard.press("?");
  const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(sheet.locator('[data-guide="shortcut-shell.focus-mode"]')).toContainText("F");
  await expect(sheet.locator('[data-guide="shortcut-shell.undo"]')).toContainText("Ctrl+Z");
  await expect(sheet.locator('[data-guide="shortcut-shell.redo"]')).toContainText("Ctrl+Shift+Z");
  await expect(sheet.locator('[data-guide="shortcut-stack.window-level"]')).toContainText("W");
  await expectNoViolations(page);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();

  // The worklist is a drawer, closed while the item's tasks are on screen. Opened again, the
  // selection is there: the CT series is still selected.
  await expect(page.locator('[data-guide="workspace-worklist"]')).toBeHidden();
  await page.getByRole("button", { name: "Show the worklist" }).click();
  await expect(worklistRow(page, "Synthetic CT phantom")).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Hide the worklist" }).click();
  await expect(page.locator('[data-guide="workspace-worklist"]')).toBeHidden();
});

test("Ada filters the worklist by clinical form answers; a reload keeps the filters", async ({
  page,
}) => {
  await signInSeeded(page, ADA);
  await openWorkspace(page);
  const tree = page.locator('[data-guide="worklist-tree"]');
  const count = page.locator('[data-guide="worklist-count"]');
  await expect(tree.getByRole("row")).toHaveCount(3);
  await page.locator('[data-guide="worklist-filters-toggle"]').click();
  // A choice: SEED-002 and SEED-003 are male.
  await page.locator('[data-guide="worklist-filter-sex"]').getByRole("button").click();
  await page.getByRole("option", { name: "Male", exact: true }).click();
  await expect(tree.getByRole("row")).toHaveCount(2);
  await expect(count).toHaveText("2 of 3 patients");
  // And a number range: only SEED-003 (47) is between 40 and 50.
  const age = page.locator('[data-guide="worklist-filter-age"]');
  await age.getByRole("textbox", { name: "Age from" }).fill("40");
  await age.getByRole("textbox", { name: "Age to" }).fill("50");
  await age.getByRole("textbox", { name: "Age to" }).press("Enter");
  await expect(tree.getByRole("row")).toHaveCount(1);
  await expect(worklistRow(page, "SEED-003")).toBeVisible();
  await expect(count).toHaveText("1 of 3 patients");
  await expect(page.locator('[data-guide="worklist-filters-toggle"]')).toHaveAccessibleName(
    "Filters (2)",
  );
  await expect(page).toHaveURL(/[?&]form=/);
  await expectNoViolations(page);

  // A reload (and opening an item) keeps both filters: they live in the URL.
  await page.reload();
  await unlockAgain(page, ADA);
  await expect(tree.getByRole("row")).toHaveCount(1, { timeout: 30_000 });
  await expect(worklistRow(page, "SEED-003")).toBeVisible();
  await expect(page.locator('[data-guide="worklist-filter-sex"]')).toContainText("Male");
  await expect(age.getByRole("textbox", { name: "Age from" })).toHaveValue("40");
  await worklistRow(page, "SEED-003").click();
  await expect(page).toHaveURL(/[?&]item=/);
  await expect(page).toHaveURL(/[?&]form=/);
  // Pressing the patient opened it: still the one patient, its series below.
  await expect(page.locator('[data-guide="worklist-patient"]')).toHaveCount(1);

  await page.locator('[data-guide="worklist-filters-clear"]').click();
  await expect(page.locator('[data-guide="worklist-patient"]')).toHaveCount(3);
  await expect(page).not.toHaveURL(/[?&]form=/);
});

test("the seeded brain MR study opens in the four-sequence hanging protocol", async ({ page }) => {
  await page.addInitScript(enableViewerHooks);
  await signInSeeded(page, ADA);
  await openWorkspace(page);
  // The patient's one study, in its protocol: the patient's overview opens its layout.
  await worklistRow(page, "SEED-003").click();
  await page.locator('[data-guide="patient-overview-layout"]').click();
  const protocol = page.locator('[data-guide="hanging-protocol"]');
  await expect(protocol).toHaveAttribute("data-protocol", "t1-t1c-t2-flair", { timeout: 30_000 });
  const cells = protocol.locator('[data-guide="hanging-cell"]');
  await expect(cells).toHaveCount(4);
  await expect(cells.locator('[data-guide="hanging-cell-label"]')).toHaveText([
    "T1",
    "T1c",
    "T2",
    "FLAIR",
  ]);
  for (const cell of await cells.all()) {
    await expect(cell.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
      "data-loaded",
      "true",
      { timeout: 30_000 },
    );
  }
  // Each cell shows its own sequence: the ventricles (the volume's centre) are bright on T2 only.
  const ids = await cells.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-series") ?? ""),
  );
  const grey = async (id: string) =>
    (await volumeHook(page, id).sampleWorld("plane", [-2, -2, -2.5])).rgb[0];
  const [t1 = 0, , t2 = 0, flair = 0] = await Promise.all(ids.map(grey));
  expect(t2).toBeGreaterThan(t1 + 50);
  expect(t2).toBeGreaterThan(flair + 50);
  await expectNoViolations(page);
});

test("Chiara's worklist is Bologna's only, her photo displays; on a phone the panels are bottom sheets", async ({
  page,
}) => {
  await page.addInitScript(enableViewerHooks);
  await signInSeeded(page, CHIARA);
  await openWorkspace(page);
  const tree = page.locator('[data-guide="worklist-tree"]');
  await expect(tree.getByRole("row")).toHaveCount(1);
  await expect(worklistRow(page, "SEED-002")).toBeVisible();
  await expect(page.locator('[data-guide="worklist-scope"]')).toHaveText("Site: Bologna");
  await expect(page.locator('[data-guide="worklist-site"]')).toHaveCount(0);
  // The patient's one study and one photo: the photo sits right under the patient.
  await expand(page, "SEED-002");
  await expect(worklistRow(page, "Synthetic lesion photo")).toBeVisible();
  await expect(tree.getByRole("row")).toHaveCount(2);
  await expectNoViolations(page);

  // The photo, decoded from memory: the dark lesion in the middle, skin in the corner. No
  // millimetres and no patient orientation for a photo.
  await worklistRow(page, "Synthetic lesion photo").click();
  const viewer = await openViewer(page);
  await expect(viewer.locator('[data-guide="stack-position"]')).toHaveText("Image 1 of 1");
  const photo = viewerHook(page, await seriesId(page));
  expectRgb((await photo.sampleImage([128, 96])).rgb, [92, 58, 44]);
  expectRgb((await photo.sampleImage([5, 5])).rgb, [222, 180, 150]);
  await expect(viewer.locator('[data-guide="stack-scale"]')).toHaveCount(0);
  await expect(viewer.locator('[data-guide="stack-orientation-top"]')).toHaveCount(0);
  await expectNoViolations(page);

  // Phone: the viewer fills the screen; the worklist and tasks open as bottom sheets.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('[data-guide="workspace"]')).toHaveAttribute("data-layout", "phone");
  await expect(page.locator('[data-guide="workspace-worklist"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="workspace-viewer"]')).toBeVisible();
  // A phone views: no annotation mode.
  await expect(page.locator('[data-guide="mode-switch"]')).toHaveCount(0);
  await expectNoViolations(page);
  await page.locator('[data-guide="open-worklist"]').click();
  const worklist = page.getByRole("dialog", { name: "Worklist" });
  await expect(worklist).toBeVisible();
  await expectNoViolations(page);
  // The photo is open; picking the patient closes the sheet.
  await worklist.getByRole("row", { name: /SEED-002/ }).click();
  await expect(worklist).toBeHidden();
  await expect(page.locator('[data-guide="workspace-patient"]')).toHaveText("SEED-002");
  await page.locator('[data-guide="open-tasks"]').click();
  const tasks = page.getByRole("dialog", { name: "Tasks" });
  await expect(tasks.locator('[data-guide="item-summary"]')).toContainText("SEED-002");
  await page.keyboard.press("Escape");
  await expect(tasks).toBeHidden();
});

/** The seed's geometry tasks. */
const SHAPE_TASKS = ["landmarks", "lesion-box", "lesion-outline"];

/** Unlocks the keys again on the page that asks (a reload, a new tab), without trusting it. */
async function unlockAgain(page: Page, _email: string): Promise<void> {
  await unlockHere(page);
}

/** Opens the seed's CT series in the workspace. */
async function openCtSeries(page: Page): Promise<void> {
  await openWorkspace(page);
  await expand(page, "SEED-001");
  // The CT sits in its modality's folder when the patient has more than one CT series.
  const ct = worklistRow(page, "Synthetic CT phantom");
  const folder = page.locator('[data-guide="worklist-group"][aria-expanded="false"]');
  while ((await ct.count()) === 0 && (await folder.count()) > 0) {
    await folder.first().getByRole("button").click();
  }
  await ct.click();
  await openPanel(page, "info");
  await expect(page.locator('[data-guide="item-summary"]')).toContainText("Synthetic CT phantom");
}

test("Ada annotates from her queue: autosave, reload, a closed tab's draft, submit; Bruno sees them", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  await clearAdaAnnotations(["finding", "description", ...SHAPE_TASKS]);
  const context = await browser.newContext();
  let page = await context.newPage();
  await signInSeeded(page, ADA);
  await openWorkspace(page);
  const panel = page.locator('[data-guide="workspace-task-panel"]');
  // The queue opens the first target lacking her answer to a required task: the CT series.
  await page.locator('[data-guide="next-item"]').click();
  await openPanel(page, "info");
  await expect(page.locator('[data-guide="item-summary"]')).toContainText("Synthetic CT phantom");
  await annotate(page);

  const finding = panel.locator('[data-guide="task-finding"]');
  await expect(finding.getByRole("radiogroup", { name: "Finding" })).toBeVisible();
  // The description is asked only for a lesion (show-if).
  await expect(panel.locator('[data-guide="task-description"]')).toHaveCount(0);
  // The panel opens on what the item still requires: the questions, of four tasks.
  await expect(panel.locator('[data-guide="task-switcher"]')).toContainText("Questions");
  await expect(panel.locator('[data-guide="task-progress"]')).toContainText("0 / 4 done");
  await expectNoViolations(page);

  // Alt+↓ and Alt+↑ turn the task pages; the page open is in the address, so a reload keeps it.
  // (The questions are the last page here.)
  const switcher = panel.locator('[data-guide="task-switcher"]').getByRole("button");
  await page.keyboard.press("Alt+ArrowUp");
  await expect(switcher).not.toContainText("Questions");
  await expect(page).toHaveURL(/task=(?!questions)/);
  const turned = await switcher.textContent();
  await page.reload();
  await unlockAgain(page, ADA);
  await expect(switcher).toHaveText(turned ?? "", { timeout: 20_000 });
  await page.keyboard.press("Alt+ArrowDown");
  await expect(switcher).toContainText("Questions");
  await expect(page).toHaveURL(/task=questions/);

  // Number keys pick the options of the active task from anywhere but a text field.
  // Out of any field: the panel's progress bar takes no focus.
  await page.locator('[data-guide="task-progress"]').click();
  await page.keyboard.press("2");
  await expect(finding.getByRole("radio", { name: "Lesion" })).toBeChecked();
  const description = panel.getByRole("textbox", { name: "Lesion description" });
  await description.fill("Hyperdense lesion");
  // The top bar's sync cloud says where the work stands.
  await expectSynced(page);
  // Each change is on the undo stack.
  await expect(page.locator('[data-guide="undo"]')).toBeEnabled();

  // A reload locks the keys of this untrusted browser; once unlocked, the draft is back.
  await page.reload();
  await unlockAgain(page, ADA);
  await expect(finding.getByRole("radio", { name: "Lesion" })).toBeChecked({ timeout: 20_000 });
  await expect(description).toHaveValue("Hyperdense lesion");
  // No status chip on her own answers; on the server they are drafts.
  await expect(finding.locator('[data-guide="annotation-status"]')).toHaveCount(0);
  expect(await adaStatuses(["finding", "description"])).toEqual(["draft", "draft"]);

  // The server is unreachable: the change is kept on the device only, and the tab is closed.
  await page.route(/\/annotations(\/[^/?]+\/revisions)?(\?.*)?$/, (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
  await description.fill("Hyperdense lesion, 12 mm");
  await expect(syncCloud(page)).toHaveAttribute("data-state", "offline", { timeout: 15_000 });
  await syncCloud(page).click();
  await expect(page.locator('[data-guide="sync-details-state"]')).toContainText(
    "Changes sync when back online",
  );
  const url = page.url();
  await page.close();

  // A new tab recovers the draft from the device and saves it.
  page = await context.newPage();
  await page.goto(url);
  await unlockAgain(page, ADA);
  const again = page.locator('[data-guide="workspace-task-panel"]');
  await expect(again.getByRole("textbox", { name: "Lesion description" })).toHaveValue(
    "Hyperdense lesion, 12 mm",
    { timeout: 20_000 },
  );
  // The device draft brings it back, unless the closing tab's last save (sent `keepalive` when
  // it was hidden, past the page's routes) reached the server first.
  await expectSynced(page);

  // Leaving annotation mode submits (the seed's explicit submission).
  await submitByLeaving(page, { stay: true });
  await expect
    .poll(() => adaStatuses(["finding", "description"]), { timeout: 30_000 })
    .toEqual(["submitted", "submitted"]);
  await expectNoViolations(page);
  // Nothing else in her scope needs the finding: the queue goes on with optional work.
  expect(await adaNextItem(false)).toBeNull();
  const optional = await adaNextItem(true);
  expect(optional?.optional).toBe(true);
  const before = new URL(page.url()).searchParams.get("item");
  await page.locator('[data-guide="next-item"]').click();
  await expect.poll(() => new URL(page.url()).searchParams.get("item")).not.toBe(before);
  await expect(page.locator('[data-guide="queue-empty"]')).toHaveCount(0);
  await context.close();

  // Bruno, an admin, sees her answers in opinions mode, read-only: nobody accepts or rejects.
  const admin = await browser.newContext();
  const bruno = await admin.newPage();
  await signInSeeded(bruno, BRUNO);
  await openCtSeries(bruno);
  const brunoPanel = await openPanel(bruno, "opinions");
  const items = brunoPanel.locator('[data-guide="review-item"]');
  await expect(items).toHaveCount(2);
  // Opinions are grouped under their task's name.
  const ofTask = (name: string) =>
    brunoPanel
      .locator('[data-guide="review-task"]')
      .filter({ hasText: name })
      .locator('[data-guide="review-item"]');
  const findingItem = ofTask("Finding");
  // Readers by their profile name.
  await expect(findingItem.locator('[data-guide="review-author"]')).toHaveText("Ada Lovelace");
  // Opinions show answers as text.
  await expect(findingItem.locator('[data-guide="field-answer"]')).toHaveText("Lesion");
  await expect(ofTask("Lesion description").locator('[data-guide="field-answer"]')).toHaveText(
    "Hyperdense lesion, 12 mm",
  );
  await expect(findingItem.locator('[data-guide="annotation-status"]')).toHaveText("Submitted");
  await expect(findingItem.getByRole("button", { name: /^(Accept|Reject)$/ })).toHaveCount(0);
  await expectNoViolations(bruno);
  await admin.close();
});

type Point3 = [number, number, number];

/** Expects `actual` within `tolerance` of `expected`, coordinate by coordinate. */
function expectNear(actual: readonly number[], expected: readonly number[], tolerance: number) {
  expect(actual).toHaveLength(expected.length);
  for (const [i, value] of expected.entries()) {
    expect(Math.abs((actual[i] ?? Number.NaN) - value), `${actual} near ${expected}`).toBeLessThan(
      tolerance,
    );
  }
}

/** The shapes over `view` once there are `count` of them. */
async function shapesOn(page: Page, view: string, count: number) {
  await expect
    .poll(async () => (await drawnShapes(page, view)).shapes.length, { timeout: 15_000 })
    .toBe(count);
  return drawnShapes(page, view);
}

const byTask = (shapes: readonly DrawnShape[], task: string) => {
  const found = shapes.find((shape) => shape.task === task);
  if (!found) throw new Error(`no ${task} shape`);
  return found;
};

test("Ada draws, edits and undoes points and boxes on the CT volume and a polygon on a photo; reloads give the same geometry", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await clearAdaAnnotations(["finding", "description", ...SHAPE_TASKS]);
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(enableViewerHooks);
  await page.addInitScript(instrumentPlaintext);
  await signInSeeded(page, ADA);
  await openCtSeries(page);
  await annotate(page);
  const mpr = page.locator('[data-guide="volume-viewer"]');
  // Loaded in annotation mode's layout, as the reload below loads it: the same fitted view.
  await page.reload();
  await unlockAgain(page, ADA);
  await expect(mpr).toHaveAttribute("data-loaded", "true", { timeout: 30_000 });
  const ct = volumeHook(page, await seriesId(page));
  const panel = page.locator('[data-guide="workspace-task-panel"]');
  const landmarks = panel.locator('[data-guide="task-landmarks"]');
  const boxes = panel.locator('[data-guide="task-lesion-box"]');
  // The required finding first (the panel opens on it), so the section can be submitted at the end.
  await panel.locator('[data-guide="task-progress"]').click();
  await page.keyboard.press("1");
  await expect(panel.getByRole("radio", { name: "Normal" })).toBeChecked();
  await expectNoViolations(page);

  // A point (landmark): pick its label, click the axial view. It is stored in patient LPS.
  const centre = await ct.focalPoint("axial");
  const at = (dx: number, dy: number): Point3 => [centre[0] + dx, centre[1] + dy, centre[2]];
  const client = (world: Point3) => ct.clientPoint("axial", world);
  await showTask(page, "Landmarks");
  await landmarks.getByRole("radio", { name: "Lesion centre" }).click();
  const [px, py] = await client(at(20, -15));
  await page.mouse.click(px, py);
  let axial = await shapesOn(page, "axial", 1);
  const point = byTask(axial.shapes, "landmarks");
  expect(point.selector).toMatchObject({ space: "patient-LPS", frameOfReference: "series" });
  expectNear(point.selector.geometry.coordinates as number[], at(20, -15), 1.5);
  await expect(landmarks.locator('[data-guide="shape-count"]')).toContainText("1 shape");

  // A box: O arms the box tool of the box task; a drag draws it, flat on the axial slice.
  await showTask(page, "Lesion extent");
  await page.locator('[data-guide="workspace-viewer"]').hover();
  await page.keyboard.press("o");
  await expect(boxes.getByRole("radio", { name: "Lesion" })).toBeChecked();
  const [x0, y0] = await client(at(-30, -30));
  const [x1, y1] = await client(at(-10, 10));
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: 6 });
  await page.mouse.up();
  axial = await shapesOn(page, "axial", 2);
  const box = byTask(axial.shapes, "lesion-box").selector.geometry;
  expectNear(box.min ?? [], [centre[0] - 30, centre[1] - 30, centre[2]], 1.5);
  expectNear(box.max ?? [], [centre[0] - 10, centre[1] + 10, centre[2]], 1.5);
  expect(box.min?.[2]).toBe(box.max?.[2]);
  await expectSynced(page);

  // Undo takes the box away, redo draws it again.
  await page.keyboard.press("Control+z");
  await shapesOn(page, "axial", 1);
  await page.keyboard.press("Control+Shift+z");
  axial = await shapesOn(page, "axial", 2);
  expect(byTask(axial.shapes, "lesion-box").selector.geometry).toEqual(box);

  // Escape puts the tool down; then the point can be dragged elsewhere, and the move undone.
  await page.keyboard.press("Escape");
  await expect(boxes.getByRole("radio", { name: "Lesion" })).not.toBeChecked();
  const moved = await client(at(25, -5));
  await page.mouse.move(px, py);
  await page.mouse.down();
  await page.mouse.move(moved[0], moved[1], { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const shapes = (await drawnShapes(page, "axial")).shapes;
      return (byTask(shapes, "landmarks").selector.geometry.coordinates as number[])[0];
    })
    .toBeCloseTo(centre[0] + 25, 0);
  await page.keyboard.press("Control+z");
  await expect
    .poll(async () => byTask((await drawnShapes(page, "axial")).shapes, "landmarks").selector)
    .toEqual(point.selector);

  // Deleting the shape selected in the viewer (Delete), and undoing that.
  await page.mouse.click(x0, (y0 + y1) / 2);
  await expect(boxes.locator('[data-guide="shape-item"][data-selected]')).toHaveCount(1);
  await page.locator('[data-guide="workspace-viewer"]').hover();
  await page.keyboard.press("Delete");
  await shapesOn(page, "axial", 1);
  await expect(boxes.locator('[data-guide="shape-count"]')).toHaveCount(0);
  await page.keyboard.press("Control+z");
  axial = await shapesOn(page, "axial", 2);
  expect(byTask(axial.shapes, "lesion-box").selector.geometry).toEqual(box);
  await expectSynced(page);
  await expect(boxes.locator('[data-guide="annotation-status"]')).toHaveCount(0);
  await expectNoViolations(page);

  // Draw → save → reload: the same selectors, drawn at the same places.
  const saved = axial.shapes.map(({ task, selector }) => ({ task, selector }));
  await page.reload();
  await unlockAgain(page, ADA);
  await expect(mpr).toHaveAttribute("data-loaded", "true", { timeout: 30_000 });
  axial = await shapesOn(page, "axial", 2);
  expect(axial.shapes.map(({ task, selector }) => ({ task, selector }))).toEqual(
    expect.arrayContaining(saved),
  );
  const reloaded = byTask(axial.shapes, "landmarks");
  const drawnAt = await client(reloaded.selector.geometry.coordinates as Point3);
  expectNear(
    [
      axial.origin[0] + (reloaded.points[0]?.[0] ?? 0),
      axial.origin[1] + (reloaded.points[0]?.[1] ?? 0),
    ],
    drawnAt,
    1,
  );
  expectNear(drawnAt, [px, py], 1);

  // Leaving annotation mode submits the shapes with the finding; the photo (2D), a polygon in
  // pixel coordinates on its one image closed with Enter, is next: the worklist is outside
  // annotation mode.
  await submitByLeaving(page, { stay: true });
  await expect
    .poll(() => adaStatuses(["finding", ...SHAPE_TASKS]), { timeout: 30_000 })
    .toEqual(["submitted", "submitted", "submitted"]);
  // The patient's one study and one photo: the photo sits right under the patient.
  await showWorklist(page);
  await expand(page, "SEED-002");
  await worklistRow(page, "Synthetic lesion photo").click();
  await openViewer(page);
  await annotate(page);
  const photo = viewerHook(page, await seriesId(page));
  const outline = panel.locator('[data-guide="task-lesion-outline"]');
  await showTask(page, "Lesion outline");
  await expect(outline).toBeVisible();
  await page.locator('[data-guide="workspace-viewer"]').hover();
  await page.keyboard.press("g");
  await expect(outline.getByRole("radio", { name: "Lesion" })).toBeChecked();
  const vertices: [number, number][] = [
    [100, 70],
    [160, 75],
    [150, 120],
    [105, 125],
  ];
  for (const vertex of vertices) {
    const [x, y] = await photo.clientPointOfImage(vertex);
    await page.mouse.click(x, y);
  }
  await page.keyboard.press("Enter");
  let drawn = await shapesOn(page, "stack", 1);
  const polygon = drawn.shapes[0]?.selector;
  expect(polygon).toMatchObject({ space: "pixel", geometry: { type: "Polygon" } });
  const ring = (polygon?.geometry.coordinates as [number, number][][] | undefined)?.[0] ?? [];
  expect(ring).toHaveLength(5);
  expect(ring[4]).toEqual(ring[0]);
  for (const [i, vertex] of vertices.entries()) expectNear(ring[i] ?? [], vertex, 0.75);
  await expectSynced(page);
  await page.reload();
  await unlockAgain(page, ADA);
  await openViewer(page);
  drawn = await shapesOn(page, "stack", 1);
  expect(drawn.shapes[0]?.selector).toEqual(polygon);
  const first = await photo.clientPointOfImage(ring[0] ?? [0, 0]);
  expectNear(
    [
      drawn.origin[0] + (drawn.shapes[0]?.points[0]?.[0] ?? 0),
      drawn.origin[1] + (drawn.shapes[0]?.points[0]?.[1] ?? 0),
    ],
    first,
    1,
  );
  await expectNoViolations(page);
  // Shapes and images stay in memory: no plaintext Blob or object URL.
  expect(await leaks(page)).toEqual([]);
  await context.close();
  await clearAdaAnnotations(["finding", "description", ...SHAPE_TASKS]);
});

// --- In-page guides ---------------------------------------------------------------------

/** The walkthrough's popover. */
const guidePopover = (page: Page) => page.locator(".driver-popover");

/**
 * Walks the open walkthrough to its end: for each step, the highlighted element's anchor and the
 * popover's text. Every step must highlight an element of the page.
 */
async function walkGuide(page: Page): Promise<{ anchor: string | null; text: string }[]> {
  const steps: { anchor: string | null; text: string }[] = [];
  for (let i = 0; i < 100; i++) {
    const popover = guidePopover(page);
    await expect(popover).toBeVisible();
    const active = page.locator(".driver-active-element");
    await expect(active).toHaveCount(1);
    // Driver.js writes the step's text after showing the popover.
    const description = popover.locator(".driver-popover-description");
    await expect(description).not.toBeEmpty();
    const text = (await description.textContent()) ?? "";
    steps.push({ anchor: await active.getAttribute("data-guide"), text });
    const next = popover.locator(".driver-popover-next-btn");
    const last = (await next.textContent())?.trim() === "Done";
    await next.click();
    if (last) {
      await expect(popover).toHaveCount(0);
      return steps;
    }
    // The next step's text replaces this one's.
    await expect(popover.locator(".driver-popover-description")).not.toHaveText(text);
  }
  throw new Error("the walkthrough did not end");
}

/** Forgets which guides an account has seen, on the server (as a new account starts). */
function forgetGuides(email: string): void {
  operatorSql("UPDATE users SET guide_tours = '{}', guide_news = NULL WHERE email = %s", [email]);
}

/**
 * A browser context for the guides: without motion, so Driver.js moves between steps at once
 * rather than over an animation the test would race.
 */
const guideContext = (browser: Browser) => browser.newContext({ reducedMotion: "reduce" });

test("guides: first-run offers, the project's role, and the workspace tour in the project's words", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  forgetGuides(ADA);
  const context = await guideContext(browser);
  const page = await context.newPage();
  await signInSeeded(page, ADA);

  // A first visit offers the page's tour once; taking it walks the page's anchors.
  const offer = page.locator('[data-guide="guide-offer"]');
  await expect(offer).toBeVisible();
  await expectNoViolations(page);
  await offer.getByRole("button", { name: "Take the tour" }).click();
  // Ada has work waiting, so the tour starts on Needs you (one request, loaded before the offer).
  await expect(guidePopover(page)).toContainText("What waits for you across your projects");
  await expect(page.getByRole("dialog", { name: "Guide" })).toBeVisible();
  await expect(page.locator(".driver-active-element")).toHaveAttribute("data-guide", "needs-you");
  await expectNoViolations(page);
  await page.keyboard.press("Escape");
  await expect(guidePopover(page)).toHaveCount(0);
  await expect(offer).toHaveCount(0);

  // The project page's tour starts with what an admin does there; its steps skip what is absent.
  await card(page).getByRole("link", { name: SEED_TITLE }).click();
  await expect(page.getByRole("heading", { name: SEED_TITLE })).toBeVisible();
  await expect(offer).toBeVisible();
  await page.locator('[data-guide="guide-button"]').click();
  await page.locator('[data-guide="menu-guide"]').click();
  const projectSteps = await walkGuide(page);
  expect(projectSteps[0]).toEqual({
    anchor: "project-role",
    text: "As an admin you set the project up, invite people and follow their work.",
  });
  expect(projectSteps.map((step) => step.anchor)).toContain("project-workspace");
  expect(projectSteps.map((step) => step.anchor)).not.toContain("project-setup");
  // Starting the tour from the Guide button counts as taking the first-run offer.
  await expect(offer).toHaveCount(0);

  // The workspace's tour is generated from the manifest and covers the tasks on screen.
  await page.getByRole("link", { name: "Projects" }).click();
  await openCtSeries(page);
  // The tour covers the tasks on screen: the side bar's answers, once decrypted.
  await openPanel(page, "answers");
  await expect(page.locator('[data-guide="task-section-series"]')).toBeVisible({
    timeout: 30_000,
  });
  await more(page, "guide-button");
  const steps = await walkGuide(page);
  const texts = steps.map((step) => step.text);
  expect(steps[0]).toEqual({
    anchor: "workspace-top-bar",
    text: "Synthetic demo data. Mark whether each CT phantom shows a lesion, and where.",
  });
  expect(texts).toContain(
    "Click an option, or press 1 to 2.Required before the section can be submitted.Look at every slice before you answer.",
  );
  expect(texts).toContain(
    "Pick Lesion centre, then click the image (P).The centre of the lesion on the slice where it is largest.",
  );
  expect(texts).toContain("Pick Spine, then click the image.");
  expect(texts).toContain(
    "Pick Lesion, then drag a box on the image, or click two opposite corners (O).",
  );
  // The photo's polygon task is not on screen with the CT series.
  expect(texts.some((text) => text.includes("click its corners"))).toBe(false);
  expect(steps.at(-1)?.anchor).toBe("workspace-more");

  // Guideline cards, the side bar's: the task's guideline and the option's, under its name. One
  // folding section per task: in view mode the first is unfolded, the others folded.
  const guidelines = await openPanel(page, "guidelines");
  const finding = guidelines
    .locator('[data-guide="task-guidelines"]')
    .filter({ hasText: "Finding" });
  await expect(finding.locator('[data-guide="task-guidelines-toggle"]')).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  const landmarks = guidelines
    .locator('[data-guide="task-guidelines"]')
    .filter({ hasText: "Landmarks" });
  await expect(landmarks.locator('[data-guide="task-guidelines-toggle"]')).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await landmarks.locator('[data-guide="task-guidelines-toggle"]').click();
  await expect(landmarks.locator('[data-guide="guideline-lesion-centre"]')).toBeVisible();
  await expect(finding.locator('[data-guide="guideline-task"]')).toHaveText(
    "This taskLook at every slice before you answer.",
  );
  await expect(finding.locator('[data-guide="guideline-lesion"]')).toHaveText(
    "LesionAny focal density that differs from the surrounding tissue.",
  );
  await expectNoViolations(page);
  await context.close();
});

test("guides: a tour offered in one browser is not offered again in another of the account", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  forgetGuides(ADA);
  const offer = (page: Page) => page.locator('[data-guide="guide-offer"]');

  // The first browser declines the projects page's tour.
  const first = await guideContext(browser);
  const laptop = await first.newPage();
  await signInSeeded(laptop, ADA);
  await expect(offer(laptop)).toBeVisible();
  // The server answers each change with the account's state: wait for the one holding it.
  const recorded = laptop.waitForResponse(
    async (response) =>
      response.url().endsWith("/v1/me/guides") &&
      response.request().method() === "PATCH" &&
      ((await response.json()) as { tours: string[] }).tours.includes("projects"),
  );
  await offer(laptop).getByRole("button", { name: "No thanks" }).click();
  expect((await recorded).status()).toBe(200);
  await expect(offer(laptop)).toHaveCount(0);
  // Declined, the tour lives on in Help, whose button keeps a dot until the tour is taken.
  const dot = laptop.locator('[data-guide="guide-button"] [data-guide="guide-dot"]');
  await expect(dot).toBeVisible();
  await laptop.locator('[data-guide="guide-button"]').click();
  await laptop.locator('[data-guide="menu-guide"]').click();
  await expect(guidePopover(laptop)).toBeVisible();
  await laptop.keyboard.press("Escape");
  await expect(dot).toHaveCount(0);
  await first.close();

  // Another browser, with nothing on its device: the project page's tour is still offered (the
  // account's state has loaded), the projects page's is not.
  const second = await guideContext(browser);
  const tablet = await second.newPage();
  await signInSeeded(tablet, ADA);
  await card(tablet).getByRole("link", { name: SEED_TITLE }).click();
  await expect(tablet.getByRole("heading", { name: SEED_TITLE })).toBeVisible();
  await expect(offer(tablet)).toBeVisible();
  await tablet.getByRole("link", { name: "Projects" }).click();
  await expect(card(tablet)).toBeVisible();
  await expect(offer(tablet)).toHaveCount(0);
  await second.close();
});

test("guides: the upload tour on an empty page shows an example patient for its later steps", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await guideContext(browser);
  const page = await context.newPage();
  await signInSeeded(page, ADA);
  await card(page).getByRole("link", { name: SEED_TITLE }).click();
  await page.locator('[data-guide="project-upload"]').click();
  await expect(page.locator('[data-guide="upload-drop"]')).toBeVisible();
  await expect(page.locator('[data-guide="upload-patient"]')).toHaveCount(0);

  await page.locator('[data-guide="guide-button"]').click();
  await page.locator('[data-guide="menu-guide"]').click();
  await expect(page.locator('[data-guide="upload-example"]')).toBeVisible();
  await expectNoViolations(page);
  const steps = await walkGuide(page);
  const anchors = steps.map((step) => step.anchor);
  expect(anchors).toEqual(
    expect.arrayContaining([
      "upload-drop",
      "upload-pseudonym",
      "upload-form",
      "upload-timepoint",
      "upload-series-modality",
      "upload-review",
    ]),
  );
  expect(anchors.indexOf("upload-pseudonym")).toBeGreaterThan(anchors.indexOf("upload-drop"));
  const texts = steps.map((step) => step.text);
  expect(texts).toContain(
    "A pseudonym for each patient, never a real name or ID. Left empty, it comes from the project's pattern; you can change it.",
  );
  expect(texts).toContain("The clinical form: Sex and Age.");
  expect(texts.find((text) => text.startsWith("Drop files"))).toContain(
    "A bar counts the files as they are scanned.",
  );
  // The example goes with the guide.
  await expect(page.locator('[data-guide="upload-example"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="upload-patient"]')).toHaveCount(0);
  await context.close();
});

// --- Needs you: what waits for an admin across their projects -------------------------

const root = new URL("../../..", import.meta.url).pathname;
const THRESHOLD = JSON.parse(
  readFileSync(`${root}sdk/python-processor/examples/threshold/descriptor.json`, "utf8"),
) as E2eDescriptor;

const JOBS_MANIFEST = JSON.stringify({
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
  ],
  tasks: [
    {
      id: "bone",
      name: "Bone",
      type: "ygg.segmentation.labelmap@1",
      level: "series",
      modality: "ct",
      config: { labels: [{ id: "foreground", name: "Bone", color: "#E5484D" }] },
    },
  ],
  processors: [
    {
      id: "threshold",
      trigger: "manual",
      access: "per-job",
      outputs: [{ output: "mask", task: "bone" }],
    },
  ],
});

test("a failed job warns nowhere: only its row in the jobs list says so", async ({ page }) => {
  test.setTimeout(120_000);
  const { project, sites } = await FreshProject.createActive("needs", JOBS_MANIFEST, ["Modena"]);
  await project.registerProcessor("threshold", THRESHOLD);
  const series = await project.createSeries(
    sites.get("Modena") ?? "",
    "NEED-001",
    "ct",
    "ygg.volume@1",
  );
  const jobId = await project.createJob(series.series);
  // The processor gave up on it: as a worker's failure report would leave it.
  operatorSql("UPDATE jobs SET status = 'failed' WHERE id = %s", [jobId]);

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  // Owner, 3 Dec 2026: no "Needs you" line and no badge on the Jobs tab (its name is "Jobs"
  // alone); the failure shows beside the job in the jobs list and nowhere else.
  const needs = page.locator('[data-guide="needs-you"]');
  await expect(needs.locator('[data-guide="needs-you-nothing"]')).toBeVisible();
  await expect(needs).not.toContainText(/failed/i);

  await page.goto(`/projects/${project.id}/processors`);
  const jobsTab = page.getByRole("tab", { name: "Jobs", exact: true });
  await expect(jobsTab).toBeVisible();
  await jobsTab.click();
  const row = page.locator(`[data-guide="job-row"][data-job="${jobId}"]`);
  await expect(row.locator('[data-guide="job-status"]')).toHaveAttribute("data-status", "failed");
  await expect(page.getByRole("button", { name: /seen/i })).toHaveCount(0);
  await expectNoViolations(page);
});
