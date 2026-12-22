/**
 * The volume plugin's samples for the wizard's workspace preview (spec §11; declared by the
 * plugin): real public scans, cut down by `scripts/samples/build.py` and shipped in `samples/`
 * (credited in its SOURCES.md) as gzipped NIfTI-1, loaded only when the preview shows them. A
 * chest CT for an entry without sequences, and a brain MRI in four co-registered contrasts for one
 * with sequences, or named as an MR.
 */
import {
  fetchSample,
  type PreviewCredit,
  type PreviewEntry,
  type PreviewSequence,
  type PreviewSeries,
} from "@yggdrasil/plugin-api";

/** LIDC-IDRI-0001: 1.4 mm pixels, 5 mm slices, Hounsfield units in steps of 8. */
export const SAMPLE_CT = {
  file: new URL("../samples/chest-ct.nii.gz", import.meta.url),
  credit: {
    title: "LIDC-IDRI",
    author: "Armato et al., TCIA",
    url: "https://doi.org/10.7937/K9/TCIA.2015.LO9QL9SX",
    licence: "CC BY 3.0",
    licenceUrl: "https://creativecommons.org/licenses/by/3.0/",
    adapted: true,
  } satisfies PreviewCredit,
} as const;

/** UPENN-GBM-00283, a glioblastoma: one file per contrast, 8-bit. */
export const SAMPLE_MR = {
  files: {
    t1: new URL("../samples/brain-t1.nii.gz", import.meta.url),
    t1c: new URL("../samples/brain-t1c.nii.gz", import.meta.url),
    t2: new URL("../samples/brain-t2.nii.gz", import.meta.url),
    flair: new URL("../samples/brain-flair.nii.gz", import.meta.url),
  },
  credit: {
    title: "UPENN-GBM",
    author: "Bakas et al., TCIA",
    url: "https://doi.org/10.7937/TCIA.709X-DN49",
    licence: "CC BY 4.0",
    licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
    adapted: true,
  } satisfies PreviewCredit,
} as const;

export type Contrast = keyof typeof SAMPLE_MR.files;
const CONTRAST_ORDER: readonly Contrast[] = ["t1", "t2", "flair", "t1c"];

/** The contrast a sequence shows: its ID or name ("T1c", "t1-ce" …), else one in turn. */
export function contrastOf(sequence: { id: string; name?: string } | undefined, at = 0): Contrast {
  for (const text of [sequence?.id, sequence?.name]) {
    const key = text?.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (key === "t1" || key === "t2" || key === "flair") return key;
    if (key === "t1c" || key === "t1ce" || key === "t1gd" || key === "t1post") return "t1c";
  }
  return CONTRAST_ORDER[at % CONTRAST_ORDER.length] ?? "t1";
}

/** An entry named as an MR ("Brain MRI", "RM encefalo") and not as a CT ("Brain CT", "TC"). */
const MR_WORDS = /\bmri?\b|\brm\b|magnetic|risonanza|brain|encefal|neuro|\bt[12]\b|flair/i;
const CT_WORDS = /ct\b|\btc\b|tomogra/i;

function namedMr(entry: PreviewEntry | undefined): boolean {
  const text = `${entry?.name ?? ""} ${entry?.id ?? ""}`;
  return MR_WORDS.test(text) && !CT_WORDS.test(text);
}

const NIFTI = { kind: "asset", format: "nifti", mediaType: "application/x-nifti" } as const;

/**
 * One series per sequence, each the MR in the sequence's contrast; without sequences, the chest
 * CT, or the T1 post-contrast MR for an entry named as an MR.
 */
export function volumeSamples(
  sequences: readonly PreviewSequence[],
  entry?: PreviewEntry,
): PreviewSeries[] {
  if (sequences.length === 0 && !namedMr(entry)) {
    return [
      {
        key: "ct",
        credit: SAMPLE_CT.credit,
        assets: [{ key: "ct", meta: NIFTI, bytes: () => fetchSample(SAMPLE_CT.file) }],
      },
    ];
  }
  const list = sequences.length > 0 ? sequences : [undefined];
  return list.map((sequence, at) => {
    const contrast = sequence ? contrastOf(sequence, at) : "t1c";
    return {
      key: `${sequence?.id ?? ""}-${contrast}`,
      ...(sequence && { sequence: sequence.id }),
      credit: SAMPLE_MR.credit,
      assets: [
        {
          key: `mr-${contrast}`,
          meta: NIFTI,
          bytes: () => fetchSample(SAMPLE_MR.files[contrast]),
        },
      ],
    };
  });
}
