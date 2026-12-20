/**
 * The whole-slide plugin's sample for the wizard's workspace preview (declared by the plugin): a
 * real H&E-stained tissue section, OpenSlide's public CMU-1-Small-Region (CC0), as a pyramidal
 * TIFF of three levels of JPEG tiles that `scripts/samples/build.py` writes from it (credited in
 * `samples/SOURCES.md`), loaded only when the preview shows it.
 */
import { fetchSample, type PreviewSeries } from "@yggdrasil/plugin-api";
import type { SlideAssetStructure } from "@yggdrasil/specs";

/** The file, level 0's size, the tile size and the scale (0.499 µm a pixel, a 20× scan). */
export const SAMPLE_SLIDE = {
  file: new URL("../samples/cmu-1.tiff", import.meta.url),
  width: 2220,
  height: 2967,
  tile: 256,
  levels: 3,
  /** As the TIFF's resolution says it, in pixels per centimetre: 20,040.08. */
  mpp: 10_000 / 20_040.08,
} as const;

/** The sample slide's structure, as ingest records it. */
export function sampleStructure(): SlideAssetStructure {
  const { width, height, tile, levels, mpp } = SAMPLE_SLIDE;
  return {
    width,
    height,
    levels: Array.from({ length: levels }, (_, level) => ({
      width: width >> level,
      height: height >> level,
      tileWidth: tile,
      tileHeight: tile,
    })) as SlideAssetStructure["levels"],
    mpp,
    container: "tiff",
  };
}

/** One series holding the slide. */
export function slideSamples(): PreviewSeries[] {
  return [
    {
      key: "slide",
      credit: {
        title: "CMU-1-Small-Region",
        author: "Carnegie Mellon University, OpenSlide",
        url: "https://openslide.cs.cmu.edu/download/openslide-testdata/Aperio/",
        licence: "CC0 1.0",
        licenceUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
        adapted: true,
      },
      assets: [
        {
          key: "slide",
          meta: {
            kind: "asset",
            format: "tiff",
            mediaType: "image/tiff",
            slide: sampleStructure(),
          },
          bytes: () => fetchSample(SAMPLE_SLIDE.file),
        },
      ],
    },
  ];
}
