/**
 * The home page's stage: the runs it plays and its words, in every language.
 *
 * The runs are seven real agent runs on the public CT HCC_054 (HCC-TACE-Seg, CC BY 4.0), rendered
 * by `scripts/render3d/runs.py` into `public/hero3d/` (`runs.json` holds each run's model, length
 * and captions; `run-<token>.json` the pointer's place per frame).
 *
 * The captions are condensed by hand from each run's own trace (`scripts/render3d/captions.py`):
 * the events, their order and every number are the run's.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Lang } from "../i18n.ts";

export interface HeroCaption {
  /** Seconds into the run's video. */
  t: number;
  /** The step of the replay it condenses. */
  n: number;
  en: string;
  it: string;
}

export interface HeroRun {
  token: string;
  model: string;
  maker: string;
  /** Seconds. */
  duration: number;
  captions: HeroCaption[];
  /** The model's average cost of one 3D mask in the study, in US dollars (see `COST`). */
  cost: number;
}

/**
 * Cost of one 3D mask (a target) for each model: dollars at the providers' list prices on the day
 * of the run, averaged over the model's 360 3D scans in the study. From the paper's results
 * (`e3.<model>.usd-target`, section E3 and table 3 of "Is an AI Agent a Medical Reader?"). The
 * traces record no cost per run, so this is the model's average, not the price of the run shown.
 */
export const COST: Record<string, number> = {
  opus: 0.412,
  fable: 0.715,
  haiku: 0.014,
  "gpt-6.1-sol": 0.185,
  "gpt-6-luna": 0.024,
  "deepseek-v4.1-flash": 0.03,
  "qwen4-max": 0.193,
};

/** The runs, read from `public/hero3d/runs.json` at build time (the build runs in apps/landing). */
export function heroRuns(): HeroRun[] {
  const file = join(process.cwd(), "public/hero3d/runs.json");
  const doc = JSON.parse(readFileSync(file, "utf8")) as { runs: Omit<HeroRun, "cost">[] };
  return doc.runs.map((run) => {
    const cost = COST[run.token];
    if (cost === undefined) throw new Error(`hero: no cost for ${run.token}`);
    return { ...run, cost };
  });
}

/** The shortest name that tells the seven apart, for the model strip (the full name stays its title). */
export const SHORT: Record<string, string> = {
  opus: "Opus",
  fable: "Fable",
  haiku: "Haiku",
  "gpt-6.1-sol": "Sol",
  "gpt-6-luna": "Luna",
  "deepseek-v4.1-flash": "DeepSeek",
  "qwen4-max": "Qwen",
};

/** Dollars as the paper prints them, to the tenth of a cent, in the page's language. */
export const dollars = (usd: number, lang: Lang): string =>
  lang === "it" ? `${usd.toFixed(3).replace(".", ",")} $` : `$${usd.toFixed(3)}`;

interface HeroText {
  agents: string;
  pause: string;
  play: string;
  costLabel: (usd: string) => string;
  costNote: (usd: string) => string;
  steps: string;
  stepsNote: string;
  credit: string;
  howMade: string;
  posterAlt: string;
  finalAlt: (model: string) => string;
}

export const heroText: Record<Lang, HeroText> = {
  en: {
    agents: "Agents that read this scan",
    pause: "Pause the animation",
    play: "Play the animation",
    costLabel: (usd) => `≈ ${usd} avg. per mask`,
    costNote: (usd) =>
      `About ${usd} per mask: this model's average cost of one 3D mask in the study, at list prices, not the cost of this run`,
    steps: "This run, step by step",
    stepsNote: "One line per step, condensed from the agent's trace.",
    credit: "Image: HCC-TACE-Seg, case HCC_054, CC BY 4.0.",
    howMade: "How this was made",
    posterAlt:
      "A 3D rendering of a public abdominal CT: the ribs and spine in grey, before any agent has drawn.",
    finalAlt: (model) =>
      `A 3D rendering of a public abdominal CT: the ribs and spine in grey, and the masks ${model} committed, drawn as small voxel cubes: the liver in red, the tumour in blue, the portal vein in amber.`,
  },
  it: {
    agents: "Agenti che hanno letto questa scansione",
    pause: "Metti in pausa l'animazione",
    play: "Riproduci l'animazione",
    costLabel: (usd) => `≈ ${usd} in media per maschera`,
    costNote: (usd) =>
      `Circa ${usd} per maschera: il costo medio di una maschera 3D di questo modello nello studio, ai prezzi di listino, non il costo di questa esecuzione`,
    steps: "Questa esecuzione, passo per passo",
    stepsNote: "Una riga per passo, condensata dalla traccia dell'agente.",
    credit: "Immagine: HCC-TACE-Seg, caso HCC_054, CC BY 4.0.",
    howMade: "Come è stato fatto",
    posterAlt:
      "Una resa 3D di una TC addominale pubblica: costole e colonna in grigio, prima che un agente abbia disegnato.",
    finalAlt: (model) =>
      `Una resa 3D di una TC addominale pubblica: costole e colonna in grigio, e le maschere confermate da ${model}, disegnate come piccoli cubi di voxel: il fegato in rosso, il tumore in blu, la vena porta in ambra.`,
  },
};
