/**
 * The home page's two clip stages: the open models (`ModelsStage.astro`) and the workspace
 * (`WorkspaceLoop.astro`), both played by `scripts/clips.ts`.
 *
 * The model clips are built by `scripts/models/build.py` into `public/models/`. Only models of the
 * live catalog (`models.ts`) that have real material are here, and `source` says whose masks the
 * clip shows: the model's own answers, or a dataset's reference labels where no output exists.
 * The workspace loop is recorded by `apps/web/e2e/landing-workspace.spec.ts`.
 */
import type { Lang } from "../i18n.ts";
import { abilities } from "./models.ts";

type L = Record<Lang, string>;

export interface ModelClip {
  /** File name in `public/models/`. */
  token: "nninteractive" | "sam3" | "cbct" | "agent";
  name: L;
  /** What it reads. */
  tag: L;
  /** One line. */
  text: L;
  /** The images' dataset, and whose masks these are. */
  source: L;
  /** The clip in words. */
  alt: L;
}

export const modelClips: ModelClip[] = [
  {
    token: "nninteractive",
    name: { en: "nnInteractive", it: "nnInteractive" },
    tag: { en: "CT · MR · PET", it: "TC · RM · PET" },
    text: {
      en: "Scribble on one slice, get the organ in 3D.",
      it: "Un tratto su una slice, l'organo in 3D.",
    },
    source: {
      en: "CT from HCC-TACE-Seg. Masks: nnInteractive's own.",
      it: "TC da HCC-TACE-Seg. Maschere: di nnInteractive.",
    },
    alt: {
      en: "An abdominal CT slice: one scribble on the liver gives its mask on every slice, then a box around a tumour gives the tumour's.",
      it: "Una slice di TC dell'addome: un tratto sul fegato dà la sua maschera su ogni slice, poi un riquadro attorno a un tumore dà quella del tumore.",
    },
  },
  {
    token: "sam3",
    name: { en: "SAM 3", it: "SAM 3" },
    tag: { en: "Video", it: "Video" },
    text: {
      en: "Click once, follow it through the clip.",
      it: "Un clic, e lo segue per tutta la clip.",
    },
    source: {
      en: "Video from CholecSeg8k. Masks: SAM 3's own.",
      it: "Video da CholecSeg8k. Maschere: di SAM 3.",
    },
    alt: {
      en: "A laparoscopic video: a click on the gallbladder and one on the grasper, and both masks follow them on every frame.",
      it: "Un video laparoscopico: un clic sulla colecisti e uno sulla pinza, e le due maschere li seguono su ogni frame.",
    },
  },
  {
    token: "cbct",
    name: { en: "CBCT segmentation", it: "Segmentazione CBCT" },
    tag: { en: "Dental CBCT", it: "CBCT dentale" },
    text: {
      en: "77 structures at once, with no prompt.",
      it: "77 strutture in una volta, senza prompt.",
    },
    source: {
      en: "CBCT from ToothFairy3. Reference labels, not this model's output.",
      it: "CBCT da ToothFairy3. Etichette di riferimento, non l'output del modello.",
    },
    alt: {
      en: "A dental cone-beam CT scrolled slice by slice, with the dataset's reference labels: the teeth by type, the nerve canals, the lower jaw and the pharynx.",
      it: "Una CBCT dentale scorsa slice per slice, con le etichette di riferimento del dataset: i denti per tipo, i canali dei nervi, la mandibola e la faringe.",
    },
  },
  {
    token: "agent",
    name: { en: "Agent reader", it: "Agente lettore" },
    tag: { en: "CT · MR · Video", it: "TC · RM · Video" },
    text: {
      en: "An AI agent prompts, checks and corrects.",
      it: "Un agente di IA dà i prompt, controlla e corregge.",
    },
    source: {
      en: "MRI from FedBCa. Mask: from Claude Opus 5.5's prompts to nnInteractive.",
      it: "RM da FedBCa. Maschera: dai prompt di Claude Opus 5.5 a nnInteractive.",
    },
    alt: {
      en: "A bladder MRI: an agent's pointer scrolls to the tumour, scribbles on it, checks the mask slice by slice and adds the slice it missed.",
      it: "Una RM della vescica: il puntatore di un agente scorre fino al tumore, ci traccia sopra, controlla la maschera slice per slice e aggiunge la slice mancante.",
    },
  },
];

/** How many models the catalog lists. */
export const modelCount = abilities.reduce((n, ability) => n + ability.models.length, 0);
