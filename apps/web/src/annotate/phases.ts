/**
 * Phases on the viewers' timeline: the open item's phase tasks (`ygg.temporal.phases@1`) as
 * the video player's and the waveform viewer's timeline draws and edits them. A task's markers are
 * the reader's answer on its target (the series, or the video asset on screen for asset-level
 * tasks), so markers the timeline moves, relabels or removes are answer changes the session
 * autosaves, each on the undo stack.
 */
import { phasesBody } from "@yggdrasil/annotation-temporal";
import type { Manifest, Name, TemporalPhasesBody } from "@yggdrasil/specs";
import type { PhaseMark, PhaseTask, TimelineLayer, UndoStack } from "@yggdrasil/viewer-shell";
import { useMemo, useState, useSyncExternalStore } from "react";
import { defineMessage, useIntl } from "react-intl";
import type { AssignedTo } from "./assigned.ts";
import type { PlayerPosition } from "./player.ts";
import { type AnnotationSession, editable, slotKey } from "./session.ts";

const undoChange = defineMessage<{ task: string }>({
  id: "phases.undo.change",
  defaultMessage: "Phases of {task}",
});

export const PHASES = "ygg.temporal.phases@1";

/** The markers of an answer. */
export function markersOf(value: unknown): PhaseMark[] {
  return ((value as TemporalPhasesBody | undefined)?.markers ?? []).map((marker) => ({
    label: marker.label,
    time: marker.time,
    ...(marker.frame !== undefined && { frame: marker.frame }),
  }));
}

export interface PhasesOptions {
  readonly session: AnnotationSession;
  readonly manifest: Manifest | undefined;
  readonly seriesId: string | undefined;
  /** The open series' manifest modality entry. */
  readonly modality: string | undefined;
  /** The video player's position: asset-level tasks are on the video asset it shows. */
  readonly player: PlayerPosition;
  /** The reader may change answers here (annotation mode, writable project). */
  readonly canWrite: boolean;
  /** Tasks only other people annotate (`assigned.ts`): shown, never changed here. */
  readonly others?: ReadonlyMap<string, AssignedTo> | undefined;
  readonly undo: UndoStack;
}

export function useWorkspacePhases({
  session,
  manifest,
  seriesId,
  modality,
  player,
  canWrite,
  others,
  undo,
}: PhasesOptions): TimelineLayer {
  const intl = useIntl();
  const slots = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );
  const assetId = useSyncExternalStore(player.subscribe, () => player.assetOn(seriesId));
  // Moving a marker by keys takes many steps: changes of one task within a moment are one step.
  const [last] = useState<{ current: { key: string; at: number; after: unknown } | null }>(() => ({
    current: null,
  }));
  const name = (text: Name | undefined) => (typeof text === "string" ? text : "…");

  const tasks = useMemo((): (PhaseTask & { readonly key: string })[] => {
    if (!manifest || !seriesId) return [];
    return manifest.tasks.flatMap((task) => {
      if (task.type !== PHASES || task.modality !== modality) return [];
      const target = task.level === "series" ? seriesId : task.level === "asset" ? assetId : null;
      if (!target) return [];
      const key = slotKey(task.id, target);
      const state = slots.get(key);
      const config = task.config as { labels?: { id: string; name: Name; color: string }[] };
      return [
        {
          key,
          taskId: task.id,
          name: name(task.name),
          labels: (config.labels ?? []).map((label) => ({
            id: label.id,
            name: name(label.name),
            color: label.color,
          })),
          markers: markersOf(state?.value),
          editable: canWrite && !others?.has(task.id) && state !== undefined && editable(state),
        },
      ];
    });
  }, [manifest, seriesId, modality, assetId, slots, canWrite, others]);

  return useMemo(
    (): TimelineLayer => ({
      seriesId: seriesId ?? "",
      tasks,
      onChange: (taskId, markers, axis) => {
        const task = tasks.find((item) => item.taskId === taskId);
        if (!task?.editable) return;
        const { key } = task;
        const before = session.get(key)?.value as TemporalPhasesBody | undefined;
        const after = phasesBody(markers, axis, before);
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
          label: intl.formatMessage(undoChange, { task: task.name }),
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
    [seriesId, tasks, session, undo, intl, last],
  );
}
