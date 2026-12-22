/**
 * A view the host drives (a replay of an agent's run): the viewer of `seriesId` follows each
 * request once, turning to the plane across the index axis held fixed, moving every plane through
 * a voxel, and setting the window and the zoom when the request has them. The reader may still
 * move the views between two requests. Pure code: no rendering library.
 */
import { createContext, useContext } from "react";

export interface FollowedView {
  readonly seriesId: string;
  /** New with every request: the viewer applies each once. */
  readonly nonce: number;
  /** The voxel `[i, j, k]` of the series' canonical grid the planes pass through. */
  readonly center: readonly [number, number, number];
  /** The index axis held fixed (the plane shown lies across it); null keeps the planes. */
  readonly axis: 0 | 1 | 2 | null;
  /** The window, in modality values (a CT's Hounsfield units); null keeps it. */
  readonly window: { readonly lower: number; readonly upper: number } | null;
  /** The edge of the region to show around `center`, in voxels; null keeps the zoom. */
  readonly size: number | null;
}

export const FollowViewContext = createContext<FollowedView | null>(null);

/** The view the host asks viewers to follow, or null where nothing drives them. */
export function useFollowView(): FollowedView | null {
  return useContext(FollowViewContext);
}
