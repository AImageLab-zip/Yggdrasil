import { writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { decryptAsset, deriveObjectKey, epochSecret, ready } from "@yggdrasil/crypto";
import { readPart10 } from "@yggdrasil/deid";
import { validate } from "@yggdrasil/specs";
import { ctSeries, newUid, withoutPreamble } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject, openRowMeta } from "./fresh.ts";
import { checkPatientsFirst, signInWithOtp, unlockWithDeviceKey } from "./helpers.ts";
import { openSeries } from "./phantom.ts";

// Real ingest: synthetic DICOM MR studies go through the volume plugin's ingest worker,
// are grouped, assigned to sequences and timepoints, and uploaded.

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
      formats: ["dicom"],
      sequences: SEQUENCES,
      deid: { profile: "ps3.15-basic", options: ["retain-long-modified-dates"] },
      layout: "mpr",
    },
  ],
  structure: {
    timepoints: [
      { id: "baseline", name: "Baseline" },
      { id: "follow-up", name: "Follow-up" },
    ],
    requiredSeries: SEQUENCES.map(({ id }) => ({ modality: "mri", sequence: id })),
  },
  tasks: [],
});

const REAL_NAME = "Doe^Jane";

/** One patient's MR study: the given series, two slices each, the FLAIR flagged as burned in. */
function study(patientId: string, descriptions: readonly string[]): Uint8Array[] {
  const studyUid = newUid();
  return descriptions.flatMap(
    (description) =>
      ctSeries(REAL_NAME, {
        slices: 2,
        size: 16,
        modality: "MR",
        description,
        patientId,
        studyUid,
        studyDate: "20240301",
        burnedIn: description.includes("FLAIR"),
      }).files,
  );
}

const card = (page: Page, index: number) =>
  page.locator('[data-guide="upload-patient"]').nth(index);

test("ingests a multi-sequence MRI study: grouped, assigned, uploaded", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const { project } = await FreshProject.createActive("ingest", MANIFEST, ["Modena"]);
  const files = [
    ...study("MRN-71", ["AX T1", "AX T1C POST", "AX T2", "T2 FLAIR"]),
    ...study("MRN-72", ["AX T1", "AX T1C POST", "AX T2"]),
  ];
  const paths = files.map((bytes, i) => {
    const path = testInfo.outputPath(`image-${String(i).padStart(2, "0")}.dcm`);
    writeFileSync(path, bytes);
    return path;
  });
  const sent: { url: string; body: Buffer | null }[] = [];
  page.on("request", (request) =>
    sent.push({ url: request.url(), body: request.postDataBuffer() }),
  );

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-data"]').click();
  await page.locator('[data-guide="project-upload"]').click();
  await checkPatientsFirst(page);
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="upload-choose-files"]').click();
  await (await chooser).setFiles(paths);

  // Grouped by patient, study and series; sequences and the timepoint assigned.
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText(
    "14 files: 7 series of 2 patients",
  );
  const first = card(page, 0);
  await expect(first).toContainText("Real ID from files: MRN-71");
  for (const [label, sequence] of [
    ["AX T1", "T1"],
    ["AX T1C POST", "T1c"],
    ["AX T2", "T2"],
    ["T2 FLAIR", "FLAIR"],
  ]) {
    await expect(first).toContainText(`${label} · Brain MRI ${sequence} · 2 files`);
  }
  await expect(first.locator('[data-guide="upload-timepoint"]')).toContainText("Baseline");
  await expect(first.locator('[data-guide="upload-missing"]')).toHaveCount(0);
  // The second patient lacks a FLAIR: a warning, and no completion flag later.
  await expect(card(page, 1).locator('[data-guide="upload-missing"]')).toHaveText(
    "Missing required series: Brain MRI FLAIR.",
  );
  await first.getByRole("textbox", { name: "Pseudonym" }).fill("ING-001");
  await card(page, 1).getByRole("textbox", { name: "Pseudonym" }).fill("ING-002");
  await expectNoViolations(page);

  // Review: what each file loses; the flagged FLAIR series shows its flag, nothing to confirm.
  const status = page.locator('[data-guide="upload-status"]');
  await expectNoViolations(page);
  await page.locator('[data-guide="upload-start"]').click();
  await expect(status).toHaveText("Upload complete", { timeout: 60_000 });

  // Nothing identifying left the browser. (Whole words: three bytes such as "Doe" turn up in a
  // few megabytes of ciphertext by chance.)
  for (const request of sent) {
    for (const text of ["MRN-7", REAL_NAME, "ING-00", "FLAIR"]) {
      expect(request.url).not.toContain(text);
      expect(request.body?.includes(Buffer.from(text)) ?? false, `${text} in ${request.url}`).toBe(
        false,
      );
    }
  }

  // On the server: the rows decrypt to valid entity-meta-v1 with the assignments.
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
  const byPseudonym = new Map(patients.map((row) => [open("patient", row).pseudonym, row]));
  expect(byPseudonym.get("ING-001")?.completion).toEqual({ "required-series": true });
  expect(byPseudonym.get("ING-002")?.completion).toEqual({});

  const studies = (await api.GET("/v1/projects/{project_id}/studies", params)).data?.items ?? [];
  const studyMetas = studies.map((row) => open("study", row));
  expect(studyMetas.map((meta) => meta.timepoint)).toEqual(["baseline", "baseline"]);
  for (const { date } of studyMetas) expect(date < "2024-03-01").toBe(true);

  const seriesRows = (await api.GET("/v1/projects/{project_id}/series", params)).data?.items ?? [];
  const seriesMetas = seriesRows.map((row) => ({ row, meta: open("series", row) }));
  expect(seriesMetas.map(({ meta }) => meta.sequence).sort()).toEqual([
    "flair",
    "t1",
    "t1",
    "t1c",
    "t1c",
    "t2",
    "t2",
  ]);
  for (const { row, meta } of seriesMetas) {
    expect(row.modality).toBe("mri");
    expect(row.plugin).toBe("ygg.volume@1");
    expect(row.assetCount).toBe(2);
    expect(validate("urn:ygg:schema:deid:receipt:1", row.deidReceipt).ok).toBe(true);
    expect(row.deidReceipt?.riskFlags).toEqual(
      meta.sequence === "flair" ? ["burned-in-annotation"] : [],
    );
    expect(meta.header.Modality).toBe("MR");
  }

  const assets = (await api.GET("/v1/projects/{project_id}/assets", params)).data?.items ?? [];
  expect(assets).toHaveLength(14);
  const metas = assets.map((asset) => open("asset", asset));
  for (const meta of metas) {
    expect(meta).toMatchObject({ format: "dicom", mediaType: "application/dicom" });
    expect(meta.dicom.sopInstanceUid).toMatch(/^2\.25\./);
  }
  // An instance decrypts to de-identified DICOM carrying the pseudonym.
  const asset = assets[0];
  if (!asset) throw new Error("no asset");
  const urls = await api.POST("/v1/projects/{project_id}/assets/downloads", {
    ...params,
    body: { ids: [asset.id] },
  });
  const url = urls.data?.downloads[0]?.url;
  if (!url) throw new Error("no download URL");
  const container = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const plaintext = await decryptAsset(deriveObjectKey(secret, asset.id), asset.id, container);
  const dict = readPart10(plaintext).dict;
  expect(["ING-001", "ING-002"]).toContain(dict["00100020"]?.Value?.[0]);
  expect(new TextDecoder("latin1").decode(plaintext)).not.toContain("MRN-7");
});

/** Writes the files into the test's output folder and picks them on the upload page. */
async function pick(
  page: Page,
  testInfo: { outputPath: (name: string) => string },
  files: [string, Uint8Array][],
) {
  const paths = files.map(([name, bytes]) => {
    const path = testInfo.outputPath(name);
    writeFileSync(path, bytes);
    return path;
  });
  await checkPatientsFirst(page);
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="upload-choose-files"]').click();
  await (await chooser).setFiles(paths);
}

const mrSeries = (description: string, studyUid: string, options: { echoes?: number } = {}) =>
  ctSeries(REAL_NAME, {
    slices: 2,
    size: 16,
    modality: "MR",
    description,
    patientId: "MRN-81",
    studyUid,
    studyDate: "20240301",
    ...options,
  }).files;

test("rejects with reasons, refuses DICOM-invalid pseudonyms, merges and splits, continues timepoints", async ({
  page,
}, testInfo) => {
  test.setTimeout(150_000);
  const { project } = await FreshProject.createActive("regroup", MANIFEST, ["Modena"]);
  const studyUid = newUid();
  const echoes = mrSeries("AX T2 ME", studyUid, { echoes: 2 });
  const t1 = mrSeries("AX T1", studyUid);
  const t1b = mrSeries("AX T1 PART2", studyUid);
  const xray = ctSeries(REAL_NAME, { slices: 1, size: 8, modality: "DX" }).files[0];
  if (!xray || !t1[0]) throw new Error("no files");
  const named = (prefix: string, list: Uint8Array[]) =>
    list.map((bytes, i): [string, Uint8Array] => [`${prefix}-${i}.dcm`, bytes]);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-data"]').click();
  await page.locator('[data-guide="project-upload"]').click();
  await pick(page, testInfo, [
    ...named("echo", echoes),
    ...named("t1", t1),
    ...named("t1b", t1b),
    ["xray.dcm", xray],
    ["junk.dcm", new TextEncoder().encode("not a DICOM file")],
    ["copy.dcm", t1[0]],
    ["notes.txt", new TextEncoder().encode("notes")],
  ]);

  // Rejected files, grouped by reason.
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText("8 files");
  const reason = (name: string) =>
    page.locator(`[data-guide="upload-rejected-reason"][data-reason="${name}"]`);
  await expect(reason("format")).toContainText("not a format this project accepts: notes.txt");
  await expect(reason("not-part10")).toContainText("not valid DICOM");
  await expect(reason("not-part10")).toContainText("junk.dcm");
  await expect(reason("modality")).toContainText("an unaccepted Modality: xray.dcm");
  // Files are read in the order of their paths: the copy comes first, so the other repeats it.
  await expect(reason("duplicate")).toContainText("t1-0.dcm");
  await expect(page.locator('[data-guide="upload-rejected-reason"]')).toHaveCount(4);

  // A pseudonym DICOM cannot hold is refused, and the upload does not start.
  const patient = card(page, 0);
  const pseudonym = patient.getByRole("textbox", { name: "Pseudonym" });
  await pseudonym.fill("Doe^Jane");
  const status = page.locator('[data-guide="upload-status"]');
  await page.locator('[data-guide="upload-start"]').click();
  await expect(patient).toContainText("Max 64 characters");
  await expect(status).toHaveAttribute("data-phase", "ask");
  await pseudonym.fill("REG-001");
  await expect(patient).not.toContainText("Max 64 characters");

  // Split the two-echo series by echo, and merge the two T1 halves.
  const row = (label: string) =>
    patient.locator('[data-guide="upload-patient-series"]').filter({ hasText: label });
  await expect(row("AX T2 ME")).toContainText("AX T2 ME · Brain MRI T2 · 4 files");
  await row("AX T2 ME").locator('[data-guide="upload-series-split"]').click();
  await page.getByRole("menuitem", { name: "By EchoNumbers" }).click();
  await expect(row("AX T2 ME · EchoNumbers 1")).toContainText("Brain MRI T2 · 2 files");
  await expect(row("AX T2 ME · EchoNumbers 2")).toContainText("Brain MRI T2 · 2 files");
  await row("AX T1 PART2").locator('[data-guide="upload-series-merge"]').click();
  await page.getByRole("menuitem", { name: /^AX T1 · Brain MRI T1 · 2 files/ }).click();
  await expect(patient.locator('[data-guide="upload-patient-series"]')).toHaveCount(3);
  await expect(row("AX T1 PART2")).toContainText("AX T1 PART2 · Brain MRI T1 · 4 files");
  await expectNoViolations(page);

  await page.locator('[data-guide="upload-start"]').click();
  await expect(status).toHaveText("Upload complete", { timeout: 60_000 });

  const { api } = project.admin.session;
  const params = { params: { path: { project_id: project.id } } };
  const seriesRows = (await api.GET("/v1/projects/{project_id}/series", params)).data?.items ?? [];
  expect(seriesRows.map(({ assetCount }) => assetCount).sort()).toEqual([2, 2, 4]);

  // A new study of the same patient: its timepoint continues after Baseline.
  await page.locator('[data-guide="upload-more"]').click();
  await pick(page, testInfo, named("later", mrSeries("AX T1", newUid())));
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText("2 files: 1 series");
  const timepoint = card(page, 0).locator('[data-guide="upload-timepoint"]');
  // The files' Patient ID is that of the upload before: the same patient, without a mapping file.
  await expect(card(page, 0).getByRole("textbox", { name: "Pseudonym" })).toHaveValue("REG-001");
  await expect(card(page, 0).locator('[data-guide="upload-patient-match"]')).toHaveText(
    "Existing patient",
  );
  await expect(timepoint).toContainText("Follow-up");
});

test("a DICOM series without the Part 10 preamble uploads and opens", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const { project } = await FreshProject.createActive("preamble", MANIFEST, ["Modena"]);
  const slices = ctSeries(REAL_NAME, {
    slices: 6,
    size: 16,
    modality: "MR",
    description: "AX T1",
    patientId: "MRN-91",
    studyDate: "20240301",
  }).files;
  // Two slices start with their file meta, two with the data set alone, two are Part 10.
  const files = slices.map((bytes, i): [string, Uint8Array] => [
    `slice-${i}`,
    i < 2 ? withoutPreamble(bytes, "meta") : i < 4 ? withoutPreamble(bytes, "bare") : bytes,
  ]);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-data"]').click();
  await page.locator('[data-guide="project-upload"]').click();
  await pick(page, testInfo, files);
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText(
    "6 files: 1 series of 1 patient",
  );
  await expect(page.locator('[data-guide="upload-rejected"]')).toHaveCount(0);
  await card(page, 0).getByRole("textbox", { name: "Pseudonym" }).fill("PRE-001");
  const status = page.locator('[data-guide="upload-status"]');
  await page.locator('[data-guide="upload-start"]').click();
  await expect(status).toHaveText("Upload complete", { timeout: 60_000 });

  // Every instance is stored as Part 10, and the series opens as one volume.
  const { api } = project.admin.session;
  const params = { params: { path: { project_id: project.id } } };
  const assets = (await api.GET("/v1/projects/{project_id}/assets", params)).data?.items ?? [];
  expect(assets).toHaveLength(6);
  for (const asset of assets) {
    const plaintext = await project.readAsset(asset.id);
    expect(new TextDecoder().decode(plaintext.subarray(128, 132))).toBe("DICM");
    expect(readPart10(plaintext).dict["00100020"]?.Value).toEqual(["PRE-001"]);
  }
  await page.goto("/");
  await unlockWithDeviceKey(page, project.admin.device);
  await openSeries(page, project);
});
