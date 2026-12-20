/**
 * The task panel's controls of the signal types: intervals and point events of a
 * recording, in seconds. The waveform viewer marks them by dragging and clicking; here they are
 * listed, shown, removed, and marked at the viewer's selection or cursor
 * (the host's time axis, `useTimeAxis`), which keyboard users reach without a pointer. Every change
 * is the answer, which the panel autosaves.
 */
import {
  type InputProps,
  type SignalPosition,
  timecode,
  useTimeAxis,
  useTimeAxisPosition,
} from "@yggdrasil/plugin-api";
import type {
  Label,
  SignalEvent,
  SignalEventBody,
  SignalInterval,
  SignalIntervalBody,
} from "@yggdrasil/specs";
import { Button, IconButton, Select, SelectItem } from "@yggdrasil/ui";
import { Crosshair, MapPin, Play, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { defineMessage, defineMessages, useIntl } from "react-intl";

const messages = defineMessages({
  label: { id: "signal.label", defaultMessage: "Label" },
  noViewer: { id: "signal.noViewer", defaultMessage: "Open the recording to mark it." },
  noIntervals: { id: "signal.noIntervals", defaultMessage: "No intervals yet." },
  noEvents: { id: "signal.noEvents", defaultMessage: "No events yet." },
  markSelection: { id: "signal.markSelection", defaultMessage: "Mark the selection" },
  markCursor: { id: "signal.markCursor", defaultMessage: "Mark the cursor" },
  hint: {
    id: "signal.hint",
    defaultMessage: "Drag or Shift+← → to mark.",
  },
  eventHint: {
    id: "signal.eventHint",
    defaultMessage: "Click or press Enter to mark.",
  },
});
const cursorAt = defineMessage<{ time: string }>({
  id: "signal.cursor",
  defaultMessage: "Cursor {time}",
});
const selectionAt = defineMessage<{ start: string; end: string }>({
  id: "signal.selection",
  defaultMessage: "Selection {start} – {end}",
});
const spanText = defineMessage<{ start: string; end: string; ms: number }>({
  id: "signal.span",
  defaultMessage: "{start} – {end} ({ms} ms)",
});
const onChannels = defineMessage<{ channels: string }>({
  id: "signal.onChannels",
  defaultMessage: "on {channels}",
});
const channelNumber = defineMessage<{ number: number }>({
  id: "signal.channel",
  defaultMessage: "channel {number}",
});
const rowMessages = {
  show: defineMessage<{ label: string }>({ id: "signal.show", defaultMessage: "Show {label}" }),
  remove: defineMessage<{ label: string }>({
    id: "signal.remove",
    defaultMessage: "Remove {label}",
  }),
};

interface Labelled {
  readonly labels: readonly Label[];
}

/** Intervals in order of start, then end, then label. */
export function sortSignalIntervals(intervals: readonly SignalInterval[]): SignalInterval[] {
  return [...intervals].sort(
    (a, b) => a.start - b.start || a.end - b.end || a.label.localeCompare(b.label),
  );
}

/** Events in order of time, then label. */
export function sortSignalEvents(events: readonly SignalEvent[]): SignalEvent[] {
  return [...events].sort((a, b) => a.time - b.time || a.label.localeCompare(b.label));
}

/** A time rounded to the microsecond, as marks keep them. */
export const roundTime = (seconds: number) => Math.round(Math.max(0, seconds) * 1e6) / 1e6;

function useMarker(config: Labelled) {
  const axis = useTimeAxis();
  const at = useTimeAxisPosition(axis);
  // A recording's cursor and selection; a video is no recording to mark.
  const position = useMemo(
    (): SignalPosition | null =>
      at?.kind === "signal"
        ? {
            time: at.time,
            duration: at.duration,
            channels: at.channels ?? [],
            ...(at.selection && { selection: at.selection }),
          }
        : null,
    [at],
  );
  const signal = useMemo(() => axis && { seek: (time: number) => axis.seek({ time }) }, [axis]);
  const [chosen, setChosen] = useState<string | undefined>(config.labels[0]?.id);
  const label = config.labels.find((item) => item.id === chosen) ?? config.labels[0];
  return { signal, position, label, setChosen };
}

function LabelPicker({
  config,
  value,
  onChange,
  text,
}: {
  config: Labelled;
  value: string | undefined;
  onChange: (id: string) => void;
  text: InputProps<unknown, Labelled>["text"];
}) {
  const intl = useIntl();
  return (
    <Select
      label={intl.formatMessage(messages.label)}
      selectedKey={value ?? null}
      onSelectionChange={(key) => {
        if (typeof key === "string") onChange(key);
      }}
      data-guide="signal-label"
    >
      {config.labels.map((item) => (
        <SelectItem key={item.id} id={item.id} textValue={text(item.name)}>
          {text(item.name)}
        </SelectItem>
      ))}
    </Select>
  );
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

function Where({ position }: { position: SignalPosition | null }) {
  const intl = useIntl();
  if (!position) {
    return (
      <p className="text-xs text-fg-muted" data-guide="signal-position">
        {intl.formatMessage(messages.noViewer)}
      </p>
    );
  }
  const { selection } = position;
  return (
    <p className="font-mono text-xs text-fg-muted" data-guide="signal-position">
      {selection
        ? intl.formatMessage(selectionAt, {
            start: timecode(selection[0]),
            end: timecode(selection[1]),
          })
        : intl.formatMessage(cursorAt, { time: timecode(position.time) })}
    </p>
  );
}

/** The channels a mark lies on, by label (or number), or nothing for every channel. */
function useChannels(position: SignalPosition | null) {
  const intl = useIntl();
  return (channels: readonly number[] | undefined) =>
    channels
      ? intl.formatMessage(onChannels, {
          channels: intl.formatList(
            channels.map(
              (c) => position?.channels[c] || intl.formatMessage(channelNumber, { number: c + 1 }),
            ),
          ),
        })
      : null;
}

function Labels<T extends { label: string }>(
  config: Labelled,
  text: InputProps<T, Labelled>["text"],
) {
  const labels = new Map(config.labels.map((item) => [item.id, item]));
  return {
    color: (id: string) => labels.get(id)?.color,
    name: (id: string) => {
      const found = labels.get(id);
      return found ? text(found.name) : id;
    },
  };
}

/** `ygg.signal.interval@1`: the reader's intervals of the recording. */
export function SignalIntervalInput(props: InputProps<SignalIntervalBody, Labelled>) {
  const { config, value, onChange, label, required, disabled = false, errorMessage, text } = props;
  const intl = useIntl();
  const { signal, position, label: chosen, setChosen } = useMarker(config);
  const channelText = useChannels(position);
  const intervals = value?.intervals ?? [];
  const labels = Labels(config, text);
  const write = (next: readonly SignalInterval[]) =>
    onChange(
      next.length > 0 ? { intervals: sortSignalIntervals(next) as [SignalInterval] } : undefined,
    );
  const selection = position?.selection;
  const canMark = !disabled && selection !== undefined && chosen !== undefined;

  return (
    <fieldset
      className="flex min-w-0 flex-col gap-2"
      aria-invalid={errorMessage !== undefined || undefined}
      data-guide="signal-intervals"
    >
      <legend className="mb-1 text-xs font-medium text-fg">
        {label}
        {required && <span aria-hidden> *</span>}
      </legend>
      {!disabled && (
        <>
          <LabelPicker config={config} value={chosen?.id} onChange={setChosen} text={text} />
          <Where position={position} />
          <Button
            variant="secondary"
            isDisabled={!canMark}
            onPress={() => {
              if (!selection || !chosen) return;
              write([
                ...intervals,
                { label: chosen.id, start: roundTime(selection[0]), end: roundTime(selection[1]) },
              ]);
            }}
            data-guide="signal-mark-selection"
          >
            <Plus aria-hidden className="size-4" />
            {intl.formatMessage(messages.markSelection)}
          </Button>
          <p className="text-xs text-fg-muted">{intl.formatMessage(messages.hint)}</p>
        </>
      )}
      {intervals.length === 0 ? (
        <p className="text-sm text-fg-muted">{intl.formatMessage(messages.noIntervals)}</p>
      ) : (
        <ul className="flex flex-col gap-1" data-guide="signal-interval-list">
          {intervals.map((interval, index) => {
            const name = labels.name(interval.label);
            const on = channelText(interval.channels);
            return (
              <li
                // Intervals have no ID; their place in the sorted list names them.
                key={`${interval.label}-${interval.start}-${interval.end}-${index}`}
                className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm"
                data-guide="signal-interval"
              >
                <Dot color={labels.color(interval.label)} />
                <span className="wrap-break-word font-medium">{name}</span>
                <span className="ms-auto font-mono text-xs text-fg-muted">
                  {intl.formatMessage(spanText, {
                    start: timecode(interval.start),
                    end: timecode(interval.end),
                    ms: Math.round((interval.end - interval.start) * 1000),
                  })}
                </span>
                {signal && (
                  <IconButton
                    icon={Play}
                    label={intl.formatMessage(rowMessages.show, { label: name })}
                    onPress={() => signal.seek(interval.start)}
                  />
                )}
                {!disabled && (
                  <IconButton
                    icon={Trash2}
                    label={intl.formatMessage(rowMessages.remove, { label: name })}
                    onPress={() => write(intervals.filter((_, i) => i !== index))}
                  />
                )}
                {on && <span className="w-full ps-5 text-xs text-fg-muted">{on}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {errorMessage && (
        <p role="alert" className="text-xs text-error-fg">
          {errorMessage}
        </p>
      )}
    </fieldset>
  );
}

/** `ygg.signal.event@1`: the reader's point events of the recording. */
export function SignalEventInput(props: InputProps<SignalEventBody, Labelled>) {
  const { config, value, onChange, label, required, disabled = false, errorMessage, text } = props;
  const intl = useIntl();
  const { signal, position, label: chosen, setChosen } = useMarker(config);
  const channelText = useChannels(position);
  const events = value?.events ?? [];
  const labels = Labels(config, text);
  const write = (next: readonly SignalEvent[]) =>
    onChange(next.length > 0 ? { events: sortSignalEvents(next) as [SignalEvent] } : undefined);
  const time = position ? roundTime(position.time) : undefined;
  const marked =
    time !== undefined &&
    chosen !== undefined &&
    events.some((event) => event.time === time && event.label === chosen.id && !event.channels);
  const canMark = !disabled && time !== undefined && chosen !== undefined && !marked;

  return (
    <fieldset
      className="flex min-w-0 flex-col gap-2"
      aria-invalid={errorMessage !== undefined || undefined}
      data-guide="signal-events"
    >
      <legend className="mb-1 text-xs font-medium text-fg">
        {label}
        {required && <span aria-hidden> *</span>}
      </legend>
      {!disabled && (
        <>
          <LabelPicker config={config} value={chosen?.id} onChange={setChosen} text={text} />
          <Where position={position} />
          <Button
            variant="secondary"
            isDisabled={!canMark}
            onPress={() => {
              if (time === undefined || !chosen) return;
              write([...events, { label: chosen.id, time }]);
            }}
            data-guide="signal-mark-cursor"
          >
            <Crosshair aria-hidden className="size-4" />
            {intl.formatMessage(messages.markCursor)}
          </Button>
          <p className="text-xs text-fg-muted">{intl.formatMessage(messages.eventHint)}</p>
        </>
      )}
      {events.length === 0 ? (
        <p className="text-sm text-fg-muted">{intl.formatMessage(messages.noEvents)}</p>
      ) : (
        <ul className="flex flex-col gap-1" data-guide="signal-event-list">
          {events.map((event, index) => {
            const name = labels.name(event.label);
            const on = channelText(event.channels);
            return (
              <li
                key={`${event.label}-${event.time}-${index}`}
                className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm"
                data-guide="signal-event"
              >
                <MapPin
                  aria-hidden
                  className="size-3 shrink-0"
                  style={{ color: labels.color(event.label) ?? "var(--ygg-ink-500)" }}
                />
                <span className="wrap-break-word font-medium">{name}</span>
                <span className="ms-auto font-mono text-xs text-fg-muted">
                  {timecode(event.time)}
                </span>
                {signal && (
                  <IconButton
                    icon={Play}
                    label={intl.formatMessage(rowMessages.show, { label: name })}
                    onPress={() => signal.seek(event.time)}
                  />
                )}
                {!disabled && (
                  <IconButton
                    icon={Trash2}
                    label={intl.formatMessage(rowMessages.remove, { label: name })}
                    onPress={() => write(events.filter((_, i) => i !== index))}
                  />
                )}
                {on && <span className="w-full ps-5 text-xs text-fg-muted">{on}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {errorMessage && (
        <p role="alert" className="text-xs text-error-fg">
          {errorMessage}
        </p>
      )}
    </fieldset>
  );
}
