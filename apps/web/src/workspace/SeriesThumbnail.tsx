import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { PictureCanvas } from "../data/PictureCanvas.tsx";
import { seriesThumbnailQuery } from "../data/pictures.ts";
import { makeThumbnail } from "../data/thumbnails.ts";

interface ThumbnailProps {
  projectId: string;
  seriesId: string;
  /**
   * The member may make the series' thumbnail when it has none (`data/thumbnails.ts`): the Data
   * page, for members who may upload.
   */
  make?: boolean;
}

/** The series' thumbnail; one is made in the background when it has none and `make` is set. */
function useThumbnail({ projectId, seriesId, make = false }: ThumbnailProps) {
  const client = useQueryClient();
  const { data, isSuccess } = useQuery(seriesThumbnailQuery(projectId, seriesId));
  const missing = isSuccess && data === null;
  useEffect(() => {
    if (make && missing) void makeThumbnail(client, projectId, seriesId);
  }, [make, missing, client, projectId, seriesId]);
  return data;
}

/**
 * A series' thumbnail in the worklist: decorative, since the series' name is beside it. A series
 * without one (volume files, meshes, pictures the command line uploaded) shows nothing: the same
 * empty box on every row said nothing either.
 */
export function SeriesThumbnail(props: ThumbnailProps) {
  const data = useThumbnail(props);
  if (!data) return null;
  return (
    <PictureCanvas
      picture={data}
      maxSide={128}
      className="size-6 shrink-0 border border-line bg-black object-contain"
      data-guide="worklist-thumbnail"
    />
  );
}

/** A series' thumbnail as the patient overview's tile shows it, large; nothing without one. */
export function SeriesTile(props: ThumbnailProps) {
  const data = useThumbnail(props);
  if (!data) return null;
  return (
    <PictureCanvas
      picture={data}
      maxSide={128}
      className="aspect-square w-full bg-black object-contain"
      data-guide="patient-overview-thumbnail"
    />
  );
}
