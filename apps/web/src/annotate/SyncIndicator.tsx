/**
 * The workspace's sync cloud (spec §12): one icon in the top bar saying where the reader's work
 * stands, saved on the server, being saved, kept on this device while offline, or a problem.
 * Pressing it opens the details: the drafts not on the server, each with why and what to do.
 */
import { cn, Popover, PopoverTrigger } from "@yggdrasil/ui";
import { ToolAction } from "@yggdrasil/viewer-shell";
import { CloudAlert, CloudCheck, CloudOff, CloudUpload, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { LabelmapStore } from "./labelmaps.ts";
import type { AnnotationSession } from "./session.ts";
import type { DraftSync } from "./sync.ts";
import { type SyncKind, summarize } from "./syncState.ts";
import { UnsavedDrafts, type UnsavedEntry } from "./UnsavedDrafts.tsx";

const messages = defineMessages({
  title: { id: "syncState.title", defaultMessage: "Sync" },
  synced: { id: "syncState.synced", defaultMessage: "All changes synced." },
  syncing: { id: "syncState.syncing", defaultMessage: "Saving…" },
  offline: {
    id: "syncState.offline",
    defaultMessage: "Offline. Changes sync when back online.",
  },
  server: {
    id: "syncState.server",
    defaultMessage: "The server is not responding. Changes are kept on this device and retried.",
  },
  problem: { id: "syncState.problem", defaultMessage: "Some changes not synced." },
  conflicts: {
    id: "syncState.conflicts",
    defaultMessage: "Conflict: pick a version in the task panel.",
  },
});

const retrying = defineMessage<{ code: string }>({
  id: "syncState.retrying",
  defaultMessage: "Not synced ({code}). Retrying.",
});

const icons: Record<SyncKind, LucideIcon> = {
  synced: CloudCheck,
  syncing: CloudUpload,
  offline: CloudOff,
  server: CloudAlert,
  problem: CloudAlert,
};

const shortMessages = defineMessages({
  synced: { id: "syncState.short.synced", defaultMessage: "All changes synced" },
  syncing: { id: "syncState.short.syncing", defaultMessage: "Saving…" },
  offline: { id: "syncState.short.offline", defaultMessage: "Offline (local)" },
  server: { id: "syncState.short.server", defaultMessage: "Server not responding (local)" },
  problem: { id: "syncState.short.problem", defaultMessage: "Some changes not synced" },
});

const dots: Record<SyncKind, string> = {
  synced: "bg-signal-600",
  syncing: "bg-fg-muted motion-safe:animate-pulse",
  offline: "bg-warn",
  server: "bg-warn",
  problem: "bg-error",
};

const tones: Record<SyncKind, string> = {
  synced: "text-signal-600",
  syncing: "text-fg-muted motion-safe:animate-pulse",
  offline: "text-warn-fg",
  server: "text-warn-fg",
  problem: "text-error-fg",
};

/**
 * The drafts not on the server, as the task panel lists them (it knows which item is on screen);
 * the sync cloud shows them. A small store, so the workspace does not render on every edit.
 */
export class UnsavedBoard {
  private entries: readonly UnsavedEntry[] = [];
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): readonly UnsavedEntry[] => this.entries;

  set(entries: readonly UnsavedEntry[]): void {
    if (entries === this.entries) return;
    this.entries = entries;
    for (const listener of this.listeners) listener();
  }
}

/** `navigator.onLine`, kept current. */
function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  return online;
}

export interface SyncIndicatorProps {
  session: AnnotationSession;
  masks: LabelmapStore;
  sync: DraftSync;
  unsaved: UnsavedBoard;
}

/** Where the reader's work stands, kept current. */
function useSyncSummary({ session, masks, sync, unsaved }: SyncIndicatorProps) {
  const [subscribeSlots, slotsSnapshot] = useMemo(
    () => [session.subscribe.bind(session), session.getSnapshot.bind(session)] as const,
    [session],
  );
  const slots = useSyncExternalStore(subscribeSlots, slotsSnapshot);
  const maskVersion = useSyncExternalStore(masks.subscribe, masks.getVersion);
  const syncState = useSyncExternalStore(sync.subscribe, sync.getSnapshot);
  const entries = useSyncExternalStore(unsaved.subscribe, unsaved.getSnapshot);
  const online = useOnline();
  const summary = useMemo(
    () =>
      summarize({
        slots: slots.values(),
        masks: masks.states(),
        problems: entries.length,
        online,
        running: syncState.running,
      }),
    [slots, maskVersion, masks, entries, online, syncState.running],
  );
  return { summary, entries };
}

/** The same, as one line at the foot of the task panel: a dot and a word. */
export function SyncLine(props: SyncIndicatorProps) {
  const intl = useIntl();
  const { summary } = useSyncSummary(props);
  const { kind } = summary;
  return (
    <span
      className="flex min-w-0 items-center gap-2"
      title={intl.formatMessage(messages[kind])}
      data-guide="sync-line"
      data-state={kind}
    >
      <span aria-hidden className={cn("size-2 shrink-0 rounded-full", dots[kind])} />
      <span className="wrap-break-word">{intl.formatMessage(shortMessages[kind])}</span>
    </span>
  );
}

export function SyncIndicator(props: SyncIndicatorProps) {
  const intl = useIntl();
  const { summary, entries } = useSyncSummary(props);
  const { kind } = summary;
  const label = intl.formatMessage(messages[kind]);
  return (
    <>
      <PopoverTrigger>
        <ToolAction
          icon={icons[kind]}
          label={label}
          className={tones[kind]}
          data-guide="sync-state"
          data-state={kind}
        />
        <Popover
          title={intl.formatMessage(messages.title)}
          placement="bottom end"
          className="max-h-[70dvh] overflow-y-auto"
          data-guide="sync-details"
        >
          <p className="text-sm" data-guide="sync-details-state">
            {label}
          </p>
          {summary.conflicts > 0 && (
            <p className="text-sm">
              <FormattedMessage {...messages.conflicts} />
            </p>
          )}
          {summary.errors.map((code) => (
            <p key={code} className="text-sm text-error-fg">
              <FormattedMessage {...retrying} values={{ code }} />
            </p>
          ))}
          <UnsavedDrafts entries={entries} />
        </Popover>
      </PopoverTrigger>
      {/* Read out as the state changes; the button says it on focus. */}
      <span role="status" className="sr-only">
        {kind === "synced" ? "" : label}
      </span>
    </>
  );
}
