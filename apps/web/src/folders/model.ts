/**
 * Folders of patients, without the server (spec §6): the names on a folder read its patients, each
 * of them all of it; a folder without names, and patients in none, are open to every reader.
 */
import type { Schemas } from "../api/client.ts";

/** How far one reader is in a folder: patients finished, of those with something to read. */
export interface ReaderProgress {
  readonly userId: string;
  readonly done: number;
  readonly total: number;
}

export interface Folder {
  readonly id: string;
  /** Undefined when the name could not be read (its metadata did not verify). */
  readonly name: string | undefined;
  /** The verified metadata revision, for the next rename. */
  readonly revision: number;
  /** The names on it; none: open to every reader. */
  readonly readers: readonly ReaderProgress[];
  readonly patients: number;
  readonly done: number;
  readonly total: number;
}

export interface Folders {
  readonly items: readonly Folder[];
  readonly none: Schemas["PatientsRead"];
  /** The readers' profile names by ID; undefined for an account without one. */
  readonly people: ReadonlyMap<string, string | undefined>;
}

/** Whose folder it is, for one member. */
export type FolderKind = "own" | "open" | "others";

export function kindOf(folder: Pick<Folder, "readers">, userId: string): FolderKind {
  if (folder.readers.length === 0) return "open";
  return folder.readers.some((reader) => reader.userId === userId) ? "own" : "others";
}

/** The figure a member sees: their own in their folders, the folder's anywhere else. */
export function progressFor(folder: Folder, userId: string): { done: number; total: number } {
  return folder.readers.find((reader) => reader.userId === userId) ?? folder;
}

/** The folders whose only name is `userId`'s: without them it opens to every reader. */
export function lastNameOf(folders: readonly Folder[], userId: string): Folder[] {
  return folders.filter(({ readers }) => readers.length === 1 && readers[0]?.userId === userId);
}

// --- Dividing patients ------------------------------------------------------------------------

export interface DivideOptions {
  /** One folder per name, read by that person; or `folders` folders without names. */
  readonly into:
    | { readonly kind: "readers"; readonly userIds: readonly string[] }
    | { readonly kind: "folders"; readonly count: number };
  /** Patients two people both read, in a folder of their own. */
  readonly twice?: { readonly count: number; readonly userIds: readonly [string, string] };
}

/** One folder to make. `name` is the caller's to word. */
export interface PlannedFolder {
  readonly key: string;
  readonly readers: readonly string[];
  readonly patientIds: readonly string[];
}

/** A number in [0, `below`) from the browser's random source, without modulo bias. */
function randomBelow(below: number): number {
  const limit = Math.floor(2 ** 32 / below) * below;
  const draw = new Uint32Array(1);
  do crypto.getRandomValues(draw);
  while ((draw[0] as number) >= limit);
  return (draw[0] as number) % below;
}

/** `items` in a random order (Fisher–Yates). */
export function shuffled<T>(items: readonly T[], random: (below: number) => number = randomBelow) {
  const mixed = [...items];
  for (let i = mixed.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [mixed[i], mixed[j]] = [mixed[j] as T, mixed[i] as T];
  }
  return mixed;
}

/**
 * Deals `patientIds`, in the order given, into folders whose sizes differ by at most one, after
 * the patients read twice. Folders that would stay empty are left out.
 */
export function divide(patientIds: readonly string[], options: DivideOptions): PlannedFolder[] {
  const twice = Math.min(options.twice?.count ?? 0, patientIds.length);
  const rest = patientIds.slice(twice);
  const targets =
    options.into.kind === "readers"
      ? options.into.userIds.map((userId) => ({ key: userId, readers: [userId] }))
      : Array.from({ length: options.into.count }, (_, i) => ({ key: `${i + 1}`, readers: [] }));
  const plan: PlannedFolder[] = targets.map((target, i) => ({
    ...target,
    patientIds: rest.filter((_, at) => at % targets.length === i),
  }));
  if (options.twice && twice > 0) {
    plan.push({
      key: "twice",
      readers: options.twice.userIds,
      patientIds: patientIds.slice(0, twice),
    });
  }
  return plan.filter((folder) => folder.patientIds.length > 0);
}

/** `name`, with a number after it when a folder of that name exists. */
export function freeName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  let n = 2;
  while (taken.has(`${name} ${n}`)) n++;
  return `${name} ${n}`;
}

/** The numbers of `count` new folders called `word(n)`, after those that exist. */
export function freeNumbers(
  count: number,
  word: (n: number) => string,
  taken: ReadonlySet<string>,
): number[] {
  const numbers: number[] = [];
  for (let n = 1; numbers.length < count; n++) if (!taken.has(word(n))) numbers.push(n);
  return numbers;
}
