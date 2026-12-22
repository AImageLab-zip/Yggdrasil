/**
 * The replay player's data as the pages need it at build time: the cases under `public/replays/`
 * (built by `scripts/replays/build.py` from real agent runs on public cases) and the text of a run's
 * steps, which is the player's text alternative.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Lang, t } from "../i18n.ts";

export interface ReplayFrame {
  n: number;
  t: number;
  kind: "say" | "view" | "prompt" | "undo" | "discard" | "commit" | "delete" | "edit";
  slice: number;
  mask: number | null;
  view?: [number, number, number];
  text?: string;
  tool?: string;
  positive?: boolean;
  object?: string;
  points?: [number, number][];
  planes?: number[];
  voxels?: number;
  confidence?: number;
}

export interface ReplayRun {
  case: string;
  model: string;
  maker: string;
  harness: string;
  duration: number;
  steps: number;
  shown: number;
  width: number;
  height: number;
  planes: number;
  committed: { object: string; voxels: number }[];
  frames: ReplayFrame[];
}

export interface ReplayCase {
  id: "liver" | "dental" | "bladder" | "video";
  case: string;
  kind: "volume" | "video";
  width: number;
  height: number;
  planes: number;
  spacing: [number, number, number] | null;
  segmenter: string;
  targets: { id: string; name: string; guideline: string }[];
  images: Record<string, string>;
  runs: {
    token: string;
    model: string;
    maker: string;
    harness: string;
    duration: number;
    steps: number;
    shown: number;
    prompts: number;
    undos: number;
    committed: { object: string; voxels: number }[];
  }[];
}

// Resolved from the package (the build and the dev server both run in `apps/landing`): in a build,
// `import.meta.url` is a bundled chunk under `dist/`, not this file.
const root = join(process.cwd(), "public/replays/");
const read = <T>(path: string): T => JSON.parse(readFileSync(`${root}${path}`, "utf8")) as T;

export const replayCase = (id: ReplayCase["id"]): ReplayCase =>
  read<ReplayCase>(`${id}/index.json`);
export const replayRun = (id: ReplayCase["id"], token: string): ReplayRun =>
  read<ReplayRun>(`${id}/${token}.json`);

/** One step as a sentence: what the player's step list and its timeline labels say. */
export function stepText(lang: Lang, frame: ReplayFrame, video: boolean): string {
  const m = t(lang).replay.text;
  const where = video ? m.frame(frame.slice) : m.slice(frame.slice);
  const object = frame.object ?? "";
  switch (frame.kind) {
    case "say":
      return `“${frame.text ?? ""}”`;
    case "view":
      return m.view(where);
    case "prompt":
      return m.prompt(
        frame.positive ? m.positive : m.negative,
        m.tools[frame.tool ?? ""] ?? frame.tool ?? "",
        where,
        object,
        (frame.voxels ?? 0).toLocaleString(lang === "it" ? "it-IT" : "en-GB"),
      );
    case "undo":
      return m.undo(object);
    case "discard":
      return m.discard(object);
    case "commit":
      return m.commit(object, frame.confidence ?? 0) + (frame.text ? ` “${frame.text}”` : "");
    case "delete":
      return m.delete(object);
    case "edit":
      return m.edit(object);
  }
}

/** Seconds as the agent's clock shows them: "1:27". */
export const clock = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;
