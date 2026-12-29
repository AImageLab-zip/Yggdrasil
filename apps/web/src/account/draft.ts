import { useState } from "react";
import { AFFILIATIONS, type ProfileDraft } from "./profile.tsx";

/**
 * The profile form's text while it is typed, kept in this tab (sessionStorage) so a reload does
 * not empty it (the house rule: local unsaved form text is kept). It is the account's own
 * plaintext profile, never project data; it goes once the server has it.
 */
const KEY = "ygg.profile.draft";

function read(userId: string): ProfileDraft | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    if (!value || typeof value !== "object") return null;
    const { user, draft } = value as { user?: unknown; draft?: Partial<ProfileDraft> };
    if (user !== userId || !draft || typeof draft !== "object") return null;
    return {
      givenName: typeof draft.givenName === "string" ? draft.givenName : "",
      familyName: typeof draft.familyName === "string" ? draft.familyName : "",
      affiliation: AFFILIATIONS.find((id) => id === draft.affiliation) ?? null,
      institution: typeof draft.institution === "string" ? draft.institution : "",
    };
  } catch {
    return null;
  }
}

/** Keeps a draft for the account's profile form, should it come to that (`SignUp`). */
export function keepProfileDraft(userId: string, draft: ProfileDraft): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ user: userId, draft }));
  } catch {
    // Storage refused: the draft lasts as long as the page.
  }
}

/** Forgets the kept draft (the server has the profile now). */
export function forgetProfileDraft(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing kept.
  }
}

/** The profile draft, started from the kept one when this tab has it. */
export function useProfileDraft(
  userId: string,
  initial: () => ProfileDraft,
): [ProfileDraft, (draft: ProfileDraft) => void] {
  const [draft, setDraft] = useState<ProfileDraft>(() => read(userId) ?? initial());
  const set = (next: ProfileDraft) => {
    setDraft(next);
    keepProfileDraft(userId, next);
  };
  return [draft, set];
}
