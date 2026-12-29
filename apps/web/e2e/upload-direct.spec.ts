import { mkdirSync, writeFileSync } from "node:fs";
import { expect, type Page, type TestInfo, test } from "@playwright/test";
import { ctSeries, newUid, photoPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { expectNoSidewaysScroll, leaveUploadQuestions, signInWithDevice } from "./helpers.ts";

// The upload page as most people use it: files are chosen and upload at once; the page asks only
// what they leave open, and never files two patients' images under one without asking.

const photo = (id: string, name: string) => ({
  id,
  plugin: "ygg.image2d@1",
  name,
  formats: ["png", "jpeg"],
  deid: { profile: "strip-metadata" },
  layout: "single",
});
const CT = {
  id: "ct",
  plugin: "ygg.volume@1",
  name: "Chest CT",
  formats: ["dicom"],
  deid: { profile: "ps3.15-basic" },
  layout: "mpr",
};
const manifest = (modalities: object[], structure?: object) =>
  JSON.stringify({ manifestVersion: 1, modalities, tasks: [], ...(structure && { structure }) });

const status = (page: Page) => page.locator('[data-guide="upload-status"]');
const questions = (page: Page) => page.locator('[data-guide="upload-question"]');
const rows = (page: Page) => page.locator('[data-guide="upload-progress-patient"]');
const complete = (page: Page) =>
  expect(status(page)).toHaveText("Upload complete", { timeout: 60_000 });

async function open(page: Page, label: string, text: string, sites = ["Modena"]) {
  const created = await FreshProject.createActive(label, text, sites);
  leaveUploadQuestions(page);
  await signInWithDevice(page, created.project.admin.email, created.project.admin.device);
  await page.getByRole("link", { name: created.project.title }).click();
  await page.locator('[data-guide="project-data"]').click();
  await page.locator('[data-guide="project-upload"]').click();
  return created.project;
}

/** Writes `files` under a folder of the test's output and chooses it, or the files alone. */
async function choose(
  page: Page,
  testInfo: TestInfo,
  folder: string,
  files: readonly (readonly [string, Uint8Array])[],
  how: "folder" | "files" = "folder",
) {
  const root = testInfo.outputPath(folder);
  const paths = files.map(([name, bytes]) => {
    const path = `${root}/${name}`;
    mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    writeFileSync(path, bytes);
    return path;
  });
  const chooser = page.waitForEvent("filechooser");
  await page.locator(`[data-guide="upload-choose-${how}"]`).click();
  await (await chooser).setFiles(how === "folder" ? root : paths);
}

const ct = (patientId: string, slices = 3) =>
  ctSeries("Doe^Jane", {
    slices,
    size: 16,
    modality: "CT",
    description: "Thorax",
    patientId,
    studyUid: newUid(),
  }).files;
const png = () => photoPng(32, 24);

test("a folder uploads at once: a patient per ID, unreadable files named, and it can be undone", async ({
  page,
}, testInfo) => {
  test.setTimeout(150_000);
  const project = await open(page, "direct", manifest([CT, photo("photo", "Clinical photo")]));
  await expect(page.locator('[data-guide="upload-site"]')).toHaveCount(0);
  // A picture no browser could show, by the size its header states.
  const wide = png();
  new DataView(wide.buffer, wide.byteOffset).setUint32(16, 40_000);
  await expectNoViolations(page);
  await choose(page, testInfo, "export", [
    ...["MRN-1", "MRN-2", "MRN-3"].flatMap((id) =>
      ct(id).map((bytes, i): [string, Uint8Array] => [`${id}/IM${i}`, bytes]),
    ),
    ["MRN-1/lesion.png", png()],
    ["report.docx", new TextEncoder().encode("not an image")],
    ["MRN-1/wide.png", wide],
  ]);
  await complete(page);
  await expect(page.locator('[data-guide="upload-done-summary"]')).toHaveText(
    "3 patients · 10 files · Modena",
  );
  await expect(rows(page)).toHaveText([
    /MRN-1.*MODENA-0001.*Chest CT, Clinical photo · 4 files.*Done/,
    /MRN-2.*MODENA-0002.*Done/,
    /MRN-3.*MODENA-0003.*Done/,
  ]);
  await expect(page.locator('[data-guide="upload-rejected"]')).toContainText("report.docx");
  await expect(
    page.locator('[data-guide="upload-rejected-reason"][data-reason="image-size"] summary'),
  ).toHaveText(
    /^1 image too large for a browser \(at most 268 million pixels, 32,767 a side\)\. Upload it in smaller parts: .*wide\.png$/,
  );
  await expectNoViolations(page);
  expect(await project.seriesList()).toHaveLength(4);

  // The same patient again: their DICOM files name them, so they keep their pseudonym, and files
  // the project holds are not sent twice.
  await page.locator('[data-guide="upload-more"]').click();
  await choose(
    page,
    testInfo,
    "later",
    ct("MRN-2").map((bytes, i) => [`IM${i}`, bytes] as const),
  );
  await complete(page);
  await expect(rows(page)).toHaveText([/MRN-2.*MODENA-0002/]);
  expect(await project.seriesList()).toHaveLength(5);

  // Undone: what this upload made goes, the first upload stays.
  await page.locator('[data-guide="upload-discard"]').click();
  await page.locator('[data-guide="upload-discard-confirm"]').click();
  await expect(page.locator('[data-guide="upload-drop"]')).toBeVisible();
  const left = async () => (await project.seriesList()).length;
  await expect.poll(left).toBe(4);
});

test("loose files: one patient or each, asked once, and the answer starts the upload", async ({
  page,
}, testInfo) => {
  test.setTimeout(150_000);
  const project = await open(page, "loose", manifest([photo("photo", "Photo")]));
  // One picture leaves nothing to ask.
  await choose(page, testInfo, "one", [["scan.png", png()]], "files");
  await complete(page);
  await page.locator('[data-guide="upload-more"]').click();
  // Several, picked together, may be of several patients.
  await choose(
    page,
    testInfo,
    "many",
    [
      ["anna.png", png()],
      ["bruno.png", photoPng(40, 24)],
    ],
    "files",
  );
  await expect(questions(page)).toHaveText([/Are these 2 files from one patient\?/]);
  await expect(page.locator('[data-guide="upload-start"]')).toHaveCount(0);
  await expectNoViolations(page);
  // By keyboard alone.
  await page.locator('[data-guide="upload-ask-each"]').focus();
  await page.keyboard.press("Enter");
  await complete(page);
  await expect(rows(page)).toHaveText([/anna.*MODENA-0002/, /bruno.*MODENA-0003/]);
  expect(await project.seriesList()).toHaveLength(3);
});

test("two modalities take PNG: asked only for the files that do not say which", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const project = await open(
    page,
    "modalities",
    manifest([photo("pano", "Panoramic"), photo("photo", "Clinical photo")]),
  );
  await choose(page, testInfo, "set", [
    ["P001/P001_pano.png", png()],
    ["P001/P001_a.png", photoPng(40, 24)],
    ["P002/P002_b.png", photoPng(48, 24)],
  ]);
  await expect(questions(page)).toHaveText([/What are these 2 files\?.*P001_a\.png, P002_b\.png/]);
  await page
    .locator('[data-guide="upload-ask-modality"]')
    .filter({ hasText: "Clinical photo" })
    .click();
  await complete(page);
  expect((await project.seriesList()).map(({ modality }) => modality).sort()).toEqual([
    "pano",
    "photo",
    "photo",
  ]);
});

test("the site and the required fields are asked, for the patients that lack them", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const project = await open(
    page,
    "required",
    manifest([CT], {
      clinicalForm: [
        {
          id: "age",
          name: "Age",
          type: "ygg.value.number@1",
          config: { minimum: 0, maximum: 120, integer: true },
          required: true,
        },
        { id: "note", name: "Note", type: "ygg.value.text@1", config: {} },
      ],
    }),
    ["Modena", "Bologna"],
  );
  await choose(page, testInfo, "two", [
    ...ct("MRN-1").map((bytes, i) => [`a/IM${i}`, bytes] as const),
    ...ct("MRN-2").map((bytes, i) => [`b/IM${i}`, bytes] as const),
  ]);
  await expect(questions(page)).toHaveText([/Which site are these files from\?/]);
  await page.locator('[data-guide="upload-ask-site"]').getByRole("button").click();
  await page.getByRole("option", { name: "Bologna" }).click();

  const asked = page.locator('[data-guide="upload-details-patient"]');
  await expect(asked).toHaveCount(2);
  await expect(page.getByText("Note")).toHaveCount(0);
  // Nothing starts while an answer is being typed; Upload says what is missing.
  await asked.nth(0).getByRole("textbox", { name: "Age" }).fill("61");
  await page.locator('[data-guide="upload-start"]').click();
  // Only the patient that still lacks it is left on screen.
  await expect(asked).toHaveCount(1);
  await expect(asked.getByRole("textbox", { name: "Age" })).toBeFocused();
  await expectNoViolations(page);
  await asked.getByRole("textbox", { name: "Age" }).fill("7");
  await page.locator('[data-guide="upload-start"]').click();
  await complete(page);
  await expect(rows(page)).toHaveText([/BOLOGNA-0001/, /BOLOGNA-0002/]);
  expect(await project.seriesList()).toHaveLength(2);
});

test("cancel stops at once, and takes back what was sent", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const project = await open(page, "cancel", manifest([CT]));
  let puts = 0;
  let held: () => void = () => {};
  const holding = new Promise<void>((resolve) => {
    held = resolve;
  });
  await page.route(
    (url) => url.pathname.includes("/a/"),
    async (route) => {
      // Four files go; the rest wait until the upload is cancelled.
      if (route.request().method() === "PUT" && ++puts > 4) held();
      else await route.continue();
    },
  );
  await choose(
    page,
    testInfo,
    "big",
    ct("MRN-1", 40).map((bytes, i) => [`IM${i}`, bytes] as const),
  );
  await holding;
  for (const width of [1366, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoSidewaysScroll(page);
  }
  await page.locator('[data-guide="upload-cancel"]').click();
  await expect(status(page)).toHaveText("Upload stopped");
  await page.locator('[data-guide="upload-discard"]').click();
  await page.locator('[data-guide="upload-discard-confirm"]').click();
  await expect(page.locator('[data-guide="upload-drop"]')).toBeVisible();
  await expect.poll(async () => (await project.seriesList()).length).toBe(0);
});
