/**
 * Drafts kept on this device that are not on the server, each with why: a draft is never
 * dropped unseen. The background sync lists the drafts it cannot send (they do not open, their
 * task left the manifest, a mask waits for its series); the annotation session adds slots the
 * server refused for good and off-screen slots that met a newer version. The reader opens the
 * item, copies what the draft holds, or discards it.
 */
import { Button } from "@yggdrasil/ui";
import { useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import type { Target } from "./api.ts";
import type { DraftProblem } from "./sync.ts";

const messages = defineMessages({
  title: { id: "unsavedDrafts.title", defaultMessage: "Unsynced drafts" },
  intro: {
    id: "unsavedDrafts.intro",
    defaultMessage: "On this device only.",
  },
  taskRemoved: {
    id: "unsavedDrafts.taskRemoved",
    defaultMessage: "Task no longer in the manifest.",
  },
  mask: {
    id: "unsavedDrafts.mask",
    defaultMessage: "Local mask strokes: open the series to sync.",
  },
  conflict: {
    id: "unsavedDrafts.conflict",
    defaultMessage: "Changed elsewhere: open the item to choose.",
  },
  open: { id: "unsavedDrafts.open", defaultMessage: "Open" },
  copy: { id: "unsavedDrafts.copy", defaultMessage: "Copy" },
  copied: { id: "unsavedDrafts.copied", defaultMessage: "Copied" },
  retry: { id: "unsavedDrafts.retry", defaultMessage: "Retry" },
  discard: { id: "unsavedDrafts.discard", defaultMessage: "Discard" },
  patient: { id: "unsavedDrafts.level.patient", defaultMessage: "Patient" },
  study: { id: "unsavedDrafts.level.study", defaultMessage: "Study" },
  series: { id: "unsavedDrafts.level.series", defaultMessage: "Series" },
  asset: { id: "unsavedDrafts.level.asset", defaultMessage: "Image" },
  region: { id: "unsavedDrafts.level.region", defaultMessage: "Region" },
});

const unreadable = defineMessage<{ code: string }>({
  id: "unsavedDrafts.unreadable",
  defaultMessage: "Cannot open ({code}) on this browser.",
});
const refused = defineMessage<{ code: string }>({
  id: "unsavedDrafts.refused",
  defaultMessage: "Refused ({code}). Edit, retry or discard.",
});
/** What the server answers to a new annotation in a folder that names other people. */
const NOT_A_READER = "not-a-reader";
const movedMessage = defineMessage({
  id: "unsavedDrafts.moved",
  defaultMessage: "Not sent: other people read this patient's folder now. Copy or discard it.",
});
const savedAtMessage = defineMessage<{ time: Date }>({
  id: "unsavedDrafts.savedAt",
  defaultMessage: "kept {time, date, short} {time, time, short}",
});

/** One unsaved draft as the list shows it. */
export interface UnsavedEntry {
  /** Stable while listed. */
  readonly key: string;
  /** The task's ID (shown as is: its task may be gone from the manifest). */
  readonly taskId?: string;
  readonly target?: Target;
  readonly savedAt?: string;
  /** Why it is not on the server. */
  readonly reason:
    | { readonly kind: "unreadable" | "refused"; readonly code: string }
    | { readonly kind: "task-removed" | "mask" | "conflict" };
  /** What it holds, for Copy. */
  readonly text?: string;
  /** Opens its item, when it can be opened. */
  readonly open?: () => void;
  /** Sends it again as it stands (a value the server refused). */
  readonly retry?: () => void;
  /** A retry is being sent. */
  readonly busy?: boolean;
  readonly discard?: () => void;
}

/** Turns a sync problem into a list entry. */
export function problemEntry(
  problem: DraftProblem,
  discard: () => void,
  open?: (target: Target) => void,
  /** Its patient is in a folder that names other people: the mask has nowhere to go. */
  moved = false,
): UnsavedEntry {
  if (problem.kind === "unreadable") {
    return {
      key: `${problem.store}|${problem.id}`,
      reason: { kind: "unreadable", code: problem.code },
      discard,
    };
  }
  return {
    key: `${problem.store}|${problem.id}`,
    taskId: problem.taskId,
    target: problem.target,
    savedAt: problem.savedAt,
    reason: moved ? { kind: "refused", code: NOT_A_READER } : { kind: problem.kind },
    text: problem.text,
    discard,
    ...(open && problem.kind === "mask" && { open: () => open(problem.target) }),
  };
}

function reasonText(reason: UnsavedEntry["reason"]): MessageDescriptor {
  switch (reason.kind) {
    case "unreadable":
      return unreadable;
    case "refused":
      return reason.code === NOT_A_READER ? movedMessage : refused;
    case "task-removed":
      return messages.taskRemoved;
    case "mask":
      return messages.mask;
    case "conflict":
      return messages.conflict;
  }
}

function Entry({ entry }: { entry: UnsavedEntry }) {
  const intl = useIntl();
  const [copied, setCopied] = useState(false);
  // A region answer's target is an annotation (a shape or a mask).
  const kind = entry.target?.kind === "annotation" ? "region" : entry.target?.kind;
  const level = kind as keyof typeof messages | undefined;
  const code = "code" in entry.reason ? entry.reason.code : "";
  const copy = async () => {
    if (entry.text === undefined) return;
    await navigator.clipboard.writeText(entry.text);
    setCopied(true);
  };
  return (
    <li
      className="flex flex-col gap-1.5 rounded-control border border-warn/40 bg-warn/10 p-2"
      data-guide="unsaved-draft"
    >
      <p className="flex flex-wrap items-baseline gap-x-2 text-sm">
        {entry.taskId && <span className="font-mono font-medium">{entry.taskId}</span>}
        {level && level in messages && (
          <span className="text-fg-muted">{intl.formatMessage(messages[level])}</span>
        )}
        {entry.savedAt && (
          <span className="text-xs text-fg-muted">
            {intl.formatMessage(savedAtMessage, { time: new Date(entry.savedAt) })}
          </span>
        )}
      </p>
      <p className="text-sm" data-guide="unsaved-draft-reason">
        <FormattedMessage {...reasonText(entry.reason)} values={{ code }} />
      </p>
      {entry.text !== undefined && (
        <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-control bg-subtle p-1.5 font-mono text-xs">
          {entry.text}
        </pre>
      )}
      <div className="flex flex-wrap gap-2">
        {entry.open && (
          <Button onPress={entry.open} data-guide="unsaved-draft-open">
            <FormattedMessage {...messages.open} />
          </Button>
        )}
        {entry.retry && (
          <Button onPress={entry.retry} isDisabled={entry.busy} data-guide="unsaved-draft-retry">
            <FormattedMessage {...messages.retry} />
          </Button>
        )}
        {entry.text !== undefined && (
          <Button onPress={() => void copy()} data-guide="unsaved-draft-copy">
            <FormattedMessage {...(copied ? messages.copied : messages.copy)} />
          </Button>
        )}
        {entry.discard && (
          <Button
            onPress={entry.discard}
            isDisabled={entry.busy}
            data-guide="unsaved-draft-discard"
          >
            <FormattedMessage {...messages.discard} />
          </Button>
        )}
      </div>
    </li>
  );
}

export function UnsavedDrafts({ entries }: { entries: readonly UnsavedEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <section className="flex flex-col gap-2" data-guide="unsaved-drafts">
      <h3 className="text-sm font-semibold">
        <FormattedMessage {...messages.title} />
      </h3>
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.intro} />
      </p>
      <ul className="flex flex-col gap-2">
        {entries.map((entry) => (
          <Entry key={entry.key} entry={entry} />
        ))}
      </ul>
    </section>
  );
}
