/**
 * The task panel's controls of the temporal types: intervals and frame tags marked at the
 * frame the video player shows (the host's time axis, `useTimeAxis`). Every change is the answer, which
 * the panel autosaves; there is no interval "in progress" kept apart from it: "Start an interval
 * here" adds a one-frame interval at once, and "End here" moves its end.
 */
import {
  type InputProps,
  type MediaPosition,
  timecode,
  useTimeAxis,
  useTimeAxisPosition,
} from "@yggdrasil/plugin-api";
import type {
  Label,
  TemporalFrameTag,
  TemporalFrameTagBody,
  TemporalInterval,
  TemporalIntervalBody,
} from "@yggdrasil/specs";
import { Button, IconButton, Select, SelectItem } from "@yggdrasil/ui";
import { ArrowLeftToLine, ArrowRightToLine, Flag, Play, Plus, Trash2 } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { defineMessage, defineMessages, useIntl } from "react-intl";

const messages = defineMessages({
  label: { id: "temporal.label", defaultMessage: "Label" },
  noPlayer: {
    id: "temporal.noPlayer",
    defaultMessage: "Open the video to mark frames.",
  },
  startHere: { id: "temporal.startHere", defaultMessage: "Start an interval here" },
  tagHere: { id: "temporal.tagHere", defaultMessage: "Tag this frame" },
});
const alreadyTagged = defineMessage<{ label: string }>({
  id: "temporal.alreadyTagged",
  defaultMessage: "This frame is already tagged {label}.",
});
const at = defineMessage<{ frame: number; time: string }>({
  id: "temporal.at",
  defaultMessage: "Frame {frame} · {time}",
});
const span = defineMessage<{ start: string; end: string; first: number; last: number }>({
  id: "temporal.span",
  defaultMessage: "{start} – {end} (frames {first}–{last})",
});
const rowMessages = {
  goStart: defineMessage<{ label: string }>({
    id: "temporal.goStart",
    defaultMessage: "Show the start of {label}",
  }),
  goEnd: defineMessage<{ label: string }>({
    id: "temporal.goEnd",
    defaultMessage: "Show the end of {label}",
  }),
  setStart: defineMessage<{ label: string }>({
    id: "temporal.setStart",
    defaultMessage: "Start {label} here",
  }),
  setEnd: defineMessage<{ label: string }>({
    id: "temporal.setEnd",
    defaultMessage: "End {label} here",
  }),
  remove: defineMessage<{ label: string }>({
    id: "temporal.remove",
    defaultMessage: "Remove {label}",
  }),
  goTag: defineMessage<{ label: string }>({
    id: "temporal.goTag",
    defaultMessage: "Show the frame of {label}",
  }),
};

interface Labelled {
  readonly labels: readonly Label[];
}

/** Intervals in order of start, then end, then label. */
export function sortIntervals(intervals: readonly TemporalInterval[]): TemporalInterval[] {
  return [...intervals].sort(
    (a, b) => a.start - b.start || a.end - b.end || a.label.localeCompare(b.label),
  );
}

/** An interval moved to `frame` at one end, its ends kept in order. */
export function withEnd(
  interval: TemporalInterval,
  end: "start" | "end",
  position: Pick<MediaPosition, "frame" | "time">,
): TemporalInterval {
  const ends: [number, number][] = [
    end === "start" ? [position.frame, position.time] : [interval.start, interval.startTime],
    end === "end" ? [position.frame, position.time] : [interval.end, interval.endTime],
  ];
  ends.sort((a, b) => a[0] - b[0]);
  const [[start, startTime], [last, endTime]] = ends as [[number, number], [number, number]];
  return { label: interval.label, start, end: last, startTime, endTime };
}

/** The label picker both inputs share, and the frame the player shows. */
function useMarker(config: Labelled) {
  const axis = useTimeAxis();
  const at = useTimeAxisPosition(axis);
  // A video's frame; a recording's cursor is no frame to mark.
  const position = useMemo(
    (): MediaPosition | null =>
      at?.frame !== undefined && at.times
        ? { frame: at.frame, time: at.time, times: at.times }
        : null,
    [at],
  );
  const media = useMemo(() => axis && { seek: (frame: number) => axis.seek({ frame }) }, [axis]);
  const [chosen, setChosen] = useState<string | undefined>(config.labels[0]?.id);
  const label = config.labels.find((item) => item.id === chosen) ?? config.labels[0];
  return { media, position, label, setChosen };
}

function LabelPicker({
  config,
  value,
  onChange,
  disabled,
  text,
}: {
  config: Labelled;
  value: string | undefined;
  onChange: (id: string) => void;
  disabled: boolean;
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
      isDisabled={disabled}
      data-guide="temporal-label"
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
      className="inline-block size-3 shrink-0 rounded-full"
      style={{ backgroundColor: color ?? "#888888" }}
    />
  );
}

function Where({ position }: { position: MediaPosition | null }) {
  const intl = useIntl();
  return (
    <p className="font-mono text-xs text-fg-muted" data-guide="temporal-position">
      {position
        ? intl.formatMessage(at, { frame: position.frame + 1, time: timecode(position.time) })
        : intl.formatMessage(messages.noPlayer)}
    </p>
  );
}

/** `ygg.temporal.interval@1`: the reader's intervals of the video, each a label and its frames. */
export function IntervalInput(props: InputProps<TemporalIntervalBody, Labelled>) {
  const { config, value, onChange, label, required, disabled = false, errorMessage, text } = props;
  const intl = useIntl();
  const { media, position, label: chosen, setChosen } = useMarker(config);
  const intervals = value?.intervals ?? [];
  const labels = new Map(config.labels.map((item) => [item.id, item]));
  const nameOf = (id: string) => {
    const found = labels.get(id);
    return found ? text(found.name) : id;
  };
  const write = (next: readonly TemporalInterval[]) =>
    onChange(
      next.length > 0 ? { intervals: sortIntervals(next) as [TemporalInterval] } : undefined,
    );
  const canMark = !disabled && position !== null && chosen !== undefined;
  // The interval just started, until its end is set: the main button ends it.
  const [open, setOpen] = useState<{ label: string; start: number } | null>(null);
  const openIndex = open
    ? intervals.findIndex(
        (item) => item.label === open.label && item.start === open.start && item.end === open.start,
      )
    : -1;
  const openInterval = openIndex >= 0 ? intervals[openIndex] : undefined;

  return (
    <fieldset
      className="flex min-w-0 flex-col gap-2"
      aria-invalid={errorMessage !== undefined || undefined}
      data-guide="temporal-intervals"
    >
      <legend className="mb-1 text-xs font-medium text-fg">
        {label}
        {required && <span aria-hidden> *</span>}
      </legend>
      {!disabled && (
        <>
          <LabelPicker
            config={config}
            value={chosen?.id}
            onChange={setChosen}
            disabled={disabled}
            text={text}
          />
          <Where position={position} />
          {openInterval && position ? (
            <Button
              variant="primary"
              isDisabled={disabled || position.frame === openInterval.start}
              onPress={() => {
                write(
                  intervals.map((item, i) =>
                    i === openIndex ? withEnd(item, "end", position) : item,
                  ),
                );
                setOpen(null);
              }}
              data-guide="temporal-end"
            >
              <ArrowRightToLine aria-hidden className="size-4" />
              {intl.formatMessage(rowMessages.setEnd, { label: nameOf(openInterval.label) })}
            </Button>
          ) : (
            <Button
              variant="secondary"
              isDisabled={!canMark}
              onPress={() => {
                if (!position || !chosen) return;
                const { frame, time } = position;
                write([
                  ...intervals,
                  { label: chosen.id, start: frame, end: frame, startTime: time, endTime: time },
                ]);
                setOpen({ label: chosen.id, start: frame });
              }}
              data-guide="temporal-start"
            >
              <Plus aria-hidden className="size-4" />
              {intl.formatMessage(messages.startHere)}
            </Button>
          )}
        </>
      )}
      {intervals.length > 0 && (
        <ul className="flex flex-col gap-1.5" data-guide="temporal-interval-list">
          {intervals.map((interval, index) => {
            const name = nameOf(interval.label);
            const replace = (next: TemporalInterval | null) =>
              write(intervals.flatMap((item, i) => (i !== index ? [item] : next ? [next] : [])));
            return (
              <li
                // Intervals have no ID; their place in the sorted list names them.
                key={`${interval.label}-${interval.start}-${interval.end}-${index}`}
                className={`flex flex-col gap-1 rounded-control border p-2 ${index === openIndex ? "border-signal-600" : "border-border"}`}
                data-guide="temporal-interval"
                data-open={index === openIndex || undefined}
              >
                <div className="flex min-w-0 items-center gap-2 text-sm">
                  <Dot color={labels.get(interval.label)?.color} />
                  <span className="wrap-break-word font-medium">{name}</span>
                </div>
                <p className="font-mono text-xs text-fg-muted" data-guide="temporal-interval-span">
                  {intl.formatMessage(span, {
                    start: timecode(interval.startTime),
                    end: timecode(interval.endTime),
                    first: interval.start + 1,
                    last: interval.end + 1,
                  })}
                </p>
                <div className="flex flex-wrap items-center gap-1">
                  {media && (
                    <>
                      <IconButton
                        icon={Play}
                        label={intl.formatMessage(rowMessages.goStart, { label: name })}
                        onPress={() => media.seek(interval.start)}
                      />
                      <IconButton
                        icon={Flag}
                        label={intl.formatMessage(rowMessages.goEnd, { label: name })}
                        onPress={() => media.seek(interval.end)}
                      />
                    </>
                  )}
                  {!disabled && position && (
                    <>
                      <IconButton
                        icon={ArrowLeftToLine}
                        label={intl.formatMessage(rowMessages.setStart, { label: name })}
                        onPress={() => replace(withEnd(interval, "start", position))}
                        data-guide="temporal-set-start"
                      />
                      <IconButton
                        icon={ArrowRightToLine}
                        label={intl.formatMessage(rowMessages.setEnd, { label: name })}
                        onPress={() => replace(withEnd(interval, "end", position))}
                        data-guide="temporal-set-end"
                      />
                    </>
                  )}
                  {!disabled && (
                    <IconButton
                      icon={Trash2}
                      label={intl.formatMessage(rowMessages.remove, { label: name })}
                      onPress={() => replace(null)}
                    />
                  )}
                </div>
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

/** Tags in order of frame, then label. */
export function sortTags(tags: readonly TemporalFrameTag[]): TemporalFrameTag[] {
  return [...tags].sort((a, b) => a.frame - b.frame || a.label.localeCompare(b.label));
}

/** `ygg.temporal.frame-tag@1`: the reader's tagged frames of the video. */
export function FrameTagInput(props: InputProps<TemporalFrameTagBody, Labelled>) {
  const { config, value, onChange, label, required, disabled = false, errorMessage, text } = props;
  const intl = useIntl();
  const { media, position, label: chosen, setChosen } = useMarker(config);
  const tags = value?.tags ?? [];
  const labels = new Map(config.labels.map((item) => [item.id, item]));
  const nameOf = (id: string) => {
    const found = labels.get(id);
    return found ? text(found.name) : id;
  };
  const write = (next: readonly TemporalFrameTag[]) =>
    onChange(next.length > 0 ? { tags: sortTags(next) as [TemporalFrameTag] } : undefined);
  const tagged =
    position !== null &&
    chosen !== undefined &&
    tags.some((tag) => tag.frame === position.frame && tag.label === chosen.id);
  const canTag = !disabled && position !== null && chosen !== undefined && !tagged;
  const taggedId = useId();

  return (
    <fieldset
      className="flex min-w-0 flex-col gap-2"
      aria-invalid={errorMessage !== undefined || undefined}
      data-guide="temporal-tags"
    >
      <legend className="mb-1 text-xs font-medium text-fg">
        {label}
        {required && <span aria-hidden> *</span>}
      </legend>
      {!disabled && (
        <>
          <LabelPicker
            config={config}
            value={chosen?.id}
            onChange={setChosen}
            disabled={disabled}
            text={text}
          />
          <Where position={position} />
          <Button
            variant="secondary"
            isDisabled={!canTag}
            aria-describedby={tagged ? taggedId : undefined}
            onPress={() => {
              if (!position || !chosen) return;
              write([...tags, { label: chosen.id, frame: position.frame, time: position.time }]);
            }}
            data-guide="temporal-tag"
          >
            <Flag aria-hidden className="size-4" />
            {intl.formatMessage(messages.tagHere)}
          </Button>
          {tagged && chosen && (
            <p id={taggedId} className="text-xs text-fg-muted">
              {intl.formatMessage(alreadyTagged, { label: text(chosen.name) })}
            </p>
          )}
        </>
      )}
      {tags.length > 0 && (
        <ul className="flex flex-col gap-1" data-guide="temporal-tag-list">
          {tags.map((tag, index) => {
            const name = nameOf(tag.label);
            return (
              <li
                key={`${tag.label}-${tag.frame}`}
                className="flex min-w-0 items-center gap-2 text-sm"
                data-guide="temporal-tag-row"
              >
                <Dot color={labels.get(tag.label)?.color} />
                <span className="wrap-break-word font-medium">{name}</span>
                <span className="ms-auto font-mono text-xs text-fg-muted">
                  {intl.formatMessage(at, { frame: tag.frame + 1, time: timecode(tag.time) })}
                </span>
                {media && (
                  <IconButton
                    icon={Play}
                    label={intl.formatMessage(rowMessages.goTag, { label: name })}
                    onPress={() => media.seek(tag.frame)}
                  />
                )}
                {!disabled && (
                  <IconButton
                    icon={Trash2}
                    label={intl.formatMessage(rowMessages.remove, { label: name })}
                    onPress={() => write(tags.filter((_, i) => i !== index))}
                  />
                )}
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
