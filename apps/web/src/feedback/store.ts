/**
 * The Feedback dialog's one state for the whole tab: whether it is open, and its draft. Every
 * entry (the rail's Feedback button, the Workspace's More menu) opens the same dialog, which the
 * app root renders once (`FeedbackHost`), so the text survives closing the dialog, moving to
 * another page and a failed send, until it is sent. It lives in memory only (feedback is plaintext:
 * nothing is written to the device) and is cleared when another account signs in.
 */
import { useSyncExternalStore } from "react";
import type { FeedbackKind } from "./context.ts";

export interface FeedbackDraft {
  kind: FeedbackKind;
  text: string;
  /** For a problem: what the sender expected instead (optional). */
  expected: string;
}

export const EMPTY_DRAFT: FeedbackDraft = { kind: "problem", text: "", expected: "" };

interface FeedbackState {
  open: boolean;
  draft: FeedbackDraft;
  /** The account the draft belongs to. */
  owner: string | null;
}

let state: FeedbackState = { open: false, draft: EMPTY_DRAFT, owner: null };
const listeners = new Set<() => void>();

function update(change: Partial<FeedbackState>): void {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useFeedbackState(): FeedbackState {
  return useSyncExternalStore(subscribe, () => state);
}

/** Opens the Feedback dialog, with the draft as it was left. */
export function openFeedback(): void {
  update({ open: true });
}

export function setFeedbackOpen(open: boolean): void {
  update({ open });
}

export function setFeedbackDraft(draft: FeedbackDraft): void {
  update({ draft });
}

/** The draft belongs to `owner`: another account starts from an empty one. */
export function claimFeedbackDraft(owner: string | null): void {
  if (owner !== state.owner) update({ owner, draft: EMPTY_DRAFT, open: false });
}
