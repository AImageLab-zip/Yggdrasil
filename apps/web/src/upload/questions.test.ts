import type { ScannedSeries } from "@yggdrasil/plugin-api";
import type { ManifestModality } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import { looseKey, type PlanPatient, planFromScan, planSeries, withTimepoints } from "./plan.ts";
import {
  keepTogether,
  oneEach,
  outerIsPatient,
  questionsOf,
  setModality,
  timepointsByFolder,
} from "./questions.ts";

const PNG = ["pano", "photo"];
const entries = new Map(
  (
    [
      { id: "pano", plugin: "ygg.image2d@1", name: "Panoramic" },
      { id: "photo", plugin: "ygg.image2d@1", name: "Clinical photo" },
      {
        id: "mri",
        plugin: "ygg.volume@1",
        name: "MRI",
        sequences: [
          { id: "t1", name: "T1" },
          { id: "t2", name: "T2" },
        ],
      },
    ] as ManifestModality[]
  ).map((entry) => [entry.id, entry]),
);

/** A file at `path`, as the ingest scans it: its folder is its patient and study. */
function file(path: string, over: Partial<ScannedSeries> = {}) {
  const cut = path.lastIndexOf("/");
  const folder = path.slice(0, Math.max(0, cut));
  return planSeries("p@1", {
    key: `file ${path}`,
    patient: folder ? folder.slice(folder.lastIndexOf("/") + 1) : null,
    study: folder,
    modality: "photo",
    entries: ["photo"],
    matched: true,
    format: "png",
    assets: [[0]],
    bytes: 1,
    label: path.slice(cut + 1),
    riskFlags: [],
    ...over,
  });
}
const dicom = (patient: string | null, study: string, key: string) =>
  file(key, { patient, study, format: "dicom", label: key });

const plan = (items: ReturnType<typeof file>[], before: readonly PlanPatient[] = []) =>
  planFromScan(items, before, [], () => looseKey({ batch: 1 }));
const kinds = (patients: readonly PlanPatient[], visits: { id: string; name: string }[] = []) =>
  questionsOf(patients, entries, visits).map(({ kind }) => kind);
const files = (patients: readonly PlanPatient[]) =>
  patients.map((patient) => [
    patient.sourceId,
    patient.studies.flatMap(({ series }) => series.map(({ scanned }) => scanned.label)),
  ]);

describe("what an upload asks", () => {
  it("nothing about one file, DICOM patients or a folder per patient", () => {
    expect(kinds(plan([file("scan.png")]))).toEqual([]);
    const cohort = Array.from({ length: 60 }, (_, i) => dicom(`MRN-${i}`, `S${i}`, `d${i}`));
    expect(kinds(plan(cohort))).toEqual([]);
    expect(
      kinds(
        plan([
          file("set/P001/P001_front.png"),
          file("set/P001/P001_left.png"),
          file("set/P002/P002_front.png"),
        ]),
      ),
    ).toEqual([]);
    // Names that say only which sequence each file is.
    const mri = { modality: "mri", entries: ["mri"], format: "nifti" };
    expect(
      kinds(
        plan([
          file("Rossi/t1.nii.gz", { ...mri, sequence: "t1" }),
          file("Rossi/t2.nii.gz", { ...mri, sequence: "t2" }),
        ]),
      ),
    ).toEqual([]);
  });

  it("whether loose files are one patient's, and splits them with their names as IDs", () => {
    const patients = plan([file("a.png"), file("b.png")]);
    const [question] = questionsOf(patients, entries);
    expect(question).toMatchObject({ kind: "loose", count: 2, exams: false });
    const key = patients[0]?.key ?? "";
    expect(kinds(keepTogether(patients, [key]))).toEqual([]);
    const split = oneEach(patients, [key]);
    expect(kinds(split)).toEqual([]);
    expect(files(split)).toEqual([
      ["a", ["a.png"]],
      ["b", ["b.png"]],
    ]);
  });

  it("counts a DICOM exam as one patient's, however many series it has", () => {
    expect(kinds(plan([dicom(null, "S1", "a"), dicom(null, "S1", "b")]))).toEqual([]);
    const two = plan([dicom(null, "S1", "a"), dicom(null, "S1", "b"), dicom(null, "S2", "c")]);
    expect(questionsOf(two, entries)).toMatchObject([{ kind: "loose", count: 2, exams: true }]);
    expect(files(oneEach(two, [two[0]?.key ?? ""])).map(([, own]) => own)).toEqual([
      ["a", "b"],
      ["c"],
    ]);
  });

  it("does not take an anonymous Patient ID for one patient", () => {
    for (const id of ["ANONYMOUS", "Anonymized", "0000", "unknown"]) {
      expect(kinds(plan([dicom(id, "S1", "a"), dicom(id, "S2", "b")]))).toEqual(["loose"]);
    }
    expect(kinds(plan([dicom("ANON-17", "S1", "a"), dicom("ANON-17", "S2", "b")]))).toEqual([]);
  });

  it("whether a folder of many files is one patient, once for all folders", () => {
    const scans = [file("set/train/0001.png"), file("set/train/0002.png"), file("set/test/9.png")];
    const patients = plan(scans);
    const [question] = questionsOf(patients, entries);
    expect(question).toMatchObject({ kind: "folders", folders: ["train"], files: 2 });
    // The same kind of picture, numbered: photos of one patient, or of many.
    expect(kinds(plan([file("photos/photo1.png"), file("photos/photo2.png")]))).toEqual([
      "folders",
    ]);
    const split = oneEach(patients, ["file:train"]);
    expect(files(split)).toEqual([
      ["0001", ["0001.png"]],
      ["0002", ["0002.png"]],
      ["test", ["9.png"]],
    ]);
    // A rescan (after a reload, or more files) keeps the answer.
    expect(files(plan(scans, split))).toEqual(files(split));
    expect(kinds(plan(scans, split))).toEqual([]);
  });

  it("tells apart real IDs that are the same file name in two folders", () => {
    const patients = plan([
      file("a/x/1.png"),
      file("a/x/2.png"),
      file("a/y/1.png"),
      file("a/y/2.png"),
    ]);
    expect(oneEach(patients, ["file:x", "file:y"]).map(({ sourceId }) => sourceId)).toEqual([
      "a/x/1",
      "a/x/2",
      "a/y/1",
      "a/y/2",
    ]);
  });

  it("never files two patients' folders of one name together unasked", () => {
    const scans = [
      file("set/P001/baseline/a.png"),
      file("set/P002/baseline/b.png"),
      file("set/P001/later/c.png"),
    ];
    const patients = plan(scans);
    // The folder rule alone puts P001 and P002 under one patient, "baseline".
    expect(files(patients)).toEqual([
      ["baseline", ["a.png", "b.png"]],
      ["later", ["c.png"]],
    ]);
    const [question] = questionsOf(patients, entries, [{ id: "later", name: "Later" }]);
    expect(question).toMatchObject({
      kind: "level",
      inner: ["baseline", "later"],
      outer: ["P001", "P002"],
    });
    if (question?.kind !== "level") throw new Error("not asked");
    const fixed = outerIsPatient(patients, question.patients);
    expect(files(fixed)).toEqual([
      ["P001", ["a.png", "c.png"]],
      ["P002", ["b.png"]],
    ]);
    expect(fixed[0]?.studies).toHaveLength(2);
    expect(kinds(fixed)).toEqual([]);
    expect(files(plan(scans, fixed))).toEqual(files(fixed));
  });

  it("knows the documented layout of visits by the timepoints' names", () => {
    const visits = [
      { id: "baseline", name: "Baseline" },
      { id: "follow-up", name: "Follow-up" },
    ];
    // The follow-up is read first: its folder, not the order, gives its timepoint.
    const patients = plan([file("set/follow-up/P001/b.png"), file("set/baseline/P001/a.png")]);
    expect(kinds(patients, visits)).toEqual([]);
    const placed = withTimepoints(
      timepointsByFolder(patients, visits),
      { patients: new Map() } as never,
      visits.map(({ id }) => id),
    );
    expect(placed[0]?.studies.map(({ timepoint }) => timepoint)).toEqual(["follow-up", "baseline"]);
    // Without such names the page asks.
    expect(kinds(plan([file("x/one/P001/a.png"), file("x/two/P001/b.png")]))).toEqual(["level"]);
  });

  it("which modality only when nothing tells, and takes the answer with its sequence", () => {
    const unsure = { modality: "pano", entries: PNG, matched: false };
    const patients = plan([file("P001/x.png", unsure)]);
    expect(questionsOf(patients, entries)).toMatchObject([
      { kind: "modality", entries: PNG, names: ["x.png"] },
    ]);
    // Plugins that do not say are asked about; a matched series is not.
    expect(kinds(plan([file("P001/x.png", { ...unsure, matched: undefined })]))).toEqual([
      "modality",
    ]);
    expect(kinds(plan([file("P001/x.png", { ...unsure, matched: true })]))).toEqual([]);
    const photo = entries.get("photo") as ManifestModality;
    const keys = patients.flatMap(({ studies }) =>
      studies.flatMap(({ series }) => series.map(({ key }) => key)),
    );
    const answered = setModality(patients, keys, photo);
    expect(answered[0]?.studies[0]?.series[0]?.modality).toBe("photo");
    expect(kinds(answered)).toEqual([]);
    const mri = setModality(plan([file("P001/x_t2.nii", unsure)]), ["p@1 file P001/x_t2.nii"], {
      ...(entries.get("mri") as ManifestModality),
    });
    expect(mri[0]?.studies[0]?.series[0]?.sequence).toBe("t2");
  });
});
