/**
 * Temporal annotation types (spec §6 "Temporal"): intervals of a video and tagged frames.
 * One annotation per reader and target holds all their intervals (or tags) of the task, so the
 * one-annotation-per-slot rule holds and they autosave like any answer; the positions are frames
 * in presentation order with their times, marked at the frame the video player shows.
 */

import { LabelsConfigEditor } from "@yggdrasil/annotation-geometry";
import {
  type AnnotationTypePlugin,
  itemGuidelines,
  type PayloadProblem,
  positionDistances,
  rangeExtents,
  rangeOverlaps,
  renamed,
  specsSchema,
  typeHelp,
} from "@yggdrasil/plugin-api";
import type {
  SignalEventBody,
  SignalEventConfig,
  SignalIntervalBody,
  SignalIntervalConfig,
  TemporalFrameTagBody,
  TemporalFrameTagConfig,
  TemporalIntervalBody,
  TemporalIntervalConfig,
  TemporalPhasesBody,
  TemporalPhasesConfig,
} from "@yggdrasil/specs";
import { cards } from "./cards.tsx";
import { help } from "./help.ts";
import { FrameTagInput, IntervalInput } from "./inputs.tsx";
import { PhasesInput, phasesOf } from "./phases.tsx";
import { SignalEventInput, SignalIntervalInput } from "./signal.tsx";

const selector = { required: false };

/** How many of `labels` each label is, in first-seen order. */
const tagCounts = (labels: readonly string[]) => {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts].map(([label, value]) => ({ label, value, unit: "1" }));
};

const framesOf = (tags: readonly { label: string; frame: number }[]) =>
  tags.map(({ label, frame }) => ({ label, at: frame }));

const timesOf = (events: readonly { label: string; time: number }[]) =>
  events.map(({ label, time }) => ({ label, at: time }));

const labelIds = (config: { labels: readonly { id: string }[] }) =>
  new Set(config.labels.map((label) => label.id));

/** `ygg.temporal.interval@1`: labelled runs of frames (phases, events). */
export const temporalInterval: AnnotationTypePlugin<TemporalIntervalBody, TemporalIntervalConfig> =
  {
    id: "ygg.temporal.interval",
    version: "1.0.0",
    name: "Interval",
    ...typeHelp(help.interval, help.intervalExample),
    card: cards.interval,
    body: specsSchema("urn:ygg:schema:types:ygg.temporal.interval:body:1"),
    config: specsSchema("urn:ygg:schema:types:ygg.temporal.interval:config:1"),
    levels: ["series", "asset"],
    selector,
    validate: (body, config) => {
      const known = labelIds(config);
      return body.intervals.flatMap((interval, index): PayloadProblem[] => {
        const pointer = `/intervals/${index}`;
        if (!known.has(interval.label))
          return [{ pointer: `${pointer}/label`, code: "unknown-label" }];
        if (interval.end < interval.start || interval.endTime < interval.startTime) {
          return [{ pointer: `${pointer}/end`, code: "end-before-start" }];
        }
        return [];
      });
    },
    references: {
      defined: (config) => config.labels.map((label) => label.id),
      used: (body) => [...new Set(body.intervals.map((interval) => interval.label))],
      rename: (body, map) => ({
        ...body,
        intervals: body.intervals.map((interval) => ({
          ...interval,
          label: renamed(interval.label, map),
        })) as typeof body.intervals,
      }),
    },
    guidelines: itemGuidelines("labels"),
    aggregation: "none",
    // In frames, both ends included: a run from frame 3 to frame 3 lasts one frame.
    extent: { kind: "duration", of: (body) => rangeExtents(body.intervals, "frames", true) },
    compare: {
      measure: "overlap",
      of: (a, b) => rangeOverlaps(a.intervals, b.intervals, true),
    },
    input: IntervalInput,
    configEditor: LabelsConfigEditor,
  };

/** `ygg.temporal.frame-tag@1`: labelled single frames (events, key frames). */
export const temporalFrameTag: AnnotationTypePlugin<TemporalFrameTagBody, TemporalFrameTagConfig> =
  {
    id: "ygg.temporal.frame-tag",
    version: "1.0.0",
    name: "Frame tag",
    ...typeHelp(help.frameTag, help.frameTagExample),
    card: cards.frameTag,
    body: specsSchema("urn:ygg:schema:types:ygg.temporal.frame-tag:body:1"),
    config: specsSchema("urn:ygg:schema:types:ygg.temporal.frame-tag:config:1"),
    levels: ["series", "asset"],
    selector,
    validate: (body, config) => {
      const known = labelIds(config);
      const seen = new Set<string>();
      return body.tags.flatMap((tag, index): PayloadProblem[] => {
        const pointer = `/tags/${index}`;
        if (!known.has(tag.label)) return [{ pointer: `${pointer}/label`, code: "unknown-label" }];
        const key = `${tag.label}@${tag.frame}`;
        if (seen.has(key)) return [{ pointer, code: "duplicate-tag" }];
        seen.add(key);
        return [];
      });
    },
    references: {
      defined: (config) => config.labels.map((label) => label.id),
      used: (body) => [...new Set(body.tags.map((tag) => tag.label))],
      rename: (body, map) => ({
        ...body,
        tags: body.tags.map((tag) => ({
          ...tag,
          label: renamed(tag.label, map),
        })) as typeof body.tags,
      }),
    },
    guidelines: itemGuidelines("labels"),
    aggregation: "none",
    // How many frames a reader tagged with each label; tags are compared by frame distance.
    extent: { kind: "count", of: (body) => tagCounts(body.tags.map(({ label }) => label)) },
    compare: {
      measure: "distance",
      of: (a, b) => positionDistances(framesOf(a.tags), framesOf(b.tags), "frames"),
    },
    input: FrameTagInput,
    configEditor: LabelsConfigEditor,
  };

/** The phases as runs of seconds, each until the next one starts. */
const phaseRanges = (body: TemporalPhasesBody) =>
  phasesOf(body).map(({ label, start, end }) => ({ label, start, end }));

/**
 * `ygg.temporal.phases@1`: a time-axis segmentation into consecutive phases, of a video (markers
 * on frames) or of a recording (markers in seconds).
 */
export const temporalPhases: AnnotationTypePlugin<TemporalPhasesBody, TemporalPhasesConfig> = {
  id: "ygg.temporal.phases",
  version: "1.0.0",
  name: "Phases",
  ...typeHelp(help.phases, help.phasesExample),
  card: cards.phases,
  body: specsSchema("urn:ygg:schema:types:ygg.temporal.phases:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.temporal.phases:config:1"),
  levels: ["series", "asset"],
  selector,
  validate: (body, config) => {
    const known = labelIds(config);
    return body.markers.flatMap((marker, index): PayloadProblem[] => {
      const pointer = `/markers/${index}`;
      if (!known.has(marker.label)) return [{ pointer: `${pointer}/label`, code: "unknown-label" }];
      const previous = body.markers[index - 1];
      if (
        previous &&
        (marker.time <= previous.time ||
          (marker.frame !== undefined &&
            previous.frame !== undefined &&
            marker.frame <= previous.frame))
      ) {
        return [{ pointer, code: "markers-unordered" }];
      }
      if (marker.time > body.duration) {
        return [{ pointer: `${pointer}/time`, code: "marker-after-end" }];
      }
      if (marker.frame !== undefined && body.frames !== undefined && marker.frame >= body.frames) {
        return [{ pointer: `${pointer}/frame`, code: "marker-after-end" }];
      }
      return [];
    });
  },
  references: {
    defined: (config) => config.labels.map((label) => label.id),
    used: (body) => [...new Set(body.markers.map((marker) => marker.label))],
    rename: (body, map) => ({
      ...body,
      markers: body.markers.map((marker) => ({
        ...marker,
        label: renamed(marker.label, map),
      })) as typeof body.markers,
    }),
  },
  guidelines: itemGuidelines("labels"),
  aggregation: "none",
  // In seconds, each phase until the next one starts: frames of a video and seconds of a
  // recording compare alike.
  extent: { kind: "duration", of: (body) => rangeExtents(phaseRanges(body), "s") },
  compare: { measure: "overlap", of: (a, b) => rangeOverlaps(phaseRanges(a), phaseRanges(b)) },
  input: PhasesInput,
  configEditor: LabelsConfigEditor,
};

/** Channels ascending without repeats, as the contract says. */
const channelProblems = (
  channels: readonly number[] | undefined,
  pointer: string,
): PayloadProblem[] =>
  channels?.some((channel, i) => i > 0 && channel <= (channels[i - 1] ?? -1))
    ? [{ pointer: `${pointer}/channels`, code: "channels-unordered" }]
    : [];

/** `ygg.signal.interval@1`: labelled time ranges of a recording (waves, seizures). */
export const signalInterval: AnnotationTypePlugin<SignalIntervalBody, SignalIntervalConfig> = {
  id: "ygg.signal.interval",
  version: "1.0.0",
  name: "Signal interval",
  ...typeHelp(help.signalInterval, help.signalIntervalExample),
  card: cards.signalInterval,
  body: specsSchema("urn:ygg:schema:types:ygg.signal.interval:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.signal.interval:config:1"),
  levels: ["series"],
  selector,
  validate: (body, config) => {
    const known = labelIds(config);
    return body.intervals.flatMap((interval, index): PayloadProblem[] => {
      const pointer = `/intervals/${index}`;
      if (!known.has(interval.label))
        return [{ pointer: `${pointer}/label`, code: "unknown-label" }];
      if (interval.end < interval.start)
        return [{ pointer: `${pointer}/end`, code: "end-before-start" }];
      return channelProblems(interval.channels, pointer);
    });
  },
  references: {
    defined: (config) => config.labels.map((label) => label.id),
    used: (body) => [...new Set(body.intervals.map((interval) => interval.label))],
    rename: (body, map) => ({
      ...body,
      intervals: body.intervals.map((interval) => ({
        ...interval,
        label: renamed(interval.label, map),
      })) as typeof body.intervals,
    }),
  },
  guidelines: itemGuidelines("labels"),
  aggregation: "none",
  // In seconds, over every channel: the channels an interval lies on are not compared.
  extent: { kind: "duration", of: (body) => rangeExtents(body.intervals, "s") },
  compare: { measure: "overlap", of: (a, b) => rangeOverlaps(a.intervals, b.intervals) },
  input: SignalIntervalInput,
  configEditor: LabelsConfigEditor,
};

/** `ygg.signal.event@1`: labelled times of a recording (R peaks, spikes, artefacts). */
export const signalEvent: AnnotationTypePlugin<SignalEventBody, SignalEventConfig> = {
  id: "ygg.signal.event",
  version: "1.0.0",
  name: "Signal event",
  ...typeHelp(help.signalEvent, help.signalEventExample),
  card: cards.signalEvent,
  body: specsSchema("urn:ygg:schema:types:ygg.signal.event:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.signal.event:config:1"),
  levels: ["series"],
  selector,
  validate: (body, config) => {
    const known = labelIds(config);
    const seen = new Set<string>();
    return body.events.flatMap((event, index): PayloadProblem[] => {
      const pointer = `/events/${index}`;
      if (!known.has(event.label)) return [{ pointer: `${pointer}/label`, code: "unknown-label" }];
      const key = `${event.label}@${event.time}@${event.channels?.join(",") ?? ""}`;
      if (seen.has(key)) return [{ pointer, code: "duplicate-event" }];
      seen.add(key);
      return channelProblems(event.channels, pointer);
    });
  },
  references: {
    defined: (config) => config.labels.map((label) => label.id),
    used: (body) => [...new Set(body.events.map((event) => event.label))],
    rename: (body, map) => ({
      ...body,
      events: body.events.map((event) => ({
        ...event,
        label: renamed(event.label, map),
      })) as typeof body.events,
    }),
  },
  guidelines: itemGuidelines("labels"),
  aggregation: "none",
  // How many events a reader marked with each label; events are compared by time, channels aside.
  extent: { kind: "count", of: (body) => tagCounts(body.events.map(({ label }) => label)) },
  compare: {
    measure: "distance",
    of: (a, b) => positionDistances(timesOf(a.events), timesOf(b.events), "s"),
  },
  input: SignalEventInput,
  configEditor: LabelsConfigEditor,
};

export const temporalTypes = [
  temporalInterval,
  temporalFrameTag,
  temporalPhases,
  signalInterval,
  signalEvent,
] as const;
export { FrameTagInput, IntervalInput, sortIntervals, sortTags, withEnd } from "./inputs.tsx";
export {
  markerAt,
  type Phase,
  PhasesInput,
  phasesBody,
  phasesOf,
  sortMarkers,
} from "./phases.tsx";
export {
  roundTime,
  SignalEventInput,
  SignalIntervalInput,
  sortSignalEvents,
  sortSignalIntervals,
} from "./signal.tsx";
