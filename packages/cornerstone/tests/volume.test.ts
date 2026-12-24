import { gzipSync } from "node:zlib";
import type { ViewerAsset } from "@yggdrasil/plugin-api";
import {
  type CtPlane,
  ctPosition,
  ORIENTATION_PHANTOM,
  orientationPhantom,
  orientationPhantomValue,
} from "@yggdrasil/scripts/synthetic";
import type { VolumeGeometry } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import { dicomVolume, indexToWorld, type Vec3, worldToIndex } from "../src/geometry.ts";
import { readVolumeFile, type VolumeData, VolumeFileError, voxelRange } from "../src/volumeFile.ts";

/** The phantom's markers in LPS: right is −x, anterior −y, superior +z. */
const MARKERS: [string, Vec3, number][] = [
  ["right", [-35, 0, 0], ORIENTATION_PHANTOM.right],
  ["anterior", [0, -35, 0], ORIENTATION_PHANTOM.anterior],
  ["superior", [0, 0, 35], ORIENTATION_PHANTOM.superior],
  ["body", [20, 20, -20], ORIENTATION_PHANTOM.body],
  ["outside", [0, 0, -75], 0],
];

/** The voxel nearest to an LPS position. */
function valueAt({ geometry, scalars }: VolumeData, world: Vec3): number {
  const [i, j, k] = worldToIndex(geometry, world).map(Math.round) as [number, number, number];
  const [nx, ny, nz] = geometry.dimensions;
  expect(i >= 0 && j >= 0 && k >= 0 && i < nx && j < ny && k < nz, `${world} inside`).toBe(true);
  return scalars[i + nx * (j + ny * k)] ?? Number.NaN;
}

function expectMarkers(volume: VolumeData) {
  for (const [name, world, value] of MARKERS) expect(valueAt(volume, world), name).toBe(value);
}

const close = (actual: readonly number[], expected: readonly number[]) =>
  expected.forEach((value, i) => {
    expect(actual[i]).toBeCloseTo(value, 4);
  });

/** The same image as a NIfTI-2 file: header fields widened, voxels copied. */
function toNifti2(nifti1: Uint8Array): Uint8Array {
  const v1 = new DataView(nifti1.buffer, nifti1.byteOffset, nifti1.byteLength);
  const voxOffset = v1.getFloat32(108, true);
  const voxels = nifti1.subarray(voxOffset);
  const out = new Uint8Array(544 + voxels.length);
  const v2 = new DataView(out.buffer);
  v2.setInt32(0, 540, true);
  out.set([0x6e, 0x2b, 0x32, 0, 0x0d, 0x0a, 0x1a, 0x0a], 4);
  v2.setInt16(12, v1.getInt16(70, true), true);
  v2.setInt16(14, v1.getInt16(72, true), true);
  for (let i = 0; i < 8; i++) {
    v2.setBigInt64(16 + 8 * i, BigInt(v1.getInt16(40 + 2 * i, true)), true);
    v2.setFloat64(104 + 8 * i, v1.getFloat32(76 + 4 * i, true), true);
  }
  v2.setBigInt64(168, 544n, true);
  v2.setFloat64(176, v1.getFloat32(112, true), true);
  v2.setInt32(344, v1.getInt16(252, true), true);
  v2.setInt32(348, v1.getInt16(254, true), true);
  for (let i = 0; i < 6; i++) v2.setFloat64(352 + 8 * i, v1.getFloat32(256 + 4 * i, true), true);
  for (let i = 0; i < 12; i++) v2.setFloat64(400 + 8 * i, v1.getFloat32(280 + 4 * i, true), true);
  v2.setInt32(500, v1.getUint8(123), true);
  out.set(voxels, 544);
  return out;
}

/** The orientation phantom as an attached NRRD in `space`, sampled on the NIfTI grid's axes. */
function phantomNrrd(space: "RAS" | "LPS", encoding: "raw" | "gzip" | "text" | "hex"): Uint8Array {
  const dims = [41, 37, 33] as const;
  // LPS steps: i towards the patient's left, j anterior, k superior.
  const steps: Vec3[] = [
    [3, 0, 0],
    [0, -4, 0],
    [0, 0, 5],
  ];
  const origin: Vec3 = [-60, 72, -80];
  const toSpace = (v: Vec3): Vec3 => (space === "RAS" ? [-v[0], -v[1], v[2]] : v);
  const values: number[] = [];
  for (let k = 0; k < dims[2]; k++) {
    for (let j = 0; j < dims[1]; j++) {
      for (let i = 0; i < dims[0]; i++) {
        const at = [0, 1, 2].map(
          (a) =>
            (origin[a] ?? 0) +
            i * (steps[0]?.[a] ?? 0) +
            j * (steps[1]?.[a] ?? 0) +
            k * (steps[2]?.[a] ?? 0),
        ) as unknown as Vec3;
        values.push(orientationPhantomValue(at));
      }
    }
  }
  const vector = (v: Vec3) => `(${toSpace(v).join(",")})`;
  const header = [
    "NRRD0004",
    "# a comment",
    "type: short",
    "dimension: 3",
    `space: ${space === "RAS" ? "right-anterior-superior" : "left-posterior-superior"}`,
    `sizes: ${dims.join(" ")}`,
    `space directions: ${steps.map(vector).join(" ")}`,
    "kinds: domain domain domain",
    `endian: big`,
    `encoding: ${encoding}`,
    `space origin: ${vector(origin)}`,
    "",
    "",
  ].join("\n");
  let data: Uint8Array;
  if (encoding === "text") data = new TextEncoder().encode(values.join(" "));
  else {
    data = new Uint8Array(values.length * 2);
    const view = new DataView(data.buffer);
    values.forEach((value, i) => {
      view.setInt16(2 * i, value, false);
    });
    if (encoding === "gzip") data = gzipSync(data);
    if (encoding === "hex") {
      data = new TextEncoder().encode(
        Buffer.from(data)
          .toString("hex")
          .replace(/(.{64})/g, "$1\n"),
      );
    }
  }
  const out = new Uint8Array(header.length + data.length);
  out.set(new TextEncoder().encode(header));
  out.set(data, header.length);
  return out;
}

describe("readVolumeFile: NIfTI (volume-v1 §4)", () => {
  it("maps the sform phantom (LAS storage) to patient space", async () => {
    const volume = await readVolumeFile(orientationPhantom("sform-las"), "nifti");
    expect(volume.geometry.dimensions).toEqual([41, 37, 33]);
    close(volume.geometry.spacing, [3, 4, 5]);
    // i runs right to left (+x in LPS), j posterior to anterior (−y): a left-handed frame, kept.
    close(volume.geometry.direction.flat(), [1, 0, 0, 0, -1, 0, 0, 0, 1]);
    close(volume.geometry.origin, [-60, 72, -80]);
    expect(volume.scalars).toBeInstanceOf(Int16Array);
    expectMarkers(volume);
  });

  it("maps the qform phantom (RPS storage, qfac −1) to the same positions", async () => {
    const volume = await readVolumeFile(orientationPhantom("qform-rps"), "nifti");
    close(volume.geometry.direction.flat(), [-1, 0, 0, 0, 1, 0, 0, 0, 1]);
    close(volume.geometry.origin, [60, -72, -80]);
    expectMarkers(volume);
  });

  it("reads gzipped and NIfTI-2 files", async () => {
    expectMarkers(await readVolumeFile(gzipSync(orientationPhantom("sform-las")), "nifti"));
    expectMarkers(await readVolumeFile(toNifti2(orientationPhantom("qform-rps")), "nifti"));
    expectMarkers(
      await readVolumeFile(gzipSync(toNifti2(orientationPhantom("sform-las"))), "nifti"),
    );
  });

  it("prefers the sform even when the qform code is higher", async () => {
    const file = orientationPhantom("sform-las");
    const view = new DataView(file.buffer);
    // A qform (code 2) that would mirror x: the spec takes the sform (code 1) all the same.
    view.setInt16(252, 2, true);
    view.setFloat32(256, 0, true);
    view.setFloat32(76, -1, true);
    expectMarkers(await readVolumeFile(file, "nifti"));
  });

  it("falls back to pixdim without a transform, and scales metres and micrometres", async () => {
    const file = orientationPhantom("sform-las");
    const view = new DataView(file.buffer);
    view.setInt16(254, 0, true);
    const plain = await readVolumeFile(file.slice(), "nifti");
    close(plain.geometry.direction.flat(), [-1, 0, 0, 0, -1, 0, 0, 0, 1]);
    close(plain.geometry.origin, [0, 0, 0]);
    close(plain.geometry.spacing, [3, 4, 5]);
    view.setInt16(254, 1, true);
    file[123] = 1; // metres
    const metres = await readVolumeFile(file.slice(), "nifti");
    close(metres.geometry.spacing, [3000, 4000, 5000]);
    file[123] = 3; // micrometres
    close((await readVolumeFile(file, "nifti")).geometry.origin, [-0.06, 0.072, -0.08]);
  });

  it("applies scl_slope and scl_inter", async () => {
    const file = orientationPhantom("sform-las");
    const view = new DataView(file.buffer);
    view.setFloat32(112, 2, true);
    view.setFloat32(116, -5, true);
    const volume = await readVolumeFile(file, "nifti");
    expect(valueAt(volume, [-35, 0, 0])).toBe(2 * ORIENTATION_PHANTOM.right - 5);
    view.setFloat32(112, 0.5, true);
    const half = await readVolumeFile(file, "nifti");
    expect(half.scalars).toBeInstanceOf(Float32Array);
    expect(valueAt(half, [-35, 0, 0])).toBe(ORIENTATION_PHANTOM.right / 2 - 5);
  });

  it("refuses sheared affines, unknown datatypes and truncated voxels", async () => {
    const sheared = orientationPhantom("sform-las");
    new DataView(sheared.buffer).setFloat32(284, 1, true);
    await expect(readVolumeFile(sheared, "nifti")).rejects.toMatchObject({ code: "geometry" });
    const complex = orientationPhantom("sform-las");
    new DataView(complex.buffer).setInt16(70, 32, true);
    await expect(readVolumeFile(complex, "nifti")).rejects.toMatchObject({ code: "unsupported" });
    await expect(
      readVolumeFile(orientationPhantom("sform-las").subarray(0, 1000), "nifti"),
    ).rejects.toBeInstanceOf(VolumeFileError);
  });
});

/** A 3×2×2 int16 NIfTI-1 file without a transform (pixdim spacing), of either byte order. */
function tinyNifti(values: readonly number[], little: boolean): Uint8Array<ArrayBuffer> {
  const file = new Uint8Array(352 + 2 * values.length);
  const view = new DataView(file.buffer);
  view.setInt32(0, 348, little);
  for (const [i, n] of [3, 3, 2, 2, 1, 1, 1, 1].entries()) view.setInt16(40 + 2 * i, n, little);
  view.setInt16(70, 4, little); // int16
  view.setInt16(72, 16, little);
  for (let i = 0; i < 8; i++) view.setFloat32(76 + 4 * i, 1, little);
  view.setFloat32(108, 352, little);
  file.set([0x6e, 0x2b, 0x31, 0], 344); // "n+1"
  for (const [i, value] of values.entries()) view.setInt16(352 + 2 * i, value, little);
  return file;
}

describe("readVolumeFile: gzipped NIfTI", () => {
  const values = [-1000, 0, 1, 2, 3, 400, -5, 6, 7, 8, 9, 32767];

  it("inflates the voxels into a buffer of their own, in either byte order", async () => {
    for (const little of [true, false]) {
      const volume = await readVolumeFile(gzipSync(tinyNifti(values, little)), "nifti");
      expect(volume.scalars).toBeInstanceOf(Int16Array);
      expect([...volume.scalars]).toEqual(values);
      // What the worker transfers to the page is the voxels alone, not the file around them.
      expect(volume.scalars.byteOffset).toBe(0);
      expect(volume.scalars.buffer.byteLength).toBe(2 * values.length);
      expect(volume).toEqual(await readVolumeFile(tinyNifti(values, little), "nifti"));
    }
  });

  it("scales a gzipped file's voxels as float32", async () => {
    const file = tinyNifti(values, true);
    new DataView(file.buffer).setFloat32(112, 0.5, true);
    const volume = await readVolumeFile(gzipSync(file), "nifti");
    expect(volume.scalars).toBeInstanceOf(Float32Array);
    expect([...volume.scalars]).toEqual(values.map((value) => value * 0.5));
  });

  it("refuses a gzip stream that ends before the voxels do", async () => {
    const file = tinyNifti(values, true).subarray(0, 352 + 10);
    await expect(readVolumeFile(gzipSync(file), "nifti")).rejects.toMatchObject({
      code: "format",
    });
  });
});

describe("voxelRange", () => {
  it("is the smallest and largest value, NaNs ignored", () => {
    expect(voxelRange(Int16Array.from([3, -7, 12, 0])).range).toEqual([-7, 12]);
    expect(voxelRange(Float32Array.from([Number.NaN, 2.5, -1, Number.NaN])).range).toEqual([
      -1, 2.5,
    ]);
    expect(voxelRange(new Uint8Array()).range).toEqual([
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]);
  });

  it("opens on the 1st to 99th percentile, which a few outliers do not stretch", () => {
    // 0 to 999 once each, and one voxel at 60 000 (a hot spot).
    const values = Float32Array.from({ length: 1001 }, (_, i) => (i === 1000 ? 60_000 : i));
    const { range, window } = voxelRange(values);
    expect(range).toEqual([0, 60_000]);
    expect(window[0]).toBe(10);
    expect(window[1]).toBe(990);
    // A flat image keeps its range.
    expect(voxelRange(Float32Array.from([5, 5, 5])).window).toEqual([5, 5]);
  });

  it("opens a CT on its range, which metal does not stretch", () => {
    expect(voxelRange(Int16Array.from([-1000, -50, 1200, 2400]))).toMatchObject({
      window: [-1000, 2400],
      hounsfield: true,
    });
    expect(voxelRange(Int16Array.from([-1000, -50, 1200, 25_704]))).toMatchObject({
      range: [-1000, 25_704],
      window: [-1000, 3095],
    });
  });
});

describe("readVolumeFile: NRRD (volume-v1 §5)", () => {
  it.each([
    ["RAS", "raw"],
    ["LPS", "gzip"],
    ["RAS", "text"],
    ["LPS", "hex"],
  ] as const)("maps a %s phantom (%s, big-endian) to patient space", async (space, encoding) => {
    const volume = await readVolumeFile(phantomNrrd(space, encoding), "nrrd");
    close(volume.geometry.direction.flat(), [1, 0, 0, 0, -1, 0, 0, 0, 1]);
    close(volume.geometry.origin, [-60, 72, -80]);
    expectMarkers(volume);
  });

  it("refuses other spaces and detached headers", async () => {
    const text = new TextDecoder().decode(phantomNrrd("LPS", "raw").subarray(0, 300));
    const other = new TextEncoder().encode(
      `${text.split("\n\n")[0]?.replace("left-posterior-superior", "scanner-xyz")}\n\n`,
    );
    await expect(readVolumeFile(other, "nrrd")).rejects.toMatchObject({ code: "unsupported" });
    const detached = new TextEncoder().encode("NRRD0004\ntype: short\ndata file: x.raw\n\n");
    await expect(readVolumeFile(detached, "nrrd")).rejects.toMatchObject({ code: "unsupported" });
  });
});

describe("dicomVolume (volume-v1 §3)", () => {
  const SLICES = 6;
  const series = (plane: CtPlane, edit?: (slice: number, dicom: Dicom) => Dicom) =>
    [3, 0, 5, 1, 4, 2].map((slice): ViewerAsset => {
      const first = ctPosition(0, 0, slice, { size: 8, slices: SLICES, plane });
      const right = ctPosition(1, 0, slice, { size: 8, slices: SLICES, plane });
      const down = ctPosition(0, 1, slice, { size: 8, slices: SLICES, plane });
      const iop = [...right, ...down].map((v, i) => (v - (first[i % 3] ?? 0)) / 4);
      const dicom: Dicom = {
        rows: 8,
        columns: 8,
        imagePositionPatient: [...first],
        imageOrientationPatient: iop as [number, number, number, number, number, number],
        pixelSpacing: [4, 4],
        instanceNumber: 6 - slice,
      };
      return {
        id: `slice-${slice}`,
        meta: {
          kind: "asset",
          format: "dicom",
          mediaType: "application/dicom",
          dicom: edit ? edit(slice, dicom) : dicom,
        },
      };
    });

  it.each(["axial", "coronal", "sagittal"] as const)(
    "lays out a shuffled %s series by position, ignoring Instance Number",
    (plane) => {
      const volume = dicomVolume(series(plane));
      if (!volume.ok) throw new Error(volume.reason);
      expect(volume.order).toEqual([0, 1, 2, 3, 4, 5].map((s) => `slice-${s}`));
      const { geometry } = volume;
      expect(geometry.dimensions).toEqual([8, 8, SLICES]);
      close(geometry.spacing, [4, 4, 5]);
      // Every voxel lands where the series put its pixel.
      for (const [i, j, k] of [
        [0, 0, 0],
        [7, 3, 5],
        [2, 6, 1],
      ] as const) {
        close(
          indexToWorld(geometry as VolumeGeometry, [i, j, k]),
          ctPosition(i, j, k, { size: 8, slices: SLICES, plane }),
        );
      }
    },
  );

  it("refuses series that are not one regular volume", () => {
    const reason = (assets: ViewerAsset[]) => {
      const volume = dicomVolume(assets);
      return volume.ok ? "ok" : volume.reason;
    };
    expect(reason(series("axial", (s, d) => (s === 2 ? { ...d, rows: 9 } : d)))).toBe(
      "inconsistent",
    );
    expect(
      reason(
        series("axial", (s, d) => (s === 2 ? { ...d, imagePositionPatient: [-14, -14, -10] } : d)),
      ),
    ).toBe("several-volumes");
    expect(
      reason(
        series("axial", (s, d) => (s === 5 ? { ...d, imagePositionPatient: [-14, -14, 20] } : d)),
      ),
    ).toBe("irregular");
    // A gantry tilt: positions drift in-plane.
    expect(
      reason(
        series("axial", (s, d) => ({
          ...d,
          imagePositionPatient: [-14, -14 + s, (s - 3) * 5],
        })),
      ),
    ).toBe("irregular");
    expect(reason(series("axial", (_, d) => ({ ...d, frames: 4 })))).toBe("multi-frame");
    expect(reason(series("axial", (_, { imagePositionPatient, ...d }) => d))).toBe("missing");
  });

  /** The series' slices as the frames of multi-frame instances holding `instances`' slices. */
  const multiFrame = (plane: CtPlane, instances: number[][]) => {
    const slices = new Map(series(plane).map((asset) => [asset.id, asset.meta.dicom as Dicom]));
    return instances.map((held, n): ViewerAsset => {
      const { imagePositionPatient, ...shared } = slices.get(`slice-${held[0]}`) as Dicom;
      const framePositions = held.map(
        (slice) => slices.get(`slice-${slice}`)?.imagePositionPatient as [number, number, number],
      );
      return {
        id: `instance-${n}`,
        meta: {
          kind: "asset",
          format: "dicom",
          mediaType: "application/dicom",
          dicom: {
            ...shared,
            frames: held.length,
            framePositions: framePositions as Dicom["framePositions"],
          },
        },
      };
    });
  };

  it.each(["axial", "coronal", "sagittal"] as const)(
    "lays out the frames of multi-frame %s instances as the single-frame series",
    (plane) => {
      const single = dicomVolume(series(plane));
      const multi = dicomVolume(
        multiFrame(plane, [
          [4, 1],
          [5, 0, 3, 2],
        ]),
      );
      if (!single.ok || !multi.ok) throw new Error("not a volume");
      expect(multi.geometry).toEqual(single.geometry);
      expect(multi.slices).toEqual([
        { assetId: "instance-1", frame: 2 },
        { assetId: "instance-0", frame: 2 },
        { assetId: "instance-1", frame: 4 },
        { assetId: "instance-1", frame: 3 },
        { assetId: "instance-0", frame: 1 },
        { assetId: "instance-1", frame: 1 },
      ]);
      expect(multi.order).toEqual(multi.slices.map(({ assetId }) => assetId));
    },
  );

  it("takes a one-slice volume's spacing from its Slice Thickness", () => {
    const [one] = multiFrame("axial", [[2]]);
    if (!one?.meta.dicom) throw new Error("no asset");
    const thick = {
      ...one,
      meta: { ...one.meta, dicom: { ...one.meta.dicom, sliceThickness: 2.5 } },
    };
    const volume = dicomVolume([thick]);
    expect(volume.ok && volume.geometry.spacing).toEqual([4, 4, 2.5]);
    expect(volume.ok && volume.slices).toEqual([{ assetId: "instance-0" }]);
    const plain = dicomVolume(series("axial").slice(0, 1));
    expect(plain.ok && plain.geometry.spacing).toEqual([4, 4, 1]);
  });

  it("refuses multi-frame instances whose positions do not match their frames", () => {
    const [instance] = multiFrame("axial", [[0, 1, 2]]);
    if (!instance?.meta.dicom) throw new Error("no asset");
    const short = {
      ...instance,
      meta: { ...instance.meta, dicom: { ...instance.meta.dicom, frames: 4 } },
    };
    expect(dicomVolume([short])).toEqual({ ok: false, reason: "multi-frame" });
  });
});

type Dicom = NonNullable<ViewerAsset["meta"]["dicom"]>;
