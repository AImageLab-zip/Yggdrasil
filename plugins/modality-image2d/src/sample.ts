/**
 * The 2D image plugin's samples for the wizard's workspace preview (declared by the plugin): real
 * pictures from public datasets, cut down by `scripts/samples/build.py` and shipped in `samples/`
 * (credited in its SOURCES.md), loaded only when the preview shows them. The entry's name picks
 * the kind: a mammogram, a fundus photo, a dermoscopy photo (for any other photo), else a chest
 * radiograph.
 */
import {
  fetchSample,
  type PreviewCredit,
  type PreviewEntry,
  type PreviewSequence,
  type PreviewSeries,
} from "@yggdrasil/plugin-api";

interface Sample {
  readonly file: URL;
  readonly width: number;
  readonly height: number;
  readonly credit: PreviewCredit;
  /** Words of an entry's name or ID that ask for it (English and Italian). */
  readonly words?: RegExp;
}

const LIDC_IDRI: PreviewCredit = {
  title: "LIDC-IDRI",
  author: "Armato et al., TCIA",
  url: "https://doi.org/10.7937/K9/TCIA.2015.LO9QL9SX",
  licence: "CC BY 3.0",
  licenceUrl: "https://creativecommons.org/licenses/by/3.0/",
  adapted: true,
};

/**
 * The samples, by kind, in the order an entry's words are tried ("Fundus photo" is a fundus, any
 * other photo a skin lesion's): JPEG pictures without metadata.
 */
export const SAMPLE_PICTURES = {
  mammogram: {
    file: new URL("../samples/mammogram.jpg", import.meta.url),
    width: 386,
    height: 1280,
    words: /mammo|breast|seno|mammell/i,
    credit: {
      title: "CMMD",
      author: "Cui et al., TCIA",
      url: "https://doi.org/10.7937/tcia.eqde-4b16",
      licence: "CC BY 4.0",
      licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
      adapted: true,
    },
  },
  fundus: {
    file: new URL("../samples/fundus.jpg", import.meta.url),
    width: 1200,
    height: 800,
    words: /fundus|retin|\beyes?\b|ocular|ophthalm|occhi|oftalm/i,
    credit: {
      title: "Fundus photo right eye",
      author: "Meri Vukicevic, Wikimedia Commons",
      url: "https://commons.wikimedia.org/wiki/File:Fundus_photo_right_eye.jpg",
      licence: "CC BY-SA 3.0",
      licenceUrl: "https://creativecommons.org/licenses/by-sa/3.0/",
      adapted: true,
    },
  },
  dermoscopy: {
    file: new URL("../samples/dermoscopy.jpg", import.meta.url),
    width: 1022,
    height: 767,
    words: /derm|skin|lesion|mole|naev|nev[io]|melan|pelle|cutane|photo|foto/i,
    credit: {
      title: "ISIC Archive",
      author: "International Skin Imaging Collaboration",
      url: "https://api.isic-archive.com/images/ISIC_0000000/",
      licence: "CC0 1.0",
      licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
      adapted: true,
    },
  },
  radiograph: {
    file: new URL("../samples/chest-xray.jpg", import.meta.url),
    width: 1098,
    height: 1280,
    credit: LIDC_IDRI,
  },
} as const satisfies Record<string, Sample>;

export type PictureKind = keyof typeof SAMPLE_PICTURES;

/** The kind of picture an entry's name or ID asks for; a radiograph when none does. */
export function pictureKind(entry: PreviewEntry | undefined): PictureKind {
  const text = `${entry?.name ?? ""} ${entry?.id ?? ""}`;
  for (const [kind, sample] of Object.entries(SAMPLE_PICTURES) as [PictureKind, Sample][]) {
    if (sample.words?.test(text)) return kind;
  }
  return "radiograph";
}

/** One series holding the picture the entry asks for. */
export function imageSamples(
  _sequences: readonly PreviewSequence[],
  entry?: PreviewEntry,
): PreviewSeries[] {
  const kind = pictureKind(entry);
  const { file, width, height, credit } = SAMPLE_PICTURES[kind];
  return [
    {
      key: kind,
      credit,
      assets: [
        {
          key: kind,
          meta: {
            kind: "asset",
            format: "jpeg",
            mediaType: "image/jpeg",
            image: { width, height },
          },
          bytes: () => fetchSample(file),
        },
      ],
    },
  ];
}
