/**
 * A stored thumbnail of a picture with covered parts (spec §7): it was made before anybody covered
 * them, so it shows them. The parts are painted black over a single still picture's; the thumbnail
 * of anything else (a volume, a clip, a slide) stands for a slice or a frame it does not name, and
 * is not shown at all.
 */
import { useQuery } from "@tanstack/react-query";
import { type CoverBox, touched } from "@yggdrasil/cornerstone/covers";
import type { AssetMeta } from "@yggdrasil/specs";
import { mayBeCovered, picturesQuery, seriesCoversQuery } from "../anonymize/data.ts";
import { blackBoxes } from "../anonymize/useSeriesCovers.ts";
import { projectQuery } from "../projects/data.ts";
import { seriesAssetsQuery } from "./assets.ts";

/** A part of a picture, in fractions of its sides. */
export interface Part {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * What to paint over a thumbnail: parts, `all` to show nothing of it, or undefined while unknown
 * (nothing may show yet).
 */
export type ThumbnailCovers = readonly Part[] | "all" | undefined;

/** The parts of a still picture's thumbnail its boxes cover; `all` when that cannot be told. */
export function thumbnailParts(
  boxes: readonly CoverBox[],
  files: readonly { readonly id: string; readonly meta: AssetMeta }[],
): readonly Part[] | "all" {
  const [file, ...others] = files;
  if (!file || others.length > 0) return "all";
  const { image, dicom, video, slide } = file.meta;
  const width = image?.width ?? dicom?.columns;
  const height = image?.height ?? dicom?.rows;
  // The thumbnail of a turned photograph stands upright; its boxes lie on the file's pixels.
  if ((image?.orientation ?? 1) !== 1) return "all";
  if (!width || !height || video || slide || (dicom?.frames ?? 1) > 1) return "all";
  const parts: Part[] = [];
  for (const { asset, min, max } of boxes) {
    if (asset !== file.id) return "all";
    const [x0, x1] = touched(min[0] ?? 0, max[0] ?? 0);
    const [y0, y1] = touched(min[1] ?? 0, max[1] ?? 0);
    parts.push({
      x: x0 / width,
      y: y0 / height,
      width: (x1 - x0 + 1) / width,
      height: (y1 - y0 + 1) / height,
    });
  }
  return parts;
}

export function useThumbnailCovers(projectId: string, seriesId: string): ThumbnailCovers {
  const project = useQuery(projectQuery(projectId)).data;
  const asked = project !== undefined && mayBeCovered(project);
  const pictures = useQuery({ ...picturesQuery(projectId), enabled: asked });
  const count = pictures.data?.find((row) => row.seriesId === seriesId)?.covers ?? 0;
  const covered = asked && count > 0;
  const covers = useQuery({ ...seriesCoversQuery(projectId, seriesId), enabled: covered });
  const files = useQuery({ ...seriesAssetsQuery(projectId, seriesId), enabled: covered });
  if (!project) return undefined;
  if (!asked) return [];
  if (pictures.isError) return "all";
  if (!pictures.data) return undefined;
  if (!covered) return [];
  if (covers.isError || files.isError || (covers.data?.unread.length ?? 0) > 0) return "all";
  if (!covers.data || !files.data) return undefined;
  return thumbnailParts(
    blackBoxes(covers.data.covers),
    files.data.assets.map(({ row, meta }) => ({ id: row.id, meta })),
  );
}
