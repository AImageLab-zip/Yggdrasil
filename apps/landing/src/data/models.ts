/**
 * The model hub: what the installation's models can do, and the models behind each ability.
 *
 * Abilities come first, in plain words; the model names, authors and licences are the detail under
 * them (owner, 18 December 2026). Every fact is from the processors' own documentation: licences
 * are printed as each model's README states them, and "running" means the processor is in the live
 * catalog. No machine, host or path belongs here.
 */
import type { Lang } from "../i18n.ts";

type L = Record<Lang, string>;

export interface Model {
  name: string;
  what: L;
  by: string;
  /** As the model's own documentation states it; undefined when it states none. */
  licence?: L;
}

export interface Ability {
  id: string;
  title: L;
  text: L;
  on: L;
  mode: "interactive" | "batch" | "sdk";
  models: Model[];
  note?: L;
}

const same = (text: string): L => ({ en: text, it: text });

export const abilities: Ability[] = [
  {
    id: "click",
    title: { en: "Segment with a click", it: "Segmenta con un clic" },
    text: {
      en: "Click on a structure, or draw a box around it, and get its mask and outline on that slice. More clicks refine it.",
      it: "Fai clic su una struttura, o disegna un riquadro attorno, e ottieni la sua maschera e il suo contorno su quella slice. Altri clic la rifiniscono.",
    },
    on: { en: "A slice of a volume", it: "Una slice di un volume" },
    mode: "interactive",
    models: [
      {
        name: "SAM 2",
        what: {
          en: "SAM 2.1 (Hiera large), not fine-tuned: on medical images it often needs several clicks.",
          it: "SAM 2.1 (Hiera large), senza fine-tuning: sulle immagini mediche spesso servono più clic.",
        },
        by: "Meta",
        licence: same("SAM 2 code and weights: Apache-2.0"),
      },
    ],
  },
  {
    id: "scribble",
    title: { en: "Segment in 3D from a scribble", it: "Segmenta in 3D da un tratto" },
    text: {
      en: "Draw a line, a point, a box or a lasso on one slice and get the structure's mask through the whole volume. Negative prompts cut away what leaked.",
      it: "Disegna un tratto, un punto, un riquadro o un lazo su una slice e ottieni la maschera della struttura in tutto il volume. I prompt negativi tolgono ciò che è uscito dai bordi.",
    },
    on: { en: "CT, MR and PET volumes", it: "Volumi TC, RM e PET" },
    mode: "interactive",
    models: [
      {
        name: "nnInteractive",
        what: {
          en: "nnInteractive 1.0, trained on more than 120 3D medical datasets.",
          it: "nnInteractive 1.0, addestrato su più di 120 dataset medici 3D.",
        },
        by: "DKFZ",
        licence: same("nnInteractive code: Apache-2.0. Weights: CC BY-NC-SA 4.0 (non-commercial)"),
      },
    ],
  },
  {
    id: "video",
    title: { en: "Track an object through a video", it: "Segui un oggetto lungo un video" },
    text: {
      en: "Click on an instrument or an organ in one frame and get its mask on every frame of the clip.",
      it: "Fai clic su uno strumento o un organo in un frame e ottieni la sua maschera su ogni frame della clip.",
    },
    on: { en: "Video", it: "Video" },
    mode: "interactive",
    models: [
      {
        name: "SAM 3",
        what: {
          en: "SAM 3 video segmentation, prompted by clicks or a box on a frame.",
          it: "Segmentazione video con SAM 3, con clic o un riquadro su un frame.",
        },
        by: "Meta",
        licence: same("SAM 3 code and weights: Meta's SAM License; Transformers: Apache-2.0"),
      },
    ],
  },
  {
    id: "auto",
    title: { en: "Outline structures automatically", it: "Contorna le strutture in automatico" },
    text: {
      en: "A model segments a whole scan or clip as a job, with no prompt. Its masks arrive as proposals in the task.",
      it: "Un modello segmenta un'intera scansione o clip come elaborazione, senza prompt. Le sue maschere arrivano come proposte nell'attività.",
    },
    on: {
      en: "CBCT, head CT, surgical video, intra-oral scans and photographs",
      it: "CBCT, TC del cranio, video chirurgico, scansioni e fotografie intraorali",
    },
    mode: "batch",
    models: [
      {
        name: "CBCT segmentation (77 structures)",
        what: {
          en: "The 77 ToothFairy3 structures of a dental cone-beam CT: jawbones, teeth, canals, sinuses, pharynx.",
          it: "Le 77 strutture ToothFairy3 di una CBCT dentale: ossa mascellari, denti, canali, seni, faringe.",
        },
        by: "AImageLab",
      },
      {
        name: "ATLAS",
        what: {
          en: "Surgical anatomy in laparoscopic and robotic video: a 29-class mask per frame, and the procedure.",
          it: "Anatomia chirurgica nei video laparoscopici e robotici: una maschera a 29 classi per frame, e la procedura.",
        },
        by: "de Jong et al., MICCAI 2026",
        licence: same(
          "code MIT (ATLAS-model); the weights derive from Meta's DINOv3 (DINOv3 License) and ATLAS-120k (CC BY-NC-SA 4.0): treat them as non-commercial",
        ),
      },
      {
        name: "Subarachnoid hemorrhage segmentation",
        what: {
          en: "The hemorrhage on a non-contrast head CT, as a labelmap.",
          it: "L'emorragia su una TC del cranio senza contrasto, come mappa di etichette.",
        },
        by: "Korja et al., Neurology 2023",
        licence: same("GPL-3.0, as segment-ncct-sah, code and weights"),
      },
      {
        name: "Intra-oral scan teeth and landmarks",
        what: {
          en: "The teeth of a scanned dental arch, numbered by FDI, with landmarks on each tooth.",
          it: "I denti di un'arcata dentale scansionata, numerati FDI, con punti di repere su ogni dente.",
        },
        by: "BracketPrediction",
        licence: same(
          "code: MIT (BracketPrediction and Pointcept, vendored); weights: BracketPrediction's, the segmentation network trained on Teeth3DS, the landmark network on 3DTeethLand and a private dataset",
        ),
      },
      {
        name: "Intra-oral photograph views and teeth",
        what: {
          en: "The clinical view of an intra-oral photograph, and tooth outlines with FDI codes.",
          it: "La vista clinica di una fotografia intraorale, e i contorni dei denti con i codici FDI.",
        },
        by: "AImageLab (IOP-Compass), with SegmentAnyTooth",
        licence: same(
          "code: MIT. Weights: IOP-Compass's on request from its authors; SegmentAnyTooth's under its Non-Commercial License (research only)",
        ),
      },
    ],
  },
  {
    id: "dental",
    title: {
      en: "Prepare and classify dental scans",
      it: "Prepara e classifica le scansioni dentali",
    },
    text: {
      en: "Put an intra-oral scan in its canonical orientation, and classify the bite from the two arches' landmarks.",
      it: "Porta una scansione intraorale nel suo orientamento canonico, e classifica l'occlusione dai punti di repere delle due arcate.",
    },
    on: {
      en: "Intra-oral scans (surface meshes)",
      it: "Scansioni intraorali (mesh di superficie)",
    },
    mode: "batch",
    models: [
      {
        name: "Intra-oral scan orientation",
        what: {
          en: "Returns the same scan in canonical orientation.",
          it: "Restituisce la stessa scansione in orientamento canonico.",
        },
        by: "AImageLab",
      },
      {
        name: "Bits2Bites",
        what: {
          en: "Five occlusion classes from both arches' landmarks.",
          it: "Cinque classi di occlusione dai punti di repere di entrambe le arcate.",
        },
        by: "AImageLab, MICCAI 2025 ODIN workshop",
        licence: same("code: MIT (Bits2Bites, a Pointcept fork). Weights: AImageLab's"),
      },
    ],
  },
  {
    id: "dictate",
    title: { en: "Dictate instead of typing", it: "Detta invece di scrivere" },
    text: {
      en: "Speak into a text field and get the words as free text, in 30 languages. The model keeps no audio and logs no text.",
      it: "Parla in un campo di testo e ottieni le parole come testo libero, in 30 lingue. Il modello non conserva l'audio e non registra il testo.",
    },
    on: {
      en: "Your voice, for any text answer",
      it: "La tua voce, per qualsiasi risposta di testo",
    },
    mode: "interactive",
    models: [
      {
        name: "Qwen3-ASR",
        what: { en: "Qwen3-ASR-1.7B, live dictation.", it: "Qwen3-ASR-1.7B, dettatura dal vivo." },
        by: "Qwen",
        licence: same("code (qwen-asr) and weights: Apache-2.0"),
      },
    ],
  },
  {
    id: "agent",
    title: { en: "An AI agent reads the scan", it: "Un agente di IA legge la scansione" },
    text: {
      en: "An unmodified AI agent finds each structure, prompts the interactive model, checks the 3D result, corrects it, and commits one mask per target with a confidence from 1 to 5. Every run leaves a trace you can replay.",
      it: "Un agente di IA non modificato trova ogni struttura, dà i prompt al modello interattivo, controlla il risultato 3D, lo corregge e conferma una maschera per struttura con una sicurezza da 1 a 5. Ogni esecuzione lascia una traccia che puoi rivedere.",
    },
    on: { en: "3D volumes and video", it: "Volumi 3D e video" },
    mode: "batch",
    models: [
      {
        name: "Agent reader",
        what: {
          en: "Claude Code as the agent, prompting nnInteractive on volumes and SAM 3 on video. Started by hand, never automatically.",
          it: "Claude Code come agente, con prompt a nnInteractive sui volumi e a SAM 3 sui video. Si avvia a mano, mai automaticamente.",
        },
        by: "AImageLab, on DKFZ's nninteractive-agent",
        licence: same("nninteractive-agent: Apache-2.0"),
      },
    ],
    note: {
      en: "Rendered views of the image and the request text go to the agent's model provider. A run needs an admin's explicit consent to send views, and hosted agents may read only public, de-identified data.",
      it: "Le viste renderizzate dell'immagine e il testo della richiesta vanno al fornitore del modello dell'agente. Un'esecuzione richiede il consenso esplicito di un amministratore all'invio delle viste, e gli agenti ospitati possono leggere solo dati pubblici e de-identificati.",
    },
  },
];

/** Abilities that are built or planned, and not running on this installation. */
export const comingSoon: { title: L; text: L; model: string; state: L }[] = [
  {
    title: { en: "Segment by naming it", it: "Segmenta dicendo cosa cerchi" },
    text: {
      en: "Type a noun phrase and get a mask for every instance on the image.",
      it: "Scrivi un sintagma nominale e ottieni una maschera per ogni istanza nell'immagine.",
    },
    model: "SAM 3 text segmentation",
    state: { en: "Built, not started", it: "Costruito, non avviato" },
  },
  {
    title: {
      en: "Remove the face from a head scan",
      it: "Rimuovi il volto da una scansione della testa",
    },
    text: {
      en: "A labelmap of the face, and the ears, to take out of a head CT or MRI before it is shared.",
      it: "Una mappa di etichette del volto, e delle orecchie, da togliere da una TC o RM della testa prima di condividerla.",
    },
    model: "Head CT/MRI defacing",
    state: { en: "Planned", it: "Pianificato" },
  },
  {
    title: { en: "Segment the whole body on CT", it: "Segmenta tutto il corpo su TC" },
    text: {
      en: "Whole-body structures on CT, and craniofacial ones on CT and CBCT.",
      it: "Le strutture di tutto il corpo su TC, e quelle craniofacciali su TC e CBCT.",
    },
    model: "TotalSegmentator",
    state: { en: "An SDK example, not deployed", it: "Un esempio dell'SDK, non installato" },
  },
  {
    title: {
      en: "Carry a reader's mask through a video",
      it: "Porta la maschera di un lettore lungo un video",
    },
    text: {
      en: "From the frames a reader annotated, a proposal for the frames in between.",
      it: "Dai frame annotati da un lettore, una proposta per i frame intermedi.",
    },
    model: "SAM 2.1 video propagation",
    state: { en: "An SDK example, not deployed", it: "Un esempio dell'SDK, non installato" },
  },
];

/** The SDK's own first example (`sdk/python-processor/README.md`), verbatim. */
export const sdkInstall = `pip install "yggdrasil-processor[volumes]"`;
export const sdkExample = `from yggdrasil_processor import Job
from yggdrasil_processor.volumes import labelmap_bytes, load_series


def process(job: Job) -> None:
    for series in job.targets_as("series"):
        volume = load_series(series, job)  # an [i, j, k] numpy array on the canonical geometry
        mask = (volume.data > job.parameters["threshold"]).astype("uint8")
        job.log(f"{int(mask.sum())} voxels", progress=1.0)
        job.add_labelmap("mask", series, labelmap_bytes(volume.geometry, mask), {1: "foreground"})`;
export const sdkRun = "ygg-processor run threshold:process";
