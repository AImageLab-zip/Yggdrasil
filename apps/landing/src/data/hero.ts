/**
 * The home page's stage: the scenes it plays and its words, in every language.
 *
 * Two public scans, rendered by `scripts/render3d/scenes.py` into `public/hero3d/` (`scenes.json`
 * holds each scene's length and captions; `track-<scene>.json` the pointer per frame, whose it is
 * and when it clicks). Each opens as one 2D slice, becomes 3D, and its masks arrive in three beats:
 * automatic, an agent, a reader's clicks. The masks are real (the dataset's reference labels, or
 * intensity thresholds computed for this page); who draws which, and the pace, are staged.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Lang } from "../i18n.ts";

export interface HeroCaption {
  /** Seconds into the scene's video. */
  t: number;
  en: string;
  it: string;
}

export interface HeroScene {
  token: "maxillo" | "brain";
  title: Record<Lang, string>;
  /** Seconds. */
  duration: number;
  captions: HeroCaption[];
}

/** The scenes, in playing order, read from `public/hero3d/scenes.json` at build time. */
export function heroScenes(): HeroScene[] {
  const file = join(process.cwd(), "public/hero3d/scenes.json");
  return (JSON.parse(readFileSync(file, "utf8")) as { scenes: HeroScene[] }).scenes;
}

interface HeroText {
  scenes: string;
  pause: string;
  play: string;
  who: { agent: string; reader: string };
  staged: string;
  steps: string;
  stepsNote: string;
  credit: string;
  howMade: string;
  posterAlt: string;
  finalAlt: Record<HeroScene["token"], string>;
}

export const heroText: Record<Lang, HeroText> = {
  en: {
    scenes: "Scans in this animation",
    pause: "Pause the animation",
    play: "Play the animation",
    who: { agent: "Agent", reader: "Reader" },
    staged: "Public scans · real masks · staged sequence",
    steps: "This scene, step by step",
    stepsNote: "One line per step of the animation.",
    credit:
      "Images: ToothFairy3, case F_009, CC BY-SA 4.0; UPENN-GBM, case 00003, CC BY 4.0. The dental masks are ToothFairy3's reference labels, the brain masks intensity thresholds; which step draws them is staged.",
    howMade: "How this was made",
    posterAlt: "One sagittal slice of a public dental cone-beam CT, before it is shown in 3D.",
    finalAlt: {
      maxillo:
        "A 3D rendering of a public dental cone-beam CT: the jawbones in translucent grey, all 32 teeth coloured by type, both inferior alveolar canals in red, the lower jaw in violet and the upper jaw in blue, drawn as small voxel cubes.",
      brain:
        "A 3D rendering of a public brain MRI: the head in translucent grey, the oedema in amber, the tumour in red and the ventricles in blue, drawn as small voxel cubes.",
    },
  },
  it: {
    scenes: "Scansioni in questa animazione",
    pause: "Metti in pausa l'animazione",
    play: "Riproduci l'animazione",
    who: { agent: "Agente", reader: "Lettore" },
    staged: "Scansioni pubbliche · maschere reali · sequenza simulata",
    steps: "Questa scena, passo per passo",
    stepsNote: "Una riga per passo dell'animazione.",
    credit:
      "Immagini: ToothFairy3, caso F_009, CC BY-SA 4.0; UPENN-GBM, caso 00003, CC BY 4.0. Le maschere dentali sono le etichette di riferimento di ToothFairy3, quelle del cervello soglie di intensità; quale passo le disegna è simulato.",
    howMade: "Come è stato fatto",
    posterAlt:
      "Una sezione sagittale di una CBCT dentale pubblica, prima di essere mostrata in 3D.",
    finalAlt: {
      maxillo:
        "Una resa 3D di una CBCT dentale pubblica: le ossa mascellari in grigio traslucido, tutti i 32 denti colorati per tipo, i due canali alveolari inferiori in rosso, la mandibola in viola e la mascella in blu, disegnati come piccoli cubi di voxel.",
      brain:
        "Una resa 3D di una RM cerebrale pubblica: la testa in grigio traslucido, l'edema in ambra, il tumore in rosso e i ventricoli in blu, disegnati come piccoli cubi di voxel.",
    },
  },
};
