// De-identification options: a modality entry with Retain Safe Private, Clean Structured
// Content and Clean Graphics uploads a radiograph carrying a safe and an unsafe private block, a
// structured text item and a graphic annotation. The review screen lists the cleaned text, and the
// stored instance, decrypted, keeps the safe private value, the cleaned SR text and the cleaned
// graphic text with its geometry, while the patient's name and the unsafe private values are gone.
import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { decryptAsset, deriveObjectKey, epochSecret, ready } from "@yggdrasil/crypto";
import { readPart10 } from "@yggdrasil/deid";
import { ctSeries } from "../../../scripts/seed/synthetic.ts";
import { FreshProject } from "./fresh.ts";
import { checkPatientsFirst, signInWithOtp, unlockWithDeviceKey } from "./helpers.ts";

const OPTIONS = ["retain-safe-private", "clean-structured-content", "clean-graphics"];

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "xray",
      plugin: "ygg.image2d@1",
      name: "Radiographs",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic", options: OPTIONS },
    },
  ],
  tasks: [],
});

type DicomDataset = ReturnType<typeof readPart10>["dict"];

const code = (value: string, scheme: string, meaning: string): DicomDataset => ({
  "00080100": { vr: "SH", Value: [value] },
  "00080102": { vr: "SH", Value: [scheme] },
  "00080104": { vr: "LO", Value: [meaning] },
});

const items = (dict: DicomDataset, tag: string) => (dict[tag]?.Value ?? []) as DicomDataset[];

/** A one-frame DX radiograph of "Doe^Jane" (MRN-72) with private, SR and graphic content. */
function radiograph(): Uint8Array {
  const [file] = ctSeries("Doe^Jane", {
    slices: 1,
    size: 8,
    modality: "DX",
    patientId: "MRN-72",
  }).files;
  if (!file) throw new Error("no file");
  const dicom = readPart10(file);
  Object.assign(dicom.dict, {
    // Philips PET SUV factor: in Table E.3.10-1.
    "70530010": { vr: "LO", Value: ["Philips PET Private Group"] },
    "70531000": { vr: "DS", Value: [0.00123] },
    "70531001": { vr: "LO", Value: ["MRN-72 private"] },
    // A block no table lists.
    "00110010": { vr: "LO", Value: ["ACME 1.0"] },
    "00111001": { vr: "LO", Value: ["Doe Jane private"] },
    "0040A730": {
      vr: "SQ",
      Value: [
        {
          "0040A010": { vr: "CS", Value: ["CONTAINS"] },
          "0040A040": { vr: "CS", Value: ["TEXT"] },
          "0040A043": { vr: "SQ", Value: [code("121071", "DCM", "Finding")] },
          "0040A160": { vr: "UT", Value: ["Nodule reported to Jane Doe"] },
        },
      ],
    },
    "00700001": {
      vr: "SQ",
      Value: [
        {
          "00700002": { vr: "CS", Value: ["LAYER1"] },
          "00700008": {
            vr: "SQ",
            Value: [
              {
                "00700003": { vr: "CS", Value: ["PIXEL"] },
                "00700006": { vr: "ST", Value: ["Nodule of Doe"] },
                "00700014": { vr: "FL", Value: [2, 3] },
                "00700015": { vr: "CS", Value: ["N"] },
              },
            ],
          },
          "00700009": {
            vr: "SQ",
            Value: [
              {
                "00700005": { vr: "CS", Value: ["PIXEL"] },
                "00700020": { vr: "US", Value: [2] },
                "00700021": { vr: "US", Value: [2] },
                "00700022": { vr: "FL", Value: [1, 1, 6, 6] },
                "00700023": { vr: "CS", Value: ["POLYLINE"] },
                "00700024": { vr: "CS", Value: ["N"] },
              },
            ],
          },
        },
      ],
    },
  });
  return new Uint8Array(dicom.write());
}

test("keeps safe private values, cleaned structured content and cleaned graphics", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const { project } = await FreshProject.createActive("deid-options", MANIFEST, ["Modena"]);
  const path = testInfo.outputPath("radiograph.dcm");
  writeFileSync(path, radiograph());

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-data"]').click();
  await page.locator('[data-guide="project-upload"]').click();
  await checkPatientsFirst(page);
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="upload-choose-files"]').click();
  await (await chooser).setFiles([path]);
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText("1 file");
  await page.getByRole("textbox", { name: "Pseudonym" }).fill("OPT-001");

  const status = page.locator('[data-guide="upload-status"]');
  await page.locator('[data-guide="upload-start"]').click();
  await expect(status).toHaveText("Upload complete", { timeout: 60_000 });

  // On the server: the receipt names the options; the instance decrypts to what they keep.
  await ready();
  if (!project.epoch) throw new Error("no epoch key");
  const secret = await epochSecret(project.id, project.epoch);
  const { api } = project.admin.session;
  const params = { params: { path: { project_id: project.id } } };
  const [series] = (await api.GET("/v1/projects/{project_id}/series", params)).data?.items ?? [];
  expect(series?.deidReceipt?.options).toEqual(OPTIONS);
  const [asset] = (await api.GET("/v1/projects/{project_id}/assets", params)).data?.items ?? [];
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

  expect(dict["70530010"]?.Value).toEqual(["Philips PET Private Group"]);
  expect(dict["70531000"]?.Value).toEqual([0.00123]);
  for (const tag of ["70531001", "00110010", "00111001"]) expect(dict[tag], tag).toBeUndefined();

  const [text] = items(dict, "0040A730");
  expect(text?.["0040A160"]?.Value).toEqual(["Nodule reported to X X"]);
  expect(items(text ?? {}, "0040A043")[0]?.["00080104"]?.Value).toEqual(["Finding"]);

  const [annotation] = items(dict, "00700001");
  const [textObject] = items(annotation ?? {}, "00700008");
  expect(textObject?.["00700006"]?.Value).toEqual(["Nodule of X"]);
  expect(textObject?.["00700014"]?.Value).toEqual([2, 3]);
  const [graphic] = items(annotation ?? {}, "00700009");
  expect(graphic?.["00700022"]?.Value).toEqual([1, 1, 6, 6]);

  const latin1 = new TextDecoder("latin1").decode(plaintext);
  for (const token of ["Doe", "Jane", "MRN-72"]) expect(latin1).not.toContain(token);
});
