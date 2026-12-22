/**
 * The home page's stage: the scenes it plays and its words, in every language.
 *
 * Five public scans, rendered by `scripts/render3d/scenes.py` into `public/hero3d/` (`scenes.json`
 * holds each scene's length, tab and captions; `track-<scene>.json` the pointer per frame, whose it
 * is and when it clicks). Each opens as one slice in a viewer, its anatomy grows out of the slice in
 * 3D, and the dataset's own reference labels fill in: automatic first, then one step by an agent,
 * then one reader's click. The labels are real; who draws which, the order and the pace are staged.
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
  token: "maxillo" | "brain" | "spine" | "arteries" | "abdomen";
  title: Record<Lang, string>;
  /** The short name on its tab. */
  tab: Record<Lang, string>;
  /** Seconds. */
  duration: number;
  captions: HeroCaption[];
}

/** The scenes, in playing order, read from `public/hero3d/scenes.json` at build time. */
export function heroScenes(): HeroScene[] {
  const file = join(process.cwd(), "public/hero3d/scenes.json");
  return (JSON.parse(readFileSync(file, "utf8")) as { scenes: HeroScene[] }).scenes;
}

/**
 * The scans come in two framings. On laptops the picture runs to the window's edge, which is close to
 * the page's margin there (6:5, cropped to its place); from 1600 px, where the two part, it is a
 * square that ends at the margin with the subject whole (`public/hero3d/square/`). The query is
 * the one of `styles/hero.css`.
 */
export const heroWide = "(min-width: 100rem)";
export const heroNarrow = `not all and ${heroWide}`;
export const heroPosters = [
  { media: heroWide, base: "/hero3d/square/", full: 1280, sizes: "42rem" },
  {
    media: heroNarrow,
    base: "/hero3d/",
    full: 1440,
    sizes: "(min-width: 48rem) 55vw, 100vw",
  },
];

/** The two sizes of a still, as a `srcset`. */
export const heroSrcset = (name: string, ext: "avif" | "webp", full: number) =>
  `${name}-800.${ext} 800w, ${name}.${ext} ${full}w`;

interface HeroText {
  scenes: string;
  pause: string;
  play: string;
  who: { agent: string; reader: string };
  steps: string;
  stepsNote: string;
  posterAlt: string;
  finalAlt: Record<HeroScene["token"], string>;
}

export const heroText: Record<Lang, HeroText> = {
  en: {
    scenes: "Scans in this animation",
    pause: "Pause the animation",
    play: "Play the animation",
    who: { agent: "Agent", reader: "Reader" },
    steps: "This scene, step by step",
    stepsNote: "One line per step of the animation.",
    posterAlt: "One sagittal slice of a public dental cone-beam CT, before it is shown in 3D.",
    finalAlt: {
      maxillo:
        "A 3D rendering of a public dental cone-beam CT: 32 teeth with their roots, from pale green incisors to blue molars, the nerve canals in coral and the lower jaw in translucent amber.",
      brain:
        "A 3D rendering of a public brain MRI, the near half turned to glass: the folded cortex coloured by lobe, and inside it the ventricles, the deep nuclei and the hippocampus.",
      spine:
        "A 3D rendering of a public spine CT: every vertebra from the neck to the lower back in a ramp from sand to violet, an extra thoracic one in coral.",
      arteries:
        "A 3D rendering of a public MR angiography: the arteries at the base of the brain, coloured by segment, inside the faint outline of the brain.",
      abdomen:
        "A 3D rendering of a public abdominal CT: kidneys, spleen, pancreas and the large vessels behind a liver and a stomach of glass.",
    },
  },
  it: {
    scenes: "Scansioni in questa animazione",
    pause: "Metti in pausa l'animazione",
    play: "Riproduci l'animazione",
    who: { agent: "Agente", reader: "Lettore" },
    steps: "Questa scena, passo per passo",
    stepsNote: "Una riga per passo dell'animazione.",
    posterAlt:
      "Una sezione sagittale di una CBCT dentale pubblica, prima di essere mostrata in 3D.",
    finalAlt: {
      maxillo:
        "Una resa 3D di una CBCT dentale pubblica: 32 denti con le radici, dagli incisivi verde chiaro ai molari blu, i canali dei nervi in corallo e la mandibola in ambra traslucida.",
      brain:
        "Una resa 3D di una RM cerebrale pubblica, con la metà più vicina trasparente: la corteccia con le sue pieghe colorata per lobo e, all'interno, i ventricoli, i nuclei profondi e l'ippocampo.",
      spine:
        "Una resa 3D di una TC pubblica della colonna: ogni vertebra dal collo alla zona lombare in una scala dal sabbia al viola, una toracica in più in corallo.",
      arteries:
        "Una resa 3D di un'angio-RM pubblica: le arterie alla base del cervello, colorate per segmento, dentro il contorno tenue del cervello.",
      abdomen:
        "Una resa 3D di una TC pubblica dell'addome: reni, milza, pancreas e grandi vasi dietro un fegato e uno stomaco trasparenti.",
    },
  },
};
