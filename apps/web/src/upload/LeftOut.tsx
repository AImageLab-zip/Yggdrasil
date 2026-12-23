/** The files an upload leaves out, grouped by why, each reason in one line that opens to its files. */

import { MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE } from "@yggdrasil/cornerstone/image-size";
import { defineMessage, type IntlShape, useIntl } from "react-intl";
import { pluginMessage } from "../pluginText.ts";
import type { HostScan } from "./ingest.ts";

/** Why files are not uploaded, in the order the page lists them. */
type RejectReason =
  | "empty"
  | "format"
  | "not-part10"
  | "modality"
  | "too-large"
  | "image-size"
  | "unreadable"
  | "truncated"
  | "duplicate"
  | "partner"
  | "bzip2"
  | "avi"
  | "slide"
  | "slideLabel"
  | "mesh"
  | "signal"
  | "wfdb";

/** The reason of each ingest reject code (`RejectCode`); other codes read as unreadable. */
const REASONS: Readonly<Record<string, RejectReason>> = {
  format: "format",
  "no-entry": "format",
  "not-part10": "not-part10",
  modality: "modality",
  "too-large": "too-large",
  "image-size": "image-size",
  unreadable: "unreadable",
  truncated: "truncated",
  duplicate: "duplicate",
  "nrrd-data": "partner",
  "nifti-pair": "partner",
  "nrrd-bzip2": "bzip2",
  avi: "avi",
  "slide-format": "slide",
  "slide-label": "slideLabel",
  "mesh-format": "mesh",
  "signal-format": "signal",
  "wfdb-data": "wfdb",
};

/** Every message gets them all; the limits are the viewers' own. */
interface RejectValues extends Record<string, string | number> {
  count: number;
  names: string;
  megapixels: number;
  side: number;
}
const LIMITS = { megapixels: Math.floor(MAX_IMAGE_PIXELS / 1e6), side: MAX_IMAGE_SIDE };

const rejectMessages = {
  empty: defineMessage<RejectValues>({
    id: "upload.rejectedEmpty",
    defaultMessage: "{count, plural, one {# file is} other {# files are}} empty (0 bytes): {names}",
  }),
  format: defineMessage<RejectValues>({
    id: "upload.unrecognized",
    defaultMessage:
      "{count, plural, one {# file} other {# files}} not readable: damaged, or not a format this project accepts: {names}",
  }),
  "not-part10": defineMessage<RejectValues>({
    id: "upload.rejectedPart10",
    defaultMessage: "{count, plural, one {# file is} other {# files are}} not valid DICOM: {names}",
  }),
  modality: defineMessage<RejectValues>({
    id: "upload.rejectedModality",
    defaultMessage:
      "{count, plural, one {# DICOM file has} other {# DICOM files have}} an unaccepted Modality: {names}",
  }),
  "too-large": defineMessage<RejectValues>({
    id: "upload.rejectedTooLarge",
    defaultMessage:
      "{count, plural, one {# file} other {# files}} over 2 GiB. Split or compress, or use the ygg command line: {names}",
  }),
  "image-size": defineMessage<RejectValues>({
    id: "upload.rejectedImageSize",
    defaultMessage:
      "{count, plural, one {# image} other {# images}} too large for a browser (at most {megapixels, number} million pixels, {side, number} a side). Upload {count, plural, one {it} other {them}} in smaller parts: {names}",
  }),
  unreadable: defineMessage<RejectValues>({
    id: "upload.rejected",
    defaultMessage: "{count, plural, one {# file} other {# files}} could not be read: {names}",
  }),
  truncated: defineMessage<RejectValues>({
    id: "upload.rejectedTruncated",
    defaultMessage:
      "{count, plural, one {# DICOM file is} other {# DICOM files are}} cut short (image data missing). Copy {count, plural, one {it} other {them}} again: {names}",
  }),
  duplicate: defineMessage<RejectValues>({
    id: "upload.rejectedDuplicate",
    defaultMessage:
      "{count, plural, one {# duplicate DICOM instance} other {# duplicate DICOM instances}}: {names}",
  }),
  partner: defineMessage<RejectValues>({
    id: "upload.rejectedPartner",
    defaultMessage:
      "{count, plural, one {# file lacks} other {# files lack}} its pair (NRRD header/data, .hdr/.img): {names}",
  }),
  bzip2: defineMessage<RejectValues>({
    id: "upload.rejectedBzip2",
    defaultMessage:
      "{count, plural, one {# NRRD file uses} other {# NRRD files use}} bzip2. Use raw or gzip: {names}",
  }),
  avi: defineMessage<RejectValues>({
    id: "upload.rejectedAvi",
    defaultMessage:
      "{count, plural, one {# AVI file} other {# AVI files}} not supported. Convert to MP4 or WebM: {names}",
  }),
  slide: defineMessage<RejectValues>({
    id: "upload.rejectedSlide",
    defaultMessage:
      "{count, plural, one {# slide} other {# slides}} in an unsupported form. Convert to pyramidal TIFF/OME-TIFF with JPEG tiles: {names}",
  }),
  slideLabel: defineMessage<RejectValues>({
    id: "upload.rejectedSlideLabel",
    defaultMessage:
      "{count, plural, one {# label/overview image} other {# label/overview images}} left out (may show identifiers): {names}",
  }),
  mesh: defineMessage<RejectValues>({
    id: "upload.rejectedMesh",
    defaultMessage:
      "{count, plural, one {# mesh} other {# meshes}} unreadable. Export as binary STL or PLY with faces: {names}",
  }),
  signal: defineMessage<RejectValues>({
    id: "upload.rejectedSignal",
    defaultMessage:
      "{count, plural, one {# recording} other {# recordings}} in an unsupported form. Convert to continuous EDF or WFDB 16: {names}",
  }),
  wfdb: defineMessage<RejectValues>({
    id: "upload.rejectedWfdb",
    defaultMessage:
      "{count, plural, one {# WFDB file lacks} other {# WFDB files lack}} its header or signal. Select them together: {names}",
  }),
} satisfies Record<RejectReason, unknown>;

const pluginRejectMessage = defineMessage<{ count: number; reason: string; names: string }>({
  id: "upload.rejectedPlugin",
  defaultMessage:
    "{count, plural, one {# file is} other {# files are}} left out. {reason}: {names}",
});

const REASON_ORDER = Object.keys(rejectMessages) as RejectReason[];

/** Files left out for one reason: the app's, or one a plugin gave (plugin API 1.10.0). */
type Rejection =
  | { readonly reason: RejectReason; readonly files: File[] }
  | { readonly reason: "plugin"; readonly text: string; readonly files: File[] };

/**
 * The files the scan leaves out, grouped by reason: the app's in {@link REASON_ORDER}, then those
 * a plugin explained, by the reason's text. A plugin's code the app does not know, given no
 * reason, reads as unreadable.
 */
function rejections(intl: IntlShape, scan: HostScan): Rejection[] {
  const byReason = new Map<RejectReason, File[]>();
  const byText = new Map<string, File[]>();
  const add = (reason: RejectReason, file: File) =>
    byReason.set(reason, [...(byReason.get(reason) ?? []), file]);
  for (const file of scan.unrecognized) add(file.size === 0 ? "empty" : "format", file);
  for (const { file, code, reason } of scan.rejected) {
    if (file.size === 0) {
      add("empty", file);
      continue;
    }
    const known = REASONS[code];
    if (known || !reason) add(known ?? "unreadable", file);
    else {
      const text = pluginMessage(intl, reason);
      byText.set(text, [...(byText.get(text) ?? []), file]);
    }
  }
  return [
    ...REASON_ORDER.flatMap((reason) => {
      const files = byReason.get(reason);
      return files ? [{ reason, files }] : [];
    }),
    ...[...byText].map(([text, files]) => ({ reason: "plugin" as const, text, files })),
  ];
}
function names(files: readonly File[]): string {
  const shown = files.slice(0, 5).map((file) => file.webkitRelativePath || file.name);
  return files.length > 5 ? `${shown.join(", ")}, …` : shown.join(", ");
}

/** Files listed under a reason at most: the console names every one. */
const SHOWN_FILES = 200;

/** The files `scan` left out, if any; the others upload without waiting for these. */
export function LeftOut({ scan }: { readonly scan: HostScan | undefined }) {
  const intl = useIntl();
  const reasons = scan ? rejections(intl, scan) : [];
  if (reasons.length === 0) return null;
  return (
    <ul
      className="flex flex-col gap-1 border border-warn/40 bg-warn/10 px-3 py-2 text-sm"
      data-guide="upload-rejected"
    >
      {reasons.map((rejection) => (
        <li
          key={rejection.reason === "plugin" ? `plugin:${rejection.text}` : rejection.reason}
          data-guide="upload-rejected-reason"
          data-reason={rejection.reason}
        >
          <details>
            <summary className="cursor-pointer outline-none focus-visible:focus-ring">
              {rejection.reason === "plugin"
                ? intl.formatMessage(pluginRejectMessage, {
                    count: rejection.files.length,
                    reason: rejection.text,
                    names: names(rejection.files),
                  })
                : intl.formatMessage(rejectMessages[rejection.reason], {
                    ...LIMITS,
                    count: rejection.files.length,
                    names: names(rejection.files),
                  })}
            </summary>
            <ul className="mt-1 flex max-h-48 flex-col overflow-y-auto ps-4">
              {rejection.files.slice(0, SHOWN_FILES).map((file) => {
                const path = file.webkitRelativePath || file.name;
                return (
                  <li
                    key={path}
                    className="wrap-anywhere font-mono text-xs"
                    data-guide="upload-rejected-file"
                  >
                    {path}
                  </li>
                );
              })}
            </ul>
          </details>
        </li>
      ))}
    </ul>
  );
}
