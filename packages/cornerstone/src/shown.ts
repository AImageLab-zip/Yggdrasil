/**
 * Which pictures are really on screen, and with which files: a viewer says so once it draws them
 * (a volume, once every slice is there), and takes it back when it closes, fails or loads others.
 * The host asks before it lets somebody say that they looked at a picture (spec §7). Pure.
 */
import type { ViewerAsset } from "@yggdrasil/plugin-api";
import { useEffect } from "react";

const views = new Map<object, { readonly seriesId: string; readonly files: readonly string[] }>();
const listeners = new Set<() => void>();
const tell = () => {
  for (const listener of listeners) listener();
};

export const onShown = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** The files of `seriesId` a viewer has on screen; undefined when none shows it. */
export function shownFiles(seriesId: string | undefined): readonly string[] | undefined {
  for (const view of views.values()) if (view.seriesId === seriesId) return view.files;
  return undefined;
}

/** States that a view shows `assets` of a series; the result takes it back. */
export function show(seriesId: string, assets: readonly Pick<ViewerAsset, "id">[]): () => void {
  const view = {};
  views.set(view, { seriesId, files: assets.map(({ id }) => id) });
  tell();
  return () => {
    views.delete(view);
    tell();
  };
}

/** For a viewer: its series is on screen while `visible`. */
export function useShown(seriesId: string, assets: readonly ViewerAsset[], visible: boolean): void {
  useEffect(
    () => (visible && assets.length > 0 ? show(seriesId, assets) : undefined),
    [seriesId, assets, visible],
  );
}
