/**
 * Recordings in the workspace: the open series' signal tasks as the waveform viewer draws
 * and marks them, and its cursor for the task panel's signal fields. A task's marks are the
 * reader's answer on the series (one annotation per reader and series), so marks the viewer adds,
 * moves or removes are answer changes the session autosaves, each on the undo stack.
 */
import type { SignalPosition, SignalServices } from "@yggdrasil/plugin-api";
import type {
  Manifest,
  Name,
  SignalEvent,
  SignalEventBody,
  SignalInterval,
  SignalIntervalBody,
} from "@yggdrasil/specs";
import type {
  SignalCursor,
  SignalLayer,
  SignalMark,
  SignalTaskLayer,
  UndoStack,
} from "@yggdrasil/viewer-shell";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { defineMessage, useIntl } from "react-intl";
import type { AssignedTo } from "./assigned.ts";
import { type AnnotationSession, editable, slotKey } from "./session.ts";

const undoMark = defineMessage<{ task: string }>({
  id: "signals.undo.change",
  defaultMessage: "Marks of {task}",
});

const INTERVAL = "ygg.signal.interval@1";
const EVENT = "ygg.signal.event@1";

/** Marks of an answer: intervals as they are, events as zero-length marks. */
export function marksOf(kind: "interval" | "event", value: unknown): SignalMark[] {
  if (kind === "interval") {
    return ((value as SignalIntervalBody | undefined)?.intervals ?? []).map((item) => ({
      label: item.label,
      start: item.start,
      end: item.end,
      ...(item.channels && { channels: item.channels }),
    }));
  }
  return ((value as SignalEventBody | undefined)?.events ?? []).map((item) => ({
    label: item.label,
    start: item.time,
    end: item.time,
    ...(item.channels && { channels: item.channels }),
  }));
}

/** The answer of marks (none: no answer), sorted as the panel's fields sort them. */
export function answerOf(
  kind: "interval" | "event",
  marks: readonly SignalMark[],
): SignalIntervalBody | SignalEventBody | undefined {
  if (marks.length === 0) return undefined;
  const channels = (mark: SignalMark): { channels?: [number, ...number[]] } => {
    const list = [...new Set(mark.channels ?? [])].sort((a, b) => a - b);
    return list.length > 0 ? { channels: list as [number, ...number[]] } : {};
  };
  if (kind === "interval") {
    const intervals = marks
      .map(
        (mark): SignalInterval => ({
          label: mark.label,
          start: Math.min(mark.start, mark.end),
          end: Math.max(mark.start, mark.end),
          ...channels(mark),
        }),
      )
      .sort((a, b) => a.start - b.start || a.end - b.end || a.label.localeCompare(b.label));
    return { intervals: intervals as [SignalInterval, ...SignalInterval[]] };
  }
  const events = marks
    .map((mark): SignalEvent => ({ label: mark.label, time: mark.start, ...channels(mark) }))
    .sort((a, b) => a.time - b.time || a.label.localeCompare(b.label));
  return { events: events as [SignalEvent, ...SignalEvent[]] };
}

/** The viewer's cursor, kept outside React state (it moves with every key press). */
class CursorStore {
  private current: SignalCursor | null = null;
  private readonly listeners = new Set<() => void>();
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  set(cursor: SignalCursor | null) {
    this.current = cursor;
    for (const listener of this.listeners) listener();
  }
  at(seriesId: string | undefined): SignalPosition | null {
    return this.current && this.current.seriesId === seriesId ? this.current : null;
  }
}

export interface SignalsOptions {
  readonly session: AnnotationSession;
  readonly manifest: Manifest | undefined;
  readonly seriesId: string | undefined;
  /** The open series' manifest modality entry. */
  readonly modality: string | undefined;
  /** The reader may change answers here (annotate mode, writable project). */
  readonly canWrite: boolean;
  /** Tasks only other people annotate (`assigned.ts`): shown, never changed here. */
  readonly others?: ReadonlyMap<string, AssignedTo> | undefined;
  readonly undo: UndoStack;
}

export function useWorkspaceSignals({
  session,
  manifest,
  seriesId,
  modality,
  canWrite,
  others,
  undo,
}: SignalsOptions): { layer: SignalLayer; services: SignalServices } {
  const intl = useIntl();
  const slots = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );
  const [cursor] = useState(() => new CursorStore());
  // A drag moves a mark in many steps: changes of one task within a moment are one undo step.
  const [last] = useState<{ current: { key: string; at: number; after: unknown } | null }>(() => ({
    current: null,
  }));
  const [seek, setSeek] = useState<SignalLayer["seek"]>();
  useEffect(() => {
    cursor.set(null);
    setSeek(undefined);
  }, [cursor, seriesId]);
  const name = (text: Name | undefined) => (typeof text === "string" ? text : "…");

  const tasks = useMemo((): SignalTaskLayer[] => {
    if (!manifest || !seriesId) return [];
    return manifest.tasks.flatMap((task): SignalTaskLayer[] => {
      if (task.level !== "series" || task.modality !== modality) return [];
      if (task.type !== INTERVAL && task.type !== EVENT) return [];
      const kind = task.type === INTERVAL ? "interval" : "event";
      const state = slots.get(slotKey(task.id, seriesId));
      const config = task.config as { labels?: { id: string; name: Name; color: string }[] };
      return [
        {
          taskId: task.id,
          name: name(task.name),
          kind,
          labels: (config.labels ?? []).map((label) => ({
            id: label.id,
            name: name(label.name),
            color: label.color,
          })),
          marks: marksOf(kind, state?.value),
          editable: canWrite && !others?.has(task.id) && state !== undefined && editable(state),
        },
      ];
    });
  }, [manifest, seriesId, modality, slots, canWrite, others]);

  const layer = useMemo(
    (): SignalLayer => ({
      tasks,
      ...(seek && { seek }),
      onCursor: (next) => cursor.set(next),
      onChange: (taskId, marks) => {
        const task = tasks.find((item) => item.taskId === taskId);
        if (!task?.editable || !seriesId) return;
        const key = slotKey(taskId, seriesId);
        const before = session.get(key)?.value;
        const after = answerOf(task.kind, marks);
        session.change(key, after);
        const now = Date.now();
        const previous = last.current;
        if (previous && previous.key === key && now - previous.at < 1500) {
          previous.after = after;
          previous.at = now;
          return;
        }
        const command = { key, at: now, after: after as unknown };
        last.current = command;
        undo.push({
          label: intl.formatMessage(undoMark, { task: task.name }),
          undo: () => {
            last.current = null;
            session.change(key, before);
          },
          redo: () => {
            last.current = null;
            session.change(key, command.after);
          },
        });
      },
    }),
    [tasks, seek, cursor, session, seriesId, undo, intl, last],
  );

  const services = useMemo((): SignalServices => {
    let last: SignalPosition | null = null;
    return {
      subscribe: cursor.subscribe,
      position: () => {
        const next = cursor.at(seriesId);
        if (next !== last) last = next;
        return last;
      },
      seek: (time) => {
        if (seriesId) setSeek({ seriesId, time, nonce: Date.now() });
      },
    };
  }, [cursor, seriesId]);

  return { layer, services };
}
