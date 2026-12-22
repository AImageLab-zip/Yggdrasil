/**
 * Which of the task panel's secondary sections the reader keeps open (spec §12): the mask's
 * display, its value range, a video's frames, the proposals. They are rows that open in place, so
 * a routine task fits the screen without scrolling; each remembers its state on this device,
 * across tasks and projects. A layout preference, never data.
 */
import { useSyncExternalStore } from "react";

export const SECTIONS_KEY = "ygg-task-sections";

const listeners = new Set<() => void>();

function read(): Readonly<Record<string, boolean>> {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(SECTIONS_KEY) ?? "{}");
    if (typeof stored !== "object" || stored === null) return {};
    return Object.fromEntries(
      Object.entries(stored).filter((entry): entry is [string, boolean] => {
        return typeof entry[1] === "boolean";
      }),
    );
  } catch {
    return {};
  }
}

let open = read();

/** Opens or closes section `id` for good. */
export function setSectionOpen(id: string, next: boolean): void {
  if (open[id] === next) return;
  open = { ...open, [id]: next };
  try {
    globalThis.localStorage?.setItem(SECTIONS_KEY, JSON.stringify(open));
  } catch {
    // Storage refused (a private window): the choice lasts for this page's life.
  }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Whether the reader keeps section `id` open; undefined until they chose. */
export function useSectionOpen(id: string | undefined): boolean | undefined {
  const all = useSyncExternalStore(
    subscribe,
    () => open,
    () => open,
  );
  return id === undefined ? undefined : all[id];
}
