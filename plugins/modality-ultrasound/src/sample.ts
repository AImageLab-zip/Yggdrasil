/**
 * The ultrasound plugin's sample for the wizard's workspace preview (declared by the plugin): a
 * real cine loop of a left kidney, "Human Kidney Ultrasound Scan" (Wikimedia Commons, CC BY 4.0),
 * cut to the scan and its labels, 6 s at 15 frames a second, which `scripts/samples/build.py`
 * encodes as VP9 in WebM without sound or tags (credited in `samples/SOURCES.md`). A video has
 * no calibration: a calliper on it measures in pixels. Loaded only when the preview shows it.
 */
import { fetchSample, type PreviewSeries } from "@yggdrasil/plugin-api";

/** The file and its track, as ingest records it (`VideoAssetStructure`). */
export const SAMPLE_ULTRASOUND = {
  file: new URL("../samples/kidney.webm", import.meta.url),
  width: 640,
  height: 418,
  codec: "vp09.00.10.08",
  frames: 90,
  duration: 5.999667,
  frameRate: 15.000832546206315,
} as const;

/** One series holding the cine loop. */
export function ultrasoundSamples(): PreviewSeries[] {
  const { file, ...video } = SAMPLE_ULTRASOUND;
  return [
    {
      key: "cine",
      credit: {
        title: "Human Kidney Ultrasound Scan",
        author: "Ahmed, Wikimedia Commons",
        url: "https://commons.wikimedia.org/wiki/File:Human_Kidney_Ultrasound_Scan.webm",
        licence: "CC BY 4.0",
        licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
        adapted: true,
      },
      assets: [
        {
          key: "cine",
          meta: { kind: "asset", format: "webm", mediaType: "video/webm", video },
          bytes: () => fetchSample(file),
        },
      ],
    },
  ];
}
