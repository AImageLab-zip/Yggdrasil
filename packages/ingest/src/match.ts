/**
 * First guesses for the assignment of a series (spec §11): its manifest modality entry and its
 * sequence. The uploader confirms or changes them before uploading.
 */
import type { DeidSettings, ManifestModality, Sequence } from "@yggdrasil/specs";

/** Lower-case letters and digits only: `T1-C+` → `t1c`. */
const compact = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Names a person typed; encrypted names the page could not open are skipped. */
const plain = (name: unknown) => (typeof name === "string" ? name : "");

/**
 * The sequence whose ID or name starts one of the words of `label`, the longest such match
 * winning: "AX T1C POST" is T1c rather than T1, "T2 FLAIR" is FLAIR rather than T2.
 */
export function matchSequence(
  label: string,
  sequences: readonly Sequence[] | undefined,
): string | undefined {
  let best: { id: string; score: number } | undefined;
  for (const word of words(label)) {
    for (const sequence of sequences ?? []) {
      for (const key of [compact(sequence.id), compact(plain(sequence.name))]) {
        if (key && word.startsWith(key) && key.length > (best?.score ?? 0)) {
          best = { id: sequence.id, score: key.length };
        }
      }
    }
  }
  return best?.id;
}

/** Words that name each DICOM modality in an entry's ID or name. */
const MODALITY_WORDS: Readonly<Record<string, readonly string[]>> = {
  CT: ["ct", "cbct", "tomography"],
  MR: ["mr", "mri", "magnetic"],
  PT: ["pt", "pet", "petct"],
  CR: ["cr", "xray", "radiograph", "radiography"],
  DX: ["dx", "xray", "radiograph", "radiography"],
  MG: ["mg", "mammo", "mammography"],
  IO: ["io", "intraoral", "dental"],
  PX: ["px", "panoramic", "pano", "opg"],
  US: ["us", "ultrasound", "echo", "echography", "sonography", "pocus"],
};

/**
 * The entry whose ID or name a folder's whole name is (letters and digits only, so
 * `intraoral-photo`, `Intraoral photo` and `INTRAORAL_PHOTO` all name the entry so called).
 */
export function folderEntry(
  entries: readonly ManifestModality[],
  folder: string,
): ManifestModality | undefined {
  const key = compact(folder);
  if (!key) return undefined;
  return entries.find((entry) => compact(entry.id) === key || compact(plain(entry.name)) === key);
}

/**
 * How strongly `text` names `entry`: the length of the longest key matched, where a word of the
 * text starts with a word of the entry's ID or name of at least 3 letters (`panoramica` names
 * Panoramic), or of at least 4 letters is the start of one (`ceph` names Teleradiography
 * (cephalogram), `photo` Intraoral photographs); 0 if none.
 */
function nameScore(text: string, entry: ManifestModality): number {
  const keys = [
    ...words(entry.id),
    ...words(plain(entry.name)),
    compact(entry.id),
    compact(plain(entry.name)),
  ].filter((key) => key.length >= 3);
  let best = 0;
  for (const word of words(text)) {
    for (const key of keys) {
      const length = word.startsWith(key)
        ? key.length
        : word.length >= 4 && key.startsWith(word)
          ? word.length
          : 0;
      if (length > best) best = length;
    }
  }
  return best;
}

/** An entry guessed for a series, and whether something told it apart from the others. */
export interface EntryMatch {
  readonly entry: ManifestModality;
  readonly matched: boolean;
}

/** The entry `text` names most strongly; the first in manifest order on a tie, not `matched`. */
function bestNamed(entries: readonly ManifestModality[], text: string): EntryMatch | undefined {
  let best: { entry: ManifestModality; score: number; matched: boolean } | undefined;
  for (const entry of entries) {
    const score = nameScore(text, entry);
    if (score > (best?.score ?? 0)) best = { entry, score, matched: true };
    else if (best && score === best.score) best = { ...best, matched: false };
  }
  return best && { entry: best.entry, matched: best.matched };
}

/**
 * The entry a file's path names, among `entries` (several entries of one plugin take the same
 * formats, for example panoramic radiographs, cephalograms and intraoral photos, all PNG or
 * JPEG): the nearest folder whose whole name is an entry (`P001/panoramic/scan.png`), else the
 * entry the file name names (`P001/P001_teleradiography.jpg`), else the one the nearest folder's
 * words name; undefined when the path names none.
 */
export function entryFromPath(
  entries: readonly ManifestModality[],
  path: string,
): ManifestModality | undefined {
  return namedByPath(entries, path)?.entry;
}

function namedByPath(entries: readonly ManifestModality[], path: string): EntryMatch | undefined {
  const parts = path.split("/").filter(Boolean);
  const name = parts.pop() ?? "";
  const folders = parts.reverse();
  for (const folder of folders) {
    const entry = folderEntry(entries, folder);
    if (entry) return { entry, matched: true };
  }
  for (const text of [name, ...folders]) {
    const named = bestNamed(entries, text);
    if (named) return named;
  }
  return undefined;
}

/**
 * The folder standing for a non-DICOM file's patient and study (spec §7): its containing folder,
 * or, when that folder (and any above it) is named after a modality entry of the manifest
 * (`folderEntry`), the folder above, so that `P001/panoramic/scan.png` and `P001/cbct/scan.nii.gz`
 * are both patient P001's, in one study. A modality folder with nothing above it stays the
 * patient, as before.
 */
export function sourceFolder(entries: readonly ManifestModality[], path: string): string {
  let folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  for (;;) {
    const cut = folder.lastIndexOf("/");
    if (cut < 0 || !folderEntry(entries, folder.slice(cut + 1))) return folder;
    folder = folder.slice(0, cut);
  }
}

/**
 * The entry a series most likely belongs to: among the candidates whose ID or name names its
 * DICOM Modality (all of them when none does, and for other formats), the one its first file's
 * `path` names (`entryFromPath`), else the first of them.
 */
export function matchEntry(
  candidates: readonly ManifestModality[],
  dicomModality?: string,
  path = "",
): ManifestModality | undefined {
  return assignEntry(candidates, dicomModality, path)?.entry;
}

/**
 * {@link matchEntry}, with whether the choice is known: only one entry could take the series, or
 * the path names one. Otherwise the first is a guess, which the upload page asks about.
 */
export function assignEntry(
  candidates: readonly ManifestModality[],
  dicomModality?: string,
  path = "",
): EntryMatch | undefined {
  const wanted = MODALITY_WORDS[dicomModality ?? ""] ?? [];
  const named = candidates.filter((entry) =>
    [...words(entry.id), ...words(plain(entry.name)), compact(entry.id)].some((word) =>
      wanted.includes(word),
    ),
  );
  const pool = named.length > 0 ? named : candidates;
  const [first] = pool;
  if (!first) return undefined;
  return pool.length === 1
    ? { entry: first, matched: true }
    : (namedByPath(pool, path) ?? { entry: first, matched: false });
}

/** The DICOM profile; the descriptors list it first, so it is also the default. */
export const DICOM_PROFILE = "ps3.15-basic";

/** An entry's de-identification settings; without any, the default profile and no options. */
export function deidOf(entry: ManifestModality): Required<DeidSettings> {
  return { profile: entry.deid?.profile ?? DICOM_PROFILE, options: entry.deid?.options ?? [] };
}

/**
 * The entries a series of `format` may belong to: those accepting the format, and for DICOM
 * those de-identifying with the DICOM profile (`strip-metadata` is for images only).
 */
export function candidateEntries(
  entries: readonly ManifestModality[],
  format: string,
): ManifestModality[] {
  return entries.filter(
    (entry) =>
      (!entry.formats || entry.formats.includes(format)) &&
      (format !== "dicom" || deidOf(entry).profile === DICOM_PROFILE),
  );
}
