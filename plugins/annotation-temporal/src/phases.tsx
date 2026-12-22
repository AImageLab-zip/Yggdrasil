/**
 * Phases on a time axis (`ygg.temporal.phases@1`): a video or a recording split into consecutive
 * phases. Each marker starts a phase of its label, which lasts until the next marker; the last one
 * until the end of the axis. The task panel's control marks the time axis's position (a video's
 * frame, a recording's cursor) and lists the phases; the viewers' timeline shows a track per label
 * and moves, relabels and removes markers. Every change is the answer, which the panel autosaves.
 */
import {
  type InputProps,
  type TimeAxisPosition,
  timecode,
  useTimeAxis,
  useTimeAxisPosition,
} from "@yggdrasil/plugin-api";
import type { Label, TemporalPhaseMarker, TemporalPhasesBody } from "@yggdrasil/specs";
import { Button, IconButton, Select, SelectItem } from "@yggdrasil/ui";
import { ArrowRightToLine, Flag, Play, Trash2 } from "lucide-react";
import { useState } from "react";
import { defineMessage, defineMessages, useIntl } from "react-intl";

const messages = defineMessages({
  label: { id: "phases.label", defaultMessage: "Phase" },
  noAxis: {
    id: "phases.noAxis",
    defaultMessage: "Open the recording to mark phases.",
  },
  noPhases: { id: "phases.noPhases", defaultMessage: "No phases yet." },
  hint: {
    id: "phases.hint",
    defaultMessage: "Drag a start to move; right-click to edit.",
  },
});
const startHere = defineMessage<{ label: string }>({
  id: "phases.startHere",
  defaultMessage: "Start {label} here",
});
const frameAt = defineMessage<{ frame: number; time: string }>({
  id: "phases.frameAt",
  defaultMessage: "Frame {frame} · {time}",
});
const timeAt = defineMessage<{ time: string }>({
  id: "phases.timeAt",
  defaultMessage: "Cursor {time}",
});
const spanText = defineMessage<{ start: string; end: string }>({
  id: "phases.span",
  defaultMessage: "{start} – {end}",
});
const framesText = defineMessage<{ first: number; last: number }>({
  id: "phases.frames",
  defaultMessage: "frames {first}–{last}",
});
const rowMessages = {
  show: defineMessage<{ label: string }>({
    id: "phases.show",
    defaultMessage: "Show the start of {label}",
  }),
  move: defineMessage<{ label: string }>({
    id: "phases.move",
    defaultMessage: "Start {label} here instead",
  }),
  remove: defineMessage<{ label: string }>({
    id: "phases.remove",
    defaultMessage: "Remove {label}",
  }),
};

interface Labelled {
  readonly labels: readonly Label[];
}

/** One phase: its marker's label and where it starts and ends (seconds, and frames on a video). */
export interface Phase {
  readonly label: string;
  /** The marker's place in the body's list. */
  readonly index: number;
  readonly start: number;
  readonly end: number;
  readonly startFrame?: number;
  /** The phase's last frame (inclusive). */
  readonly endFrame?: number;
}

/** The phases of a body: each marker until the next, the last until the end of the axis. */
export function phasesOf(body: TemporalPhasesBody | undefined): Phase[] {
  if (!body) return [];
  const { markers, duration, frames } = body;
  return markers.map((marker, index): Phase => {
    const next = markers[index + 1];
    const endFrame =
      marker.frame === undefined
        ? undefined
        : next?.frame !== undefined
          ? next.frame - 1
          : frames !== undefined
            ? frames - 1
            : undefined;
    return {
      label: marker.label,
      index,
      start: marker.time,
      end: next ? next.time : Math.max(marker.time, duration),
      ...(marker.frame !== undefined && { startFrame: marker.frame }),
      ...(endFrame !== undefined && { endFrame: Math.max(marker.frame ?? 0, endFrame) }),
    };
  });
}

/** Markers in order of time (then frame); a later one at the same place replaces the earlier. */
export function sortMarkers(markers: readonly TemporalPhaseMarker[]): TemporalPhaseMarker[] {
  const byPlace = new Map<string, TemporalPhaseMarker>();
  for (const marker of markers) byPlace.set(String(marker.frame ?? marker.time), marker);
  return [...byPlace.values()].sort((a, b) => a.time - b.time || (a.frame ?? 0) - (b.frame ?? 0));
}

/** A marker at the axis's position: a video's frame (with its time), or a recording's time. */
export function markerAt(label: string, position: TimeAxisPosition): TemporalPhaseMarker {
  const time = Math.round(Math.max(0, position.time) * 1e6) / 1e6;
  return position.frame !== undefined ? { label, time, frame: position.frame } : { label, time };
}

/** The body of `markers` on an axis of `duration` seconds (and a video's `frames`); none: no answer. */
export function phasesBody(
  markers: readonly TemporalPhaseMarker[],
  axis: { readonly duration: number; readonly frames?: number } | null,
  previous: TemporalPhasesBody | undefined,
): TemporalPhasesBody | undefined {
  if (markers.length === 0) return undefined;
  const duration = axis ? axis.duration : (previous?.duration ?? 0);
  const frames = axis ? axis.frames : previous?.frames;
  return {
    markers: sortMarkers(markers) as [TemporalPhaseMarker, ...TemporalPhaseMarker[]],
    duration: Math.round(Math.max(0, duration) * 1e6) / 1e6,
    ...(frames !== undefined && frames > 0 && { frames }),
  };
}

function Dot({ color }: { color: string | undefined }) {
  return (
    <span
      aria-hidden
      className="inline-block size-3 shrink-0"
      style={{ backgroundColor: color ?? "var(--ygg-ink-500)" }}
    />
  );
}

/** `ygg.temporal.phases@1`: the reader's phases of the video or recording. */
export function PhasesInput(props: InputProps<TemporalPhasesBody, Labelled>) {
  const { config, value, onChange, label, required, disabled = false, errorMessage, text } = props;
  const intl = useIntl();
  const axis = useTimeAxis();
  const position = useTimeAxisPosition(axis);
  const [chosen, setChosen] = useState<string | undefined>(config.labels[0]?.id);
  const current = config.labels.find((item) => item.id === chosen) ?? config.labels[0];
  const labels = new Map(config.labels.map((item) => [item.id, item]));
  const nameOf = (id: string) => {
    const found = labels.get(id);
    return found ? text(found.name) : id;
  };
  const markers = value?.markers ?? [];
  const write = (next: readonly TemporalPhaseMarker[]) =>
    onChange(
      phasesBody(
        next,
        position && {
          duration: position.duration,
          ...(position.times && { frames: position.times.length }),
        },
        value,
      ),
    );
  const canMark = !disabled && position !== null && current !== undefined;
  const phases = phasesOf(value);
  const currentName = current ? text(current.name) : "";

  return (
    <fieldset
      className="flex min-w-0 flex-col gap-2"
      aria-invalid={errorMessage !== undefined || undefined}
      data-guide="phases"
    >
      <legend className="mb-1 text-xs font-medium text-fg">
        {label}
        {required && <span aria-hidden> *</span>}
      </legend>
      {!disabled && (
        <>
          <Select
            label={intl.formatMessage(messages.label)}
            selectedKey={current?.id ?? null}
            onSelectionChange={(key) => {
              if (typeof key === "string") setChosen(key);
            }}
            data-guide="phases-label"
          >
            {config.labels.map((item) => (
              <SelectItem key={item.id} id={item.id} textValue={text(item.name)}>
                {text(item.name)}
              </SelectItem>
            ))}
          </Select>
          <p className="font-mono text-xs text-fg-muted" data-guide="phases-position">
            {position
              ? position.frame !== undefined
                ? intl.formatMessage(frameAt, {
                    frame: position.frame + 1,
                    time: timecode(position.time),
                  })
                : intl.formatMessage(timeAt, { time: timecode(position.time) })
              : intl.formatMessage(messages.noAxis)}
          </p>
          <Button
            variant="secondary"
            isDisabled={!canMark}
            onPress={() => {
              if (!position || !current) return;
              write([...markers, markerAt(current.id, position)]);
            }}
            data-guide="phases-start"
          >
            <Flag aria-hidden className="size-4" />
            {intl.formatMessage(startHere, { label: currentName })}
          </Button>
          <p className="text-xs text-fg-muted">{intl.formatMessage(messages.hint)}</p>
        </>
      )}
      {phases.length === 0 ? (
        <p className="text-sm text-fg-muted">{intl.formatMessage(messages.noPhases)}</p>
      ) : (
        <ol className="flex flex-col gap-1" data-guide="phases-list">
          {phases.map((phase) => {
            const name = nameOf(phase.label);
            return (
              <li
                key={`${phase.label}-${phase.start}`}
                className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm"
                data-guide="phases-phase"
              >
                <Dot color={labels.get(phase.label)?.color} />
                <span className="wrap-break-word font-medium">{name}</span>
                <span className="ms-auto font-mono text-xs text-fg-muted" data-guide="phases-span">
                  {intl.formatMessage(spanText, {
                    start: timecode(phase.start),
                    end: timecode(phase.end),
                  })}
                </span>
                {axis && (
                  <IconButton
                    icon={Play}
                    label={intl.formatMessage(rowMessages.show, { label: name })}
                    onPress={() =>
                      axis.seek(
                        phase.startFrame !== undefined
                          ? { frame: phase.startFrame }
                          : { time: phase.start },
                      )
                    }
                  />
                )}
                {!disabled && position && (
                  <IconButton
                    icon={ArrowRightToLine}
                    label={intl.formatMessage(rowMessages.move, { label: name })}
                    onPress={() =>
                      write([
                        ...markers.filter((_, i) => i !== phase.index),
                        markerAt(phase.label, position),
                      ])
                    }
                  />
                )}
                {!disabled && (
                  <IconButton
                    icon={Trash2}
                    label={intl.formatMessage(rowMessages.remove, { label: name })}
                    onPress={() => write(markers.filter((_, i) => i !== phase.index))}
                  />
                )}
                {phase.startFrame !== undefined && phase.endFrame !== undefined && (
                  <span className="w-full ps-5 font-mono text-xs text-fg-muted">
                    {intl.formatMessage(framesText, {
                      first: phase.startFrame + 1,
                      last: phase.endFrame + 1,
                    })}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {errorMessage && (
        <p role="alert" className="text-xs text-error-fg">
          {errorMessage}
        </p>
      )}
    </fieldset>
  );
}
