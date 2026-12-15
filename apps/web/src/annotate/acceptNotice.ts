/**
 * Whether the reader has read, once, that submitting accepts the ground truth they leave as it
 * is (`WorkspaceShapes.acceptGroundTruth`): the task panel says so until they dismiss it. A
 * preference of this device, remembered across reloads and projects.
 */
import { useSyncExternalStore } from "react";

const KEY = "ygg-accept-notice-read";
const listeners = new Set<() => void>();

function read(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

let seen = read();

export function setAcceptNoticeRead(): void {
  if (seen) return;
  seen = true;
  try {
    localStorage.setItem(KEY, "1");
  } catch {
    // Storage refused (a private window): the notice stays away for this page's life.
  }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Whether the reader dismissed the notice. */
export function useAcceptNoticeRead(): boolean {
  return useSyncExternalStore(subscribe, () => seen);
}
