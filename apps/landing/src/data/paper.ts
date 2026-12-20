/**
 * The study "Is an AI Agent a Medical Reader?" as the landing site cites it. Every number is from
 * the paper's abstract or the section named beside it (arXiv version of 30 November 2026); change
 * them only together with the paper.
 */
import type { Lang } from "../i18n.ts";

type L = Record<Lang, string>;

/** The preprint on arXiv. The BibTeX, the "Paper" links and the JSON-LD of the agent page read them from here. */
export const ARXIV_ID = "2612.04626";
export const PAPER_URL = `https://arxiv.org/abs/${ARXIV_ID}`;

export const paper = {
  title: "Is an AI Agent a Medical Reader?",
  subtitle: "Yggdrasil: A Controlled Human-Agent Annotation Study for Medical Image Segmentation",
  authors: ["Lorenzo Borghi", "Federico Bolelli"],
  affiliation: "University of Modena and Reggio Emilia, Italy",
  year: 2026,
  url: PAPER_URL,
};

export const paperBibtex = `@misc{borghi2026agentreader,
  author        = {Borghi, Lorenzo and Bolelli, Federico},
  title         = {Is an {AI} Agent a Medical Reader? {Yggdrasil}: A Controlled Human-Agent Annotation Study for Medical Image Segmentation},
  year          = {2026},
  eprint        = {${ARXIV_ID}},
  archivePrefix = {arXiv},
  url           = {${PAPER_URL}}
}`;

/** The three headline numbers, each with exactly what it measures (abstract; sections 4 and 5). */
export const headline: { value: string; label: L; detail: L }[] = [
  {
    value: "89%",
    label: {
      en: "of the experts' agreement with each other",
      it: "dell'accordo degli esperti tra loro",
    },
    detail: {
      en: "The best agent, GPT-6.1 Sol, agrees with the four readers 89% as closely as the readers agree with each other (Williams' index, on the 41 scans all four read from scratch). It is not accuracy: on those scans its Dice against the reference is 0.669, the readers' 0.716.",
      it: "Il miglior agente, GPT-6.1 Sol, concorda con i quattro lettori all'89% di quanto i lettori concordano tra loro (indice di Williams, sulle 41 scansioni che tutti e quattro hanno letto da zero). Non è un'accuratezza: su quelle scansioni il suo Dice rispetto al riferimento è 0,669, quello dei lettori 0,716.",
    },
  },
  {
    value: "30%",
    label: {
      en: "less human time, in a simulation",
      it: "di tempo umano in meno, in una simulazione",
    },
    detail: {
      en: "If people redo only the targets the agent rated below 4 of 5 or did not commit, the labels are as accurate as the readers' own. It assumes that keeping a mask costs no review time.",
      it: "Se le persone rifanno solo le strutture che l'agente ha valutato sotto 4 su 5 o non ha confermato, le etichette sono accurate quanto quelle dei lettori. Presuppone che tenere una maschera non costi tempo di revisione.",
    },
  },
  {
    value: "$0.18",
    label: { en: "per mask, with the best agent", it: "per maschera, con il miglior agente" },
    detail: {
      en: "What a 3D target costs with that agent, at its provider's list prices on the day of the run, in 1.63 minutes. The eight agents range from $0.01 to $0.72.",
      it: "Quanto costa una struttura 3D con quell'agente, ai prezzi di listino del fornitore nel giorno dell'esecuzione, in 1,63 minuti. Gli otto agenti vanno da 0,01 a 0,72 dollari.",
    },
  },
];

/** Further findings of the abstract, for the agent page. */
export const findings: L[] = [
  {
    en: "On 4 of 12 structures the best agent is as accurate as the readers and agrees with them as closely as they agree with each other.",
    it: "Su 4 strutture su 12 il miglior agente è accurato quanto i lettori e concorda con loro quanto loro concordano tra sé.",
  },
  {
    en: "Agents differ mainly in finding structures: the first prompt lands on the target for 37 to 78% of targets.",
    it: "Gli agenti differiscono soprattutto nel trovare le strutture: il primo prompt cade sulla struttura giusta nel 37-78% dei casi.",
  },
  {
    en: "Agent confidence predicts accuracy (Spearman's ρ with Dice up to 0.72): masks rated 4 or 5 of 5 are as accurate as the readers'.",
    it: "La sicurezza dell'agente predice l'accuratezza (ρ di Spearman con il Dice fino a 0,72): le maschere valutate 4 o 5 su 5 sono accurate quanto quelle dei lettori.",
  },
  {
    en: "Correcting an agent's labels takes 0.63 of the time needed to annotate from scratch; on the liver task it saved no time.",
    it: "Correggere le etichette di un agente richiede 0,63 volte il tempo necessario per annotare da zero; nell'attività sul fegato non ha fatto risparmiare tempo.",
  },
];

/** The eight agents as the paper names them (section 4), with their provider and harness. */
export const agents = [
  { name: "Claude Opus 5.5", maker: "Anthropic", harness: "Claude Code" },
  { name: "Claude Fable 5.2", maker: "Anthropic", harness: "Claude Code" },
  { name: "Claude Haiku 5.5", maker: "Anthropic", harness: "Claude Code" },
  { name: "GPT-6.1 Sol", maker: "OpenAI", harness: "Codex" },
  { name: "GPT-6 Luna", maker: "OpenAI", harness: "Codex" },
  { name: "DeepSeek v4.1 Flash", maker: "DeepSeek", harness: "Codex" },
  { name: "GLM-5.3 Flash", maker: "Z.ai", harness: "Codex" },
  { name: "Qwen 4 Max", maker: "Alibaba", harness: "Codex" },
];

/**
 * The four tasks (section 4, table 1) and their datasets. Licences are as the paper's supplement
 * and the study's data preparation notes state them.
 */
export const tasks: {
  id: "dental" | "liver" | "bladder" | "video";
  name: L;
  dataset: string;
  credit: string;
  href?: string;
  licence: string;
  scans?: number;
  clips?: number;
  targets: number;
}[] = [
  {
    id: "dental",
    name: { en: "Dental CBCT", it: "CBCT dentale" },
    dataset: "ToothFairy3",
    credit: "Lumetti et al., MICCAI 2026",
    licence: "CC BY-NC-SA 4.0",
    scans: 52,
    targets: 371,
  },
  {
    id: "liver",
    name: { en: "Liver CT", it: "TC del fegato" },
    dataset: "HCC-TACE-Seg",
    credit: "Moawad et al., The Cancer Imaging Archive, 2021",
    href: "https://doi.org/10.7937/TCIA.5FNA-0924",
    licence: "CC BY 4.0",
    scans: 89,
    targets: 267,
  },
  {
    id: "bladder",
    name: { en: "Bladder MRI", it: "RM della vescica" },
    dataset: "FedBCa",
    credit: "Cao et al., Scientific Data, 2024",
    href: "https://doi.org/10.5281/zenodo.13622759",
    licence: "CC BY 4.0",
    scans: 219,
    targets: 219,
  },
  {
    id: "video",
    name: { en: "Surgical video", it: "Video chirurgico" },
    dataset: "CholecSeg8k",
    credit: "Hong et al., 2020, on Cholec80 (Twinanda et al., 2017)",
    licence: "CC BY-NC-SA 4.0",
    clips: 30,
    targets: 90,
  },
];
