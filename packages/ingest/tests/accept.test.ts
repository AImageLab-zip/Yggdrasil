import { ctSeries, niftiVolume, photoPng } from "@yggdrasil/scripts/synthetic";
import { describe, expect, it } from "vitest";
import { acceptRules, dicomModality, isDicomdir, isHeic, isMp4 } from "../src/accept.ts";

const ascii = (text: string) => new TextEncoder().encode(text);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** An element header: tag, then (explicit VR) the VR and its length field. */
function element(group: number, number: number, vr: string | null, length: number): Uint8Array {
  const long = vr === null || ["OB", "SQ", "UN", "UT"].includes(vr);
  const out = new Uint8Array(vr === null ? 8 : long ? 12 : 8);
  const view = new DataView(out.buffer);
  view.setUint16(0, group, true);
  view.setUint16(2, number, true);
  if (vr === null) view.setUint32(4, length, true);
  else {
    out.set(ascii(vr), 4);
    if (long) view.setUint32(8, length, true);
    else view.setUint16(6, length, true);
  }
  return out;
}

/** A Part 10 file: preamble, meta with the transfer syntax, then `dataset`. */
function part10(syntax: string, dataset: Uint8Array): Uint8Array {
  const uid = syntax.length % 2 ? `${syntax}\0` : syntax;
  return concat(
    new Uint8Array(128),
    ascii("DICM"),
    element(0x0002, 0x0010, "UI", uid.length),
    ascii(uid),
    dataset,
  );
}

const probe = (name: string, head: Uint8Array) => ({ name, size: head.length, head });

describe("dicomModality", () => {
  it("reads Modality from a synthetic series", () => {
    expect(dicomModality(ctSeries("P", { slices: 1 }).files[0] as Uint8Array)).toBe("CT");
    const mr = ctSeries("P", { slices: 1, modality: "MR" }).files[0] as Uint8Array;
    expect(dicomModality(mr)).toBe("MR");
  });

  it("skips undefined-length sequences and items before Modality", () => {
    const sequence = concat(
      element(0x0008, 0x0051, "SQ", 0xffff_ffff),
      element(0xfffe, 0xe000, null, 0xffff_ffff),
      element(0x0010, 0x0020, "LO", 4),
      ascii("X-01"),
      element(0xfffe, 0xe00d, null, 0),
      element(0xfffe, 0xe0dd, null, 0),
    );
    const file = part10(
      "1.2.840.10008.1.2.1",
      concat(sequence, element(0x0008, 0x0060, "CS", 2), ascii("MR")),
    );
    expect(dicomModality(file)).toBe("MR");
  });

  it("reads implicit VR data sets and tells when there is no Modality", () => {
    const implicit = concat(element(0x0008, 0x0060, null, 2), ascii("DX"));
    expect(dicomModality(part10("1.2.840.10008.1.2", implicit))).toBe("DX");
    const none = concat(element(0x0010, 0x0010, "PN", 2), ascii("A "));
    expect(dicomModality(part10("1.2.840.10008.1.2.1", none))).toBeNull();
    expect(dicomModality(part10("1.2.840.10008.1.2.1.99", none))).toBeUndefined();
    expect(dicomModality(ascii("not DICOM"))).toBeUndefined();
  });
});

describe("acceptRules", () => {
  const volume = acceptRules({
    formats: ["dicom", "nifti", "nrrd"],
    dicomModalities: ["CT", "MR"],
  });
  const image2d = acceptRules({ formats: ["dicom", "png", "jpeg"], dicomModalities: ["DX"] });
  const accepts = (rules: typeof volume, name: string, head: Uint8Array) =>
    rules.find((rule) => rule.matches(probe(name, head)))?.format;

  it("routes DICOM by its Modality", () => {
    const ct = ctSeries("P", { slices: 1 }).files[0] as Uint8Array;
    const dx = ctSeries("P", { slices: 1, modality: "DX" }).files[0] as Uint8Array;
    expect(accepts(volume, "a.dcm", ct)).toBe("dicom");
    expect(accepts(image2d, "a.dcm", ct)).toBeUndefined();
    expect(accepts(image2d, "b", dx)).toBe("dicom");
    expect(accepts(volume, "b", dx)).toBeUndefined();
  });

  it("recognizes NIfTI, NRRD, PNG and JPEG", () => {
    expect(accepts(volume, "x.nii", niftiVolume(4, 4, 2))).toBe("nifti");
    expect(accepts(volume, "x.nii.gz", new Uint8Array([0x1f, 0x8b, 8]))).toBe("nifti");
    expect(accepts(volume, "x.gz", new Uint8Array([0x1f, 0x8b, 8]))).toBeUndefined();
    expect(accepts(volume, "x.nhdr", ascii("NRRD0004\n"))).toBe("nrrd");
    expect(accepts(volume, "x.raw.gz", new Uint8Array([0x1f, 0x8b]))).toBe("nrrd");
    expect(accepts(image2d, "x.png", photoPng(4, 4))).toBe("png");
    expect(accepts(image2d, "x.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(accepts(image2d, "notes.txt", ascii("hello"))).toBeUndefined();
  });
});

describe("HEIC and MP4 file type boxes", () => {
  const ftyp = (major: string, ...compatible: string[]) => {
    const out = new Uint8Array(16 + 4 * compatible.length);
    new DataView(out.buffer).setUint32(0, out.length);
    out.set(ascii(`ftyp${major}`), 4);
    compatible.forEach((brand, i) => {
      out.set(ascii(brand), 16 + 4 * i);
    });
    return out;
  };
  const probe = (head: Uint8Array) => ({ name: "IMG_0001.HEIC", size: 4096, head });

  it("tells HEIC stills from videos and other HEIF files", () => {
    const iphone = ftyp("heic", "mif1", "miaf", "MiHB", "heic");
    const magick = ftyp("heic", "mif1", "heic", "miaf");
    const avif = ftyp("avif", "mif1", "miaf");
    const movie = ftyp("isom", "iso2", "avc1", "mp41");
    expect([iphone, magick, avif, movie].map(isHeic)).toEqual([true, true, false, false]);
    expect([iphone, magick, avif, movie].map((head) => isMp4(probe(head)))).toEqual([
      false,
      false,
      false,
      true,
    ]);
    const [heic] = acceptRules({ formats: ["heic"], dicomModalities: [] });
    expect(heic?.matches(probe(iphone))).toBe(true);
    expect(heic?.matches(probe(new Uint8Array(8)))).toBe(false);
  });
});

describe("isDicomdir", () => {
  const meta = (sopClass: string) => {
    const uid = sopClass.length % 2 ? `${sopClass}\0` : sopClass;
    const syntax = "1.2.840.10008.1.2.1\0";
    return concat(
      new Uint8Array(128),
      ascii("DICM"),
      element(0x0002, 0x0002, "UI", uid.length),
      ascii(uid),
      element(0x0002, 0x0010, "UI", syntax.length),
      ascii(syntax),
      element(0x0004, 0x1130, "CS", 2),
      ascii("CD"),
    );
  };

  it("knows a media's index of its files by its SOP class", () => {
    expect(isDicomdir(meta("1.2.840.10008.1.3.10"))).toBe(true);
  });

  it("is no image, and an image is no DICOMDIR", () => {
    expect(isDicomdir(meta("1.2.840.10008.5.1.4.1.1.2"))).toBe(false);
    expect(isDicomdir(meta("1.2.840.10008.1.3.100"))).toBe(false);
    expect(isDicomdir(ctSeries("P", { slices: 1 }).files[0] as Uint8Array)).toBe(false);
    expect(isDicomdir(ascii("not dicom at all"))).toBe(false);
  });

  it("is taken by no plugin, though it has no Modality to refuse it by", () => {
    const [dicom] = acceptRules({ formats: ["dicom"], dicomModalities: ["CT"] });
    const probe = (head: Uint8Array) => ({ name: "DICOMDIR", size: head.length, head });
    expect(dicom?.matches(probe(meta("1.2.840.10008.1.3.10")))).toBe(false);
    // The same file with an image's SOP class is undecided: the plugin reads its Modality.
    expect(dicom?.matches(probe(meta("1.2.840.10008.5.1.4.1.1.2")))).toBe(true);
  });
});
