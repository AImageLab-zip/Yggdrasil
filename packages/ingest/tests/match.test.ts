import type { ManifestModality } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import {
  assignEntry,
  candidateEntries,
  entryFromPath,
  folderEntry,
  matchEntry,
  matchSequence,
  sourceFolder,
} from "../src/match.ts";

const sequences = [
  { id: "t1", name: "T1" },
  { id: "t1c", name: "T1c" },
  { id: "t2", name: "T2" },
  { id: "flair", name: "FLAIR" },
];

describe("matchSequence", () => {
  it.each([
    ["AX T1", "t1"],
    ["AX T1C POST", "t1c"],
    ["BraTS_001_t1ce.nii.gz", "t1c"],
    ["sag t2w", "t2"],
    ["T2 FLAIR", "flair"],
    ["DWI b1000", undefined],
  ])("%s → %s", (label, expected) => {
    expect(matchSequence(label, sequences)).toBe(expected);
  });

  it("matches names and skips encrypted ones", () => {
    const named = [
      { id: "a", name: "Pre-contrast" },
      { id: "b", name: { enc: "x", epoch: 1 } as never },
    ];
    expect(matchSequence("precontrast axial", named)).toBe("a");
    expect(matchSequence("b", named)).toBe("b");
    expect(matchSequence("anything", undefined)).toBeUndefined();
  });
});

describe("entries", () => {
  const entries: ManifestModality[] = [
    { id: "ct", plugin: "ygg.volume@1", name: "CT", formats: ["dicom"] },
    { id: "brain", plugin: "ygg.volume@1", name: "Brain MRI", formats: ["dicom", "nifti"] },
    { id: "photo", plugin: "ygg.image2d@1", deid: { profile: "strip-metadata" } },
  ];

  it("lists the entries whose formats and profile fit", () => {
    expect(candidateEntries(entries, "dicom").map(({ id }) => id)).toEqual(["ct", "brain"]);
    expect(candidateEntries(entries, "nifti").map(({ id }) => id)).toEqual(["brain", "photo"]);
    expect(candidateEntries(entries, "png").map(({ id }) => id)).toEqual(["photo"]);
  });

  it("guesses the entry from the DICOM Modality, else takes the first", () => {
    const dicom = candidateEntries(entries, "dicom");
    expect(matchEntry(dicom, "MR")?.id).toBe("brain");
    expect(matchEntry(dicom, "CT")?.id).toBe("ct");
    expect(matchEntry(dicom, "PT")?.id).toBe("ct");
    expect(matchEntry([], "CT")).toBeUndefined();
  });
});

describe("entries of one plugin, chosen by path", () => {
  // A dental project: three entries take PNG and JPEG alike.
  const dental: ManifestModality[] = [
    { id: "cbct", plugin: "ygg.volume@1", name: "CBCT" },
    { id: "ios", plugin: "ygg.mesh@1", name: "Intraoral scan (IOS)" },
    { id: "panoramic", plugin: "ygg.image2d@1", name: "Panoramic" },
    { id: "teleradiography", plugin: "ygg.image2d@1", name: "Teleradiography (cephalogram)" },
    { id: "intraoral-photo", plugin: "ygg.image2d@1", name: "Intraoral photographs" },
  ];
  const images = dental.slice(2);

  it.each([
    // A folder named after an entry, by ID or by name.
    ["P001/panoramic/scan.png", "panoramic"],
    ["P001/teleradiography/scan.png", "teleradiography"],
    ["P001/intraoral-photo/IMG_0042.jpg", "intraoral-photo"],
    ["P001/Intraoral photographs/IMG_0042.jpg", "intraoral-photo"],
    ["P001/INTRAORAL_PHOTO/IMG_0042.jpg", "intraoral-photo"],
    // The file name's words.
    ["P001/teleradiography_P001.jpg", "teleradiography"],
    ["P001/intraoral_3_P001.jpg", "intraoral-photo"],
    ["P001/P001 cephalogram.png", "teleradiography"],
    ["P001/panoramica.jpeg", "panoramic"],
    ["P001/P001_pano.jpg", "panoramic"],
    ["P001/photo_frontal.jpg", "intraoral-photo"],
    // A folder's words, when the file name says nothing.
    ["P001/ceph images/0001.png", "teleradiography"],
    // Nothing named: the first, as before.
    ["P001/0001.png", "panoramic"],
    ["0001.png", "panoramic"],
  ])("%s → %s", (path, expected) => {
    expect(matchEntry(images, undefined, path)?.id).toBe(expected);
  });

  it("puts an entry folder before the file name, and the nearest folder first", () => {
    expect(entryFromPath(images, "P001/panoramic/teleradiography_P001.png")?.id).toBe("panoramic");
    expect(entryFromPath(images, "panoramic/P001/teleradiography/x.png")?.id).toBe(
      "teleradiography",
    );
    expect(entryFromPath(images, "P001/x.png")).toBeUndefined();
  });

  it("keeps the DICOM Modality first, the path choosing among the entries it names", () => {
    const xrays: ManifestModality[] = [
      { id: "opg", plugin: "ygg.image2d@1", name: "OPG archive" },
      { id: "pano-2", plugin: "ygg.image2d@1", name: "Panoramic follow-up" },
      { id: "photos", plugin: "ygg.image2d@1", name: "Photos" },
    ];
    expect(matchEntry(xrays, "PX", "P1/photos/x.dcm")?.id).toBe("opg");
    expect(matchEntry(xrays, "PX", "P1/followup/x.dcm")?.id).toBe("pano-2");
    expect(matchEntry(xrays, "XC", "P1/photos/x.dcm")?.id).toBe("photos");
  });

  it("says when the entry is only a guess", () => {
    const matched = (path: string, of = images, modality?: string) =>
      assignEntry(of, modality, path)?.matched;
    expect(matched("P001/panoramic/scan.png")).toBe(true);
    expect(matched("P001/P001_pano.jpg")).toBe(true);
    expect(matched("P001/0001.png")).toBe(false);
    expect(matched("x.png", images.slice(0, 1))).toBe(true);
    // Two entries the name fits alike.
    const photos: ManifestModality[] = [
      { id: "a", plugin: "ygg.image2d@1", name: "Clinical photo" },
      { id: "b", plugin: "ygg.image2d@1", name: "Intraoral photo" },
    ];
    expect(matched("P001/photo.png", photos)).toBe(false);
    expect(matched("P001/clinical.png", photos)).toBe(true);
    // The DICOM Modality names one entry.
    expect(matched("P1/x.dcm", dental, "PX")).toBe(true);
  });

  it("finds the patient above folders named after entries", () => {
    expect(sourceFolder(dental, "DF0001/panoramic/panoramic_DF0001.png")).toBe("DF0001");
    expect(sourceFolder(dental, "set/DF0001/ios/ios_upper_DF0001.stl")).toBe("set/DF0001");
    expect(sourceFolder(dental, "DF0001/cbct/Intraoral photographs/x.png")).toBe("DF0001");
    // Other folders, and an entry folder with nothing above it, stay the patient.
    expect(sourceFolder(dental, "DF0001/baseline/x.png")).toBe("DF0001/baseline");
    expect(sourceFolder(dental, "DF0001/x.png")).toBe("DF0001");
    expect(sourceFolder(dental, "panoramic/x.png")).toBe("panoramic");
    expect(sourceFolder(dental, "x.png")).toBe("");
    expect(folderEntry(dental, "Teleradiography (cephalogram)")?.id).toBe("teleradiography");
    expect(folderEntry(dental, "ceph")).toBeUndefined();
  });
});
