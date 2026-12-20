/**
 * The draft guided creation works on: the same setup draft the full editor edits (`draft.ts`,
 * device-encrypted, synced sealed to the project's admins once it has a key), as the wizard's
 * state, so the full editor's pieces (declarations, encryption, public details, sites) take it.
 * Only a project without a published version comes here.
 */
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useReducer, useState } from "react";
import { defineMessages, useIntl } from "react-intl";
import { errorMessage } from "../../errors.ts";
import { type Project, sitesQuery } from "../../projects/data.ts";
import { toasts } from "../../toasts.ts";
import { blocksPublishing, type DraftProblem } from "../check.ts";
import { draftQuery, onDraftReplaced, saveDraft } from "../draft.ts";
import { checkManifest, emptyManifest } from "../manifest.ts";
import type { WizardState } from "../parts.tsx";
import { declarationsQuery } from "../setup.ts";

const messages = defineMessages({
  saveFailed: { id: "guided.saveFailed", defaultMessage: "The draft was not saved" },
  replaced: {
    id: "guided.draftReplaced",
    defaultMessage: "Another admin changed the draft. Showing their version.",
  },
});

export interface GuidedDraft {
  readonly wizard: WizardState;
  /** The draft and this device's other data are loaded. */
  readonly loaded: boolean;
  /** The draft shown is the current one (not the device's copy while the shared one loads). */
  readonly settled: boolean;
  readonly error: unknown;
  /** Archived or suspended: the setup can be read, not changed. */
  readonly readOnly: boolean;
  /** The client's checks, blocking ones only. */
  readonly problems: readonly DraftProblem[];
  readonly sites: number | undefined;
  /** Whether the server copy is kept (the project has a key). */
  readonly remote: boolean;
}

export function useGuidedDraft(project: Project): GuidedDraft {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const readOnly = project.status === "archived" || project.status === "suspended";
  const remote = project.epoch > 0 && !readOnly;
  // Once the key exists the draft is read again with the server's copy: the device's copy stays
  // on screen meanwhile instead of an empty draft.
  const draft = useQuery({ ...draftQuery(project.id, remote), placeholderData: keepPreviousData });
  const declared = useQuery(declarationsQuery(project.id));
  const sites = useQuery(sitesQuery(project.id));
  useEffect(() => {
    onDraftReplaced(() =>
      toasts.add({ title: intl.formatMessage(messages.replaced), tone: "info" }),
    );
    return () => onDraftReplaced(undefined);
  }, [intl]);
  const stored = draft.data ?? null;
  const text = stored ? stored.manifest : emptyManifest(1);
  const encryptText = stored?.encryptText ?? false;
  const checked = useMemo(
    () => checkManifest(text, { latestVersion: 0, epoch: project.epoch }),
    [text, project.epoch],
  );
  const [refused, setRefused] = useState<{ text: string; problems: readonly DraftProblem[] }>();
  // A controlled field must re-render with its new text within the keystroke's event.
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const save = (manifest: string, encrypt: boolean) => {
    if (readOnly) return Promise.resolve();
    const write = saveDraft(queryClient, project.id, remote, {
      manifest,
      encryptText: encrypt,
    });
    rerender();
    return write.catch((error: unknown) =>
      toasts.add({
        title: intl.formatMessage(messages.saveFailed),
        description: errorMessage(intl, error),
        tone: "error",
      }),
    );
  };
  const problems = [...checked, ...(refused && refused.text === text ? refused.problems : [])];
  const wizard: WizardState = {
    project,
    text,
    exact: text,
    base: undefined,
    setText: (next) => void save(next, encryptText),
    encryptText,
    setEncryptText: (on) => void save(text, on),
    note: "",
    setNote: () => {},
    problems,
    shown: problems,
    touch: () => {},
    refuse: (found) => setRefused({ text, problems: found }),
    published: false,
    editing: false,
    readOnly: false,
    startEditing: () => {},
    discardEdits: () => {},
    declared: !!declared.data,
  };
  return {
    wizard,
    loaded: draft.data !== undefined && !declared.isPending,
    settled: draft.data !== undefined && !draft.isPlaceholderData,
    error: draft.error ?? declared.error ?? sites.error,
    readOnly,
    problems: problems.filter(blocksPublishing),
    sites: sites.data?.length,
    remote,
  };
}
