/**
 * Volume viewing: series uploaded through the real ingest open as volumes in the MPR
 * layout, under the strict Content Security Policy and without plaintext Blobs.
 *
 * - The orientation phantom (one marker 35 mm to the patient's right, one anterior, one
 *   superior) as DICOM acquired axially and sagittally, and as NIfTI stored LAS (sform) and RPS
 *   (qform, gzipped): every plane shows each marker where it belongs, with matching L/R, A/P and
 *   S/I letters.
 * - Crosshairs: a click in one view moves the other planes through that point; window/level stays
 *   the same in the three views.
 * - A brain MRI study opens in the `t1-t1c-t2-flair` hanging protocol: four sequences in a 2×2
 *   grid whose navigation is linked.
 */
import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  ctSeries,
  newUid,
  ORIENTATION_PHANTOM,
  orientationCt,
  orientationPhantom,
} from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  pickLayout,
  signInWithOtp,
  toolbarMenu,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import {
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  strictCsp,
  volumeHook,
} from "./viewer.ts";

const SEQUENCES = [
  { id: "t1", name: "T1" },
  { id: "t1c", name: "T1c" },
  { id: "t2", name: "T2" },
  { id: "flair", name: "FLAIR" },
];

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      // Cleaned descriptions stay, so the worklist names the series.
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr",
    },
    {
      id: "mri",
      plugin: "ygg.volume@1",
      name: "Brain MRI",
      formats: ["dicom", "nifti"],
      sequences: SEQUENCES,
      // Cleaned descriptions stay, so the worklist names the series.
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr",
      hangingProtocol: "t1-t1c-t2-flair",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";

type Point3 = [number, number, number];

/** The phantom's markers in LPS millimetres: right is −x, anterior −y, superior +z. */
const MARKERS = {
  right: [-35, 0, 0] as Point3,
  anterior: [0, -35, 0] as Point3,
  superior: [0, 0, 35] as Point3,
};
const VALUES = {
  right: ORIENTATION_PHANTOM.right,
  anterior: ORIENTATION_PHANTOM.anterior,
  superior: ORIENTATION_PHANTOM.superior,
};

/** Which markers each plane's central slice crosses, and the letters at its edges. */
const PLANES = {
  axial: {
    markers: ["right", "anterior"],
    letters: { top: "A", bottom: "P", left: "R", right: "L" },
  },
  sagittal: {
    markers: ["anterior", "superior"],
    letters: { top: "S", bottom: "I", left: "A", right: "P" },
  },
  coronal: {
    markers: ["right", "superior"],
    letters: { top: "S", bottom: "I", left: "R", right: "L" },
  },
} as const;

/** The grey level (0–255) a value shows under a window. */
const grey = (value: number, { lower, upper }: { lower: number; upper: number }) =>
  Math.round((255 * Math.min(Math.max(value - lower, 0), upper - lower)) / (upper - lower));

/** Waits until the volume viewer shows its views with every slice loaded. */
const viewerReady = (viewer: Locator) =>
  expect(viewer).toHaveAttribute("data-loaded", "true", { timeout: 30_000 });

/** Every marker shows at its patient position in the planes that cross it, letters included. */
async function expectPhantom(page: Page, id: string, what: string) {
  const hook = volumeHook(page, id);
  for (const [plane, { markers, letters }] of Object.entries(PLANES)) {
    const view = page.locator(`[data-guide="volume-${plane}"]`);
    for (const [edge, letter] of Object.entries(letters)) {
      await expect(view.locator(`[data-guide="volume-orientation-${edge}"]`)).toHaveText(letter);
    }
    const voi = await hook.voi(plane);
    // Directions on screen, from the patient's centre: the markers lie 35 mm away from it.
    const centre = await hook.sampleWorld(plane, [0, 0, 0]);
    for (const name of markers) {
      const found = await hook.sampleWorld(plane, MARKERS[name]);
      const expected = grey(VALUES[name], voi);
      expect(
        Math.abs((found.rgb[0] ?? 0) - expected),
        `${what}: ${name} marker in the ${plane} view (${found.rgb[0]} vs ${expected})`,
      ).toBeLessThan(8);
      const [dx, dy] = [found.canvas[0] - centre.canvas[0], found.canvas[1] - centre.canvas[1]];
      const where = { right: "left", anterior: plane === "axial" ? "up" : "left", superior: "up" }[
        name
      ];
      const [along, across] = where === "left" ? [-dx, dy] : [-dy, dx];
      expect(along, `${what}: ${name} marker towards the ${plane} view's ${where}`).toBeGreaterThan(
        20,
      );
      expect(Math.abs(across), `${what}: ${name} marker straight ${where}`).toBeLessThan(3);
    }
  }
}

test("volumes in MPR with crosshairs, and a brain MRI study in its hanging protocol", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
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

  const { project } = await FreshProject.createActive("volume", MANIFEST, ["Modena"]);
  const phantomStudy = newUid();
  const brainStudy = newUid();
  const brain = (description: string) =>
    ctSeries("Doe^Jane", {
      modality: "MR",
      size: 32,
      slices: 12,
      description,
      patientId: "MRN-82",
      studyUid: brainStudy,
    }).files;
  const files: [string, Uint8Array][] = [
    ...[
      ...orientationCt("Doe^Jane", "axial", {
        patientId: "MRN-81",
        description: "PHANTOM AXIAL",
        studyUid: phantomStudy,
      }).files,
      ...orientationCt("Doe^Jane", "sagittal", {
        patientId: "MRN-81",
        description: "PHANTOM SAGITTAL",
        studyUid: phantomStudy,
      }).files,
    ].map((bytes, i): [string, Uint8Array] => [`phantom-${i}.dcm`, bytes]),
    ...["AX T1", "AX T1C POST", "AX T2", "AX FLAIR"]
      .flatMap(brain)
      .map((bytes, i): [string, Uint8Array] => [`brain-${i}.dcm`, bytes]),
    ["phantom-las.nii", orientationPhantom("sform-las")],
    ["phantom-rps.nii.gz", gzipSync(orientationPhantom("qform-rps"))],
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
    await page.locator('[data-guide="project-upload"]').click();
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-files"]').click();
    await (await chooser).setFiles(paths);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText(`${files.length} files`);
    const cards = page.locator('[data-guide="upload-patient"]');
    await expect(cards).toHaveCount(3);
    for (const [index, card] of (await cards.all()).entries()) {
      await card.getByRole("textbox", { name: "Pseudonym" }).fill(`VOL-00${index + 1}`);
    }
    const status = page.locator('[data-guide="upload-status"]');
    await page.locator('[data-guide="upload-review"]').click();
    await expect(status).toHaveAttribute("data-phase", "review");
    // Two phantom CTs, four brain sequences and two NIfTI files, every one reviewed.
    const reviewed = page.locator('[data-guide="upload-review-series"]');
    await expect(reviewed).toHaveCount(8);
    await expect(reviewed.and(page.locator('[data-state="running"]'))).toHaveCount(0, {
      timeout: 60_000,
    });
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete.", { timeout: 90_000 });
  });

  await page.goto("/");
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-workspace"]').click();
  await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
  for (const kind of ["patient", "study", "group"]) {
    const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
  }
  const seriesRow = (text: string) =>
    page.locator('[data-guide="worklist-series"]').filter({ hasText: text });
  const open = async (row: Locator) => {
    await row.click();
    await viewerReady(page.locator('[data-guide="volume-viewer"]'));
    return new URL(page.url()).searchParams.get("item") ?? "";
  };

  await test.step("DICOM phantom acquired axially: markers, letters, a CT window preset", async () => {
    const id = await open(seriesRow("PHANTOM AXIAL"));
    await expect(page.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
      "data-layout",
      "mpr",
    );
    // The Bone preset applies to the three views (and the window is synchronized anyway).
    await toolbarMenu(page, "volume-image-menu");
    await page.locator('[data-guide="volume-window-bone"]').click();
    await page.keyboard.press("Escape");
    for (const plane of Object.keys(PLANES)) {
      await expect(
        page.locator(`[data-guide="volume-${plane}"] [data-guide="volume-voi"]`),
      ).toHaveText("W 1800 L 400");
    }
    await expectPhantom(page, id, "axial DICOM");
    await expectNoViolations(page);
  });

  await test.step("the texts over a view are quiet until the pointer is over it", async () => {
    const view = (plane: string) => page.locator(`[data-guide="volume-${plane}"]`);
    const detailsOf = (plane: string) => [
      view(plane).locator('[data-guide="volume-voi"]'),
      view(plane).locator('[data-guide="volume-scale"]'),
      view(plane).locator('[data-guide="volume-details"]'),
      view(plane).locator('[data-guide="volume-plane"] [data-detail]'),
    ];
    // The pointer away from the views: the image, its letters, its slice and its plane's cell.
    await page.mouse.move(0, 0);
    for (const detail of detailsOf("axial")) await expect(detail).toHaveCSS("opacity", "0");
    await expect(view("axial").locator('[data-guide="volume-position"]')).toHaveCSS("opacity", "1");
    await expect(view("axial").locator('[data-guide="volume-position"]')).toHaveText(
      /^Slice \d+ of \d+$/,
    );
    await expect(view("axial").locator('[data-guide="volume-orientation-top"]')).toBeVisible();
    await expect(view("axial").getByRole("img", { name: "Axial", exact: true })).toBeVisible();
    // Over a view: its details, the other views' stay away.
    await view("axial").hover();
    for (const detail of detailsOf("axial")) await expect(detail).toHaveCSS("opacity", "1");
    for (const detail of detailsOf("sagittal")) await expect(detail).toHaveCSS("opacity", "0");
    await page.mouse.move(0, 0);
    for (const detail of detailsOf("axial")) await expect(detail).toHaveCSS("opacity", "0");
  });

  await test.step("crosshairs: a click moves the other planes through that point", async () => {
    const id = new URL(page.url()).searchParams.get("item") ?? "";
    const hook = volumeHook(page, id);
    // Level with the right marker, far from the reference lines (a press near one drags it).
    const target: Point3 = [-35, 40, (await hook.focalPoint("axial"))[2]];
    const [x, y] = await hook.clientPoint("axial", target);
    await page.mouse.move(x - 5, y - 5);
    await page.mouse.click(x, y);
    await expect.poll(async () => (await hook.focalPoint("sagittal"))[0]).toBeCloseTo(-35, 0);
    await expect.poll(async () => (await hook.focalPoint("coronal"))[1]).toBeCloseTo(40, 0);
    const voi = await hook.voi("sagittal");
    expect((await hook.sampleWorld("sagittal", [-35, 0, 0])).rgb[0]).toBeCloseTo(
      grey(ORIENTATION_PHANTOM.right, voi),
      -1,
    );
    // From the coronal view, up to the superior marker: the axial plane follows.
    const superior: Point3 = [6, (await hook.focalPoint("coronal"))[1], 35];
    const [cx, cy] = await hook.clientPoint("coronal", superior);
    await page.mouse.move(cx - 5, cy - 5);
    await page.mouse.click(cx, cy);
    await expect.poll(async () => (await hook.focalPoint("axial"))[2]).toBeCloseTo(35, 0);
    expect((await hook.sampleWorld("axial", [0, 0, 35])).rgb[0]).toBeCloseTo(
      grey(ORIENTATION_PHANTOM.superior, voi),
      -1,
    );
  });

  await test.step("window/level dragged in one view applies to the three", async () => {
    await page.locator('[data-guide="volume-tool-window-level"]').click();
    const box = await page.locator('[data-guide="volume-sagittal"]').boundingBox();
    if (!box) throw new Error("no sagittal view");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 + 40, { steps: 5 });
    await page.mouse.up();
    const voi = page.locator('[data-guide="volume-sagittal"] [data-guide="volume-voi"]');
    await expect(voi).not.toHaveText("W 1800 L 400");
    const text = await voi.textContent();
    for (const plane of ["axial", "coronal"]) {
      await expect(
        page.locator(`[data-guide="volume-${plane}"] [data-guide="volume-voi"]`),
      ).toHaveText(text ?? "");
    }
  });

  await test.step("the views take the keyboard focus; the view is in the address", async () => {
    const position = (plane: string) =>
      page.locator(`[data-guide="volume-${plane}"] [data-guide="volume-position"]`);
    const sliceOf = async (plane: string) =>
      Number(/Slice (\d+)/.exec((await position(plane).textContent()) ?? "")?.[1]);
    // The focused view is the one the arrow keys scroll; the others stay.
    const sagittal = await position("sagittal").textContent();
    const axial = await sliceOf("axial");
    await page.locator('[data-guide="volume-axial"]').focus();
    for (let n = 0; n < 3; n++) await page.keyboard.press("ArrowDown");
    await expect.poll(() => sliceOf("axial")).not.toBe(axial);
    await expect(position("sagittal")).toHaveText(sagittal ?? "");
    const coronal = await position("coronal").textContent();
    await page.locator('[data-guide="volume-coronal"]').focus();
    await page.keyboard.press("ArrowDown");
    await expect(position("coronal")).not.toHaveText(coronal ?? "");
    // The first plane's slice and the window are in the address: a reload opens on them.
    const shown = await sliceOf("axial");
    const voi = page.locator('[data-guide="volume-axial"] [data-guide="volume-voi"]');
    const window = await voi.textContent();
    const [, w, l] = /W (-?\d+) L (-?\d+)/.exec(window ?? "") ?? [];
    // The address keeps the window to a tenth (the overlay rounds it), so a reload opens on the
    // same range.
    await expect
      .poll(() => {
        const search = new URL(page.url()).searchParams;
        const round = (name: string) => String(Math.round(Number(search.get(name))));
        return [search.get("slice"), round("w"), round("l")];
      })
      .toEqual([String(shown), w, l]);
    await page.reload();
    await unlockHere(page);
    await viewerReady(page.locator('[data-guide="volume-viewer"]'));
    await expect.poll(() => sliceOf("axial")).toBe(shown);
    await expect(voi).toHaveText(window ?? "");
    // Reset puts the file's window back, and the address follows.
    await page.locator('[data-guide="volume-reset"]').click();
    await expect(voi).not.toHaveText(window ?? "");
    await expect.poll(() => new URL(page.url()).searchParams.get("w")).not.toBe(w);
    for (const kind of ["patient", "study", "group"]) {
      const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
      while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
    }
  });

  await test.step("the mpr-3d layout adds a volume rendering", async () => {
    const id = new URL(page.url()).searchParams.get("item") ?? "";
    await pickLayout(page, "Three planes and 3D");
    const viewer = page.locator('[data-guide="volume-viewer"]');
    await expect(viewer).toHaveAttribute("data-layout", "mpr-3d");
    await expect(page).toHaveURL(/layout=mpr-3d/);
    await viewerReady(viewer);
    await expect(viewer.locator('[data-guide="volume-3d"]')).toBeVisible();
    // Looking from the front through the centre, the slices' window shows the anterior marker,
    // in grey: no colour preset.
    const centre = await volumeHook(page, id).sampleWorld("3d", [0, 0, 0]);
    expect(Math.max(...centre.rgb), `rendered ${centre.rgb}`).toBeGreaterThan(40);
    expect(
      Math.max(...centre.rgb) - Math.min(...centre.rgb),
      `grey ${centre.rgb}`,
    ).toBeLessThanOrEqual(2);
    await expectNoViolations(page);
  });

  await test.step("DICOM phantom acquired sagittally: the same anatomy", async () => {
    const id = await open(seriesRow("PHANTOM SAGITTAL"));
    await expectPhantom(page, id, "sagittal DICOM");
  });

  await test.step("NIfTI phantoms, sform (LAS) and gzipped qform (RPS)", async () => {
    // Both NIfTI files are one-image series of the same folder (patient); same anatomy.
    // Each row's count names its images in full in its title.
    const rows = page
      .locator('[data-guide="worklist-series"]')
      .filter({ has: page.locator('[title="1 image"]') });
    await expect(rows).toHaveCount(2);
    for (const [index, row] of (await rows.all()).entries()) {
      const id = await open(row);
      await expectPhantom(page, id, `NIfTI ${index + 1}`);
    }
    await expectNoViolations(page);
  });

  await test.step("a brain MRI study in the t1-t1c-t2-flair protocol, navigation linked", async () => {
    // The row above the FLAIR series that opens its study: the study's own, or, for a patient
    // with one study (no study row), the patient's.
    const above = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-guide^="worklist-"][role="row"]')];
      const flair = rows.findIndex((row) => row.textContent?.includes("AX FLAIR"));
      const row = rows
        .slice(0, flair)
        .findLast((r) =>
          ["worklist-study", "worklist-patient"].includes(r.getAttribute("data-guide") ?? ""),
        );
      const guide = row?.getAttribute("data-guide") ?? "";
      return {
        guide,
        at: rows.filter((r) => r.getAttribute("data-guide") === guide).indexOf(row as Element),
      };
    });
    expect(above.at).toBeGreaterThanOrEqual(0);
    await page.locator(`[data-guide="${above.guide}"]`).nth(above.at).click();
    // A patient's overview opens its study's layout; a study row opens it at once.
    if (above.guide === "worklist-patient") {
      await page.locator('[data-guide="patient-overview-layout"]').click();
    }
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
    for (const cell of await cells.all())
      await viewerReady(cell.locator('[data-guide="volume-viewer"]'));
    const ids = await cells.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-series") ?? ""),
    );
    const z = (id: string) =>
      volumeHook(page, id)
        .focalPoint("plane")
        .then((p) => p[2]);
    const start = await z(ids[0] ?? "");
    // Scroll the T1 cell: every cell follows to the same slice.
    const first = await cells.first().locator('[data-guide="volume-canvas"]').boundingBox();
    if (!first) throw new Error("no T1 cell");
    await page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, 100);
    await expect.poll(() => z(ids[0] ?? "")).not.toBeCloseTo(start, 1);
    const moved = await z(ids[0] ?? "");
    for (const id of ids.slice(1)) await expect.poll(() => z(id)).toBeCloseTo(moved, 2);
    // The T2 cell becomes active: one set of tools, and ↓ moves every cell.
    await cells.nth(2).locator('[data-guide="hanging-cell-label"]').click();
    await expect(cells.nth(2)).toHaveAttribute("data-active", "true");
    await expect(cells.first()).toHaveAttribute("data-active", "false");
    await expect(page.locator('[data-guide="volume-tools"]')).toHaveCount(1);
    await page.locator('[data-guide="volume-canvas"]').nth(2).click();
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => z(ids[2] ?? "")).not.toBeCloseTo(moved, 1);
    const after = await z(ids[2] ?? "");
    for (const id of [ids[0], ids[1], ids[3]])
      await expect.poll(() => z(id ?? "")).toBeCloseTo(after, 2);
    await expectNoViolations(page);
  });

  await test.step("no Blob, File, object URL, CSP violation or error", async () => {
    expect(await leaks(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
});
