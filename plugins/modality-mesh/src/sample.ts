/**
 * The mesh plugin's sample for the wizard's workspace preview: a real anatomical model, "3D model
 * of a human heart" (Wikimedia Commons, CC BY 4.0), as a binary STL that
 * `scripts/samples/build.py` scales to a heart's 12 cm and centres, with an empty header
 * (credited in `samples/SOURCES.md`). Loaded only when the preview shows it.
 */
import { fetchSample, type PreviewSeries } from "@yggdrasil/plugin-api";

/** The file and the structure ingest records for it (`entity-meta-v1` `mesh`), in millimetres. */
export const SAMPLE_MESH = {
  file: new URL("../samples/heart.stl", import.meta.url),
  vertices: 11_281,
  faces: 22_562,
  min: [-40.573909759521484, -60, -32.970272064208984],
  max: [40.573909759521484, 60, 32.970272064208984],
} as const;

/** One series holding the heart. */
export function meshSamples(): PreviewSeries[] {
  const { file, vertices, faces, min, max } = SAMPLE_MESH;
  return [
    {
      key: "heart",
      credit: {
        title: "3D model of a human heart",
        author: "neshallads, Wikimedia Commons",
        url: "https://commons.wikimedia.org/wiki/File:3D_model_of_a_human_heart.stl",
        licence: "CC BY 4.0",
        licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
        adapted: true,
      },
      assets: [
        {
          key: "heart",
          meta: {
            kind: "asset",
            format: "stl",
            mediaType: "model/stl",
            mesh: { vertices, faces, min: [...min], max: [...max], encoding: "binary" },
          },
          bytes: () => fetchSample(file),
        },
      ],
    },
  ];
}
