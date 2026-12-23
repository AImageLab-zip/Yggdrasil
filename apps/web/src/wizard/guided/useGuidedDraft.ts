/**
 * The draft the guided conversation works on: the same setup draft the full editor edits
 * (`draft.ts`, device-encrypted, synced sealed to the project's admins once it has a key), as the
 * wizard's state, so the full editor's pieces (declarations, encryption, public details, sites)
 * take it. For a published project it is the next version's, which starts from the published text
 * and is stored with the first change.
 */
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useReducer, useState } from "react";
import { defineMessages, type MessageDescriptor, useIntl } from "react-intl";
import { errorMessage } from "../../errors.ts";
import { type Project, sitesQuery } from "../../projects/data.ts";
import { toasts } from "../../toasts.ts";
import { nextVersionText } from "../changes.ts";
import { blocksPublishing, type DraftProblem } from "../check.ts";
import { deleteDraft, draftQuery, onDraftReplaced, saveDraft } from "../draft.ts";
import { checkManifest, emptyManifest } from "../manifest.ts";
import type { WizardState } from "../parts.tsx";
import { declarationsQuery } from "../setup.ts";
import { type PublishedText, usePublishedText } from "../usePublished.ts";

const messages = defineMessages({
  saveFailed: { id: "guided.saveFailed", defaultMessage: "The draft was not saved" },
  discardFailed: {
    id: "guided.discardFailed",
    defaultMessage: "The changes were not taken back",
  },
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
  /** The published version it changes; `version` 0 while the project is being created. */
  readonly published: PublishedText;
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
  const published = usePublishedText(project);
  const { version, exact, base } = published;
  useEffect(() => {
    onDraftReplaced(() =>
      toasts.add({ title: intl.formatMessage(messages.replaced), tone: "info" }),
    );
    return () => onDraftReplaced(undefined);
  }, [intl]);
  const stored = draft.data ?? null;
  const text = useMemo(() => {
    if (stored) return stored.manifest;
    return base === undefined ? emptyManifest(1) : nextVersionText(base, version + 1);
  }, [stored, base, version]);
  const encryptText = stored?.encryptText ?? published.encrypted;
  const note = stored?.note ?? "";
  const checked = useMemo(
    () => checkManifest(text, { latestVersion: version, epoch: project.epoch }, exact),
    [text, version, project.epoch, exact],
  );
  const [refused, setRefused] = useState<{ text: string; problems: readonly DraftProblem[] }>();
  // A controlled field must re-render with its new text within the keystroke's event.
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const dictation = !stored?.noDictation;
  const failed = (title: MessageDescriptor) => (error: unknown) => {
    toasts.add({
      title: intl.formatMessage(title),
      description: errorMessage(intl, error),
      tone: "error",
    });
  };
  const save = (
    manifest: string,
    encrypt: boolean,
    { note: nextNote = note, dictation: dictate = dictation } = {},
  ) => {
    if (readOnly) return Promise.resolve();
    const write = saveDraft(queryClient, project.id, remote, {
      manifest,
      encryptText: encrypt,
      ...(nextNote && { note: nextNote }),
      ...(!dictate && { noDictation: true }),
    });
    rerender();
    return write.catch(failed(messages.saveFailed));
  };
  const problems = [...checked, ...(refused && refused.text === text ? refused.problems : [])];
  const wizard: WizardState = {
    project,
    text,
    exact: text,
    base,
    setText: (next) => void save(next, encryptText),
    encryptText,
    setEncryptText: (on) => void save(text, on),
    note,
    setNote: (next) => void save(text, encryptText, { note: next }),
    dictation,
    setDictation: (on) => void save(text, encryptText, { dictation: on }),
    problems,
    shown: problems,
    touch: () => {},
    refuse: (found) => setRefused({ text, problems: found }),
    published: version > 0,
    editing: version > 0 && stored !== null,
    readOnly: false,
    startEditing: () => void (stored ?? save(text, encryptText)),
    discardEdits: () =>
      void deleteDraft(queryClient, project.id).catch(failed(messages.discardFailed)),
    declared: !!declared.data,
  };
  return {
    wizard,
    loaded: draft.data !== undefined && !declared.isPending && published.loaded,
    settled: draft.data !== undefined && !draft.isPlaceholderData,
    error: draft.error ?? declared.error ?? sites.error ?? published.error,
    readOnly,
    problems: problems.filter(blocksPublishing),
    sites: sites.data?.length,
    remote,
    published,
  };
}
