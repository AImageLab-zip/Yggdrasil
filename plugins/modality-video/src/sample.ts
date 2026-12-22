/**
 * The video plugin's sample for the wizard's workspace preview (declared by the plugin): 12 real
 * seconds of a laparoscopic suture of a perforated peptic ulcer (Di Saverio et al., Wikimedia
 * Commons, CC BY 4.0), which `scripts/samples/build.py` encodes as VP9 in WebM at 15 frames a
 * second, a key frame every 3 s, without sound or tags (credited in `samples/SOURCES.md`).
 * Loaded only when the preview shows it.
 */
import { fetchSample, type PreviewSeries } from "@yggdrasil/plugin-api";

/** The file and its track, as ingest records it (`VideoAssetStructure`). */
export const SAMPLE_VIDEO = {
  file: new URL("../samples/laparoscopy.webm", import.meta.url),
  width: 320,
  height: 240,
  codec: "vp09.00.10.08",
  frames: 180,
  duration: 11.999667,
  frameRate: 15.000416261551257,
} as const;

/** One series holding the video. */
export function videoSamples(): PreviewSeries[] {
  const { file, ...video } = SAMPLE_VIDEO;
  return [
    {
      key: "video",
      credit: {
        title: "Laparoscopic repair of a perforated peptic ulcer",
        author: "Di Saverio et al., Wikimedia Commons",
        url: "https://commons.wikimedia.org/wiki/File:Diagnosis-and-treatment-of-perforated-or-bleeding-peptic-ulcers-2013-WSES-position-paper-1749-7922-9-45-S1.ogv",
        licence: "CC BY 4.0",
        licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
        adapted: true,
      },
      assets: [
        {
          key: "video",
          meta: { kind: "asset", format: "webm", mediaType: "video/webm", video },
          bytes: () => fetchSample(file),
        },
      ],
    },
  ];
}
