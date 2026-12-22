/**
 * The "Describe your project" texts and their device draft: the description, the requested
 * change and "Change by instruction"'s instruction autosave to the encrypted draft store (specs/ygg1 §10.2) a moment after they change and
 * come back when the dialog opens again (CLAUDE.md's autosave invariant). The store works before
 * the project has an epoch key, as the manifest draft does.
 */
import { useEffect, useRef } from "react";
import { beforeLock, keyWorker } from "../crypto/keys.ts";

export interface DescribeForm {
  readonly v: 1;
  /** Null until the admin edits it: the dialog shows the question template. */
  readonly description: string | null;
  readonly instruction: string;
  /** "Change by instruction"'s instruction. */
  readonly edit: string;
}

export const EMPTY_DESCRIBE_FORM: DescribeForm = {
  v: 1,
  description: null,
  instruction: "",
  edit: "",
};

/** A stored draft, read leniently. */
export function decodeDescribeForm(text: string | null): DescribeForm | null {
  if (!text) return null;
  try {
    const stored = JSON.parse(text) as Partial<DescribeForm>;
    if (stored.v !== 1) return null;
    return {
      v: 1,
      description: typeof stored.description === "string" ? stored.description : null,
      instruction: typeof stored.instruction === "string" ? stored.instruction : "",
      edit: typeof stored.edit === "string" ? stored.edit : "",
    };
  } catch {
    return null;
  }
}

export async function loadDescribeForm(projectId: string): Promise<DescribeForm> {
  return (
    decodeDescribeForm(await keyWorker().loadDraft("describe-form", projectId)) ??
    EMPTY_DESCRIBE_FORM
  );
}

/**
 * Puts `text` in the stored description (the project's brief, so nothing is retyped): it becomes
 * the description when there is none yet, and is added after one that does not hold it already.
 * Nothing is sent anywhere.
 */
export async function putDescription(projectId: string, text: string): Promise<void> {
  const stored = await loadDescribeForm(projectId);
  const current = stored.description?.trim() ?? "";
  const description = !current
    ? text
    : current.includes(text.trim())
      ? stored.description
      : `${current}\n\n${text}`;
  await keyWorker().saveDraft(
    "describe-form",
    projectId,
    JSON.stringify({ ...stored, description } satisfies DescribeForm),
  );
}

const DELAY_MS = 250;

/**
 * Keeps `form` in the device draft 250 ms after each change, and at once when the page is hidden
 * or the keys are about to lock. Nothing is written until `ready` (the stored draft was read).
 */
export function useDescribeFormAutosave(projectId: string, form: DescribeForm, ready: boolean) {
  const latest = useRef(form);
  latest.current = form;
  useEffect(() => {
    if (!ready) return;
    const save = () =>
      keyWorker()
        .saveDraft("describe-form", projectId, JSON.stringify(latest.current))
        .catch(() => undefined);
    const write = () => void save();
    const timer = window.setTimeout(write, DELAY_MS);
    window.addEventListener("pagehide", write);
    const stop = beforeLock(save);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", write);
      stop();
    };
  }, [projectId, form, ready]);
}
