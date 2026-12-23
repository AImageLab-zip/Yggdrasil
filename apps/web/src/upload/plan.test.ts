import type { ScannedSeries } from "@yggdrasil/plugin-api";
import type { FormField } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import { type ListedRow, ProjectIndex } from "../data/projectIndex.ts";
import { registry } from "../plugins.ts";
import {
  addedPatient,
  applyMapping,
  effectiveForm,
  fixPseudonyms,
  looseKey,
  matchResume,
  mergeMapping,
  type PlanSeries,
  planFromScan,
  planProblems,
  planSeries,
  splitPatient,
  takesDicom,
  withGeneratedPseudonyms,
  withTimepoints,
} from "./plan.ts";

function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) throw new Error(`no item ${index}`);
  return item;
}

const MODENA = "01928c4e-0000-7000-8000-000000000001";
const BOLOGNA = "01928c4e-0000-7000-8000-000000000002";

function series(
  key: string,
  patient: string | null,
  study: string,
  riskFlags: string[] = [],
): PlanSeries {
  const scanned: ScannedSeries = {
    key,
    patient,
    study,
    modality: "ct",
    entries: ["ct", "mri"],
    sequence: "t1",
    format: "dicom",
    assets: [[0]],
    bytes: 1,
    label: key,
    riskFlags,
  };
  return planSeries("ygg.volume@1", scanned);
}

function indexWith(pseudonym: string, siteId: string, form = {}): ProjectIndex {
  const index = new ProjectIndex();
  const at = "2026-10-04T10:00:00Z";
  const row: ListedRow = {
    id: "p1",
    siteId,
    encMeta: { enc: "", epoch: 1, keyMode: "derived", revision: 0 },
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    completion: {},
  };
  index.apply(
    "patient",
    [row],
    [{ id: "p1", meta: { kind: "patient", pseudonym, form }, revision: 0 }],
  );
  return index;
}

const age: FormField = {
  id: "age",
  name: "Age",
  type: "ygg.value.number@1",
  required: true,
  config: { minimum: 0, maximum: 120, integer: true },
};

describe("upload plan", () => {
  it("groups series by source patient and study, keeping edits and added patients", () => {
    const scanned = [
      series("a", "MRN-1", "S1"),
      series("b", "MRN-1", "S2"),
      series("c", null, "X"),
    ];
    const first = planFromScan(scanned);
    expect(first.map((p) => [p.key, p.sourceId, p.studies.map((s) => s.key)])).toEqual([
      ["file:MRN-1", "MRN-1", ["S1", "S2"]],
      ["file:", "", ["X"]],
    ]);
    const added = addedPatient(first);
    expect(added.key).toBe("added:1");
    const edited = [
      { ...at(first, 0), pseudonym: "P-1" },
      at(first, 1),
      { ...added, pseudonym: "F-1" },
    ];
    const rescanned = planFromScan([series("a", "MRN-1", "S1")], edited);
    expect(rescanned.map((p) => [p.key, p.pseudonym])).toEqual([
      ["file:MRN-1", "P-1"],
      ["added:1", "F-1"],
    ]);
    expect(addedPatient(rescanned).key).toBe("added:2");
  });

  it("fills pseudonyms from the mapping file and merges it back", () => {
    const plan = planFromScan([series("a", "MRN-1", "S1"), series("b", "MRN-2", "S1")]);
    const mapped = applyMapping(
      [at(plan, 0), { ...at(plan, 1), pseudonym: "typed" }],
      new Map([
        ["MRN-1", "P-1"],
        ["MRN-2", "P-2"],
      ]),
    );
    expect(mapped.map((p) => p.pseudonym)).toEqual(["P-1", "typed"]);
    expect(mergeMapping(new Map([["OLD", "P-0"]]), mapped)).toEqual(
      new Map([
        ["OLD", "P-0"],
        ["MRN-1", "P-1"],
        ["MRN-2", "typed"],
      ]),
    );
  });

  it("reports missing, repeated and foreign pseudonyms and form problems", () => {
    const index = indexWith("B-001", BOLOGNA, { age: { value: 40 } });
    const plan = planFromScan([series("a", "MRN-1", "S1"), series("b", "MRN-2", "S1")]);
    const one = at(plan, 0);
    const two = at(plan, 1);
    const check = (patients: Parameters<typeof planProblems>[0], fields: FormField[] = []) =>
      planProblems(patients, index, MODENA, fields, registry).map((p) => [p.code, p.patient]);
    expect(check([])).toEqual([["empty", undefined]]);
    expect(check([one, { ...two, pseudonym: " " }])).toEqual([
      ["pseudonym-missing", "file:MRN-1"],
      ["pseudonym-missing", "file:MRN-2"],
    ]);
    expect(
      check([
        { ...one, pseudonym: "P" },
        { ...two, pseudonym: "P " },
      ]),
    ).toEqual([
      ["pseudonym-duplicate", "file:MRN-1"],
      ["pseudonym-duplicate", "file:MRN-2"],
    ]);
    expect(check([{ ...one, pseudonym: "B-001" }])).toEqual([
      ["pseudonym-other-site", "file:MRN-1"],
    ]);
    // A required form field: missing for a new patient, stored for an existing one.
    expect(check([{ ...one, pseudonym: "P" }], [age])).toEqual([["form", "file:MRN-1"]]);
    const existing = { ...one, pseudonym: "B-001" };
    expect(effectiveForm(existing, index)).toEqual({ age: { value: 40 } });
    expect(effectiveForm({ ...existing, formEdited: true }, index)).toEqual({});
    expect(planProblems([existing], index, BOLOGNA, [age], registry).map((p) => p.code)).toEqual(
      [],
    );
  });

  it("keeps assignments across rescans and gives new studies the next timepoints", () => {
    const timepoints = ["baseline", "follow-up"];
    const first = planFromScan(
      [series("a", "MRN-1", "S1"), series("b", "MRN-1", "S2", ["photo"])],
      [],
      timepoints,
    );
    const patient = at(first, 0);
    expect(patient.studies.map((study) => study.timepoint)).toEqual(["baseline", "follow-up"]);
    expect(at(at(patient.studies, 0).series, 0)).toMatchObject({
      modality: "ct",
      sequence: "t1",
      excluded: false,
    });

    const edited = [
      {
        ...patient,
        studies: patient.studies.map((study) => ({
          ...study,
          timepoint: study.key === "S1" ? "follow-up" : undefined,
          series: study.series.map((item) => ({ ...item, modality: "mri" })),
        })),
      },
    ];
    const rescanned = planFromScan(
      [
        series("a", "MRN-1", "S1"),
        series("b", "MRN-1", "S2", ["photo"]),
        series("c", "MRN-1", "S3"),
      ],
      edited,
      timepoints,
    );
    const studies = at(rescanned, 0).studies;
    expect(studies.map((study) => study.timepoint)).toEqual(["follow-up", undefined, undefined]);
    expect(studies.flatMap((study) => study.series.map((item) => item.modality))).toEqual([
      "mri",
      "mri",
      "ct",
    ]);
  });
});

describe("loose files", () => {
  const loose = [series("a", null, "a"), series("b", null, "b")];

  it("pools loose files on one patient unless the uploader says otherwise", () => {
    const pooled = planFromScan(loose);
    expect(pooled.map((patient) => patient.studies.length)).toEqual([2]);
    expect(at(pooled, 0).sourceId).toBe("");
  });

  it("gives each loose file its own patient, kept across rescans", () => {
    const separate = planFromScan(loose, [], [], (item) => looseKey({ series: item.key }));
    const [a, b] = loose.map((item) => looseKey({ series: item.key }));
    expect(separate.map((patient) => patient.key)).toEqual([a, b]);
    expect(separate.map((patient) => patient.sourceId)).toEqual(["", ""]);
    // More files later: the earlier ones stay where they are, the new batch pools apart.
    const more = [...loose, series("c", null, "c"), series("d", "MRN-1", "S1")];
    const rescanned = planFromScan(more, separate, [], () => looseKey({ batch: 2 }));
    expect(rescanned.map((patient) => patient.key)).toEqual([a, b, "loose:batch:2", "file:MRN-1"]);
    expect(at(rescanned, 3).sourceId).toBe("MRN-1");
  });

  it("splits a batch the uploader says is not one patient", () => {
    const pooled = planFromScan(loose, [], [], () => looseKey({ batch: 1 }));
    expect(pooled.map((patient) => patient.key)).toEqual(["loose:batch:1"]);
    const split = splitPatient(pooled, "loose:batch:1");
    expect(split.map((patient) => patient.key)).toEqual(
      loose.map((item) => looseKey({ series: item.key })),
    );
    expect(planFromScan(loose, split).map((patient) => patient.key)).toEqual(
      split.map((patient) => patient.key),
    );
  });
});

describe("pseudonyms of DICOM data", () => {
  const index = new ProjectIndex();
  const patient = (pseudonym: string, withSeries = true) => ({
    ...at(planFromScan(withSeries ? [series("a", "MRN-1", "S1")] : []), 0),
    pseudonym,
  });
  const codes = (patients: Parameters<typeof planProblems>[0], dicom = false) =>
    planProblems(patients, index, MODENA, [], registry, dicom).map((p) => p.code);

  it("refuses pseudonyms a DICOM Patient's Name and ID cannot hold", () => {
    for (const bad of ["Doe^Jane", "A\\B", "A=B", "x".repeat(65)]) {
      expect(codes([patient(bad)]), bad).toEqual(["pseudonym-dicom"]);
    }
    expect(codes([patient("x".repeat(64))])).toEqual([]);
    expect(codes([patient("P-001")])).toEqual([]);
  });

  it("applies to patients without DICOM files only when the project takes DICOM", () => {
    const formsOnly = { ...addedPatient([]), pseudonym: "Doe^Jane" };
    expect(codes([formsOnly])).toEqual([]);
    expect(codes([formsOnly], true)).toEqual(["pseudonym-dicom"]);
  });

  it("knows which manifests take DICOM", () => {
    const entry = { id: "e", name: "E", plugin: "ygg.volume@1" };
    expect(takesDicom([entry], registry)).toBe(true);
    expect(takesDicom([{ ...entry, formats: ["nifti"] }], registry)).toBe(false);
    expect(takesDicom([{ ...entry, plugin: "ygg.forms@1" }], registry)).toBe(false);
    const strip = { ...entry, plugin: "ygg.image2d@1", deid: { profile: "strip-metadata" } };
    expect(takesDicom([strip], registry)).toBe(false);
  });
});

describe("default timepoints", () => {
  const TIMEPOINTS = ["baseline", "follow-up", "late"];
  /** An index whose patient `pseudonym` has studies at these timepoints. */
  function indexWithStudies(pseudonym: string, timepoints: string[]): ProjectIndex {
    const index = indexWith(pseudonym, MODENA);
    const at = "2026-10-04T10:00:00Z";
    const rows = timepoints.map((_, i) => ({
      id: `s${i}`,
      patientId: "p1",
      siteId: MODENA,
      ordinal: i,
      encMeta: { enc: "", epoch: 1, keyMode: "derived" as const, revision: 0 },
      createdAt: at,
      updatedAt: at,
      deletedAt: null,
    }));
    index.apply(
      "study",
      rows,
      timepoints.map((timepoint, i) => ({
        id: `s${i}`,
        meta: { kind: "study" as const, timepoint },
        revision: 0,
      })),
    );
    return index;
  }
  const planned = (pseudonym: string) =>
    planFromScan([series("a", "MRN-1", "S1"), series("b", "MRN-1", "S2")], [], TIMEPOINTS).map(
      (patient) => ({ ...patient, pseudonym }),
    );
  const timepointsOf = (patients: ReturnType<typeof withTimepoints>) =>
    at(patients, 0).studies.map(({ timepoint }) => timepoint);

  it("continues after an existing patient's studies", () => {
    const index = indexWithStudies("P-1", ["baseline"]);
    expect(timepointsOf(withTimepoints(planned("P-1"), index, TIMEPOINTS))).toEqual([
      "follow-up",
      "late",
    ]);
    // A new patient starts at the first timepoint.
    expect(timepointsOf(withTimepoints(planned("P-2"), index, TIMEPOINTS))).toEqual([
      "baseline",
      "follow-up",
    ]);
    // Past the last timepoint: none.
    const late = indexWithStudies("P-1", ["late"]);
    expect(timepointsOf(withTimepoints(planned("P-1"), late, TIMEPOINTS))).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("keeps the timepoints the uploader picked and skips them for the others", () => {
    const index = indexWithStudies("P-1", ["baseline"]);
    const [patient] = planned("P-1");
    if (!patient) throw new Error("no patient");
    const picked = {
      ...patient,
      studies: patient.studies.map((study, i) =>
        i === 1 ? { ...study, timepoint: "follow-up", timepointEdited: true } : study,
      ),
    };
    expect(timepointsOf(withTimepoints([picked], index, TIMEPOINTS))).toEqual([
      "late",
      "follow-up",
    ]);
  });
});

describe("generated pseudonyms", () => {
  const scan = () =>
    planFromScan([
      series("a", "MRN-1", "s1"),
      series("b", "MRN-2", "s1"),
      series("c", "MRN-3", "s1"),
    ]);
  const pseudonyms = (patients: readonly { pseudonym: string }[]) =>
    patients.map(({ pseudonym }) => pseudonym);

  it("pre-fill the empty ones from the pattern, after the site's highest counter", () => {
    const index = indexWith("MODENA-0004", MODENA);
    const typed = scan().map((patient, i) =>
      i === 1
        ? { ...patient, pseudonym: "MODENA-0009", pseudonymSource: "typed" as const }
        : patient,
    );
    const filled = withGeneratedPseudonyms(typed, index, new Map(), undefined, "Modena");
    expect(pseudonyms(filled)).toEqual(["MODENA-0010", "MODENA-0009", "MODENA-0011"]);
    expect(filled.map(({ pseudonymSource }) => pseudonymSource)).toEqual([
      "generated",
      "typed",
      "generated",
    ]);
    // Another site's code and the project's own pattern.
    expect(
      pseudonyms(withGeneratedPseudonyms(scan(), index, new Map(), "CT{n:3}", "Bologna")),
    ).toEqual(["CT001", "CT002", "CT003"]);
  });

  it("follow the site, keep a typed empty field empty and leave added patients alone", () => {
    const index = new ProjectIndex();
    const first = withGeneratedPseudonyms(scan(), index, new Map(), undefined, "Modena");
    const moved = withGeneratedPseudonyms(first, index, new Map(), undefined, "Bologna");
    expect(pseudonyms(moved)).toEqual(["BOLOGNA-0001", "BOLOGNA-0002", "BOLOGNA-0003"]);
    // No site yet: nothing for a pattern with {site}.
    expect(
      pseudonyms(withGeneratedPseudonyms(first, index, new Map(), undefined, undefined)),
    ).toEqual(["", "", ""]);
    const cleared = first.map((patient, i) =>
      i === 0 ? { ...patient, pseudonym: "", pseudonymSource: "typed" as const } : patient,
    );
    const again = withGeneratedPseudonyms(
      [...cleared, addedPatient(cleared)],
      index,
      new Map(),
      undefined,
      "Modena",
    );
    expect(pseudonyms(again)).toEqual(["", "MODENA-0001", "MODENA-0002", ""]);
    const problems = planProblems(again, index, MODENA, [], registry);
    expect(problems.filter(({ code }) => code === "pseudonym-missing")).toHaveLength(2);
  });

  it("skip the mapping file's pseudonyms, which replace generated ones", () => {
    const index = new ProjectIndex();
    const mapping = new Map([["MRN-2", "MODENA-0001"]]);
    const filled = withGeneratedPseudonyms(scan(), index, mapping, undefined, "Modena");
    expect(pseudonyms(filled)).toEqual(["MODENA-0002", "MODENA-0003", "MODENA-0004"]);
    const mapped = applyMapping(filled, mapping);
    expect(at(mapped, 1)).toMatchObject({ pseudonym: "MODENA-0001" });
    expect(at(mapped, 1).pseudonymSource).toBeUndefined();
    expect(
      pseudonyms(withGeneratedPseudonyms(mapped, index, mapping, undefined, "Modena")),
    ).toEqual(["MODENA-0002", "MODENA-0001", "MODENA-0003"]);
  });

  it("never show a generated pseudonym without its counter after a mapping import (SETUP-37)", () => {
    const index = new ProjectIndex();
    const generated = withGeneratedPseudonyms(scan(), index, new Map(), undefined, "Bologna");
    // A two-row file, one of whose real IDs is not in this upload.
    const mapping = new Map([
      ["MRN-1", "DERM-A"],
      ["MRN-9", "DERM-B"],
    ]);
    const imported = withGeneratedPseudonyms(
      applyMapping(generated, mapping),
      index,
      mapping,
      undefined,
      "Bologna",
    );
    expect(pseudonyms(imported)).toEqual(["DERM-A", "BOLOGNA-0001", "BOLOGNA-0002"]);
    for (const patient of imported.filter((each) => each.pseudonymSource === "generated")) {
      expect(patient.pseudonym).toMatch(/^BOLOGNA-\d{4}$/);
    }
  });

  it("are fixed when the upload starts, past a code another upload took", () => {
    const filled = withGeneratedPseudonyms(
      scan(),
      new ProjectIndex(),
      new Map(),
      undefined,
      "Modena",
    );
    const fresh = indexWith("MODENA-0002", MODENA);
    const renumbered = withGeneratedPseudonyms(filled, fresh, new Map(), undefined, "Modena");
    expect(pseudonyms(renumbered)).toEqual(["MODENA-0003", "MODENA-0004", "MODENA-0005"]);
    const fixed = fixPseudonyms(renumbered);
    expect(fixed.every(({ pseudonymSource }) => pseudonymSource === undefined)).toBe(true);
    expect(
      pseudonyms(withGeneratedPseudonyms(fixed, fresh, new Map(), undefined, "Bologna")),
    ).toEqual(pseudonyms(renumbered));
  });
});

describe("resuming a stopped upload", () => {
  const kept = planFromScan([series("a", "P1", "s1"), series("b", "P2", "s1")]);

  it("takes the same files, and waits for every series", () => {
    expect(
      matchResume(kept, planFromScan([series("a", "P1", "s1"), series("b", "P2", "s1")], kept)),
    ).toEqual({
      foreign: 0,
      missing: 0,
      total: 2,
    });
    expect(matchResume(kept, planFromScan([series("a", "P1", "s1")], kept))).toEqual({
      foreign: 0,
      missing: 1,
      total: 2,
    });
  });

  it("refuses other files, and files that changed", () => {
    expect(matchResume(kept, planFromScan([series("c", "P3", "s1")], kept)).foreign).toBe(1);
    const changed = { ...series("a", "P1", "s1") };
    const bigger = { ...changed, scanned: { ...changed.scanned, bytes: 2 } };
    expect(matchResume(kept, planFromScan([bigger, series("b", "P2", "s1")], kept)).foreign).toBe(
      1,
    );
  });
});
