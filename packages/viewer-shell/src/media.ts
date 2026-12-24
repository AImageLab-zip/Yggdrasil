import { useSyncExternalStore } from "react";

/** The phone layout: below Tailwind's `md` breakpoint. */
export const COMPACT_QUERY = "(max-width: 47.99rem)";

/**
 * Below Tailwind's `lg` breakpoint (tablets in portrait): the desktop layout, whose worklist
 * starts hidden so the viewer keeps most of the width.
 */
export const NARROW_QUERY = "(max-width: 63.99rem)";

/**
 * Below 1440px: the workspace's top bar has no room for words that a control can do without,
 * so the guide offer shows icons and a derived series' provenance opens from a button.
 */
export const CROWDED_QUERY = "(max-width: 89.99rem)";

/** Whether a media query matches, kept current. False where `matchMedia` does not exist. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      if (typeof window.matchMedia !== "function") return () => undefined;
      const list = window.matchMedia(query);
      list.addEventListener("change", listener);
      return () => list.removeEventListener("change", listener);
    },
    () => typeof window.matchMedia === "function" && window.matchMedia(query).matches,
  );
}
