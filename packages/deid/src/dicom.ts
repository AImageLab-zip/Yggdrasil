// DICOM de-identification with the PS3.15 Annex E Basic Application Confidentiality Profile and
// the options a project chose (spec §7). dcmjs only parses and writes; the actions come from
// Table E.1-1 (src/generated/rules.ts). No DOM APIs: this runs in a Web Worker and in Deno.
/// <reference path="./dcmjs.d.ts" />
import { type DicomDataset, type DicomDict, type DicomElement, data } from "dcmjs";
import { randomDateShift, shiftDA, shiftDT } from "./dates.ts";
import { DeidError } from "./errors.ts";
import {
  type AnnexERule,
  type OptionColumn,
  RULES,
  STANDARD,
  SUPPLEMENTARY_RULES,
} from "./generated/rules.ts";
import { checkPart10 } from "./part10.ts";
import { safePrivate } from "./private.ts";
import { dicomPseudonym } from "./pseudonym.ts";
import { TOOL } from "./tool.ts";
import { remapUid } from "./uid.ts";
import { NOT_IN_DATA_SETS, unlistedAction } from "./unlisted.ts";

/** The profile this module implements. */
export const PROFILE = "ps3.15-basic" as const;

/**
 * The options of Table E.1-1 this module implements. Retain UIDs and Retain Full Dates would
 * defeat the UID mapping and the date shift.
 */
export const SUPPORTED_OPTIONS = [
  "retain-safe-private",
  "retain-long-modified-dates",
  "retain-patient-chars",
  "retain-device-id",
  "retain-institution-id",
  "clean-descriptors",
  "clean-structured-content",
  "clean-graphics",
] as const satisfies readonly OptionColumn[];
export type DeidOption = (typeof SUPPORTED_OPTIONS)[number];

/** CID 7050 De-identification Method codes (scheme DCM) for the profile and each option. */
const METHOD_CODES: Record<typeof PROFILE | DeidOption, readonly [string, string]> = {
  "ps3.15-basic": ["113100", "Basic Application Confidentiality Profile"],
  "clean-descriptors": ["113105", "Clean Descriptors Option"],
  "retain-long-modified-dates": [
    "113107",
    "Retain Longitudinal Temporal Information Modified Dates Option",
  ],
  "retain-patient-chars": ["113108", "Retain Patient Characteristics Option"],
  "retain-device-id": ["113109", "Retain Device Identity Option"],
  "retain-institution-id": ["113112", "Retain Institution Identity Option"],
  "retain-safe-private": ["113111", "Retain Safe Private Option"],
  "clean-structured-content": ["113104", "Clean Structured Content Option"],
  "clean-graphics": ["113103", "Clean Graphics Option"],
};

/**
 * What happens to an attribute: X remove, Z empty, D replace with a dummy value, K keep, C clean,
 * U replace UIDs. PS3.15 applies an action "to the Sequence and all of its contents": a sequence
 * that is kept, cleaned or has its UIDs replaced keeps its items, de-identified; one replaced
 * with a dummy value becomes a single item of dummy values.
 */
export type Action = "X" | "Z" | "D" | "K" | "C" | "U";

/**
 * The action for an attribute under the enabled options. An option's K (retain) prevails over
 * another's C (clean). Composite codes such as X/Z/D resolve to their last code, which keeps
 * the instance conformant whatever the attribute's type in its IOD; the replacement holds
 * nothing of the original. On a sequence, where a dummy value would mean dummy items, they
 * resolve to Z (an empty sequence) when they offer it and to X otherwise (X/D); X/Z/U* keeps the
 * sequence and replaces the UIDs inside it.
 */
export function actionFor(rule: AnnexERule, options: readonly OptionColumn[]): Action {
  const codes = options.map((option) => rule.options[option]);
  const code = codes.includes("K") ? "K" : codes.includes("C") ? "C" : rule.basic;
  const parts = code.replace("*", "").split("/");
  if (rule.vr === "SQ" && parts.length > 1) {
    return parts.includes("U") ? "U" : parts.includes("Z") ? "Z" : "X";
  }
  return (parts.at(-1) ?? code) as Action;
}

/** Table E.1-1 and the reviewed supplementary rules (which list only tags the table does not). */
const ALL_RULES: readonly AnnexERule[] = [...RULES, ...SUPPLEMENTARY_RULES];
const EXACT = new Map(
  ALL_RULES.filter((rule) => /^[0-9A-F]{8}$/.test(rule.tag)).map((r) => [r.tag, r]),
);
const REPEATING = ALL_RULES.filter((rule) => rule.tag.includes("x")).map(
  (rule) => [new RegExp(`^${rule.tag.replace(/x/g, "[0-9A-F]")}$`), rule] as const,
);
const PRIVATE: AnnexERule = (() => {
  const rule = RULES.find((r) => r.tag === "private");
  if (!rule) throw new Error("Table E.1-1 has no rule for private attributes");
  return rule;
})();

/** The rule for a tag (eight uppercase hex digits): Table E.1-1's, or a supplementary one. */
export function ruleFor(tag: string): AnnexERule | undefined {
  if (Number.parseInt(tag.slice(0, 4), 16) % 2 === 1) return PRIVATE;
  return EXACT.get(tag) ?? REPEATING.find(([pattern]) => pattern.test(tag))?.[1];
}

export interface DeidSettings {
  /** The modality entry's profile; only `ps3.15-basic`. */
  readonly profile: string;
  /** The modality entry's options, from {@link SUPPORTED_OPTIONS}. */
  readonly options: readonly string[];
  /** The project's UID mapping key ({@link importUidKey}). */
  readonly uidKey: CryptoKey;
  /**
   * The patient's date shift in days, with `retain-long-modified-dates`. Omit it for the
   * patient's first file: a random one is chosen and returned, to pass for the patient's others.
   */
  readonly dateShiftDays?: number;
  /** Written as the Patient's Name and Patient ID; otherwise they are emptied. */
  readonly pseudonym?: string;
}

/** An attribute the profile changed, for the review screen (spec §7 step 5). */
export interface DeidChange {
  /** Tags from the top level, with item indexes: `00081110/0/00081155`. */
  readonly path: string;
  /** The PS3.6 keyword; empty for private attributes. */
  readonly keyword: string;
  readonly action: Exclude<Action, "K">;
  /**
   * The cleaned text (C on a text attribute), its values joined by `\`, for the uploader to check
   * on the review screen. It stays on the device.
   */
  readonly value?: string;
}

export interface DeidResult {
  /** A new dataset; the input is not changed. */
  readonly dataset: DicomDict;
  /**
   * The date shift applied, with `retain-long-modified-dates`. It turns shifted dates back into
   * real ones, so it is stored encrypted with the patient, never in the dataset.
   */
  readonly dateShiftDays?: number;
  /**
   * Risks left in the pixels: `burned-in-annotation` and `recognizable-visual-features` from the
   * attributes of those names; `ultrasound`, `secondary-capture` and `photo` from the modality
   * or SOP class, whose images often show burned-in text or faces.
   */
  readonly riskFlags: string[];
  readonly changes: DeidChange[];
}

interface Context {
  readonly options: readonly DeidOption[];
  readonly shift?: number;
  readonly uidKey: CryptoKey;
  readonly uids: Map<string, Promise<string>>;
  /** Lowercased words of the values the profile removes, scrubbed from cleaned text. */
  readonly words: Set<string>;
  readonly changes: DeidChange[];
  /** Inside a sequence an option retains (K): its unlisted coded text is that identity, kept. */
  readonly retained?: boolean;
  /**
   * Inside a sequence an option cleans (C), such as Content Sequence with Clean Structured
   * Content: its unlisted text (codes, meanings, text values) is cleaned instead of removed.
   */
  readonly cleaning?: boolean;
}

/**
 * Listed attributes that a cleaned sequence cleans rather than replaces: the text of graphic and
 * waveform annotations (Unformatted Text Value, D in the Basic Profile), which Clean Graphics and
 * Clean Structured Content keep cleaned.
 */
const CLEANED_IN_SEQUENCES = new Set(["00700006"]);

/** De-identifies a dcmjs dataset (file meta information and data set). */
export async function deidentify(dicom: DicomDict, settings: DeidSettings): Promise<DeidResult> {
  const options = checkedOptions(settings.profile, settings.options);
  const shift = options.includes("retain-long-modified-dates")
    ? checkedShift(settings.dateShiftDays ?? randomDateShift())
    : undefined;
  const pseudonym =
    settings.pseudonym === undefined ? undefined : checkedPseudonym(settings.pseudonym);
  const words = new Set<string>();
  collectWords(dicom.dict, options, words);
  const ctx: Context = {
    options,
    shift,
    uidKey: settings.uidKey,
    uids: new Map(),
    words,
    changes: [],
  };

  const dict = await cleanDataset(dicom.dict, "", ctx);
  // The writer lays encapsulated pixel data out anew (a Basic Offset Table, fragments of its own
  // size), so the Extended Offset Table and the encapsulated length no longer describe it.
  for (const tag of ["7FE00001", "7FE00002", "7FE00003"]) delete dict[tag];
  dict["00120062"] = { vr: "CS", Value: ["YES"] };
  dict["00120063"] = {
    vr: "LO",
    Value: [`${TOOL.name} ${TOOL.version} PS3.15 ${STANDARD.edition}`],
  };
  dict["00120064"] = {
    vr: "SQ",
    Value: [PROFILE, ...options].map((method: keyof typeof METHOD_CODES) => {
      const [code, meaning] = METHOD_CODES[method];
      return {
        "00080100": { vr: "SH", Value: [code] },
        "00080102": { vr: "SH", Value: ["DCM"] },
        "00080104": { vr: "LO", Value: [meaning] },
      };
    }),
  };
  dict["00280303"] = { vr: "CS", Value: [shift === undefined ? "REMOVED" : "MODIFIED"] };
  if (pseudonym !== undefined) {
    dict["00100010"] = { vr: "PN", Value: [{ Alphabetic: pseudonym }] };
    dict["00100020"] = { vr: "LO", Value: [pseudonym] };
  }

  const dataset = new data.DicomDict(await fileMeta(dicom.meta, dict, ctx));
  dataset.dict = sortedDataset(dict);
  return {
    dataset,
    dateShiftDays: shift,
    riskFlags: dicomRiskFlags(dicom.dict),
    changes: ctx.changes,
  };
}

/**
 * De-identifies a DICOM Part 10 file; `dataset` is what `bytes` holds.
 */
export async function deidentifyPart10(
  file: ArrayBuffer | Uint8Array,
  settings: DeidSettings,
): Promise<DeidResult & { bytes: ArrayBuffer }> {
  const result = await deidentify(readPart10(file), settings);
  // Keep values that were already too long rather than fail the file.
  return { ...result, bytes: result.dataset.write({ allowInvalidVRLength: true }) };
}

/**
 * Parses a DICOM Part 10 file. With `header`, parsing stops at the pixel data, which is then
 * absent. Invalid files fail with `DeidError("format")`.
 */
export function readPart10(file: ArrayBuffer | Uint8Array, header = false): DicomDict {
  // Lengths are checked first: dcmjs allocates what they say (review finding L4).
  checkPart10(file instanceof Uint8Array ? file : new Uint8Array(file));
  const buffer = file instanceof Uint8Array ? file.slice().buffer : file;
  try {
    const dicom = data.DicomMessage.readFile(buffer, {
      ignoreErrors: false,
      untilTag: header ? "7FE00010" : null,
      includeUntilTagValue: false,
    });
    // dcmjs leaves a placeholder for the element it stopped at.
    if (header) delete dicom.dict["7FE00010"];
    return dicom;
  } catch (error) {
    throw new DeidError("format", `Not a readable DICOM Part 10 file: ${String(error)}`);
  }
}

function checkedOptions(profile: string, options: readonly string[]): DeidOption[] {
  if (profile !== PROFILE) throw new DeidError("profile", `Unsupported profile ${profile}`);
  const supported: readonly string[] = SUPPORTED_OPTIONS;
  for (const option of options) {
    if (!supported.includes(option)) throw new DeidError("option", `Unsupported option ${option}`);
  }
  return SUPPORTED_OPTIONS.filter((option) => options.includes(option));
}

function checkedShift(days: number): number {
  if (!Number.isInteger(days) || days === 0 || Math.abs(days) > 36_525) {
    throw new DeidError("date-shift", "The date shift must be a non-zero whole number of days");
  }
  return days;
}

function checkedPseudonym(pseudonym: string): string {
  if (!dicomPseudonym(pseudonym)) {
    throw new DeidError("pseudonym", "The pseudonym cannot be a DICOM patient name and ID");
  }
  return pseudonym;
}

const RISK_ATTRIBUTES = [
  ["00280301", "burned-in-annotation"], // Burned In Annotation
  ["00280302", "recognizable-visual-features"], // Recognizable Visual Features
] as const;

/** Modalities and SOP classes known for text burned into the pixels, or for showing faces. */
const RISK_MODALITIES: Readonly<Record<string, string>> = {
  US: "ultrasound",
  SC: "secondary-capture",
  OT: "secondary-capture",
  XC: "photo",
  // Projection radiographs: a name, a date or a side marker is often burned into a corner.
  CR: "radiograph",
  DX: "radiograph",
  MG: "radiograph",
  RF: "radiograph",
  XA: "radiograph",
  IO: "radiograph",
  // Whole-slide images: the label and overview instances are left out at ingest, but
  // handwriting or a label inside the scanned area stays in the tiles.
  SM: "slide",
};
const RISK_SOP_CLASSES: readonly (readonly [RegExp, string])[] = [
  [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.(?:6\.[12]|3\.1)$/, "ultrasound"],
  [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.7(?:\.[1-4])?$/, "secondary-capture"],
  [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.77\.1\.4(?:\.1)?$/, "photo"], // VL Photographic
];

/**
 * The pixel risk flags of a data set, as {@link deidentify} returns them: they come from attributes
 * read before de-identification, so an upload can show them before de-identifying anything.
 */
export function dicomRiskFlags(dict: DicomDataset): string[] {
  const flags = new Set<string>(
    RISK_ATTRIBUTES.filter(([tag]) =>
      strings(dict[tag]).some((value) => value.trim().toUpperCase() === "YES"),
    ).map(([, flag]) => flag),
  );
  for (const modality of strings(dict["00080060"])) {
    const flag = RISK_MODALITIES[modality.trim().toUpperCase()];
    if (flag) flags.add(flag);
  }
  for (const sopClass of strings(dict["00080016"])) {
    for (const [pattern, flag] of RISK_SOP_CLASSES) {
      if (pattern.test(sopClass.trim())) flags.add(flag);
    }
  }
  return [...flags].sort();
}

// --- Attributes ----------------------------------------------------------------------------------

/** Free text, whose cleaned value the review screen always shows. */
const FREE_TEXT_VRS = new Set(["LT", "ST", "UT"]);
/** Unlisted text a cleaned sequence cleans instead of removing: codes, meanings and text values. */
const CLEANED_TEXT_VRS = new Set(["LO", "LT", "SH", "ST", "UC", "UR", "UT"]);

const TEXT_VRS = new Set(["AE", "CS", "LO", "LT", "PN", "SH", "ST", "UC", "UR", "UT"]);
const BINARY_VRS = new Set(["OB", "OD", "OF", "OL", "OV", "OW", "UN"]);
const NUMBER_VRS = new Set(["DS", "FD", "FL", "IS", "SL", "SS", "SV", "UL", "US", "UV"]);
const DUMMY_TEXT = "ANONYMIZED";
const DUMMY_VALUES: Record<string, unknown> = {
  AS: "000Y",
  DA: "19000101",
  DT: "19000101000000",
  TM: "000000",
};

/** The VR of an element, or of its rule when the element was read as UN (implicit VR). */
function vrOf(element: DicomElement, rule: AnnexERule): string {
  if (element.vr !== "UN") return element.vr;
  const vr = rule.vr.split(" or ")[0] ?? "";
  return vr === "" || vr === "SQ" ? "UN" : vr;
}

/** The text values of an element, decoding UN bytes; person names as their component groups. */
export function strings(element: DicomElement | undefined): string[] {
  if (!element) return [];
  const values = element.Value ?? [];
  if (element.vr === "UN" || BINARY_VRS.has(element.vr)) {
    if (element.vr !== "UN") return [];
    const bytes = values.find((value) => value instanceof ArrayBuffer);
    if (!bytes) return [];
    return new TextDecoder("latin1")
      .decode(bytes)
      .replace(/[\0 ]+$/, "")
      .split("\\");
  }
  return values.flatMap((value) => {
    if (typeof value === "string") return [value];
    if (element.vr === "PN" && value !== null && typeof value === "object") {
      return Object.values(value).filter((part): part is string => typeof part === "string");
    }
    return [];
  });
}

function hasValue(element: DicomElement): boolean {
  if (element.vr === "UN") return strings(element).some((value) => value !== "");
  return (element.Value ?? []).some((value) =>
    value instanceof ArrayBuffer ? value.byteLength > 0 : value !== "" && value != null,
  );
}

function dummy(vr: string): DicomElement {
  if (vr === "PN") return { vr, Value: [{ Alphabetic: DUMMY_TEXT }] };
  if (BINARY_VRS.has(vr)) return { vr, Value: [new ArrayBuffer(2)] };
  if (NUMBER_VRS.has(vr)) return { vr, Value: [0] };
  return { vr, Value: [DUMMY_VALUES[vr] ?? DUMMY_TEXT] };
}

// --- Walking the dataset -------------------------------------------------------------------------

function sortedDataset(dict: DicomDataset): DicomDataset {
  return Object.fromEntries(Object.entries(dict).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The PS3.6 keyword of a tag, from dcmjs's registry; empty when unknown. */
function keywordOf(tag: string): string {
  const name = data.DicomMetaDictionary.dictionary[`(${tag.slice(0, 4)},${tag.slice(4)})`]?.name;
  return name?.replace(/^RETIRED_/, "") ?? "";
}

async function cleanDataset(dict: DicomDataset, path: string, ctx: Context): Promise<DicomDataset> {
  const out: DicomDataset = {};
  const safe = ctx.options.includes("retain-safe-private") ? safePrivate(dict) : undefined;
  for (const tag of Object.keys(dict).sort()) {
    const element = dict[tag];
    // Group lengths (gggg,0000) are retired in data sets and would no longer match.
    if (!element || tag.endsWith("0000")) continue;
    const at = path === "" ? tag : `${path}/${tag}`;
    // Command, file meta and directory elements do not belong in a data set: they go, listed or
    // not (source AE titles, private information).
    if (NOT_IN_DATA_SETS.has(tag.slice(0, 4))) {
      ctx.changes.push({ path: at, keyword: keywordOf(tag), action: "X" });
      continue;
    }
    const rule = ruleFor(tag);
    let result: DicomElement | undefined;
    if (safe && rule === PRIVATE) {
      result = await retainPrivate(tag, safe, at, ctx);
    } else if (rule) {
      const action =
        ctx.cleaning && CLEANED_IN_SEQUENCES.has(tag) ? "C" : actionFor(rule, ctx.options);
      result = await apply(rule, action, element, at, ctx);
    } else {
      result = await unlisted(tag, element, at, ctx);
    }
    if (result) out[tag] = result;
  }
  return out;
}

/**
 * A private attribute under Retain Safe Private: kept only when Table E.3.10-1 lists its
 * group, element and its block's Private Creator, and its value has the listed VR (implicit VR
 * values are read as that VR). Text is cleaned like C, UIDs are replaced, sequences are walked
 * with every nested attribute handled on its own merits (PS3.15 E.3.10). A Private Creator stays
 * when its block keeps an attribute.
 */
async function retainPrivate(
  tag: string,
  safe: ReturnType<typeof safePrivate>,
  at: string,
  ctx: Context,
): Promise<DicomElement | undefined> {
  const changed = (action: Exclude<Action, "K">, value?: string) =>
    ctx.changes.push({ path: at, keyword: "", action, ...(value === undefined ? {} : { value }) });
  const creator = safe.creators.get(tag);
  if (creator !== undefined) {
    if (safe.reserved.has(tag)) return { vr: "LO", Value: [creator] };
    changed("X");
    return undefined;
  }
  const typed = safe.typed.get(tag);
  if (!typed) {
    changed("X");
    return undefined;
  }
  if (typed.vr === "SQ") return sequence(typed, at, ctx);
  if (typed.vr === "UI") return uids(typed, changed, ctx);
  if (TEXT_VRS.has(typed.vr)) return (await clean(typed, typed.vr, changed, at, ctx)) ?? undefined;
  return typed;
}

/**
 * Unlisted sequences whose items are codes of controlled terminologies, kept as an option keeps
 * a retained sequence's codes: a waveform channel's source (the lead or electrode, SCPECG
 * or DICOM codes) and its modifiers, and its sensitivity's units (UCUM). They name no person.
 */
const CODED_SEQUENCES = new Set(["003A0208", "003A0209", "003A0211"]);

/** An attribute no rule lists ({@link unlistedAction}). */
async function unlisted(
  tag: string,
  element: DicomElement,
  at: string,
  ctx: Context,
): Promise<DicomElement | undefined> {
  if (element.vr === "SQ") {
    // Coded terminology sequences of waveforms: their codes name leads and units.
    return sequence(element, at, CODED_SEQUENCES.has(tag) ? { ...ctx, retained: true } : ctx);
  }
  const remove = () => {
    ctx.changes.push({ path: at, keyword: keywordOf(tag), action: "X" });
    return undefined;
  };
  const action = unlistedAction(tag, element.vr, strings(element), ctx.options, ctx.retained);
  switch (ctx.cleaning && action === "X" && CLEANED_TEXT_VRS.has(element.vr) ? "C" : action) {
    case "K":
      return element;
    case "X":
      return remove();
    case "C": {
      const changed = (action: "C", value?: string) =>
        ctx.changes.push({
          path: at,
          keyword: keywordOf(tag),
          action,
          ...(value === undefined ? {} : { value }),
        });
      return (await clean(element, element.vr, changed, at, ctx)) ?? remove();
    }
  }
}

async function sequence(element: DicomElement, at: string, ctx: Context): Promise<DicomElement> {
  const items: DicomDataset[] = [];
  for (const [i, item] of (element.Value ?? []).entries()) {
    items.push(await cleanDataset(item as DicomDataset, `${at}/${i}`, ctx));
  }
  return { vr: "SQ", Value: items };
}

async function apply(
  rule: AnnexERule,
  action: Action,
  element: DicomElement,
  at: string,
  ctx: Context,
): Promise<DicomElement | undefined> {
  const changed = (applied: Exclude<Action, "K">, value?: string) =>
    ctx.changes.push({
      path: at,
      keyword: rule.keyword,
      action: applied,
      ...(value === undefined ? {} : { value }),
    });
  const vr = vrOf(element, rule);
  // A sequence read as UN (implicit VR, unknown to dcmjs) cannot be walked: remove it.
  if (element.vr === "UN" && rule.vr === "SQ" && action !== "Z") action = "X";
  switch (action) {
    case "X":
      changed("X");
      return undefined;
    case "Z":
      if (hasValue(element)) changed("Z");
      return { vr: element.vr, Value: [] };
    case "K":
      // Only an option keeps a sequence (Table E.1-1 has no Basic K for one).
      return element.vr === "SQ" ? sequence(element, at, { ...ctx, retained: true }) : element;
    case "D":
      if (element.vr === "SQ") {
        const [item] = (element.Value ?? []) as DicomDataset[];
        if (!item) return { vr: "SQ", Value: [] };
        changed("D");
        return { vr: "SQ", Value: [await dummyItem(item, ctx)] };
      }
      if (vr === "UI") return uids(element, changed, ctx);
      changed("D");
      return dummy(vr);
    case "U":
      return element.vr === "SQ" ? sequence(element, at, ctx) : uids(element, changed, ctx);
    case "C":
      return (
        (await clean(element, vr, changed, at, ctx)) ??
        apply(rule, actionFor(rule, []), element, at, ctx)
      );
  }
}

/** VRs a dummy item keeps, with a dummy value; others (AT, UN) are left out of it. */
const DUMMY_VRS = new Set([
  ...TEXT_VRS,
  ...BINARY_VRS,
  ...NUMBER_VRS,
  ...Object.keys(DUMMY_VALUES),
]);
DUMMY_VRS.delete("UN");

/**
 * The single item that replaces a sequence's items under D: the attributes of its first item,
 * each with a dummy value (UIDs remapped, nested sequences one dummy item each), so the item keeps
 * the shape its IOD may require and holds nothing of the original. Private attributes and those
 * that do not belong in a data set are left out.
 */
async function dummyItem(item: DicomDataset, ctx: Context): Promise<DicomDataset> {
  const out: DicomDataset = {};
  for (const tag of Object.keys(item).sort()) {
    const element = item[tag];
    if (!element || tag.endsWith("0000") || NOT_IN_DATA_SETS.has(tag.slice(0, 4))) continue;
    if (Number.parseInt(tag.slice(0, 4), 16) % 2 === 1) continue;
    if (element.vr === "SQ") {
      const [first] = (element.Value ?? []) as DicomDataset[];
      out[tag] = { vr: "SQ", Value: first ? [await dummyItem(first, ctx)] : [] };
    } else if (element.vr === "UI") {
      out[tag] = await uids(element, () => {}, ctx);
    } else if (DUMMY_VRS.has(element.vr)) {
      out[tag] = dummy(element.vr);
    }
  }
  return out;
}

async function uids(
  element: DicomElement,
  changed: (action: "U") => void,
  ctx: Context,
): Promise<DicomElement> {
  const values = await Promise.all(
    strings(element).map((uid) => {
      let mapped = ctx.uids.get(uid);
      if (!mapped) {
        mapped = remapUid(ctx.uidKey, uid);
        ctx.uids.set(uid, mapped);
      }
      return mapped;
    }),
  );
  if (values.some((value) => value !== "")) changed("U");
  return { vr: "UI", Value: values };
}

/** Cleans an element, or returns undefined when its VR cannot be cleaned (the Basic action then applies). */
async function clean(
  element: DicomElement,
  vr: string,
  changed: (action: "C", value?: string) => void,
  at: string,
  ctx: Context,
): Promise<DicomElement | undefined> {
  if (vr === "SQ") {
    return element.vr === "SQ" ? sequence(element, at, { ...ctx, cleaning: true }) : undefined;
  }
  // The shift is a whole number of days: times of day stay.
  if (vr === "TM") return element;
  if (vr === "DA" || vr === "DT") {
    if (ctx.shift === undefined) return undefined;
    const shift = vr === "DA" ? shiftDA : shiftDT;
    const values = strings(element).map((value) =>
      value.trim() === "" ? "" : shift(value, ctx.shift as number),
    );
    if (values.some((value) => value === undefined)) return undefined;
    if (values.some((value) => value !== "")) changed("C");
    return { vr, Value: values };
  }
  if (!TEXT_VRS.has(vr)) return undefined;
  const scrub = (text: string) => scrubWords(text, ctx.words);
  let values: unknown[];
  let shown: string[];
  if (vr === "PN" && element.vr === "PN") {
    values = (element.Value ?? []).map((name) =>
      Object.fromEntries(
        Object.entries(name as Record<string, unknown>).map(([group, text]) => [
          group,
          typeof text === "string" ? scrub(text) : text,
        ]),
      ),
    );
    shown = values.map((name) =>
      Object.values(name as Record<string, unknown>)
        .filter((text) => typeof text === "string")
        .join("="),
    );
  } else {
    values = strings(element).map(scrub);
    shown = values as string[];
  }
  const before = JSON.stringify(element.vr === "UN" ? strings(element) : (element.Value ?? []));
  // Free text that stays is listed even when nothing was scrubbed: only the uploader can tell
  // whether it names someone the profile does not know of.
  const free = FREE_TEXT_VRS.has(vr) && shown.some((text) => text.trim() !== "");
  if (free || JSON.stringify(values) !== before) changed("C", shown.join("\\"));
  return { vr, Value: values };
}

/** Text folded for matching: compatibility-decomposed, without combining marks, lowercase. */
const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * Replaces with `X` every word of `text` that is one of `words` (folded), ignoring case and
 * diacritics. A word is a run of letters and digits; the runs of letters and of digits inside it
 * count as words too, so `ROSSI2024` loses `ROSSI` (review finding L3).
 */
function scrubWords(text: string, words: ReadonlySet<string>): string {
  return text.replace(/[\p{L}\p{M}\p{N}]+/gu, (word) =>
    words.has(fold(word))
      ? "X"
      : word.replace(/\p{L}[\p{L}\p{M}]*|\p{N}+/gu, (run) => (words.has(fold(run)) ? "X" : run)),
  );
}

/**
 * Words of the values the profile removes or replaces (person names, IDs, institutions, dates),
 * which Clean Descriptors scrubs from the text it keeps. Name parts count from two letters, other
 * words from three characters.
 */
function collectWords(
  dict: DicomDataset,
  options: readonly OptionColumn[],
  words: Set<string>,
): void {
  // Private attributes Retain Safe Private keeps are not removed values; the others are.
  const safe = options.includes("retain-safe-private") ? safePrivate(dict) : undefined;
  for (const [tag, element] of Object.entries(dict)) {
    let rule = ruleFor(tag);
    if (rule === PRIVATE && safe) {
      if (safe.typed.has(tag) || safe.reserved.has(tag)) continue;
      rule = { ...rule, options: {} };
    }
    if (element.vr === "SQ") {
      for (const item of element.Value ?? []) collectWords(item as DicomDataset, options, words);
      continue;
    }
    // Unlisted person names are removed: their words are scrubbed too.
    if (!rule && element.vr === "PN") {
      for (const value of strings(element)) addWords(value, 2, words);
      continue;
    }
    if (!rule || ["K", "C"].includes(actionFor(rule, options))) continue;
    const vr = vrOf(element, rule);
    if (!["AE", "DA", "DT", "LO", "PN", "SH", "UC"].includes(vr)) continue;
    for (const value of strings(element)) addWords(value, vr === "PN" ? 2 : 3, words);
  }
}

function addWords(value: string, minLength: number, words: Set<string>): void {
  for (const word of fold(value).split(/[^\p{L}\p{N}]+/u)) {
    if (word.length >= minLength) words.add(word);
    // Letters run into digits (MRN4471): each run counts on its own too.
    for (const run of word.match(/\p{L}+|\p{N}+/gu) ?? []) {
      if (run.length >= minLength && run !== word) words.add(run);
    }
  }
}

// --- File meta information -----------------------------------------------------------------------

const DEFLATED = "1.2.840.10008.1.2.1.99";
const EXPLICIT_VR_LITTLE_ENDIAN = "1.2.840.10008.1.2.1";
/** This library's Implementation Class UID (a UUID-derived UID, ITU-T X.667). */
const IMPLEMENTATION_CLASS_UID = "2.25.309159891223627111169070917788796699730";

/**
 * New file meta information: the SOP class, the remapped instance UID, the transfer syntax
 * (deflated data is written inflated) and this library as the implementation. Everything else,
 * such as source AE titles and private information, is dropped.
 */
async function fileMeta(
  meta: DicomDataset,
  dict: DicomDataset,
  ctx: Context,
): Promise<DicomDataset> {
  const first = (element: DicomElement | undefined) => strings(element)[0];
  const syntax = first(meta["00020010"]) ?? EXPLICIT_VR_LITTLE_ENDIAN;
  return {
    "00020001": { vr: "OB", Value: [new Uint8Array([0, 1]).buffer] },
    "00020002": { vr: "UI", Value: [first(meta["00020002"]) ?? first(dict["00080016"]) ?? ""] },
    "00020003": {
      vr: "UI",
      Value: [
        first(dict["00080018"]) ?? (await remapUid(ctx.uidKey, first(meta["00020003"]) ?? "")),
      ],
    },
    "00020010": { vr: "UI", Value: [syntax === DEFLATED ? EXPLICIT_VR_LITTLE_ENDIAN : syntax] },
    "00020012": { vr: "UI", Value: [IMPLEMENTATION_CLASS_UID] },
    "00020013": { vr: "SH", Value: [`YGG_DEID_${TOOL.version.split(".")[0]}`] },
  };
}
