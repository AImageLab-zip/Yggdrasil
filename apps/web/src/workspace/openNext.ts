/**
 * Whether the workspace opens the reader's next item by itself when its address names none (spec
 * §12): a reader who may annotate starts on their work, not on a list to pick from. A choice of
 * this device, on unless it says "off": a browser that drives the workspace by hand (the end-to-end
 * suite, a reader who always browses) keeps the worklist instead. Never data.
 */
export const OPEN_NEXT_KEY = "ygg-workspace-open-next";

export function opensNextItem(): boolean {
  try {
    return globalThis.localStorage?.getItem(OPEN_NEXT_KEY) !== "off";
  } catch {
    // Storage refused (a private window): the default.
    return true;
  }
}
