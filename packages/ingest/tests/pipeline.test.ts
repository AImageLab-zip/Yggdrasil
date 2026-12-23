import { readFileSync } from "node:fs";
import { dicomVolume, splitVolumes } from "@yggdrasil/cornerstone/geometry";
import { deidentifyNiftiPair, deidentifyNrrd, readPart10 } from "@yggdrasil/deid";
import type { IngestContext, IngestPipeline, ScannedSeries } from "@yggdrasil/plugin-api";
import {
  ctSeries,
  ecgDicom,
  ecgWfdb,
  eegEdf,
  enhancedCt,
  newUid,
  niftiVolume,
  photoPng,
  SPHERE,
  sphereObj,
  spherePly,
  sphereStl,
  ULTRASOUND,
  ultrasoundDicom,
} from "@yggdrasil/scripts/synthetic";
import { type ManifestModality, type VolumeGeometry, validate } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import { createIngest } from "../src/pipeline.ts";

const ascii = (text: string) => new TextEncoder().encode(text);
const file = (path: string, bytes: Uint8Array) => ({
  file: new File([bytes as Uint8Array<ArrayBuffer>], path.slice(path.lastIndexOf("/") + 1)),
  path,
});

async function opened(pipeline: IngestPipeline, entries: ManifestModality[], list: typeof files) {
  await pipeline.open(
    list.map(({ file }) => file),
    list.map(({ path }) => path),
  );
  return pipeline.scan(entries);
}

const brain: ManifestModality = {
  id: "brain",
  plugin: "ygg.volume@1",
  name: "Brain MRI",
  formats: ["dicom", "nifti", "nrrd"],
  sequences: [
    { id: "t1", name: "T1" },
    { id: "t1c", name: "T1c" },
    { id: "t2", name: "T2" },
    { id: "flair", name: "FLAIR" },
  ],
  deid: { profile: "ps3.15-basic", options: ["retain-long-modified-dates"] },
};

const context = (entry: ManifestModality): IngestContext => ({
  entry,
  uidKey: new Uint8Array(32).fill(7),
  dateShiftDays: -10,
  pseudonym: "PSN-001",
});

const study = newUid();
const mr = (description: string, options: { burnedIn?: boolean; patientId?: string } = {}) =>
  ctSeries("Doe^Jane", {
    slices: 2,
    size: 8,
    modality: "MR",
    description,
    patientId: options.patientId ?? "MRN-1",
    studyUid: options.patientId ? newUid() : study,
    studyDate: "20240301",
    burnedIn: options.burnedIn,
  }).files;

const [t1a, t1b] = mr("AX T1") as [Uint8Array, Uint8Array];
const files = [
  // Out of order: assets follow Instance Number.
  file("t1-2.dcm", t1b),
  file("t1-1.dcm", t1a),
  ...mr("AX T1C POST").map((bytes, i) => file(`t1c-${i}.dcm`, bytes)),
  ...mr("AX T2").map((bytes, i) => file(`t2-${i}.dcm`, bytes)),
  ...mr("T2 FLAIR", { burnedIn: true }).map((bytes, i) => file(`flair-${i}.dcm`, bytes)),
  ...mr("AX T1", { patientId: "MRN-2" }).map((bytes, i) => file(`p2-${i}.dcm`, bytes)),
  file("copy-of-t1-1.dcm", t1a),
  file(
    "xray.dcm",
    ctSeries("Doe^Jane", { slices: 1, size: 8, modality: "DX" }).files[0] ?? ascii(""),
  ),
  file("BraTS_7/BraTS_7_flair.nii", niftiVolume(4, 4, 2)),
  file(
    "case/scan.nhdr",
    ascii("NRRD0004\ntype: uchar\ndimension: 1\nsizes: 4\nencoding: raw\ndata file: scan.raw\n"),
  ),
  file("case/scan.raw", new Uint8Array([1, 2, 3, 4])),
  file("case/orphan.raw", new Uint8Array([1])),
  file("notes.txt", ascii("not an image")),
];

/**
 * An explicit VR little endian file of `mr` (no sequences) as explicit VR big endian: the transfer
 * syntax in its meta, then each data element's tag, length and 16-bit values byte-swapped.
 */
function bigEndian(little: Uint8Array): Uint8Array {
  const out = little.slice();
  const view = new DataView(out.buffer);
  let at = 132;
  while (view.getUint16(at, true) === 0x0002) {
    const vr = String.fromCharCode(out[at + 4] ?? 0, out[at + 5] ?? 0);
    const long = ["OB", "OW", "UN", "SQ", "UT"].includes(vr);
    const length = long ? view.getUint32(at + 8, true) : view.getUint16(at + 6, true);
    const start = at + (long ? 12 : 8);
    if (view.getUint16(at + 2, true) === 0x0010) {
      out.set(ascii("1.2.840.10008.1.2.2".padEnd(length, "\0")), start);
    }
    at = start + length;
  }
  while (at < out.length) {
    const group = view.getUint16(at, true);
    const element = view.getUint16(at + 2, true);
    const vr = String.fromCharCode(out[at + 4] ?? 0, out[at + 5] ?? 0);
    const long = ["OB", "OW", "UN", "SQ", "UT"].includes(vr);
    const length = long ? view.getUint32(at + 8, true) : view.getUint16(at + 6, true);
    view.setUint16(at, group, false);
    view.setUint16(at + 2, element, false);
    if (long) view.setUint32(at + 8, length, false);
    else view.setUint16(at + 6, length, false);
    const start = at + (long ? 12 : 8);
    if (vr === "US" || vr === "OW") {
      for (let i = start; i < start + length; i += 2) {
        view.setUint16(i, view.getUint16(i, true), false);
      }
    }
    at = start + length;
  }
  return out;
}

const volume = () =>
  createIngest({ formats: ["dicom", "nifti", "nrrd"], dicomModalities: ["CT", "MR", "PT"] });
const byLabel = (series: readonly ScannedSeries[], label: string) => {
  const found = series.find((item) => item.label === label);
  if (!found) throw new Error(`no series ${label}`);
  return found;
};

describe("volume ingest", () => {
  it("leaves out a DICOM file cut short in its pixel data (SETUP-29)", async () => {
    const [whole] = mr("CUT", { patientId: "MRN-CUT" }) as [Uint8Array];
    // The 8 × 8 slice's pixel data is 128 bytes: its last 40 are gone.
    const list = [file("whole.dcm", whole), file("cut.dcm", whole.slice(0, whole.length - 40))];
    const { series, rejected } = await opened(volume(), [brain], list);
    expect(rejected).toEqual([{ file: 1, code: "truncated" }]);
    expect(series).toHaveLength(1);
  });

  it("reads the transfer syntax from the file meta: a whole big endian file is kept", async () => {
    const [whole] = mr("BE", { patientId: "MRN-BE" }) as [Uint8Array];
    const swapped = bigEndian(whole);
    const list = [file("be.dcm", swapped), file("cut.dcm", whole.slice(0, whole.length - 40))];
    const { series, rejected } = await opened(volume(), [brain], list);
    expect(rejected).toEqual([{ file: 1, code: "truncated" }]);
    expect(series).toHaveLength(1);
  });

  it("groups DICOM by patient, study and series and assigns sequences", async () => {
    const { series, rejected } = await opened(volume(), [brain], files);
    const index = (path: string) => files.findIndex((item) => item.path === path);
    expect(rejected).toEqual([
      { file: index("copy-of-t1-1.dcm"), code: "duplicate" },
      // The accept rules read its Modality: not one of this plugin's.
      { file: index("xray.dcm"), code: "format" },
      { file: index("case/orphan.raw"), code: "nrrd-data" },
      { file: index("notes.txt"), code: "format" },
    ]);
    expect(series).toHaveLength(7);
    const t1 = series.find((item) => item.label === "AX T1" && item.patient === "MRN-1");
    expect(t1).toMatchObject({
      patient: "MRN-1",
      study,
      modality: "brain",
      entries: ["brain"],
      sequence: "t1",
      format: "dicom",
      assets: [[index("t1-1.dcm")], [index("t1-2.dcm")]],
      riskFlags: [],
    });
    expect(byLabel(series, "AX T1C POST").sequence).toBe("t1c");
    expect(byLabel(series, "AX T2").sequence).toBe("t2");
    expect(byLabel(series, "T2 FLAIR")).toMatchObject({
      sequence: "flair",
      riskFlags: ["burned-in-annotation"],
    });
    expect(series.filter((item) => item.patient === "MRN-2")).toHaveLength(1);
    // Other formats: one series per file, the folder standing for patient and study.
    expect(byLabel(series, "BraTS_7_flair.nii")).toMatchObject({
      patient: "BraTS_7",
      study: "BraTS_7",
      sequence: "flair",
      format: "nifti",
    });
    expect(byLabel(series, "scan.nhdr")).toMatchObject({
      patient: "case",
      format: "nrrd",
      assets: [[index("case/scan.nhdr"), index("case/scan.raw")]],
    });
  });

  it("describes, reviews and prepares a DICOM series", async () => {
    const pipeline = volume();
    const { series } = await opened(pipeline, [brain], files);
    const flair = byLabel(series, "T2 FLAIR");
    const described = await pipeline.describe(flair, context(brain));
    // Study Date kept by the option and moved by the patient's shift.
    expect(described.study).toEqual({ date: "2024-02-20" });
    expect(validate("urn:ygg:schema:data:entity-meta:1", described.meta).ok).toBe(true);
    expect(described.meta.description).toBeUndefined(); // Series Description: X.
    expect(described.meta.header).toMatchObject({ Modality: "MR", PixelSpacing: [4, 4] });
    expect(validate("urn:ygg:schema:deid:receipt:1", described.receipt).ok).toBe(true);
    expect(described.receipt).toMatchObject({
      options: ["retain-long-modified-dates"],
      riskFlags: ["burned-in-annotation"],
    });

    const review = await pipeline.review(flair, context(brain));
    expect(review.map(({ files: paths }) => paths)).toEqual([["flair-0.dcm"], ["flair-1.dcm"]]);
    const fields = review[0]?.changes.map(({ field, action }) => `${action} ${field}`);
    expect(fields).toEqual(
      expect.arrayContaining(["U SOPInstanceUID", "X SeriesDescription", "C StudyDate"]),
    );
    // The pseudonym is written over Patient's Name and ID: listed as such, not as emptied.
    expect(fields?.slice(0, 2)).toEqual(["P PatientName", "P PatientID"]);
    expect(fields?.filter((field) => / Patient(Name|ID)$/.test(field))).toHaveLength(2);

    const prepared = await pipeline.prepare(flair, 1, context(brain));
    expect(validate("urn:ygg:schema:data:entity-meta:1", prepared.meta).ok).toBe(true);
    expect(prepared.meta).toMatchObject({
      format: "dicom",
      mediaType: "application/dicom",
      dicom: { instanceNumber: 2, rows: 8, columns: 8, imagePositionPatient: [-14, -14, 0] },
    });
    expect(prepared.meta.dicom?.sopInstanceUid).toMatch(/^2\.25\./);
    const written = readPart10(prepared.bytes).dict;
    expect(written["00100020"]?.Value).toEqual(["PSN-001"]);
    // The same input gives the same bytes, so an interrupted upload can prepare it again.
    const again = await pipeline.prepare(flair, 1, context(brain));
    expect(Buffer.from(again.bytes).equals(Buffer.from(prepared.bytes))).toBe(true);
  });

  it("lists the attributes a series can be split by", async () => {
    const echoes = ctSeries("Doe^Jane", {
      slices: 2,
      size: 8,
      modality: "MR",
      description: "MULTI ECHO",
      echoes: 2,
    }).files.map((bytes, i) => file(`echo-${i}.dcm`, bytes));
    const { series } = await opened(volume(), [brain], echoes);
    const [scanned] = series;
    expect(series).toHaveLength(1);
    // Assets in instance order: two slices of echo 1, then of echo 2.
    expect(scanned?.attributes).toMatchObject({
      EchoNumbers: ["1", "1", "2", "2"],
      EchoTime: ["10", "10", "20", "20"],
      // Listed although the same: they tell series apart once merged.
      SeriesNumber: ["1", "1", "1", "1"],
      SeriesDescription: ["MULTI ECHO", "MULTI ECHO", "MULTI ECHO", "MULTI ECHO"],
    });
    expect(scanned?.attributes?.AcquisitionNumber).toBeUndefined();
  });

  it("prepares NIfTI and joined NRRD files with file receipts", async () => {
    const pipeline = volume();
    const { series } = await opened(pipeline, [brain], files);
    const nifti = byLabel(series, "BraTS_7_flair.nii");
    const described = await pipeline.describe(nifti, context(brain));
    expect(described.study).toEqual({});
    expect(described.receipt).toMatchObject({ profile: { id: "ps3.15-basic" }, riskFlags: [] });
    const asset = await pipeline.prepare(nifti, 0, context(brain));
    expect(asset.meta).toEqual({
      kind: "asset",
      format: "nifti",
      mediaType: "application/octet-stream",
    });
    const nrrd = await pipeline.prepare(byLabel(series, "scan.nhdr"), 0, context(brain));
    const text = new TextDecoder().decode(nrrd.bytes);
    expect(text).not.toContain("data file");
    expect(new Uint8Array(nrrd.bytes).slice(-4)).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it("rejects series no manifest entry takes", async () => {
    const ctOnly: ManifestModality = { id: "ct", plugin: "ygg.volume@1", formats: ["dicom"] };
    const { series, rejected } = await opened(volume(), [ctOnly], files.slice(0, 2));
    expect(series[0]).toMatchObject({ modality: "ct", entries: ["ct"] });
    expect(series[0]?.sequence).toBeUndefined();
    const nifti = files.filter(({ path }) => path.endsWith(".nii"));
    expect((await opened(volume(), [ctOnly], nifti)).rejected).toEqual([
      { file: 0, code: "no-entry" },
    ]);
    expect(rejected).toEqual([]);
  });
  it("leaves out a file whose read fails, with what the reader said, and scans the rest", async () => {
    /** A file the disk no longer gives: removed or changed after it was chosen. */
    class Gone extends File {
      override slice(): Blob {
        const blob = new Blob();
        blob.arrayBuffer = () =>
          Promise.reject(new DOMException("The file changed", "NotReadableError"));
        return blob;
      }
    }
    const broken = new Uint8Array(140);
    broken.set(ascii("DICM"), 128);
    broken.set([0x02, 0x00, 0x10, 0x00, 0xff, 0xff, 0xff, 0x7f], 132);
    const list = [
      { file: new Gone([t1a as Uint8Array<ArrayBuffer>], "gone.dcm"), path: "gone.dcm" },
      file("broken.dcm", broken),
      ...files.slice(0, 2),
    ];
    const { series, rejected } = await opened(volume(), [brain], list);
    expect(series).toHaveLength(1);
    expect(rejected).toEqual([
      {
        file: 0,
        code: "unreadable",
        detail: "unexpected NotReadableError: The file changed",
      },
      { file: 1, code: "unreadable", detail: expect.stringMatching(/^(?!unexpected )/) },
    ]);
  });
});

describe("image ingest", () => {
  const entries: ManifestModality[] = [
    { id: "xray", plugin: "ygg.image2d@1", formats: ["dicom"] },
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      formats: ["png", "jpeg"],
      deid: { profile: "strip-metadata" },
    },
  ];
  const images = [
    file("lesion/a.png", photoPng(16, 12)),
    file(
      "xray.dcm",
      ctSeries("Doe^Jane", { slices: 1, size: 8, modality: "DX" }).files[0] ?? ascii(""),
    ),
  ];

  it("flags photos and keeps their size", async () => {
    const pipeline = createIngest({ formats: ["dicom", "png", "jpeg"], dicomModalities: ["DX"] });
    const { series } = await opened(pipeline, entries, images);
    const photo = byLabel(series, "a.png");
    expect(photo).toMatchObject({ modality: "photo", entries: ["photo"], riskFlags: ["photo"] });
    expect(series.find((item) => item.format === "dicom")?.modality).toBe("xray");
    const photoEntry = entries[1] as ManifestModality;
    const described = await pipeline.describe(photo, context(photoEntry));
    expect(described.receipt).toMatchObject({
      profile: { id: "strip-metadata" },
      riskFlags: ["photo"],
    });
    const asset = await pipeline.prepare(photo, 0, context(photoEntry));
    expect(asset.meta).toEqual({
      kind: "asset",
      format: "png",
      mediaType: "image/png",
      image: { width: 16, height: 12 },
    });
  });

  it("routes images to the entry their folder or file name names, the patient above", async () => {
    // A dental project: panoramics, cephalograms and intraoral photos are all PNG or JPEG.
    const dental: ManifestModality[] = [
      { id: "panoramic", plugin: "ygg.image2d@1", name: "Panoramic" },
      { id: "teleradiography", plugin: "ygg.image2d@1", name: "Teleradiography (cephalogram)" },
      { id: "intraoral-photo", plugin: "ygg.image2d@1", name: "Intraoral photographs" },
    ];
    const pipeline = createIngest({ formats: ["png", "jpeg"], dicomModalities: [] });
    const { series, rejected } = await opened(pipeline, dental, [
      // One folder per modality inside the patient's folder.
      file("DF0001/panoramic/panoramic_DF0001.png", photoPng(16, 8)),
      file("DF0001/teleradiography/teleradiography_DF0001.png", photoPng(12, 12)),
      file("DF0001/intraoral-photo/intraoral_1_DF0001.png", photoPng(8, 6)),
      file("DF0001/intraoral-photo/intraoral_2_DF0001.png", photoPng(8, 6)),
      // Every file in the patient's folder, the file name naming the modality.
      file("DF0002/teleradiography_DF0002.png", photoPng(12, 12)),
      file("DF0002/intraoral_1_DF0002.png", photoPng(8, 6)),
      file("DF0002/scan.png", photoPng(16, 8)),
    ]);
    expect(rejected).toEqual([]);
    const assigned = Object.fromEntries(
      series.map((item) => [item.label, [item.patient, item.study, item.modality]]),
    );
    expect(assigned).toEqual({
      "panoramic_DF0001.png": ["DF0001", "DF0001", "panoramic"],
      "teleradiography_DF0001.png": ["DF0001", "DF0001", "teleradiography"],
      "intraoral_1_DF0001.png": ["DF0001", "DF0001", "intraoral-photo"],
      "intraoral_2_DF0001.png": ["DF0001", "DF0001", "intraoral-photo"],
      "teleradiography_DF0002.png": ["DF0002", "DF0002", "teleradiography"],
      "intraoral_1_DF0002.png": ["DF0002", "DF0002", "intraoral-photo"],
      // A name naming no entry: the first, which the uploader can change.
      "scan.png": ["DF0002", "DF0002", "panoramic"],
    });
    for (const item of series) {
      expect(item.entries).toEqual(["panoramic", "teleradiography", "intraoral-photo"]);
    }
  });
});

describe("enhanced multi-frame DICOM (volume-v1 §3)", () => {
  const ct: ManifestModality = {
    id: "ct",
    plugin: "ygg.volume@1",
    name: "CT",
    formats: ["dicom"],
    deid: { profile: "ps3.15-basic", options: [] },
  };

  /** Every asset's de-identified metadata, through scan and prepare, as an upload reads it. */
  async function ingested(list: readonly Uint8Array[]) {
    const pipeline = volume();
    const entries = list.map((bytes, i) => file(`ct/${i}.dcm`, bytes));
    const { series } = await opened(pipeline, [ct], entries);
    expect(series).toHaveLength(1);
    const [only] = series as [ScannedSeries];
    return Promise.all(
      only.assets.map(async (_, i) => {
        const { meta } = await pipeline.prepare(only, i, context(ct));
        expect(validate("urn:ygg:schema:data:entity-meta:1", meta).ok).toBe(true);
        return { id: `asset-${i}`, meta };
      }),
    );
  }

  /** Geometries equal within volume-v1 §2's tolerances. */
  function expectSameGeometry(actual: VolumeGeometry, expected: VolumeGeometry) {
    expect(actual.dimensions).toEqual(expected.dimensions);
    const close = (a: readonly number[], b: readonly number[]) => {
      for (const [i, value] of a.entries()) expect(value).toBeCloseTo(b[i] ?? 0, 6);
    };
    close(actual.spacing, expected.spacing);
    close(actual.origin, expected.origin);
    close(actual.direction.flat(), expected.direction.flat());
  }

  for (const plane of ["axial", "coronal", "sagittal"] as const) {
    it(`records each frame's position, and makes the single-frame series' geometry (${plane})`, async () => {
      const options = { size: 16, slices: 6, plane, patientId: "MRN-9" } as const;
      const single = dicomVolume(await ingested(ctSeries("Doe^Jane", options).files));
      // Frames out of order, split over two instances: the positions place them.
      const enhanced = enhancedCt("Doe^Jane", {
        ...options,
        instances: [
          [4, 0, 2],
          [5, 1, 3],
        ],
      });
      const metas = await ingested(enhanced.files);
      const [first] = metas;
      expect(first?.meta.dicom).toMatchObject({
        frames: 3,
        rows: 16,
        columns: 16,
        pixelSpacing: [4, 4],
        sliceThickness: 5,
      });
      expect(first?.meta.dicom?.imagePositionPatient).toBeUndefined();
      expect(first?.meta.dicom?.framePositions).toHaveLength(3);
      const multi = dicomVolume(metas);
      expect(single.ok && multi.ok).toBe(true);
      if (!single.ok || !multi.ok) return;
      expectSameGeometry(multi.geometry, single.geometry);
      // Slice k is the frame holding slice k of the phantom.
      const where = new Map<string, number>(
        enhanced.frames.flatMap((slices, n) =>
          slices.map((slice, f) => [`asset-${n}:${f + 1}`, slice] as const),
        ),
      );
      expect(multi.slices.map(({ assetId, frame }) => where.get(`${assetId}:${frame}`))).toEqual([
        0, 1, 2, 3, 4, 5,
      ]);
    });
  }

  it("records no frame positions when the frames' orientations differ", async () => {
    const enhanced = enhancedCt("Doe^Jane", {
      size: 8,
      slices: 2,
      patientId: "MRN-9",
      // Per-frame orientations; the second frame's turned by 10°.
      frameOrientation: (slice) =>
        slice === 0 ? [1, 0, 0, 0, 1, 0] : [1, 0, 0, 0, Math.cos(0.17), Math.sin(0.17)],
    });
    const metas = await ingested(enhanced.files);
    const dicom = metas[0]?.meta.dicom;
    expect(dicom?.framePositions).toBeUndefined();
    expect(dicom?.frames).toBe(2);
    expect(dicomVolume(metas)).toEqual({ ok: false, reason: "multi-frame" });
  });

  it("splits a dual-echo MR series into its echoes (volume-v1 §7)", async () => {
    const options = { size: 8, slices: 4, patientId: "MRN-9", modality: "MR" } as const;
    const series = ctSeries("Doe^Jane", {
      ...options,
      echoes: 2,
      value: (_x, _y, slice, echo) => echo * 100 + slice,
    });
    expect(series.files).toHaveLength(8);
    const metas = await ingested(series.files);
    expect(metas.map(({ meta }) => meta.dicom?.echoNumber)).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
    expect(dicomVolume(metas)).toEqual({ ok: false, reason: "several-volumes" });
    const volumes = splitVolumes(metas);
    expect(volumes?.map(({ key }) => key)).toEqual([{ echoNumber: 1 }, { echoNumber: 2 }]);
    const single = dicomVolume(await ingested(ctSeries("Doe^Jane", options).files));
    if (!single.ok) throw new Error(single.reason);
    for (const [n, volume] of (volumes ?? []).entries()) {
      const layout = dicomVolume(volume.assets);
      if (!layout.ok) throw new Error(layout.reason);
      // Each echo is the single-echo series' geometry, its slices the echo's instances.
      expectSameGeometry(layout.geometry, single.geometry);
      expect(layout.order).toEqual([0, 1, 2, 3].map((k) => `asset-${4 * n + k}`));
    }
  });

  it("reads b-values from vendors' private attributes (volume-v1 §7)", async () => {
    const options = { size: 8, slices: 3, patientId: "MRN-9", modality: "MR" } as const;
    const doubles = (values: readonly number[]) => {
      const bytes = new Uint8Array(8 * values.length);
      const view = new DataView(bytes.buffer);
      for (const [i, v] of values.entries()) view.setFloat64(8 * i, v, true);
      return bytes;
    };
    // Siemens: b-value and direction as UN (read with implicit VR), in block 0x10.
    const directions: (readonly [number, number, number])[] = [
      [1, 0, 0],
      [0, 1, 0],
    ];
    const siemens = ctSeries("Doe^Jane", {
      ...options,
      echoes: 3,
      echoNumbers: false,
      extra: (_slice, echo) => [
        { tag: 0x0019_0010, vr: "LO", value: "SIEMENS MR HEADER" },
        { tag: 0x0019_100c, vr: "UN", value: ascii(echo === 1 ? "0 " : "1000") },
        ...(echo === 1
          ? []
          : [{ tag: 0x0019_100e, vr: "UN", value: doubles(directions[echo - 2] ?? []) }]),
      ],
    });
    const metas = await ingested(siemens.files);
    expect(metas.map(({ meta }) => meta.dicom?.diffusionBValue)).toEqual(
      [0, 1000, 1000].flatMap((b) => [b, b, b]),
    );
    expect(splitVolumes(metas)?.map(({ key }) => key)).toEqual([
      { diffusionBValue: 0 },
      { diffusionBValue: 1000, diffusionDirection: [0, 1, 0] },
      { diffusionBValue: 1000, diffusionDirection: [1, 0, 0] },
    ]);
    // GE: the first value of (0043,xx39), less its 10⁹ offset, in another block.
    const ge = ctSeries("Doe^Jane", {
      ...options,
      echoes: 2,
      echoNumbers: false,
      extra: (_slice, echo) => [
        { tag: 0x0043_0011, vr: "LO", value: "GEMS_PARM_01" },
        {
          tag: 0x0043_1139,
          vr: "IS",
          value: echo === 1 ? "1000000000\\8\\0\\0" : "1000000500\\8\\0\\0",
        },
      ],
    });
    const geMetas = await ingested(ge.files);
    expect(splitVolumes(geMetas)?.map(({ key }) => key)).toEqual([
      { diffusionBValue: 0 },
      { diffusionBValue: 500 },
    ]);
    // Another creator's element at that place is not read.
    const other = ctSeries("Doe^Jane", {
      ...options,
      extra: () => [
        { tag: 0x0019_0010, vr: "LO", value: "ACME 1.1" },
        { tag: 0x0019_100c, vr: "IS", value: "1000" },
      ],
    });
    const otherMetas = await ingested(other.files);
    expect(otherMetas[0]?.meta.dicom?.diffusionBValue).toBeUndefined();
  });

  it("records Trigger Time and splits cardiac phases by it (volume-v1 §7)", async () => {
    const cine = ctSeries("Doe^Jane", {
      size: 8,
      slices: 2,
      patientId: "MRN-9",
      modality: "MR",
      echoes: 3,
      echoNumbers: false,
      extra: (_slice, phase) => [{ tag: 0x0018_1060, vr: "DS", value: String(35.5 * (phase - 1)) }],
    });
    const metas = await ingested(cine.files);
    expect(splitVolumes(metas)?.map(({ key }) => key)).toEqual(
      [0, 35.5, 71].map((triggerTime) => ({ triggerTime })),
    );
  });

  it("reads per-frame orientations that agree", async () => {
    const enhanced = enhancedCt("Doe^Jane", {
      size: 8,
      slices: 3,
      patientId: "MRN-9",
      frameOrientation: () => [1, 0, 0, 0, 1, 0],
    });
    const metas = await ingested(enhanced.files);
    expect(metas[0]?.meta.dicom?.imageOrientationPatient).toEqual([1, 0, 0, 0, 1, 0]);
    expect(metas[0]?.meta.dicom?.framePositions).toHaveLength(3);
    const volume = dicomVolume(metas);
    expect(volume.ok && volume.geometry.dimensions).toEqual([8, 8, 3]);
  });
});

describe("more formats", () => {
  const nhdr = (lines: readonly string[]) =>
    ascii(
      `${["NRRD0004", "type: uchar", "dimension: 3", "sizes: 2 2 2", "space: left-posterior-superior", "space directions: (1,0,0) (0,1,0) (0,0,1)", ...lines].join("\n")}\n`,
    );
  const voxels = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  /** The seed's NIfTI-1 split into a `.hdr` (magic `ni1`, voxels at offset 0) and an `.img`. */
  const pair = (clean: Uint8Array) => {
    const hdr = clean.slice(0, 348);
    hdr.set(ascii("ni1\0"), 344);
    new DataView(hdr.buffer).setFloat32(108, 0, true);
    return { hdr, img: clean.slice(352) };
  };
  const clean = niftiVolume(4, 4, 2);
  const { hdr, img } = pair(clean);
  const list = [
    file("P1/t1.hdr", hdr),
    file("P1/t1.img", img),
    file("P1/lonely.img", img),
    file("P2/split.nhdr", nhdr(["encoding: raw", "data file: split-%d.raw 1 2 1"])),
    file("P2/split-1.raw", voxels.subarray(0, 4)),
    file("P2/split-2.raw", voxels.subarray(4)),
    file(
      "P2/listed.nhdr",
      concat([nhdr(["encoding: raw", "data file: LIST"]), ascii("a.dat\nb.bin\n")]),
    ),
    // A LIST names files of any extension; a file no header names is refused.
    file("P2/a.dat", voxels.subarray(0, 4)),
    file("P2/b.bin", voxels.subarray(4)),
    file("P2/stray.dat", voxels.subarray(4)),
    file("P2/hex.nrrd", concat([nhdr(["encoding: hex"]), ascii("\n0102030405060708\n")])),
    file("P3/packed.nhdr", nhdr(["encoding: bzip2", "data file: packed.raw.bz2"])),
    file("P3/packed.raw.bz2", ascii("BZh9")),
  ];
  const index = (path: string) => list.findIndex((entry) => entry.path === path);

  it("pairs .hdr/.img and the data files of NRRD headers, and says why bzip2 is refused", async () => {
    const { series, rejected } = await opened(volume(), [brain], list);
    expect(rejected).toEqual(
      [
        { file: index("P1/lonely.img"), code: "nifti-pair" },
        { file: index("P2/stray.dat"), code: "format" },
        { file: index("P3/packed.nhdr"), code: "nrrd-bzip2" },
        { file: index("P3/packed.raw.bz2"), code: "nrrd-bzip2" },
      ].sort((a, b) => a.file - b.file),
    );
    expect(byLabel(series, "t1.hdr")).toMatchObject({
      format: "nifti",
      patient: "P1",
      assets: [[index("P1/t1.hdr"), index("P1/t1.img")]],
    });
    expect(byLabel(series, "split.nhdr").assets).toEqual([
      [index("P2/split.nhdr"), index("P2/split-1.raw"), index("P2/split-2.raw")],
    ]);
    expect(byLabel(series, "listed.nhdr").assets).toEqual([
      [index("P2/listed.nhdr"), index("P2/a.dat"), index("P2/b.bin")],
    ]);
  });

  it("prepares one attached or single file of each", async () => {
    const pipeline = volume();
    const { series } = await opened(pipeline, [brain], list);
    const nifti = await pipeline.prepare(byLabel(series, "t1.hdr"), 0, context(brain));
    expect(Buffer.from(nifti.bytes).equals(Buffer.from(clean))).toBe(true);
    expect(validate("urn:ygg:schema:data:entity-meta:1", nifti.meta).ok).toBe(true);
    for (const label of ["split.nhdr", "listed.nhdr", "hex.nrrd"]) {
      const nrrd = await pipeline.prepare(byLabel(series, label), 0, context(brain));
      const text = new TextDecoder("latin1").decode(nrrd.bytes);
      expect(text).toContain("encoding: raw\n");
      expect(text).not.toContain("data file");
      expect(new Uint8Array(nrrd.bytes).slice(-8)).toEqual(voxels);
    }
  });
});

describe("header-only review of volume files", () => {
  it("lists what de-identifying a pair, a detached header and hex data changes", async () => {
    const nhdr = (lines: readonly string[]) =>
      ascii(
        `${["NRRD0004", "# from the scanner", "type: uchar", "dimension: 3", "sizes: 2 2 2", "space: left-posterior-superior", "space directions: (1,0,0) (0,1,0) (0,0,1)", ...lines].join("\n")}\n`,
      );
    const voxels = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const clean = niftiVolume(4, 4, 2);
    const hdr = clean.slice(0, 348);
    hdr.set(ascii("ni1\0"), 344);
    hdr.set(ascii("Doe^Jane"), 148);
    // The voxels start 4 bytes into the .img, after skipped bytes, and trailing bytes follow.
    new DataView(hdr.buffer).setFloat32(108, 4, true);
    const img = concat([new Uint8Array(4), clean.slice(352), new Uint8Array(6)]);
    const oneHeader = nhdr(["encoding: raw", "byte skip: 2", "data file: one.raw"]);
    const oneData = concat([new Uint8Array(2), voxels, new Uint8Array(3)]);
    const list = [
      file("P1/t1.hdr", hdr),
      file("P1/t1.img", img),
      file("P2/one.nhdr", oneHeader),
      file("P2/one.raw", oneData),
      file("P2/hex.nrrd", concat([nhdr(["encoding: hex"]), ascii("\n0102030405060708\n")])),
    ];
    const pipeline = volume();
    const { series } = await opened(pipeline, [brain], list);
    const changes = async (label: string) =>
      (await pipeline.review(byLabel(series, label), context(brain)))[0]?.changes;
    expect(await changes("t1.hdr")).toEqual((await deidentifyNiftiPair(hdr, img)).changes);
    expect(await changes("t1.hdr")).toEqual(
      expect.arrayContaining([
        { field: "descrip", action: "Z" },
        { field: "skipped data", action: "X" },
        { field: "trailing data", action: "X" },
      ]),
    );
    expect(await changes("one.nhdr")).toEqual((await deidentifyNrrd(oneHeader, [oneData])).changes);
    expect(await changes("hex.nrrd")).toEqual([{ field: "comment", action: "X" }]);
  });
});

describe("radiographs", () => {
  it("records Patient Orientation for viewers' orientation letters", async () => {
    const pipeline = createIngest({ formats: ["dicom"], dicomModalities: ["DX"] });
    const xray: ManifestModality = { id: "xray", plugin: "ygg.image2d@1", formats: ["dicom"] };
    const [dx] = ctSeries("Doe^Jane", {
      slices: 1,
      size: 8,
      modality: "DX",
      patientOrientation: ["L", "F"],
    }).files;
    const { series } = await opened(pipeline, [xray], [file("chest.dcm", dx ?? ascii(""))]);
    const [only] = series as [ScannedSeries];
    const { meta } = await pipeline.prepare(only, 0, context(xray));
    expect(validate("urn:ygg:schema:data:entity-meta:1", meta).ok).toBe(true);
    expect(meta.dicom).toMatchObject({ patientOrientation: ["L", "F"] });
    expect(meta.dicom?.imageOrientationPatient).toBeUndefined();
  });
});

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

describe("whole-slide images", () => {
  const slideFile = (name: string) =>
    new Uint8Array(readFileSync(new URL(`../../deid/tests/slide/dicom/${name}`, import.meta.url)));
  const pathology: ManifestModality = {
    id: "he",
    plugin: "ygg.slide@1",
    name: "H&E",
    formats: ["tiff", "dicom"],
    deid: { profile: "ps3.15-basic", options: [] },
  };
  const slides = () => createIngest({ formats: ["tiff", "dicom"], dicomModalities: ["SM"] });

  it("groups a DICOM slide's levels, leaving out its label and overview", async () => {
    const pipeline = slides();
    const list = ["level-0.dcm", "level-1.dcm", "level-2.dcm", "label.dcm", "overview.dcm"].map(
      (name) => file(`PATH-77/${name}`, slideFile(name)),
    );
    const { series, rejected } = await opened(pipeline, [pathology], list);
    expect(rejected).toEqual([
      { file: 3, code: "slide-label" },
      { file: 4, code: "slide-label" },
    ]);
    expect(series).toHaveLength(1);
    const [slide] = series as [ScannedSeries];
    expect(slide.assets).toEqual([[0], [1], [2]]);
    expect(slide.riskFlags).toContain("slide");
    const prepared = await pipeline.prepare(slide, 1, context(pathology));
    expect(validate("urn:ygg:schema:data:entity-meta:1", prepared.meta).ok).toBe(true);
    expect(prepared.meta.slide).toEqual({
      width: 512,
      height: 384,
      levels: [{ width: 512, height: 384, tileWidth: 256, tileHeight: 256 }],
      mpp: 1,
      magnification: 20,
      container: "dicom",
    });
    const text = Buffer.from(prepared.bytes).toString("latin1");
    expect(
      ["Rossi", "Bianchi", "Ospedale", "barcode"].filter((word) => text.includes(word)),
    ).toEqual([]);
  });
});

describe("ultrasound", () => {
  const abdomen: ManifestModality = {
    id: "abdomen-us",
    plugin: "ygg.ultrasound@1",
    name: "Abdominal ultrasound",
    formats: ["dicom", "mp4", "webm"],
    deid: { profile: "ps3.15-basic", options: [] },
  };
  const ultrasound = () =>
    createIngest({
      formats: ["dicom", "mp4", "webm"],
      dicomModalities: ["US"],
      fileRiskFlags: { mp4: ["ultrasound"], webm: ["ultrasound"] },
    });
  const mp4 = new Uint8Array(
    readFileSync(new URL("../../deid/tests/video/frames.mp4", import.meta.url)),
  );

  it("keeps a cine loop's timing and calibrated regions, and hints at burned-in text", async () => {
    const pipeline = ultrasound();
    const { series, rejected } = await opened(
      pipeline,
      [abdomen],
      [
        file("US-1/cine.dcm", ultrasoundDicom("Rossi^Maria", { patientId: "US-1" })),
        file("US-1/still.dcm", ultrasoundDicom("Rossi^Maria", { patientId: "US-1", frames: 1 })),
        file("US-1/loop.mp4", mp4),
      ],
    );
    expect(rejected).toEqual([]);
    expect(series).toHaveLength(3);
    const [cine, still, movie] = series as [ScannedSeries, ScannedSeries, ScannedSeries];
    expect(cine.riskFlags).toEqual(["burned-in-annotation", "ultrasound"]);
    expect(movie.riskFlags).toEqual(["ultrasound", "video"]);
    expect(movie.modality).toBe("abdomen-us");

    const prepared = await pipeline.prepare(cine, 0, context(abdomen));
    expect(validate("urn:ygg:schema:data:entity-meta:1", prepared.meta).ok).toBe(true);
    const region = {
      x0: 0,
      y0: ULTRASOUND.band,
      x1: ULTRASOUND.width - 1,
      y1: ULTRASOUND.height - 1,
      spatialFormat: 1,
      dataType: 1,
      unitsX: 3,
      unitsY: 3,
      deltaX: ULTRASOUND.delta,
      deltaY: ULTRASOUND.delta,
    };
    expect(prepared.meta.dicom).toMatchObject({
      frames: 20,
      frameTime: ULTRASOUND.frameTime,
      ultrasoundRegions: [region],
    });
    expect(Buffer.from(prepared.bytes).toString("latin1")).not.toContain("Rossi");

    const stillMeta = (await pipeline.prepare(still, 0, context(abdomen))).meta.dicom;
    expect(stillMeta?.frameTime).toBeUndefined();
    expect(stillMeta?.ultrasoundRegions).toEqual([region]);
  });

  it("refuses DICOM of other modalities", async () => {
    const { rejected } = await opened(
      ultrasound(),
      [abdomen],
      [file("ct.dcm", mr("AX T1")[0] ?? ascii(""))],
    );
    expect(rejected).toEqual([{ file: 0, code: "format" }]);
  });
});

describe("surface meshes", () => {
  const dental: ManifestModality = {
    id: "scan",
    plugin: "ygg.mesh@1",
    name: "Intraoral scan",
    formats: ["stl", "ply", "obj"],
    deid: { profile: "strip-metadata" },
  };
  const meshes = () => createIngest({ formats: ["stl", "ply", "obj"], dicomModalities: [] });
  const cloud = ascii(
    "ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\n" +
      "property float z\nend_header\n0 0 0\n1 0 0\n0 1 0\n",
  );

  it("takes STL, PLY and OBJ as series of one mesh each, flagged, without their text", async () => {
    const pipeline = meshes();
    const { series, rejected } = await opened(
      pipeline,
      [dental],
      [
        file("PT-1/upper.stl", sphereStl("Scan of Rossi Maria 1956")),
        file("PT-1/colour.ply", spherePly("Rossi Maria, scanner SN 1234")),
        file("PT-1/face.obj", sphereObj("Rossi Maria")),
        file("PT-1/points.ply", cloud),
      ],
    );
    expect(rejected).toEqual([
      { file: 3, code: "mesh-format", detail: "The PLY has no faces (a point cloud?)" },
    ]);
    expect(series.map(({ format, riskFlags, modality }) => [format, riskFlags, modality])).toEqual([
      ["stl", ["surface"], "scan"],
      ["ply", ["surface"], "scan"],
      ["obj", ["surface"], "scan"],
    ]);
    const prepared = await Promise.all(
      series.map((one) => pipeline.prepare(one, 0, context(dental))),
    );
    const [stl, ply, obj] = prepared;
    // One vertex per distinct position, whatever the format.
    for (const { meta, bytes } of prepared) {
      expect(validate("urn:ygg:schema:data:entity-meta:1", meta).ok).toBe(true);
      expect(meta.mesh?.vertices).toBe(SPHERE.segments * (SPHERE.rings - 1) + 2);
      expect(meta.mesh?.faces).toBe(2 * SPHERE.segments * (SPHERE.rings - 1));
      expect(Buffer.from(bytes).toString("latin1")).not.toContain("Rossi");
    }
    expect(stl?.meta).toMatchObject({ format: "stl", mediaType: "model/stl" });
    expect(stl?.meta.mesh?.encoding).toBe("binary");
    expect(ply?.meta.mesh).toMatchObject({ colors: true, encoding: "ascii" });
    expect(obj?.meta).toMatchObject({ format: "obj", mediaType: "model/obj" });
    const [min, max] = [stl?.meta.mesh?.min ?? [], stl?.meta.mesh?.max ?? []];
    expect(max[1]).toBeCloseTo(SPHERE.centre[1] + SPHERE.radius, 4);
    expect(min[1]).toBeCloseTo(SPHERE.centre[1] - SPHERE.radius, 4);

    const [review] = await pipeline.review(series[0] as ScannedSeries, context(dental));
    expect(review?.changes).toEqual([{ field: "header", action: "Z" }]);
    const described = await pipeline.describe(series[1] as ScannedSeries, context(dental));
    expect(described.receipt.riskFlags).toEqual(["surface"]);
    expect(described.receipt.profile.id).toBe("strip-metadata");
  });
});

describe("signals", () => {
  const ecg: ManifestModality = {
    id: "ecg",
    plugin: "ygg.signal@1",
    name: "ECG",
    formats: ["dicom", "edf", "wfdb"],
  };

  it("takes a WFDB record, an EDF and DICOM waveforms, a recording per series", async () => {
    const pipeline = createIngest({
      formats: ["dicom", "edf", "wfdb"],
      dicomModalities: ["ECG", "EEG"],
      seriesPerInstance: true,
    });
    const record = ecgWfdb({ record: "rossi_maria" });
    const odd = new Uint8Array(record.header);
    const { series, rejected } = await opened(
      pipeline,
      [ecg],
      [
        file("PT-1/rossi_maria.hea", record.header),
        file("PT-1/rossi_maria.dat", record.data),
        file("PT-1/night.edf", eegEdf("Rossi Maria")),
        file("PT-1/ecg1.dcm", ecgDicom("Rossi^Maria", { patientId: "PT-1" })),
        file("PT-1/ecg2.dcm", ecgDicom("Rossi^Maria", { patientId: "PT-1" })),
        file("PT-2/lonely.dat", record.data),
        file("PT-3/missing.hea", odd),
        file("PT-4/multi.hea", ascii("multi/2 2 360 7200\n")),
      ],
    );
    expect(rejected).toEqual([
      { file: 5, code: "wfdb-data" },
      { file: 6, code: "wfdb-data" },
      { file: 7, code: "signal-format", detail: "Multi-segment WFDB records are not read" },
    ]);
    expect(series.map(({ format, assets, modality }) => [format, assets, modality])).toEqual([
      ["dicom", [[3]], "ecg"],
      ["dicom", [[4]], "ecg"],
      ["wfdb", [[0], [1]], "ecg"],
      ["edf", [[2]], "ecg"],
    ]);
    const wfdb = series[2] as ScannedSeries;
    const [header, data] = await Promise.all(
      [0, 1].map((i) => pipeline.prepare(wfdb, i, context(ecg))),
    );
    expect(header?.meta).toEqual({
      kind: "asset",
      format: "wfdb",
      mediaType: "text/plain",
      signal: {
        container: "wfdb",
        role: "header",
        file: "record.hea",
        duration: 10,
        channels: [
          { label: "MLII", unit: "mV", rate: 360, samples: 3600 },
          { label: "V5", unit: "mV", rate: 360, samples: 3600 },
        ],
      },
    });
    expect(Buffer.from(header?.bytes ?? new ArrayBuffer(0)).toString("latin1")).toMatch(
      /^record 2 360 3600\n/,
    );
    expect(data?.meta.signal).toEqual({ container: "wfdb", role: "data", file: "record.dat" });
    expect(new Uint8Array(data?.bytes ?? new ArrayBuffer(0))).toEqual(record.data);
    for (const prepared of [header, data]) {
      expect(validate("urn:ygg:schema:data:entity-meta:1", prepared?.meta).ok).toBe(true);
    }

    const edf = await pipeline.prepare(series[3] as ScannedSeries, 0, context(ecg));
    expect(edf.meta.signal).toMatchObject({ container: "edf", duration: 10 });
    expect(Buffer.from(edf.bytes).toString("latin1")).not.toContain("Rossi");
    const dicom = await pipeline.prepare(series[0] as ScannedSeries, 0, context(ecg));
    expect(dicom.meta.signal).toMatchObject({ container: "dicom", duration: 10 });
    expect(
      dicom.meta.signal && "channels" in dicom.meta.signal && dicom.meta.signal.channels[1],
    ).toEqual({
      label: "II",
      unit: "uV",
      rate: 500,
      samples: 5000,
    });
    expect(validate("urn:ygg:schema:data:entity-meta:1", dicom.meta).ok).toBe(true);

    const reviews = await pipeline.review(wfdb, context(ecg));
    expect(reviews.map(({ files, changes }) => [files, changes.map(({ field }) => field)])).toEqual(
      [
        [
          ["PT-1/rossi_maria.hea"],
          ["record name", "base time and date", "comments", "signal file names"],
        ],
        [["PT-1/rossi_maria.dat"], []],
      ],
    );
    const described = await pipeline.describe(series[3] as ScannedSeries, context(ecg));
    expect(described.receipt.riskFlags).toEqual([]);
  });
});

describe("pixel privacy tools", () => {
  const entries: ManifestModality[] = [
    { id: "us", plugin: "ygg.ultrasound@1", formats: ["dicom"], deid: { profile: "ps3.15-basic" } },
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      formats: ["png", "jpeg", "heic"],
      deid: { profile: "strip-metadata" },
    },
  ];
  const heic = new Uint8Array(
    readFileSync(new URL("../../deid/tests/heic/photo.heic", import.meta.url)),
  );
  const pipelines = () => ({
    us: createIngest({ formats: ["dicom"], dicomModalities: ["US"] }),
    photos: createIngest({ formats: ["png", "jpeg", "heic"], dicomModalities: [] }),
  });

  it("previews a DICOM series' first frame", async () => {
    const { us } = pipelines();
    const { series } = await opened(
      us,
      [entries[0] as ManifestModality],
      [file("US-1/cine.dcm", ultrasoundDicom("Rossi^Maria", { patientId: "US-1", frames: 3 }))],
    );
    const [cine] = series as [ScannedSeries];
    expect(cine.pixels).toBe(true);
    const preview = await us.preview(cine, 0);
    expect([preview.width, preview.height]).toEqual([ULTRASOUND.width, ULTRASOUND.height]);
    const rgba = new Uint8Array(preview.rgba);
    // The white band of "burned-in text" is the brightest; the window is the frame's range.
    expect(Array.from(rgba.subarray(0, 4))).toEqual([255, 255, 255, 255]);
  });

  it("takes HEIC photos without their metadata", async () => {
    const { photos } = pipelines();
    const { series, rejected } = await opened(
      photos,
      [entries[1] as ManifestModality],
      [file("P-1/IMG_0001.HEIC", heic)],
    );
    expect(rejected).toEqual([]);
    const photo = byLabel(series, "IMG_0001.HEIC");
    expect(photo).toMatchObject({ format: "heic", riskFlags: ["photo"], pixels: true });
    const entry = entries[1] as ManifestModality;
    const prepared = await photos.prepare(photo, 0, context(entry));
    expect(prepared.meta).toEqual({
      kind: "asset",
      format: "heic",
      mediaType: "image/heic",
      image: { width: 64, height: 48 },
    });
    expect(Buffer.from(prepared.bytes).toString("latin1")).not.toContain("Rossi");
    const [review] = await photos.review(photo, context(entry));
    expect(review?.changes.map(({ field }) => field)).toEqual(["Exif", "XMP"]);
  });

  it("previews nothing of series without pictures", async () => {
    const pipeline = volume();
    const { series } = await opened(pipeline, [brain], [file("x/v.nii", niftiVolume(4, 4, 2))]);
    const [nifti] = series as [ScannedSeries];
    expect(nifti.pixels).toBeUndefined();
    await expect(pipeline.preview(nifti, 0)).rejects.toMatchObject({ code: "no-preview" });
  });
});
