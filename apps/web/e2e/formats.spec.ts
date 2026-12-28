/**
 * More file formats, uploaded through the real ingest and opened:
 *
 * - a NIfTI `.hdr`/`.img` pair, an NRRD whose voxels are split over two data files (a `%d` name
 *   pattern), and an NRRD with hex data each become one asset and open as volumes showing the
 *   orientation phantom's markers where they belong;
 * - a DX radiograph without Image Orientation (Patient) shows orientation letters from its Patient
 *   Orientation (L\F: R on the left, S at the top);
 * - a 16-bit greyscale PNG keeps its values above 255: a window on 1000–1100 shows its two halves
 *   black and white, which an 8-bit reduction (values 3 and 4) could not;
 * - in the linked T1/T1c/T2/FLAIR protocol, a FLAIR series with a missing slice (a stack, not a
 *   volume) follows the volume cells to the nearest image, and the volume cells follow it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  ctPosition,
  ctSeries,
  GREY16_PNG,
  grey16Png,
  newUid,
  ORIENTATION_PHANTOM,
  orientationPhantom,
  orientationPhantomValue,
} from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { checkPatientsFirst, signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
import {
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  strictCsp,
  viewerHook,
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
      id: "mri",
      plugin: "ygg.volume@1",
      name: "Brain MRI",
      formats: ["dicom", "nifti", "nrrd"],
      sequences: SEQUENCES,
      // Cleaned descriptions stay, so the worklist names the DICOM series.
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr",
      hangingProtocol: "t1-t1c-t2-flair",
    },
    {
      id: "xray",
      plugin: "ygg.image2d@1",
      name: "Radiographs",
      formats: ["dicom", "png"],
      deid: { profile: "ps3.15-basic", options: [] },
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

const ascii = (text: string) => new TextEncoder().encode(text);
const concat = (parts: readonly Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** The orientation phantom (sform-las, int16 little-endian) as its NIfTI voxels and NRRD lines. */
function phantom() {
  const nifti = orientationPhantom("sform-las");
  const dims = [41, 37, 33];
  // RAS steps of the sform-las phantom and its first voxel's position.
  const step = [-3, 4, 5];
  const origin = step.map((s, axis) => (-s * ((dims[axis] ?? 1) - 1)) / 2);
  const header = (encoding: string, extra: readonly string[] = []) =>
    ascii(
      `${[
        "NRRD0004",
        "type: short",
        "dimension: 3",
        "space: right-anterior-superior",
        `sizes: ${dims.join(" ")}`,
        `space directions: (${step[0]},0,0) (0,${step[1]},0) (0,0,${step[2]})`,
        "endian: little",
        `encoding: ${encoding}`,
        `space origin: (${origin.join(",")})`,
        ...extra,
      ].join("\n")}\n`,
    );
  return { nifti, voxels: nifti.subarray(352), header, slice: (dims[0] ?? 0) * (dims[1] ?? 0) * 2 };
}

/** A brain MRI study of four sequences; FLAIR misses a slice, so it is a stack. */
function brainStudy() {
  const geometry = { size: 32, slices: 16, plane: "axial" } as const;
  const studyUid = newUid();
  const series = (description: string) =>
    ctSeries("Doe^Jane", {
      ...geometry,
      modality: "MR",
      description,
      patientId: "MRN-68",
      studyUid,
      value: (x, y, slice) => orientationPhantomValue(ctPosition(x, y, slice, geometry)),
    }).files;
  const flair = series("AX FLAIR");
  flair.splice(5, 1);
  return [
    ...series("AX T1").map((bytes, i): [string, Uint8Array] => [`t1-${i}.dcm`, bytes]),
    ...series("AX T1C POST").map((bytes, i): [string, Uint8Array] => [`t1c-${i}.dcm`, bytes]),
    ...series("AX T2").map((bytes, i): [string, Uint8Array] => [`t2-${i}.dcm`, bytes]),
    ...flair.map((bytes, i): [string, Uint8Array] => [`flair-${i}.dcm`, bytes]),
  ];
}

/** Expands every patient and study of the worklist. */
async function expand(page: Page) {
  await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
  for (const kind of ["patient", "study", "group"]) {
    const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
  }
}

/** The (first) series of the patient `pseudonym`: the worklist searched for it (it is virtualized). */
async function seriesOf(page: Page, pseudonym: string): Promise<Locator> {
  await page.getByRole("searchbox", { name: "Search pseudonyms" }).fill(pseudonym);
  await expect(page.locator('[data-guide="worklist-patient"]')).toHaveCount(1);
  await expand(page);
  return page.locator('[data-guide="worklist-series"]').first();
}

test("NIfTI pairs, multi-file and hex NRRD, radiograph letters, 16-bit PNG, linked stacks", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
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

  const { project } = await FreshProject.createActive("formats", MANIFEST, ["Modena"]);
  const { nifti, voxels, header, slice } = phantom();
  const hdr = nifti.slice(0, 348);
  hdr.set(ascii("ni1\0"), 344);
  new DataView(hdr.buffer).setFloat32(108, 0, true);
  const hex = Buffer.from(voxels)
    .toString("hex")
    .replace(/(.{64})/g, "$1\n");
  const files: [string, Uint8Array][] = [
    ["PAIR/phantom.hdr", hdr],
    ["PAIR/phantom.img", voxels],
    // One data file per slice (the default subdimension, 2): 33 files, which a LIST names with
    // an extension no format uses (paired by name, not by extension).
    [
      "SPLIT/phantom.nhdr",
      concat([
        header("raw", ["data file: LIST"]),
        ascii(
          Array.from({ length: 33 }, (_, k) => `slice-${String(k).padStart(2, "0")}.dat\n`).join(
            "",
          ),
        ),
      ]),
    ],
    ...Array.from({ length: 33 }, (_, k): [string, Uint8Array] => [
      `SPLIT/slice-${String(k).padStart(2, "0")}.dat`,
      voxels.subarray(k * slice, (k + 1) * slice),
    ]),
    ["HEX/phantom.nrrd", concat([header("hex"), ascii("\n"), ascii(hex)])],
    ["WIDE/wide.png", grey16Png()],
    [
      "chest.dcm",
      ctSeries("Doe^Jane", {
        slices: 1,
        size: 32,
        modality: "DX",
        patientId: "MRN-DX",
        description: "CHEST PA",
        patientOrientation: ["L", "F"],
      }).files[0] ?? new Uint8Array(),
    ],
    ...brainStudy(),
  ];
  const root = testInfo.outputPath("formats");
  for (const [name, bytes] of files) {
    const path = `${root}/${name}`;
    mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    writeFileSync(path, bytes);
  }

  await test.step("upload a folder through the real ingest", async () => {
    await signInWithOtp(page, project.admin.email);
    await unlockWithDeviceKey(page, project.admin.device);
    await page.getByRole("link", { name: project.title }).click();
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-folder"]').click();
    await (await chooser).setFiles(root);
    // A hundred files take longer than the default wait to scan when other specs run alongside.
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText(
      `${files.length} files`,
      {
        timeout: 60_000,
      },
    );
    await expect(page.locator('[data-guide="upload-rejected"]')).toHaveCount(0);
    const cards = page.locator('[data-guide="upload-patient"]');
    await expect(cards).toHaveCount(6);
    for (const card of await cards.all()) {
      const source = (await card.locator('[data-guide="upload-real-id"]').textContent()) ?? "";
      const key = ["PAIR", "SPLIT", "HEX", "WIDE", "MRN-DX", "MRN-68"].find((k) =>
        source.includes(k),
      );
      expect(key, source).toBeDefined();
      await card.getByRole("textbox", { name: "Pseudonym" }).fill(`F-${key}`);
    }
    const status = page.locator('[data-guide="upload-status"]');
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete", { timeout: 120_000 });
  });

  await page.goto("/");
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-workspace"]').click();
  await expand(page);

  for (const [pseudonym, what] of [
    ["F-PAIR", "a NIfTI .hdr/.img pair"],
    ["F-SPLIT", "an NRRD over 33 data files"],
    ["F-HEX", "an NRRD with hex data"],
  ] as const) {
    await test.step(`${what} opens as one volume`, async () => {
      await (await seriesOf(page, pseudonym)).click();
      await expect(page.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
        "data-loaded",
        "true",
        { timeout: 30_000 },
      );
      const id = new URL(page.url()).searchParams.get("item") ?? "";
      const meta = await project.seriesMeta(id);
      expect((meta.geometry as { dimensions: number[] }).dimensions).toEqual([41, 37, 33]);
      const hook = volumeHook(page, id);
      const voi = await hook.voi("coronal");
      if (!voi) throw new Error("no window");
      for (const [world, value] of [
        [RIGHT, ORIENTATION_PHANTOM.right],
        [SUPERIOR, ORIENTATION_PHANTOM.superior],
      ] as const) {
        const found = (await hook.sampleWorld("coronal", world)).rgb[0] ?? 0;
        expect(Math.abs(found - grey(value, voi)), `${what} at ${world}`).toBeLessThan(8);
      }
    });
  }

  await test.step("a radiograph shows letters from its Patient Orientation", async () => {
    await (await seriesOf(page, "F-MRN-DX")).click();
    const viewer = page.locator('[data-guide="stack-viewer"]');
    await expect(viewer).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
    for (const [edge, letter] of [
      ["left", "R"],
      ["right", "L"],
      ["top", "S"],
      ["bottom", "I"],
    ] as const) {
      await expect(viewer.locator(`[data-guide="stack-orientation-${edge}"]`)).toHaveText(letter);
    }
    await expectNoViolations(page);
  });

  await test.step("a 16-bit PNG keeps its values above 255", async () => {
    await (await seriesOf(page, "F-WIDE")).click();
    const viewer = page.locator('[data-guide="stack-viewer"]');
    await expect(viewer).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
    const id = new URL(page.url()).searchParams.get("item") ?? "";
    // The image's own window spans its values: centre about 1050.
    const voi = await viewer.locator('[data-guide="stack-voi"]').textContent();
    const centre = Number(/L (-?\d+)/.exec(voi ?? "")?.[1]);
    expect(centre, voi ?? "").toBeGreaterThan(1000);
    expect(centre).toBeLessThan(1100);
    const hook = viewerHook(page, id);
    await hook.setVoi(GREY16_PNG.left, GREY16_PNG.right);
    const row = GREY16_PNG.height / 2;
    expect((await hook.sampleImage([8, row])).rgb[0]).toBeLessThan(8);
    expect((await hook.sampleImage([GREY16_PNG.width - 8, row])).rgb[0]).toBeGreaterThan(247);
  });

  await test.step("a stack in a linked protocol cell follows and leads navigation", async () => {
    await seriesOf(page, "F-MRN-68");
    // The patient's one study, in its protocol: the patient's overview opens its layout.
    await page.locator('[data-guide="worklist-patient"]').first().click();
    await page.locator('[data-guide="patient-overview-layout"]').click();
    const protocol = page.locator('[data-guide="hanging-protocol"]');
    await expect(protocol).toHaveAttribute("data-protocol", "t1-t1c-t2-flair", { timeout: 30_000 });
    const cells = protocol.locator('[data-guide="hanging-cell"]');
    await expect(cells).toHaveCount(4);
    for (const cell of (await cells.all()).slice(0, 3)) {
      await expect(cell.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
        "data-loaded",
        "true",
        { timeout: 30_000 },
      );
    }
    const flair = cells.nth(3);
    await expect(flair.locator('[data-guide="volume-as-stack"]')).toBeVisible();
    await expect(flair.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
    const ids = await cells.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-series") ?? ""),
    );
    const [t1 = "", , t2 = "", flairId = ""] = ids;
    const z = (id: string) =>
      volumeHook(page, id)
        .focalPoint("plane")
        .then((p) => p[2]);
    const stackZ = () =>
      viewerHook(page, flairId)
        .view()
        .then((view) => view.focalPoint[2]);

    // Scroll the T1 cell: the FLAIR stack shows its image nearest to the T1 plane.
    const start = await stackZ();
    const first = await cells.first().locator('[data-guide="volume-canvas"]').boundingBox();
    if (!first) throw new Error("no T1 cell");
    await page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
    for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 100);
    await expect.poll(stackZ).not.toBeCloseTo(start, 1);
    const moved = await z(t1);
    // FLAIR's images are 5 mm apart (10 mm across the missing one).
    await expect.poll(async () => Math.abs((await stackZ()) - moved)).toBeLessThanOrEqual(5);

    // Scroll the FLAIR stack: the volume cells follow to its image.
    const before = await stackZ();
    const box = await flair.locator('[data-guide="stack-canvas"]').boundingBox();
    if (!box) throw new Error("no FLAIR cell");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -100);
    await expect.poll(stackZ).not.toBeCloseTo(before, 1);
    // Read together each time: the stack may still have a step of the wheel to make.
    for (const id of [t1, t2]) {
      await expect.poll(async () => (await z(id)) - (await stackZ())).toBeCloseTo(0, 1);
    }
    await expectNoViolations(page);

    // Each cell keeps its view in the address: zoom the FLAIR stack, reload, and every cell
    // opens where it was.
    const scale = () =>
      viewerHook(page, flairId)
        .view()
        .then((view) => view.parallelScale);
    const fitted = await scale();
    await page.keyboard.down("Control");
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -100);
    await page.keyboard.up("Control");
    await expect.poll(scale).toBeLessThan(fitted * 0.95);
    type Cell = { slice?: number; z?: number } | null;
    const cellsOf = () => {
      const search = new URL(page.url()).searchParams;
      return {
        protocol: search.get("protocol"),
        cells: JSON.parse(search.get("cells") ?? "[]") as Cell[],
      };
    };
    await expect.poll(() => cellsOf().cells[3]?.z ?? 1, { timeout: 15_000 }).toBeGreaterThan(1);
    expect(cellsOf().protocol).toBe("t1-t1c-t2-flair");
    const zoomed = await scale();
    const t1At = await z(t1);
    const flairAt = await stackZ();
    await page.reload();
    await unlockHere(page);
    await expect(protocol).toHaveAttribute("data-protocol", "t1-t1c-t2-flair", { timeout: 30_000 });
    await expect(flair.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
    await expect(cells.first().locator('[data-guide="volume-viewer"]')).toHaveAttribute(
      "data-loaded",
      "true",
      { timeout: 30_000 },
    );
    await expect.poll(stackZ).toBeCloseTo(flairAt, 1);
    await expect.poll(() => z(t1)).toBeCloseTo(t1At, 1);
    await expect.poll(scale).toBeCloseTo(zoomed, 0);
  });

  expect(await leaks(page)).toEqual([]);
  expect(errors).toEqual([]);
});
