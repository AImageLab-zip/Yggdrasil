/**
 * Surface meshes, on a synthetic UV sphere (`scripts/seed/synthetic.ts` `sphereStl`: 20 mm
 * around (5, −3, 12), a scanner's text with a patient's name in its binary STL header):
 *
 * - uploaded through the real ingest: a point cloud beside it is refused with its message, the
 *   stored STL keeps its triangles
 *   with the header zeroed;
 * - the mesh viewer draws it (VTK.js, WebGL) from memory (never a Blob or URL, under a production
 *   CSP); landmarks are placed by clicking the surface and autosave as `mesh` selectors at the
 *   surface point; a region is painted, extended and erased with the brush, autosaved as a
 *   `VertexSet`; after a reload every shape is back;
 * - the export holds the STL as stored and the shapes in the task tables.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { SPHERE, sphereMesh, sphereStl } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { WEB_URL } from "./env.ts";
import { FreshProject } from "./fresh.ts";
import {
  annotating,
  checkPatientsFirst,
  chooseExportSelection,
  expectSynced,
  showTask,
  signInWithOtp,
  stateDataChecked,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import {
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  strictCsp,
} from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "scan",
      plugin: "ygg.mesh@1",
      name: "Intraoral scan",
      formats: ["stl", "ply", "obj"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "landmarks",
      name: "Landmarks",
      type: "ygg.geometry.point@1",
      level: "series",
      modality: "scan",
      config: { labels: [{ id: "cusp", name: "Cusp", color: "#30A46C" }] },
    },
    {
      id: "regions",
      name: "Regions",
      type: "ygg.geometry.mesh-region@1",
      level: "series",
      modality: "scan",
      config: { labels: [{ id: "caries", name: "Caries", color: "#E5484D" }] },
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });
test.describe.configure({ mode: "serial" });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";
const STL = sphereStl("Scan of Rossi Maria 1956-03-12, Studio Bianchi");
const IDENTIFYING = ["Rossi", "Bianchi", "1956"];

type Vec3 = [number, number, number];
const { positions } = sphereMesh();
/** A vertex of the sphere at polar angle `ring` × 15° and azimuth `segment` × 15°. */
const vertexAt = (ring: number, segment: number): Vec3 => {
  const polar = (Math.PI * ring) / SPHERE.rings;
  const azimuth = (2 * Math.PI * segment) / SPHERE.segments;
  return [
    SPHERE.centre[0] + SPHERE.radius * Math.sin(polar) * Math.cos(azimuth),
    SPHERE.centre[1] + SPHERE.radius * Math.cos(polar),
    SPHERE.centre[2] + SPHERE.radius * Math.sin(polar) * Math.sin(azimuth),
  ];
};
const distance = (a: readonly number[], b: readonly number[]) =>
  Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0), (a[2] ?? 0) - (b[2] ?? 0));
/** The index of the vertex at `p`, as `mesh` selectors number them. */
const indexOf = (p: Vec3) => positions.findIndex((q) => distance(q, p) < 1e-3);
/** The front of the sphere (facing the camera at first), and a point up and to the right. */
const FRONT = vertexAt(6, 6);
const UPPER = vertexAt(4, 4);
const LOWER = vertexAt(8, 5);
/** Where the region starts: below the front, away from the landmarks. */
const BELOW = vertexAt(7, 6);

let project: FreshProject;
let series = "";

const canvas = (page: Page): Locator => page.locator('[data-guide="mesh-canvas"]');

/** Where model point `p` is in the page, from the viewer's test hooks. */
const clientPoint = (page: Page, p: Vec3) =>
  page.evaluate(
    ([id, p]) => {
      const hooks = (
        globalThis as {
          __yggViewers?: Record<string, { clientPoint(p: number[]): [number, number] }>;
        }
      ).__yggViewers;
      const hook = hooks?.[id];
      if (!hook) throw new Error(`no mesh hook for ${id}`);
      return hook.clientPoint(p);
    },
    [series, p] as const,
  );

/** Red, green and blue the mesh viewer draws at model point `p` (or a page point). */
const colourAt = async (page: Page, p: Vec3 | [number, number]) => {
  const point = p.length === 3 ? await clientPoint(page, p) : p;
  return page.evaluate(
    ([id, point]) => {
      const hooks = (
        globalThis as {
          __yggViewers?: Record<string, { sample(p: number[]): [number, number, number] }>;
        }
      ).__yggViewers;
      const hook = hooks?.[id];
      if (!hook) throw new Error(`no mesh hook for ${id}`);
      return hook.sample(point);
    },
    [series, point] as const,
  );
};

const viewerReady = (page: Page) =>
  expect(page.locator('[data-guide="mesh-viewer"]')).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });

const saved = (page: Page) => expectSynced(page);

async function openSeries(page: Page): Promise<void> {
  await page.goto(annotating(`/projects/${project.id}/workspace?item=${series}`));
  await unlockHere(page);
  await viewerReady(page);
}

interface Payload {
  body: { label: string };
  selector: {
    space: string;
    geometry: { type: string; coordinates?: number[]; indices?: number[] };
  };
}

async function payloads(task: string): Promise<Payload[]> {
  const rows = await project.annotations(series);
  return rows
    .filter(({ row }) => row.task.split("@")[0] === task)
    .map(({ payload }) => payload as Payload);
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  ({ project } = await FreshProject.createActive("mesh", MANIFEST, ["Modena"]));
});

test("upload a mesh, place landmarks, paint a region, reload", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(instrumentPlaintext);
  await page.addInitScript(enableViewerHooks);
  await strictCsp(page, STORAGE_ORIGIN);
  const root = testInfo.outputPath("meshes");
  mkdirSync(`${root}/PT-001`, { recursive: true });
  writeFileSync(`${root}/PT-001/upper-jaw.stl`, STL);
  // A point cloud: vertices without faces, refused with its message.
  writeFileSync(
    `${root}/PT-001/points.ply`,
    "ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\n" +
      "property float z\nend_header\n0 0 0\n1 0 0\n0 1 0\n",
  );

  await test.step("upload through the real ingest: the point cloud refused, the mesh flagged", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-folder"]').click();
    await (await chooser).setFiles(root);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText("1 file");
    const refused = page.locator('[data-guide="upload-rejected-reason"]');
    await expect(refused).toHaveCount(1);
    await expect(refused).toHaveAttribute("data-reason", "mesh");
    await expect(refused).toContainText("Export as binary STL or PLY with faces");
    await expect(refused).toContainText("points.ply");
    await page.getByRole("textbox", { name: "Pseudonym" }).fill("PT-001");
    const status = page.locator('[data-guide="upload-status"]');
    await expectNoViolations(page);
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete", { timeout: 120_000 });
  });

  await test.step("the stored STL keeps its triangles and loses its header", async () => {
    await page.goto("/");
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-workspace"]').click();
    await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
    for (const kind of ["patient", "study", "group"]) {
      // A patient with one study lists no study; a modality with one series has no folder.
      const row = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`).first();
      if ((await row.count()) > 0) await row.getByRole("button").click();
    }
    await page.locator('[data-guide="worklist-series"]').first().click();
    await expect(page).toHaveURL(/item=/);
    series = new URL(page.url()).searchParams.get("item") ?? "";
    expect(series).not.toBe("");
    const [asset] = await project.assetsOf(series);
    expect(asset?.meta).toMatchObject({
      format: "stl",
      mediaType: "model/stl",
      mesh: { vertices: positions.length, faces: 528, encoding: "binary" },
    });
    const bytes = asset?.bytes ?? new Uint8Array();
    expect(bytes.length).toBe(STL.length);
    expect(bytes.subarray(0, 80).every((byte) => byte === 0)).toBe(true);
    expect(Buffer.from(bytes.subarray(80)).equals(Buffer.from(STL.subarray(80)))).toBe(true);
    const text = Buffer.from(bytes).toString("latin1");
    expect(IDENTIFYING.filter((word) => text.includes(word))).toEqual([]);
  });

  await openSeries(page);
  await expect(canvas(page)).toHaveAttribute("data-vertices", String(positions.length));
  await expect(page.locator('[data-guide="mesh-size"]')).toContainText("528 triangles");
  await test.step("drawn with WebGL: the lit surface in front, the background around it", async () => {
    const surface = await colourAt(page, FRONT);
    expect(Math.min(...surface)).toBeGreaterThan(90);
    const box = await canvas(page).boundingBox();
    if (!box) throw new Error("no mesh canvas");
    const background = await colourAt(page, [box.x + 3, box.y + 3]);
    expect(Math.max(...background)).toBeLessThan(40);
    await page.screenshot({ path: testInfo.outputPath("mesh.png") });
  });
  await expectNoViolations(page);

  await test.step("two landmarks, placed on the surface where clicked", async () => {
    await showTask(page, "Landmarks");
    await canvas(page).hover();
    await page.keyboard.press("p");
    for (const point of [FRONT, UPPER]) {
      const [x, y] = await clientPoint(page, point);
      await page.mouse.click(x, y);
    }
    await expect(canvas(page)).toHaveAttribute("data-shapes", "2");
    await page.keyboard.press("Escape");
    await saved(page);
    const landmarks = await payloads("landmarks");
    expect(landmarks).toHaveLength(2);
    for (const payload of landmarks) {
      expect(payload.selector.space).toBe("mesh");
      expect(payload.selector.geometry.type).toBe("Point");
      expect(payload.body.label).toBe("cusp");
    }
    const placed = landmarks.map((payload) => payload.selector.geometry.coordinates ?? []);
    for (const target of [FRONT, UPPER]) {
      expect(Math.min(...placed.map((p) => distance(p, target)))).toBeLessThan(0.05);
    }
  });

  await test.step("a region painted, extended and erased with the brush", async () => {
    await showTask(page, "Regions");
    await canvas(page).hover();
    await page.keyboard.press("m");
    // The brush's size and eraser are the task panel's, not the toolbar's.
    await expect(page.locator('[data-guide="shape-brush"]')).toBeVisible();
    await expect(page.locator('[data-guide="mesh-brush"]')).toHaveCount(0);
    const size = page.locator('[data-guide="shape-brush-size"] input');
    const before = Number(await size.inputValue());
    // A brush wider than the sphere's coarse triangles (a region shows the triangles it covers
    // whole), then strokes below the front and lower down.
    for (let i = 0; i < 8; i++) await page.keyboard.press("]");
    await expect.poll(async () => Number(await size.inputValue())).toBe(before + 40);
    const drag = async (from: Vec3, by: [number, number], modifier?: "Shift") => {
      const [x, y] = await clientPoint(page, from);
      if (modifier) await page.keyboard.down(modifier);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + by[0], y + by[1], { steps: 5 });
      await page.mouse.up();
      if (modifier) await page.keyboard.up(modifier);
    };
    await drag(BELOW, [6, 0]);
    await expect(canvas(page)).toHaveAttribute("data-shapes", "3");
    // The new region is selected: the next stroke adds to it.
    await drag(LOWER, [0, 6]);
    await saved(page);
    let [region] = await payloads("regions");
    const below = indexOf(BELOW);
    const lower = indexOf(LOWER);
    expect(region?.selector).toMatchObject({ space: "mesh", geometry: { type: "VertexSet" } });
    let indices = region?.selector.geometry.indices ?? [];
    expect(indices).toContain(below);
    expect(indices).toContain(lower);
    expect([...indices].sort((a, b) => a - b)).toEqual(indices);
    // Shift erases from it, with the brush back to its first size: just around BELOW.
    for (let i = 0; i < 8; i++) await page.keyboard.press("[");
    await drag(BELOW, [0, 0], "Shift");
    await saved(page);
    [region] = await payloads("regions");
    indices = region?.selector.geometry.indices ?? [];
    expect(indices).not.toContain(below);
    expect(indices).toContain(lower);
    // The region shows in its label's red where it stays (inside the triangles below and left
    // of LOWER, away from BELOW), not where it was erased.
    const red = await colourAt(page, vertexAt(8.5, 4.5));
    expect(red[0]).toBeGreaterThan((red[1] ?? 0) + 40);
    const plain = await colourAt(page, BELOW);
    expect(Math.abs((plain[0] ?? 0) - (plain[1] ?? 0))).toBeLessThan(30);
    await expect(page.locator('[data-guide="mesh-shape"][data-geometry="VertexSet"]')).toHaveCount(
      1,
    );
    await page.keyboard.press("Escape");
    await expectNoViolations(page);
  });

  await test.step("after a reload every shape is back; a click selects a landmark", async () => {
    await openSeries(page);
    await expect(canvas(page)).toHaveAttribute("data-shapes", "3");
    await showTask(page, "Landmarks");
    const [x, y] = await clientPoint(page, UPPER);
    await page.mouse.click(x, y);
    await expect(page.locator('[data-guide="mesh-shape"][data-selected]')).toHaveAttribute(
      "data-geometry",
      "Point",
    );
    await expect(page.locator('[data-guide="shape-item"][data-selected]')).toHaveCount(1);
    await expectNoViolations(page);
  });

  expect(await leaks(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("the export holds the STL as stored and the shapes in the task tables", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-releases"]').click();
  await expect(page.locator('[data-guide="export-page"]')).toBeVisible();
  await page.locator('[data-guide="export-register-bundled-open"]').click();
  const dialog = page.locator('[data-guide="export-register-bundled"]');
  await dialog.locator('[data-guide="export-register-submit"]').click();
  await expect(dialog.getByRole("status")).toContainText("Registered.");
  await dialog.locator('[data-guide="export-register-done"]').click();
  await chooseExportSelection(page);
  await expect(page.locator('[data-guide="export-tree-patient"]')).toHaveCount(1, {
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "Select all shown" }).click();
  const tasks: Locator = page.locator('[data-guide="export-task"]');
  for (const name of ["Landmarks", "Regions"]) {
    await tasks.getByText(name, { exact: true }).click();
    await expect(tasks.getByRole("checkbox", { name, exact: true })).toBeChecked();
  }
  await page.locator('[data-guide="export-card"]').getByLabel("Title").fill("Meshes");
  await page.locator('[data-guide="export-licence"]').getByRole("textbox").fill("CC BY 4.0");
  await stateDataChecked(page);
  await page.getByRole("button", { name: /^Export 1 patient, .* and 3 annotations$/ }).click();
  await expect(page.locator('[data-guide="export-started"]')).toBeVisible({ timeout: 60_000 });
  const exports = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/exports", {
      params: { path: { project_id: project.id } },
    }),
    "listing exports",
  );
  const exportId = exports.items[0]?.id ?? "";
  const row = page.locator(`[data-guide="export-row"][data-export="${exportId}"]`);
  await expect(row).toHaveAttribute("data-status", "ready", { timeout: 150_000 });
  await row.locator('[data-guide="export-copy-link"]').click();
  const link = await page
    .getByRole("dialog")
    .locator('[data-guide="export-link-value"] input')
    .inputValue();
  const token = link.split("/x/")[1] ?? "";
  const response = await fetch(`${WEB_URL}/x/${token}/1`, { redirect: "follow" });
  expect(response.status).toBe(200);
  const path = testInfo.outputPath("meshes.zip");
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  const script =
    "import csv, io, json, sys, zipfile\n" +
    "z = zipfile.ZipFile(sys.argv[1])\n" +
    "print(json.dumps({'meshes': {n: z.read(n).hex() for n in z.namelist() if n.endswith('.stl')},\n" +
    "  'tables': {n: list(csv.DictReader(io.StringIO(z.read(n).decode())))\n" +
    "    for n in z.namelist() if n.startswith('tables/tasks/') and n.endswith('.csv')}}))\n";
  const { meshes, tables } = JSON.parse(
    execFileSync("python3", ["-c", script, path], { encoding: "utf8", maxBuffer: 1 << 26 }),
  ) as { meshes: Record<string, string>; tables: Record<string, Record<string, string>[]> };
  const [stl] = Object.values(meshes);
  const bytes = Buffer.from(stl ?? "", "hex");
  expect(bytes.length).toBe(STL.length);
  expect(bytes.subarray(80).equals(Buffer.from(STL.subarray(80)))).toBe(true);
  const landmarks = tables["tables/tasks/landmarks.csv"] ?? [];
  expect(landmarks).toHaveLength(2);
  for (const row of landmarks) {
    expect(row).toMatchObject({ "label.name": "Cusp", space: "mesh", shape: "Point" });
    expect(JSON.parse(row.coordinates ?? "[]")).toHaveLength(3);
  }
  const [region] = tables["tables/tasks/regions.csv"] ?? [];
  expect(region).toMatchObject({ "label.name": "Caries", space: "mesh", shape: "VertexSet" });
  expect(JSON.parse(region?.coordinates ?? "[]")).toContain(indexOf(LOWER));
});
