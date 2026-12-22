/**
 * The signal plugin's sample for the wizard's workspace preview: a real 12-lead ECG, record 00001
 * of PhysioNet's PTB-XL (CC BY 4.0), 10 s at 500 Hz, which `scripts/samples/build.py` writes as a
 * plain EDF whose header names no one (EDF's "X" placeholders), samples as recorded (credited in
 * `samples/SOURCES.md`). Loaded only when the preview shows it.
 */
import { fetchSample, type PreviewSeries } from "@yggdrasil/plugin-api";
import type { SignalChannel } from "@yggdrasil/specs";

const LEADS = ["I", "II", "III", "aVR", "aVL", "aVF", "V1", "V2", "V3", "V4", "V5", "V6"];

/** The file and its recording: twelve leads in millivolts, 500 samples a second. */
export const SAMPLE_SIGNAL = {
  file: new URL("../samples/ecg.edf", import.meta.url),
  seconds: 10,
  rate: 500,
  leads: LEADS,
} as const;

/** One series holding the recording, with the structure ingest would record. */
export function signalSamples(): PreviewSeries[] {
  const { file, seconds, rate } = SAMPLE_SIGNAL;
  return [
    {
      key: "recording",
      credit: {
        title: "PTB-XL",
        author: "Wagner et al., PhysioNet",
        url: "https://doi.org/10.13026/kfzx-aw45",
        licence: "CC BY 4.0",
        licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
        adapted: true,
      },
      assets: [
        {
          key: "recording",
          meta: {
            kind: "asset",
            format: "edf",
            mediaType: "application/octet-stream",
            signal: {
              container: "edf",
              duration: seconds,
              channels: LEADS.map((label) => ({
                label,
                unit: "mV",
                rate,
                samples: rate * seconds,
              })) as [SignalChannel, ...SignalChannel[]],
            },
          },
          bytes: () => fetchSample(file),
        },
      ],
    },
  ];
}
