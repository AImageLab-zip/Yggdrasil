/**
 * The video plugin's sample for the wizard's workspace preview (declared by the plugin): a
 * synthetic "laparoscopy" of flat drawn shapes, 12 seconds in four scenes (the phases a phase task
 * splits it into) with an instrument that never stops moving (what a tracked box follows). The
 * page has no video encoder it can call while it draws, so the WebM is made once by
 * `scripts/sample-video.ts` (FFmpeg, VP9) and kept here as text: no footage, no patient.
 */
import type { PreviewSeries } from "@yggdrasil/plugin-api";
import { SAMPLE_WEBM_BASE64 } from "./generated/sampleVideo.ts";

/** The sample's track, as ingest records it (`VideoAssetStructure`). */
export const SAMPLE_VIDEO = {
  width: 384,
  height: 216,
  codec: "vp09.00.10.08",
  frames: 120,
  duration: 12,
  frameRate: 10,
} as const;

/** The WebM's bytes. */
export function sampleWebm(): Uint8Array<ArrayBuffer> {
  const text = atob(SAMPLE_WEBM_BASE64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

/** One series holding the video. */
export function videoSamples(): PreviewSeries[] {
  return [
    {
      key: "video",
      assets: [
        {
          key: "video",
          meta: {
            kind: "asset",
            format: "webm",
            mediaType: "video/webm",
            video: { ...SAMPLE_VIDEO },
          },
          bytes: sampleWebm,
        },
      ],
    },
  ];
}
