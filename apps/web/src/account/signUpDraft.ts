/**
 * What is typed on the sign-up page, kept in this tab only (sessionStorage) until the account has
 * it, so that a reload or a look at another page does not empty the form. The two boxes are not
 * kept: accepting the terms, and asking for emails, is done on the page that sends them.
 */
import { useState } from "react";
import { draftOf, type ProfileDraft } from "./profile.tsx";

const KEY = "ygg.sign-up.draft";

export interface SignUpDraft {
  readonly email: string;
  readonly profile: ProfileDraft;
}

function read(): SignUpDraft {
  const kept: Record<string, unknown> = {};
  try {
    Object.assign(kept, JSON.parse(sessionStorage.getItem(KEY) ?? "null"));
  } catch {
    // Nothing kept, or not readable.
  }
  const text = (key: string) => {
    const value = kept[key];
    return typeof value === "string" ? value : "";
  };
  return {
    email: text("email"),
    profile: {
      ...draftOf(null),
      givenName: text("givenName"),
      familyName: text("familyName"),
      institution: text("institution"),
    },
  };
}

export function forgetSignUpDraft(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing kept.
  }
}

export function useSignUpDraft(): [SignUpDraft, (draft: SignUpDraft) => void] {
  const [draft, setDraft] = useState(read);
  const set = (next: SignUpDraft) => {
    setDraft(next);
    const { givenName, familyName, institution } = next.profile;
    try {
      sessionStorage.setItem(
        KEY,
        JSON.stringify({ email: next.email, givenName, familyName, institution }),
      );
    } catch {
      // Storage refused: it lasts as long as the page.
    }
  };
  return [draft, set];
}
