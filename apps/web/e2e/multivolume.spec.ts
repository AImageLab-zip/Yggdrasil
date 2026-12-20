/**
 * Series of several volumes (volume-v1.md §7), uploaded through the real ingest and opened
 * one volume at a time:
 *
 * - a dual-echo MR series (the orientation phantom, echo 2 twice as bright) is split by Echo
 *   Numbers: its metadata lists both echoes with echo 1's geometry, and each echo opens in MPR;
 * - a 4D NIfTI file (three volumes of the phantom, volume t's values times t + 1) lists its
 *   volumes by index; each opens on the same geometry;
 * - a cine MR series without Temporal Position Identifier is split by Trigger Time, and a 4D NRRD
 *   file (time last) lists its volumes by index;
 * - the selector is reached with Tab and worked with the keyboard (and Page Down), the choice is
 *   kept in the URL (`?volume=`), and a reload shows the same volume.
 */
import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { expect, type Page, test } from "@playwright/test";
import { readVolumeFile, voxelRange } from "../../../packages/cornerstone/src/volumeFile.ts";
import {
  ctPosition,
  ctSeries,
  newUid,
  ORIENTATION_PHANTOM,
  orientationPhantom,
  orientationPhantomValue,
} from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
import { volumeLoaded } from "./phantom.ts";
import {
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  strictCsp,
  volumeHook,
} from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "mri",
      plugin: "ygg.volume@1",
      name: "MRI",
      formats: ["dicom", "nifti", "nrrd"],
      // Cleaned descriptions stay, so the worklist names the series.
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr",
    },
  ],
  tasks: [],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/** Where the dev RustFS serves the presigned URLs (deploy/dev.env). */
const STORAGE_ORIGIN = "http://127.0.0.1:3900";

type Point3 = [number, number, number];

const RIGHT: Point3 = [-35, 0, 0];
const SUPERIOR: Point3 = [0, 0, 35];

/** The grey level (0–255) a value shows under a window. */
const grey = (value: number, { lower, upper }: { lower: number; upper: number }) =>
  Math.round((255 * Math.min(Math.max(value - lower, 0), upper - lower)) / (upper - lower));

/** The dual-echo phantom's value in echo `echo`: a tenth of the phantom's, times the echo. */
const echoValue = (value: number, echo: number) => Math.round(value / 10) * echo;

/** The open viewer's volume selector, and the volume it shows. */
const selector = (page: Page) => page.locator('[data-guide="volume-volume"]');

/**
 * Reaches the volume selector's button with the keyboard: Tab until the focus is in the viewer
 * toolbar (one tab stop), then the arrow keys along it (at most 80 and 20 presses).
 */
async function tabToSelector(page: Page): Promise<void> {
  const inside = (guide: string) =>
    page.evaluate(
      (selector) => document.activeElement?.closest(selector) !== null,
      `[data-guide="${guide}"]`,
    );
  await page.locator('[data-guide="workspace-project"]').focus();
  for (let n = 0; n < 80 && !(await inside("viewer-toolbar")); n++) {
    await page.keyboard.press("Tab");
  }
  for (let n = 0; n < 20; n++) {
    if (await inside("volume-volume")) return;
    await page.keyboard.press("ArrowRight");
  }
  throw new Error("the keyboard never reached the volume selector");
}

/** Picks the option `name` with the keyboard, from the focused selector. */
async function pickWithKeyboard(page: Page, name: string): Promise<void> {
  await page.keyboard.press("Enter");
  const listbox = page.getByRole("listbox", { name: "Volume" });
  await expect(listbox).toBeVisible();
  for (let n = 0; n < 10; n++) {
    const focused = listbox.locator('[role="option"][data-focused="true"]');
    if ((await focused.textContent())?.trim() === name) break;
    await page.keyboard.press("ArrowDown");
  }
  await page.keyboard.press("Enter");
  await expect(listbox).toBeHidden();
}

/** Unlocks the keys again after a reload of the workspace (which stays on screen). */
async function unlockAgain(page: Page): Promise<void> {
  await unlockHere(page);
  await volumeLoaded(page);
}

/** The volume the viewer shows: its `data-volume`, the URL's `volume` and the selector's text. */
async function expectVolume(page: Page, volume: number, name: string): Promise<void> {
  await expect(page.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
    "data-volume",
    String(volume),
  );
  await volumeLoaded(page);
  await expect(selector(page).getByRole("button")).toHaveText(name);
  const search = new URL(page.url()).searchParams.get("volume");
  expect(search).toBe(volume === 0 ? null : String(volume));
}

test("multi-volume series: a dual-echo MR and a 4D NIfTI, one volume at a time", async ({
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

  const { project } = await FreshProject.createActive("multivolume", MANIFEST, ["Modena"]);
  const geometry = { size: 64, slices: 32, plane: "axial" } as const;
  const echoes = ctSeries("Doe^Jane", {
    ...geometry,
    modality: "MR",
    echoes: 2,
    description: "DUAL ECHO",
    patientId: "MRN-91",
    studyUid: newUid(),
    value: (x, y, slice, echo) =>
      echoValue(orientationPhantomValue(ctPosition(x, y, slice, geometry)), echo),
  }).files;
  const nifti4d = gzipSync(orientationPhantom("sform-las", 3));
  const files: [string, Uint8Array][] = [
    ...echoes.map((bytes, i): [string, Uint8Array] => [`echo-${i}.dcm`, bytes]),
    ["phantom-4d.nii.gz", nifti4d],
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
    await expect(cards).toHaveCount(2);
    for (const [index, card] of (await cards.all()).entries()) {
      await card.getByRole("textbox", { name: "Pseudonym" }).fill(`MV-00${index + 1}`);
    }
    const status = page.locator('[data-guide="upload-status"]');
    await page.locator('[data-guide="upload-review"]').click();
    await expect(status).toHaveAttribute("data-phase", "review");
    const reviewed = page.locator('[data-guide="upload-review-series"]');
    await expect(reviewed).toHaveCount(2);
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
  const rows = page.locator('[data-guide="worklist-series"]');
  /** Expands every patient and study of the worklist (a reload collapses them). */
  const expand = async () => {
    await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
    for (const kind of ["patient", "study", "group"]) {
      const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
      while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
    }
    await expect(rows).toHaveCount(2);
  };
  await expand();

  await test.step("dual echo: split by Echo Numbers, each echo in MPR", async () => {
    await rows.filter({ hasText: "DUAL ECHO" }).click();
    await volumeLoaded(page);
    const id = new URL(page.url()).searchParams.get("item") ?? "";
    const meta = await project.seriesMeta(id);
    expect(meta.volumes).toEqual([{ echoNumber: 1 }, { echoNumber: 2 }]);
    expect((meta.geometry as { dimensions: number[] }).dimensions).toEqual([64, 64, 32]);
    const viewer = page.locator('[data-guide="volume-viewer"]');
    await expect(viewer).toHaveAttribute("data-layout", "mpr");
    await expect(page.locator('[data-guide="volume-as-stack"]')).toHaveCount(0);
    await expectVolume(page, 0, "Echo 1");
    const hook = volumeHook(page, id);
    const shows = async (echo: number) => {
      const voi = await hook.voi("coronal");
      for (const [world, value] of [
        [RIGHT, ORIENTATION_PHANTOM.right],
        [SUPERIOR, ORIENTATION_PHANTOM.superior],
      ] as const) {
        const found = (await hook.sampleWorld("coronal", world)).rgb[0] ?? 0;
        expect(Math.abs(found - grey(echoValue(value, echo), voi)), `echo ${echo}`).toBeLessThan(8);
      }
    };
    await shows(1);
    await expectNoViolations(page);

    await tabToSelector(page);
    await pickWithKeyboard(page, "Echo 2");
    await expectVolume(page, 1, "Echo 2");
    await shows(2);

    await page.reload();
    await unlockAgain(page);
    await expectVolume(page, 1, "Echo 2");
    await shows(2);

    // Page Up goes back to the first echo.
    await page.locator('[data-guide="volume-coronal"]').hover();
    await page.keyboard.press("PageUp");
    await expectVolume(page, 0, "Echo 1");
    await shows(1);
  });

  await test.step("4D NIfTI: its volumes by index, on one geometry", async () => {
    await expand();
    await rows.filter({ hasNotText: "DUAL ECHO" }).click();
    await volumeLoaded(page);
    const id = new URL(page.url()).searchParams.get("item") ?? "";
    const meta = await project.seriesMeta(id);
    expect(meta.volumes).toEqual([{ index: 0 }, { index: 1 }, { index: 2 }]);
    expect((meta.geometry as { dimensions: number[] }).dimensions).toEqual([41, 37, 33]);
    // Opening another series starts on its first volume.
    await expectVolume(page, 0, "Volume 1");
    const hook = volumeHook(page, id);
    // A NIfTI file that is not CT opens each volume on its 1st to 99th percentile (#64).
    const shows = async (t: number) => {
      const upper = await openingUpper(nifti4d, "nifti", t);
      await expect.poll(async () => (await hook.voi("axial")).upper).toBe(upper);
      const voi = await hook.voi("coronal");
      const found = (await hook.sampleWorld("coronal", RIGHT)).rgb[0] ?? 0;
      expect(Math.abs(found - grey(ORIENTATION_PHANTOM.right * (t + 1), voi))).toBeLessThan(8);
    };
    await shows(0);

    // Switching reads the file kept in memory: nothing more from storage.
    const fetched: string[] = [];
    const watch = (request: { url(): string }) => {
      if (request.url().startsWith(STORAGE_ORIGIN)) fetched.push(request.url());
    };
    page.on("request", watch);
    await tabToSelector(page);
    await pickWithKeyboard(page, "Volume 3");
    await expectVolume(page, 2, "Volume 3");
    await shows(2);
    page.off("request", watch);
    expect(fetched).toEqual([]);

    await page.reload();
    await unlockAgain(page);
    await expectVolume(page, 2, "Volume 3");
    await shows(2);

    await page.locator('[data-guide="volume-coronal"]').hover();
    await page.keyboard.press("PageUp");
    await expectVolume(page, 1, "Volume 2");
    await shows(1);
    await expectNoViolations(page);
  });

  expect(await leaks(page)).toEqual([]);
  expect(errors).toEqual([]);
});

/**
 * The top of the window volume `volume` of a NIfTI or NRRD file that is not CT opens on: the 99th
 * percentile of its values (`voxelRange`, a38923e9). Volume t's is volume 0's times t + 1.
 */
async function openingUpper(file: Uint8Array, format: string, volume: number): Promise<number> {
  const { scalars } = await readVolumeFile(file, format, { volume });
  return voxelRange(scalars).window[1];
}

/** A 4D NRRD of the orientation phantom on a 4 × 4 × 5 mm grid, volume t's values times t + 1. */
function phantomNrrd(volumes: number): Uint8Array {
  const [nx, ny, nz] = [32, 32, 20];
  const origin = [-62, -62, -47.5];
  const voxels = new Int16Array(nx * ny * nz * volumes);
  let at = 0;
  for (let t = 0; t < volumes; t++) {
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const world: Point3 = [
            (origin[0] ?? 0) + 4 * i,
            (origin[1] ?? 0) + 4 * j,
            (origin[2] ?? 0) + 5 * k,
          ];
          voxels[at++] = orientationPhantomValue(world) * (t + 1);
        }
      }
    }
  }
  const header = new TextEncoder().encode(
    [
      "NRRD0004",
      "type: short",
      "dimension: 4",
      "space: left-posterior-superior",
      `sizes: ${nx} ${ny} ${nz} ${volumes}`,
      "space directions: (4,0,0) (0,4,0) (0,0,5) none",
      "kinds: domain domain domain list",
      "endian: little",
      "encoding: gzip",
      `space origin: (${origin.join(",")})`,
      "",
      "",
    ].join("\n"),
  );
  const data = gzipSync(new Uint8Array(voxels.buffer));
  const out = new Uint8Array(header.length + data.length);
  out.set(header);
  out.set(data, header.length);
  return out;
}

test("multi-volume series: a cine series by Trigger Time and a 4D NRRD", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await page.addInitScript(enableViewerHooks);
  const { project } = await FreshProject.createActive("multivolume-2", MANIFEST, ["Modena"]);
  const geometry = { size: 32, slices: 16, plane: "axial" } as const;
  const cine = ctSeries("Doe^Jane", {
    ...geometry,
    modality: "MR",
    echoes: 3,
    echoNumbers: false,
    extra: (_slice, phase) => [{ tag: 0x0018_1060, vr: "DS", value: String(40 * (phase - 1)) }],
    description: "CINE",
    patientId: "MRN-92",
    studyUid: newUid(),
    value: (x, y, slice, phase) =>
      echoValue(orientationPhantomValue(ctPosition(x, y, slice, geometry)), phase),
  }).files;
  const nrrd4d = phantomNrrd(3);
  const files: [string, Uint8Array][] = [
    ...cine.map((bytes, i): [string, Uint8Array] => [`cine-${i}.dcm`, bytes]),
    ["phantom-4d.nrrd", nrrd4d],
  ];
  const paths = files.map(([name, bytes]) => {
    const path = testInfo.outputPath(name);
    writeFileSync(path, bytes);
    return path;
  });

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-upload"]').click();
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="upload-choose-files"]').click();
  await (await chooser).setFiles(paths);
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText(`${files.length} files`);
  const cards = page.locator('[data-guide="upload-patient"]');
  await expect(cards).toHaveCount(2);
  for (const [index, card] of (await cards.all()).entries()) {
    await card.getByRole("textbox", { name: "Pseudonym" }).fill(`MW-00${index + 1}`);
  }
  const status = page.locator('[data-guide="upload-status"]');
  await page.locator('[data-guide="upload-review"]').click();
  const reviewed = page.locator('[data-guide="upload-review-series"]');
  await expect(reviewed).toHaveCount(2);
  await expect(reviewed.and(page.locator('[data-state="running"]'))).toHaveCount(0, {
    timeout: 60_000,
  });
  await page.locator('[data-guide="upload-start"]').click();
  await expect(status).toHaveText("Upload complete.", { timeout: 90_000 });

  await page.goto("/");
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-workspace"]').click();
  await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
  for (const kind of ["patient", "study", "group"]) {
    const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
  }
  const rows = page.locator('[data-guide="worklist-series"]');
  await expect(rows).toHaveCount(2);

  await rows.filter({ hasText: "CINE" }).click();
  await volumeLoaded(page);
  const cineId = new URL(page.url()).searchParams.get("item") ?? "";
  const cineMeta = await project.seriesMeta(cineId);
  expect(cineMeta.volumes).toEqual([0, 40, 80].map((triggerTime) => ({ triggerTime })));
  await expect(page.locator('[data-guide="volume-as-stack"]')).toHaveCount(0);
  await expectVolume(page, 0, "Trigger 0 ms");
  await page.locator('[data-guide="volume-coronal"]').hover();
  await page.keyboard.press("PageDown");
  await expectVolume(page, 1, "Trigger 40 ms");

  await rows.filter({ hasNotText: "CINE" }).click();
  await volumeLoaded(page);
  const id = new URL(page.url()).searchParams.get("item") ?? "";
  const meta = await project.seriesMeta(id);
  expect(meta.volumes).toEqual([{ index: 0 }, { index: 1 }, { index: 2 }]);
  expect((meta.geometry as { dimensions: number[] }).dimensions).toEqual([32, 32, 20]);
  await expectVolume(page, 0, "Volume 1");
  const hook = volumeHook(page, id);
  for (const t of [0, 2]) {
    if (t > 0) {
      await tabToSelector(page);
      await pickWithKeyboard(page, `Volume ${t + 1}`);
      await expectVolume(page, t, `Volume ${t + 1}`);
    }
    const upper = await openingUpper(nrrd4d, "nrrd", t);
    await expect.poll(async () => (await hook.voi("axial")).upper).toBe(upper);
  }
});
