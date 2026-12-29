/**
 * The covered parts of a picture before its viewer opens, and while it is open: a viewer mounts
 * only once the boxes are known and stated to `@yggdrasil/cornerstone/covers`, which blacks them
 * out in the decoded pixels. When they cannot be read, or drawn on this picture, the picture does
 * not show: nobody may take an uncovered part for a clean one.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type CoverBox, setSeriesCovers } from "@yggdrasil/cornerstone/covers";
import type { ViewerAsset } from "@yggdrasil/plugin-api";
import type { VolumeGeometry } from "@yggdrasil/specs";
import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { Project } from "../projects/data.ts";
import { type Cover, type CoverRow, mayBeCovered, seriesCoversQuery } from "./data.ts";
import { isPending, merged, type PendingCover } from "./store.ts";
import { coverStore } from "./stores.ts";

/** The picture whose covered parts show while the reader holds "Show what is under". */
let peeked: string | null = null;
const peekers = new Set<() => void>();
export function setPeek(seriesId: string | null): void {
  if (peeked === seriesId) return;
  peeked = seriesId;
  for (const listener of peekers) listener();
}
const subscribePeek = (listener: () => void) => {
  peekers.add(listener);
  return () => {
    peekers.delete(listener);
  };
};

const NONE: readonly CoverRow[] = [];

export type CoversState =
  /** Nothing to wait for, or stated: the viewer may show the picture. */
  | { readonly status: "ready"; readonly boxes: number }
  | { readonly status: "loading" }
  | { readonly status: "unreadable"; readonly retry: () => void };

/** The covers of a picture: the server's with this reader's changes over them. */
export function useCovers(
  project: Project,
  seriesId: string | undefined,
): {
  readonly list: readonly (Cover | PendingCover)[] | undefined;
  /** People's boxes that did not open: what they cover is not known. */
  readonly unread: readonly CoverRow[];
  readonly error: boolean;
  readonly refetch: () => void;
} {
  const client = useQueryClient();
  const asked = mayBeCovered(project) && seriesId !== undefined;
  const query = useQuery({ ...seriesCoversQuery(project.id, seriesId ?? ""), enabled: asked });
  const store = useMemo(() => coverStore(client, project.id), [client, project.id]);
  const { pending } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const list = useMemo(
    () =>
      !asked
        ? []
        : query.data && seriesId
          ? merged(query.data.covers, pending, seriesId)
          : undefined,
    [asked, query.data, pending, seriesId],
  );
  return {
    list,
    unread: query.data?.unread ?? NONE,
    error: query.isError && !query.data,
    refetch: () => void query.refetch(),
  };
}

/** The boxes that are black: people's, on the server or on their way there. */
export function blackBoxes(list: readonly (Cover | PendingCover)[]): CoverBox[] {
  return list.flatMap((cover) =>
    cover.box && (isPending(cover) || cover.row.status === "submitted") ? [cover.box] : [],
  );
}

export function useSeriesCovers(
  project: Project,
  seriesId: string,
  assets: readonly ViewerAsset[] | undefined,
  geometry: VolumeGeometry | undefined,
): CoversState {
  const { list, unread, error, refetch } = useCovers(project, seriesId);
  const lifted = useSyncExternalStore(subscribePeek, () => peeked === seriesId);
  const [stated, setStated] = useState<{ readonly key: string; readonly unplaced: number }>();
  const boxes = useMemo(() => list && blackBoxes(list), [list]);
  const key = assets ? assets.map(({ id }) => id).join() : "";
  useLayoutEffect(() => {
    if (!boxes || !assets) return;
    const unplaced = setSeriesCovers(seriesId, assets, geometry, boxes, lifted);
    setStated((before) =>
      before?.key === key && before.unplaced === unplaced.length
        ? before
        : { key, unplaced: unplaced.length },
    );
  }, [seriesId, assets, geometry, boxes, lifted, key]);
  if (error || unread.length > 0 || (stated?.key === key && stated.unplaced > 0)) {
    return { status: "unreadable", retry: refetch };
  }
  if (!boxes || !assets || stated?.key !== key) return { status: "loading" };
  return { status: "ready", boxes: boxes.length };
}
