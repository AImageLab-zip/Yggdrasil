import { createIntl } from "react-intl";
import { describe, expect, it } from "vitest";
import messages from "../i18n/en.json";
import {
  countKinds,
  kindOfPlugin,
  mayBeAnonymized,
  unsupported,
  unsupportedText,
} from "./supported.ts";

const DICOM = { standard: { name: "DICOM", edition: "2026c" } } as never;
const FILE = { profile: { id: "strip-metadata", version: 1 } } as never;

describe("what Anonymize supports", () => {
  it.each([
    ["ygg.volume@1", null, null],
    ["ygg.image2d@1", FILE, null],
    ["ygg.ultrasound@1", DICOM, null],
    ["ygg.ultrasound@1", FILE, "video"],
    ["ygg.video@1", FILE, "video"],
    ["ygg.slide@1", DICOM, "slide"],
    ["ygg.mesh@1", FILE, "surface"],
    ["ygg.signal@1", DICOM, "signal"],
    ["ygg.forms@1", null, "other"],
    ["org.example.scan@1", DICOM, "other"],
  ])("%s, %j: %s", (plugin, deidReceipt, kind) => {
    expect(unsupported({ plugin, deidReceipt })).toBe(kind);
  });

  it("offers a processor's boxes where some series can be covered", () => {
    const refs = ["volume", "image2d", "ultrasound", "video", "slide", "mesh", "signal", "forms"];
    expect(refs.filter((name) => mayBeAnonymized(`ygg.${name}@1`))).toEqual([
      "volume",
      "image2d",
      "ultrasound",
    ]);
  });

  it("counts by kind, in words", () => {
    const intl = createIntl({ locale: "en", messages });
    const counts = countKinds([
      [kindOfPlugin("ygg.mesh@1"), 1],
      [kindOfPlugin("ygg.video@1"), 2],
      [kindOfPlugin("ygg.ultrasound@1"), 1],
      [null, 5],
    ]);
    expect(unsupportedText(intl, counts)).toBe("3 videos and 1 3D surface");
  });
});
