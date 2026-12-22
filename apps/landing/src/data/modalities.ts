/**
 * The imaging modalities the platform reads, for the home page: one per modality plugin
 * (`plugins/modality-*`), read from each plugin's `descriptor.json` at build time (the build runs in
 * apps/landing). The list and the file types are the manifests'; the short line under each name is
 * written here, in every language, and the build fails when a plugin has none, so a new modality
 * cannot ship without its line. The pictures are built from each plugin's own public samples by
 * `scripts/showcase/build.py` (`public/modalities/<name>.webp`); the forms plugin has no images.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Lang } from "../i18n.ts";

interface Descriptor {
  id: string;
  name: string;
  formats: { id: string; extensions?: string[] }[];
}

export interface Modality {
  id: string;
  name: string;
  text: string;
  /** The file extensions it reads, from the manifest. */
  extensions: string[];
  /** `/modalities/<name>.webp`, when the plugin ships samples. */
  picture?: string;
}

/** The order on the page: the most common first. */
const ORDER = ["volume", "image2d", "slide", "video", "ultrasound", "signal", "mesh", "forms"];

const words: Record<string, Record<Lang, { name?: string; text: string }>> = {
  "ygg.volume": {
    en: { text: "CT, MRI, cone-beam CT and PET/CT, in 2D slices and in 3D." },
    it: { name: "Volumi", text: "TC, RM, CBCT e PET/TC, in sezioni 2D e in 3D." },
  },
  "ygg.image2d": {
    en: { text: "X-ray, panoramic, cephalometric and mammography images, and clinical photos." },
    it: {
      name: "Immagini 2D",
      text: "Radiografie, panoramiche, cefalometrie, mammografie e fotografie cliniche.",
    },
  },
  "ygg.slide": {
    en: { text: "Pathology slides as tiled pyramids, annotated at full resolution." },
    it: {
      name: "Vetrini digitali",
      text: "Vetrini di patologia come piramidi di tasselli, annotati alla piena risoluzione.",
    },
  },
  "ygg.video": {
    en: { text: "Endoscopy, laparoscopy and surgical video, frame by frame." },
    it: {
      name: "Video",
      text: "Endoscopia, laparoscopia e video chirurgici, fotogramma per fotogramma.",
    },
  },
  "ygg.ultrasound": {
    en: { text: "Stills and cine loops, measured in millimetres where the scanner is calibrated." },
    it: {
      name: "Ecografia",
      text: "Immagini e sequenze cine, misurate in millimetri dove l'ecografo è calibrato.",
    },
  },
  "ygg.signal": {
    en: { text: "ECG and EEG as waveforms, annotated with intervals and events." },
    it: {
      name: "Segnali (ECG, EEG)",
      text: "ECG ed EEG come tracciati, annotati con intervalli ed eventi.",
    },
  },
  "ygg.mesh": {
    en: { text: "Intra-oral and 3D surface scans, with landmarks and painted regions." },
    it: {
      name: "Mesh di superficie",
      text: "Scansioni intraorali e di superficie 3D, con punti di repere e regioni dipinte.",
    },
  },
  "ygg.forms": {
    en: { text: "Clinical forms with no images: case report forms on their own." },
    it: { name: "Solo moduli", text: "Moduli clinici senza immagini: schede raccolta dati a sé." },
  },
};

/** Every modality plugin, in the page's language. */
export function modalities(lang: Lang): Modality[] {
  const plugins = join(process.cwd(), "../../plugins");
  const found = readdirSync(plugins)
    .filter((dir) => dir.startsWith("modality-"))
    .map((dir) => {
      const name = dir.slice("modality-".length);
      const descriptor = JSON.parse(
        readFileSync(join(plugins, dir, "descriptor.json"), "utf8"),
      ) as Descriptor;
      const own = words[descriptor.id]?.[lang];
      if (!own) throw new Error(`modalities: no ${lang} line for ${descriptor.id}`);
      const picture = `/modalities/${name}.webp`;
      return {
        key: name,
        id: descriptor.id,
        name: own.name ?? descriptor.name,
        text: own.text,
        extensions: [...new Set(descriptor.formats.flatMap((f) => f.extensions ?? []))],
        picture: existsSync(join(process.cwd(), "public", picture)) ? picture : undefined,
      };
    });
  const rank = (key: string) => (ORDER.includes(key) ? ORDER.indexOf(key) : ORDER.length);
  return found
    .sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key))
    .map(({ key: _, ...modality }) => modality);
}
