import { readFileSync, writeFileSync } from "node:fs";
import { expect, type Page, type Request, test } from "@playwright/test";
import { decryptAsset, deriveObjectKey, epochSecret, ready } from "@yggdrasil/crypto";
import { validate } from "@yggdrasil/specs";
import { type StubHeader, stubFile } from "../src/upload/stub/stub.ts";
import { expectNoViolations } from "./axe.ts";
import { SITE_URL } from "./env.ts";
import { FreshProject, openRowMeta } from "./fresh.ts";
import {
  accountMenu,
  showWorklist,
  signInWithDevice,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";

// Uploads go through the stub ingest (src/upload/stub/, enabled in this suite's web server) into
// a fresh project, so the seed project's counts stay as other specs expect them.

const MANIFEST = readFileSync(
  new URL("../../../scripts/seed/manifest.json", import.meta.url),
  "utf8",
);
const MARKER = "PLAINTEXT-MARKER";

/** A payload of `size` bytes that repeats a marker no request may carry. */
function payload(size: number, label: string): Uint8Array {
  const unit = new TextEncoder().encode(`${MARKER}:${label};`);
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += unit.length) bytes.set(unit.subarray(0, size - i), i);
  return bytes;
}

interface StubSpec {
  readonly name: string;
  readonly header: StubHeader;
  readonly payload: Uint8Array;
}

// Like DICOM's Study Date, every file of a study carries the study's date.
const ct = (patient: string, study: string, series: string) => ({
  format: "dicom",
  modality: "ct",
  patient,
  study,
  series,
  date: "2024-03-01",
});

const LARGE = 12 * 1024 * 1024 + 4321;
const STUBS: StubSpec[] = [
  {
    name: "mrn1-ct-1.stub",
    header: { ...ct("MRN-1", "S1", "CT-A"), description: "Chest CT" },
    payload: payload(2000, "ct-1"),
  },
  { name: "mrn1-ct-2.stub", header: ct("MRN-1", "S1", "CT-A"), payload: payload(LARGE, "ct-2") },
  { name: "mrn1-ct-3.stub", header: ct("MRN-1", "S1", "CT-A"), payload: payload(70_000, "ct-3") },
  {
    name: "mrn1-photo.stub",
    header: { ...ct("MRN-1", "S1", "PH"), format: "png", modality: "photo" },
    payload: payload(5000, "photo"),
  },
  { name: "mrn2-ct.stub", header: ct("MRN-2", "S9", "CT-B"), payload: payload(3000, "mrn2") },
];

function patientCard(page: Page, index: number) {
  return page.locator('[data-guide="upload-patient"]').nth(index);
}

async function choose(page: Page, guide: string, paths: string[]): Promise<void> {
  const chooser = page.waitForEvent("filechooser");
  await page.locator(`[data-guide="${guide}"]`).click();
  await (await chooser).setFiles(paths);
}

/** The part number of a presigned multipart PUT, or null for a whole-object PUT. */
function partOf(request: Request): string | null {
  return new URL(request.url()).searchParams.get("partNumber");
}

const isStoragePut = (request: Request) =>
  request.method() === "PUT" && new URL(request.url()).pathname.includes("/a/");

/** A recorded object upload: a PUT of ciphertext to the storage origin, not an API call. */
const isStorageUpload = (request: { url: string; method: string }) =>
  request.method === "PUT" &&
  new URL(request.url).pathname.includes("/a/") &&
  !new URL(request.url).pathname.startsWith("/v1/");

test("uploads stub files through the ingest seam, resumes, and keeps real IDs local", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const { project } = await FreshProject.createActive("upload", MANIFEST, ["Modena"]);

  const paths = STUBS.map(({ name, header, payload: bytes }) => {
    const path = testInfo.outputPath(name);
    writeFileSync(path, stubFile(header, bytes));
    return path;
  });
  const notes = testInfo.outputPath("notes.txt");
  writeFileSync(notes, "not a stub file");
  const mappingIn = testInfo.outputPath("mapping-in.csv");
  writeFileSync(mappingIn, "real_id,pseudonym\r\nMRN-1,E2E-001\r\nMRN-9,E2E-009\r\n");

  // Every request the page makes, for the assertions on what leaves the browser.
  const sent: { url: string; method: string; body: Buffer | null }[] = [];
  page.on("request", (request) =>
    sent.push({ url: request.url(), method: request.method(), body: request.postDataBuffer() }),
  );

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-upload"]').click();
  await expect(page.getByRole("heading", { name: "Upload data" })).toBeVisible();
  // The project has one site: it is chosen.
  await expect(page.locator('[data-guide="upload-site"]')).toContainText("Modena");
  // The help links the landing site's Supported formats page.
  await expect(page.locator('[data-guide="upload-formats"] a')).toHaveAttribute(
    "href",
    `${SITE_URL}/docs/formats/`,
  );

  // Files: grouped into patients and series by the ingest workers; the text file is not taken.
  await choose(page, "upload-choose-files", [...paths, notes]);
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText(
    "5 files, 1 left out: 3 series of 2 patients.",
  );
  await expect(
    page.locator('[data-guide="upload-rejected-reason"][data-reason="format"]'),
  ).toContainText("notes.txt");
  await expect(patientCard(page, 0)).toContainText("Real ID from files: MRN-1");
  await expect(patientCard(page, 0)).toContainText("CT · 3 files");
  await expect(patientCard(page, 0)).toContainText("Clinical photo · 1 file");

  // Pseudonyms are pre-filled from the project's pattern (the default `{site}-{n:4}`), and stay
  // editable; a pseudonym the uploader empties stays empty, and a review attempt marks it.
  const pseudonymOf = (i: number) =>
    patientCard(page, i).getByRole("textbox", { name: "Pseudonym" });
  await expect(pseudonymOf(0)).toHaveValue("MODENA-0001");
  await expect(pseudonymOf(1)).toHaveValue("MODENA-0002");
  await expect(patientCard(page, 0)).toContainText("Generated. Editable.");
  await pseudonymOf(1).fill("");
  await expect(pseudonymOf(1)).toHaveValue("");
  await page.locator('[data-guide="upload-review"]').click();
  await expect(page.locator('[data-guide="upload-status"]')).toHaveText(
    "Fix the marked fields first.",
  );
  await expect(patientCard(page, 1).getByText("Enter a pseudonym.")).toBeVisible();

  // The mapping file fills MRN-1's pseudonym; MRN-2's is typed; a forms-only patient is added.
  await choose(page, "upload-import-mapping", [mappingIn]);
  await expect(page.locator('[data-guide="upload-notice"]')).toHaveText(
    "Mapping read: 2 patients.",
  );
  await expect(patientCard(page, 0).getByRole("textbox", { name: "Pseudonym" })).toHaveValue(
    "E2E-001",
  );
  await patientCard(page, 1).getByRole("textbox", { name: "Pseudonym" }).fill("E2E-002");
  await patientCard(page, 1).getByRole("textbox", { name: "Age" }).fill("61");
  await page.locator('[data-guide="upload-add-patient"]').click();
  const added = patientCard(page, 2);
  await added.getByRole("textbox", { name: "Real patient ID" }).fill("MRN-3");
  await added.getByRole("textbox", { name: "Pseudonym" }).fill("E2E-003");
  await added.getByRole("textbox", { name: "Age" }).fill("70");
  await added.getByText("Female", { exact: true }).click();
  await expect(added).toContainText("New patient");
  await expectNoViolations(page);

  // Interruptions: the first whole-object PUT fails once (retried at once), and part 3 of the
  // large asset fails until the first run gives up on its series.
  let firstPut = true;
  let partThree: "fail" | "hold" | "pass" = "fail";
  let releaseHeld: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  let partThreeArrived: () => void = () => {};
  const partThreeHeld = new Promise<void>((resolve) => {
    partThreeArrived = resolve;
  });
  await page.route(
    (url) => url.pathname.includes("/a/"),
    async (route) => {
      const request = route.request();
      if (!isStoragePut(request)) return route.continue();
      const part = partOf(request);
      if (part === null && firstPut) {
        firstPut = false;
        return route.abort("failed");
      }
      if (part === "3" && partThree === "fail") return route.abort("failed");
      if (part === "3" && partThree === "hold") {
        partThreeArrived();
        await held;
        // The page cancelled the request meanwhile.
        return route.continue().catch(() => {});
      }
      return route.continue();
    },
  );

  // The review lists what each series loses; stub series carry no pixel risk flags.
  const status = page.locator('[data-guide="upload-status"]');
  await page.locator('[data-guide="upload-review"]').click();
  await expect(status).toHaveAttribute("data-phase", "review");
  const reviewed = page.locator('[data-guide="upload-review-series"]');
  await expect(reviewed).toHaveCount(3);
  for (const card of await reviewed.all()) await expect(card).toHaveAttribute("data-state", "done");
  await expect(reviewed.first()).toContainText("Removed (1 field): stub header");
  await expectNoViolations(page);
  await page.locator('[data-guide="upload-start"]').click();
  await expect(status).toHaveAttribute("data-phase", "running");
  await expect(status).toHaveAttribute("data-phase", "stopped", { timeout: 60_000 });
  await expect(status).toHaveText("Some items failed. Resume to retry.");
  // The progress is a summary: only the failed series are listed.
  const series = page.locator('[data-guide="upload-progress-series"]');
  await expect(series).toHaveCount(1);
  await expect(series.filter({ hasText: "Chest CT" })).toHaveAttribute("data-state", "failed");
  await expect(page.locator('[data-guide="upload-progress-counts"]')).toContainText("1 failed");
  await expectNoViolations(page);

  // Resume, then cancel while part 3 is in flight: the upload stops cleanly.
  partThree = "hold";
  await page.locator('[data-guide="upload-resume"]').click();
  await partThreeHeld;
  await page.locator('[data-guide="upload-cancel"]').click();
  await expect(status).toHaveText("Stopped. Resume to continue.");
  releaseHeld();

  // Resume again: only part 3 is sent; the rest was stored before.
  partThree = "pass";
  await page.locator('[data-guide="upload-resume"]').click();
  await expect(status).toHaveText("Upload complete.", { timeout: 60_000 });
  await expect(series).toHaveCount(0);
  await expect(page.locator('[data-guide="upload-progress-counts"]')).toHaveText(
    "No files left · 3 of 3 patients done",
  );
  const puts = sent.filter((r) => r.method === "PUT" && new URL(r.url).pathname.includes("/a/"));
  const partPuts = (n: string) =>
    puts.filter((r) => new URL(r.url).searchParams.get("partNumber") === n);
  expect(partPuts("1")).toHaveLength(1);
  expect(partPuts("2")).toHaveLength(1);
  await expectNoViolations(page);

  // The mapping file holds the imported line and this upload's patients; it is saved locally,
  // through the File System Access save dialog (stood in for here), not as a download whose
  // data: URL Chromium would keep in its history.
  await page.evaluate(() => {
    const saved = window as unknown as Record<string, unknown>;
    saved.showSaveFilePicker = async (options: { suggestedName: string }) => ({
      createWritable: async () => {
        let text = "";
        return {
          write: async (data: string) => {
            text += data;
          },
          close: async () => {
            saved.savedMapping = { name: options.suggestedName, text };
          },
        };
      },
    });
  });
  await page.locator('[data-guide="upload-download-mapping"]').click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as Record<string, unknown>).savedMapping))
    .toEqual({
      name: expect.stringMatching(/-mapping\.csv$/),
      text: "real_id,pseudonym\r\nMRN-1,E2E-001\r\nMRN-2,E2E-002\r\nMRN-3,E2E-003\r\nMRN-9,E2E-009\r\n",
    });

  // Nothing identifying or plaintext left the browser: no real ID or mapping line, no stub
  // header, no payload byte pattern, and no pseudonym or description outside ciphertext. URLs
  // and API bodies (JSON, binary fields in standard base64, which has no "-") are checked for
  // every marker. Object uploads are tens of MiB of ciphertext, where a short marker such as
  // "MRN-" turns up by chance: they are checked for the markers of 8 bytes or more,
  // which include the payload's own pattern.
  const forbidden = ["MRN-", "real_id", "YGG-STUB", MARKER, "E2E-00", "Chest CT"];
  const inCiphertext = forbidden.filter((text) => text.length >= 8);
  const bodyBytes = puts.reduce((total, r) => total + (r.body?.length ?? 0), 0);
  expect(bodyBytes).toBeGreaterThan(LARGE);
  for (const request of sent) {
    const markers = isStorageUpload(request) ? inCiphertext : forbidden;
    for (const text of forbidden) expect(request.url).not.toContain(text);
    for (const text of markers) {
      expect(request.body?.includes(Buffer.from(text)) ?? false, `${text} in ${request.url}`).toBe(
        false,
      );
    }
  }

  // On the server: three patients, three series with receipts, five complete assets and no
  // duplicates or leftovers; the large asset decrypts to its payload.
  await ready();
  if (!project.epoch) throw new Error("no epoch key");
  const secret = await epochSecret(project.id, project.epoch);
  const { api } = project.admin.session;
  const params = { params: { path: { project_id: project.id } } };
  const open = (
    kind: "patient" | "study" | "series" | "asset",
    row: Parameters<typeof openRowMeta>[3],
  ) => {
    const meta = openRowMeta(project.id, secret, kind, row);
    expect(validate("urn:ygg:schema:data:entity-meta:1", meta).ok).toBe(true);
    return meta;
  };
  const patients = (await api.GET("/v1/projects/{project_id}/patients", params)).data?.items ?? [];
  const metas = patients.map((p) => open("patient", p));
  expect(metas.map((m) => m.pseudonym).sort()).toEqual(["E2E-001", "E2E-002", "E2E-003"]);
  expect(metas.find((m) => m.pseudonym === "E2E-003")?.form).toEqual({
    age: { value: 70 },
    sex: { choice: "female" },
  });
  const studies = (await api.GET("/v1/projects/{project_id}/studies", params)).data?.items ?? [];
  expect(studies).toHaveLength(2);
  const studyMetas = studies.map((s) => open("study", s));
  // Study dates moved back by each patient's date shift.
  for (const { date } of studyMetas) expect(date < "2024-03-01").toBe(true);
  // Each patient's first study took the manifest's first timepoint.
  expect(studyMetas.map((meta) => meta.timepoint)).toEqual(["baseline", "baseline"]);
  const seriesRows = (await api.GET("/v1/projects/{project_id}/series", params)).data?.items ?? [];
  expect(seriesRows.map((s) => [s.modality, s.assetCount]).sort()).toEqual([
    ["ct", 1],
    ["ct", 3],
    ["photo", 1],
  ]);
  for (const row of seriesRows) {
    expect(validate("urn:ygg:schema:deid:receipt:1", row.deidReceipt).ok).toBe(true);
  }
  const assets = (await api.GET("/v1/projects/{project_id}/assets", params)).data?.items ?? [];
  expect(assets).toHaveLength(5);
  expect(assets.every((a) => a.state === "complete" && !a.deletedAt)).toBe(true);
  const large = assets.find((a) => a.size > LARGE);
  if (!large) throw new Error("no multipart asset");
  const urls = await api.POST("/v1/projects/{project_id}/assets/downloads", {
    ...params,
    body: { ids: [large.id] },
  });
  const url = urls.data?.downloads[0]?.url;
  if (!url) throw new Error("no download URL");
  const container = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const plaintext = await decryptAsset(deriveObjectKey(secret, large.id), large.id, container);
  expect(Buffer.from(plaintext).equals(Buffer.from(STUBS[1]?.payload ?? []))).toBe(true);

  // The workspace's index has the new patients: it opens on one of them, its tasks on screen,
  // and the worklist a press away.
  await page.locator('[data-guide="upload-workspace"]').click();
  await showWorklist(page);
  const tree = page.locator('[data-guide="worklist-tree"]');
  for (const pseudonym of ["E2E-001", "E2E-002", "E2E-003"]) {
    await expect(tree.getByText(pseudonym)).toBeVisible();
  }
});

test("a Lock during an upload ends its ingest workers; after unlocking the files are read again and it resumes", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const { project } = await FreshProject.createActive("upload-lock", MANIFEST, ["Modena"]);
  const stubs: StubSpec[] = [
    {
      name: "lock-1.stub",
      header: { ...ct("MRN-L", "S1", "CT-L"), description: "Lock CT" },
      payload: payload(LARGE, "lock-1"),
    },
    { name: "lock-2.stub", header: ct("MRN-L", "S1", "CT-L"), payload: payload(3000, "lock-2") },
  ];
  const paths = stubs.map(({ name, header, payload: bytes }) => {
    const path = testInfo.outputPath(name);
    writeFileSync(path, stubFile(header, bytes));
    return path;
  });
  const { email, device } = project.admin;
  await signInWithDevice(page, email, device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-upload"]').click();
  await choose(page, "upload-choose-files", paths);
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText(
    "2 files: 1 series of 1 patient.",
  );
  await patientCard(page, 0).getByRole("textbox", { name: "Pseudonym" }).fill("E2E-L01");

  // Part 2 of the large asset is held, so the upload is running when the keys are locked.
  let holdPart = true;
  let releaseHeld: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  let partArrived: () => void = () => {};
  const partHeld = new Promise<void>((resolve) => {
    partArrived = resolve;
  });
  await page.route(
    (url) => url.pathname.includes("/a/"),
    async (route) => {
      const request = route.request();
      if (holdPart && isStoragePut(request) && partOf(request) === "2") {
        partArrived();
        await held;
        return route.continue().catch(() => {});
      }
      return route.continue();
    },
  );
  const status = page.locator('[data-guide="upload-status"]');
  await page.locator('[data-guide="upload-review"]').click();
  await expect(page.locator('[data-guide="upload-review-series"]')).toHaveAttribute(
    "data-state",
    "done",
  );
  await page.locator('[data-guide="upload-start"]').click();
  await partHeld;
  const ingestWorkers = () => page.workers().filter((w) => w.url().includes("/upload/stub/"));
  expect(ingestWorkers().length).toBeGreaterThan(0);

  await accountMenu(page, email, "Lock");
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
  // Every ingest worker, and the de-identified data it held, is gone.
  await expect.poll(() => ingestWorkers().length).toBe(0);
  holdPart = false;
  releaseHeld();

  await unlockHere(page);
  await expect(page.locator('[data-guide="upload-notice"]')).toContainText("Stopped by Lock.");
  await expect(status).toHaveAttribute("data-phase", "stopped");
  const resume = page.locator('[data-guide="upload-resume"]');
  await expect(resume).toBeEnabled();
  expect(ingestWorkers().length).toBeGreaterThan(0);
  await resume.click();
  await expect(status).toHaveText("Upload complete.", { timeout: 60_000 });

  // One patient, one series of two complete assets: nothing pending or duplicated is left.
  const { api } = project.admin.session;
  const params = { params: { path: { project_id: project.id } } };
  const patients = (await api.GET("/v1/projects/{project_id}/patients", params)).data?.items ?? [];
  expect(patients).toHaveLength(1);
  const seriesRows = (await api.GET("/v1/projects/{project_id}/series", params)).data?.items ?? [];
  expect(seriesRows.map((s) => s.assetCount)).toEqual([2]);
  const assets = (await api.GET("/v1/projects/{project_id}/assets", params)).data?.items ?? [];
  expect(assets).toHaveLength(2);
  expect(assets.every((a) => a.state === "complete" && !a.deletedAt)).toBe(true);
});
