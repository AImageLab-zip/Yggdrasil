/**
 * Dictation on a free-text task (spec §6, §12): one microphone button. The first press starts
 * listening at once (the session opens with the microphone, `dictation.ts`); while the reader
 * speaks, a sound wave driven by the microphone's level and the take's time show beside the
 * button, and the text heard so far shows inside the answer's box, which stays read-only until
 * the take ends. The second press stops: the final text goes into the box (autosaved, and undone
 * like any change). On a task that keeps voices, each text's recording is stored with it, and the
 * answer's recordings are listed with playback. A problem (no microphone, the processor gone)
 * shows beside the button and leaves the box as it was.
 */
import { useQueryClient } from "@tanstack/react-query";
import type { Task, ValueTextBody, ValueTextConfig } from "@yggdrasil/specs";
import { IconButton, Select, SelectItem, ToggleButton } from "@yggdrasil/ui";
import { useMediaQuery } from "@yggdrasil/viewer-shell";
import { Mic, Play, Square } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { selectKey } from "../i18n/index.ts";
import { isSilent } from "../processors/pipeline.ts";
import type { AssetParent } from "../upload/sealing.ts";
import { type Dictation, type LevelMeter, useDictation } from "./dictation.ts";
import { clock, type FinishedUtterance, joinText } from "./dictationTake.ts";
import {
  RecordingPlayer,
  readRecording,
  storeRecording,
  type VoiceRecording,
} from "./recordings.ts";
import { refuseVisitor } from "./visitorTools.ts";

const messages = defineMessages({
  toggle: { id: "dictation.toggle", defaultMessage: "Dictate" },
  processor: { id: "dictation.processor", defaultMessage: "Processor" },
  starting: { id: "dictation.status.starting", defaultMessage: "Starting a session…" },
  waiting: {
    id: "dictation.status.waiting",
    defaultMessage: "Waiting for the processor…",
  },
  startingProcessor: {
    id: "dictation.status.startingProcessor",
    defaultMessage: "Starting the processor… Keep speaking: the text follows.",
  },
  busy: {
    id: "dictation.status.busy",
    defaultMessage: "Processor busy with another reader. Waiting your turn…",
  },
  loading: { id: "dictation.status.loading", defaultMessage: "Starting processor…" },
  listening: { id: "dictation.status.listening", defaultMessage: "Listening" },
  stopped: { id: "dictation.status.stopped", defaultMessage: "Stopped" },
  finishing: { id: "dictation.finishing", defaultMessage: "Finishing the text…" },
  placeholder: { id: "dictation.placeholder", defaultMessage: "Start dictating…" },
  recordings: { id: "dictation.recordings", defaultMessage: "Recordings" },
  play: { id: "dictation.play", defaultMessage: "Play" },
  stopPlaying: { id: "dictation.stopPlaying", defaultMessage: "Stop" },
  elapsed: { id: "dictation.elapsed", defaultMessage: "Time dictated" },
});
const endedMessage = defineMessage<{ key: string; reason: string }>({
  id: "dictation.status.ended",
  defaultMessage:
    "Session ended ({key, select, idle {idle} cancelled {cancelled} signedOut {signed out} processorLeft {processor left} leaseLost {processor stopped} notAuthentic {verification failed} other {{reason}}}).",
});
const errorMessage = defineMessage<{ key: string; message: string }>({
  id: "dictation.error",
  defaultMessage:
    "{key, select, micDenied {Microphone access denied.} micAbsent {No microphone found.} micUnsupported {Audio recording not supported.} micFailed {Microphone failed to open.} other {Processor error: {message}}}",
});
const keepFailedMessage = defineMessage<{ reason: string }>({
  id: "dictation.keepFailed",
  defaultMessage: "Recording not stored ({reason}).",
});
const playFailedMessage = defineMessage<{ reason: string }>({
  id: "dictation.playFailed",
  defaultMessage: "Playback failed ({reason}).",
});
const recordingMessage = defineMessage<{ n: number; seconds: number }>({
  id: "dictation.recording",
  defaultMessage: "Recording {n, number} ({seconds, number, ::.#} s)",
});

/** What the answer's field shows while the reader dictates. */
export interface DictatedField {
  /** The answer with the text heard so far after it (the box shows it read-only); none: as is. */
  readonly shown: ValueTextBody | undefined;
  /** A take is under way: the box is read-only. */
  readonly busy: boolean;
  /** The empty box's hint: "Start dictating…" where dictation is offered. */
  readonly placeholder: string | undefined;
}

export interface DictationPanelProps {
  task: Task;
  /** The reader's answer. */
  value: ValueTextBody | undefined;
  onChange: (value: ValueTextBody) => void;
  /** The reader may change the answer now. */
  canWrite: boolean;
  projectId: string;
  /** Where a recording is filed (the section's target); none: recordings cannot be kept. */
  parent: AssetParent | undefined;
  /** The answer's field, given what it shows while dictating. */
  children: (field: DictatedField) => ReactNode;
}

export function DictationPanel({
  task,
  value,
  onChange,
  canWrite,
  projectId,
  parent,
  children,
}: DictationPanelProps) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const config = (task.config ?? {}) as ValueTextConfig;
  const keepAudio = config.voice === "transcript-and-audio" && parent !== undefined;
  const [keepError, setKeepError] = useState<string | null>(null);
  const latest = useRef(value);
  latest.current = value;
  const change = useRef(onChange);
  change.current = onChange;
  /** Texts go into the answer one after the other (a recording may be stored first). */
  const queue = useRef<Promise<void>>(Promise.resolve());

  const put = (finished: FinishedUtterance) => {
    queue.current = queue.current.then(async () => {
      let kept: VoiceRecording | undefined;
      if (keepAudio && parent && finished.samples && finished.samples.length > 0) {
        try {
          kept = await storeRecording(queryClient, projectId, parent, finished.samples);
          setKeepError(null);
        } catch (error) {
          // The text still goes in; only its recording is missing.
          setKeepError(error instanceof Error ? error.message : String(error));
        }
      }
      const current = latest.current;
      const separator = finished.first && config.multiline ? "\n" : " ";
      const text = joinText(current?.text ?? "", finished.text, separator);
      const listed = [...(current?.recordings ?? []), ...(kept ? [kept] : [])];
      const [one, ...more] = listed;
      const next: ValueTextBody = { ...current, text, ...(one && { recordings: [one, ...more] }) };
      latest.current = next;
      change.current(next);
    });
  };
  const dictation = useDictation(task.id, keepAudio, put);

  const { processors, refused } = dictation;
  const offered = canWrite && (processors.length > 0 || refused);
  const recordings = value?.recordings ?? [];
  const busy = dictation.listening || dictation.finishing;
  const before = value?.text ?? "";
  const shown: ValueTextBody | undefined =
    busy && dictation.partial !== ""
      ? {
          ...value,
          text: joinText(
            before,
            dictation.partial,
            config.multiline && !dictation.continues ? "\n" : " ",
          ),
        }
      : undefined;
  const field = children({
    shown,
    busy: canWrite && busy,
    placeholder: offered ? intl.formatMessage(messages.placeholder) : undefined,
  });
  if (!offered && recordings.length === 0) return field;

  return (
    <>
      {field}
      <div className="flex flex-col gap-1.5" data-guide="dictation">
        {offered && (
          <DictationBar
            dictation={dictation}
            refused={refused && processors.length === 0}
            keepError={keepError}
          />
        )}
        {recordings.length > 0 && <Recordings projectId={projectId} recordings={recordings} />}
      </div>
    </>
  );
}

/** The microphone button, and beside it the sound wave, the time, the status or the problem. */
export function DictationBar({
  dictation,
  refused,
  keepError,
}: {
  dictation: Dictation;
  refused: boolean;
  keepError: string | null;
}) {
  const intl = useIntl();
  const { listening, finishing, status, processors, error } = dictation;
  const starting =
    listening && status !== null && status.kind !== "ready" && status.kind !== "ended";
  // A processor may start only when a session waits for it; one not heard of for minutes will not.
  const chosen = processors.find((p) => p.processor.id === dictation.processorId);
  const silent = chosen !== undefined && isSilent(chosen.processor);
  // What a screen reader hears: listening, starting, finishing, stopped.
  const [announced, setAnnounced] = useState("");
  useEffect(() => {
    if (listening) {
      setAnnounced(intl.formatMessage(messages.listening));
    } else if (finishing) {
      setAnnounced(intl.formatMessage(messages.finishing));
    } else {
      setAnnounced((previous) => (previous === "" ? "" : intl.formatMessage(messages.stopped)));
    }
  }, [listening, finishing, intl]);
  let line: string | null = null;
  if (starting && status?.kind === "starting") line = intl.formatMessage(messages.starting);
  else if (starting && status?.kind === "waiting")
    line = intl.formatMessage(silent ? messages.waiting : messages.startingProcessor);
  else if (starting && status?.kind === "busy") line = intl.formatMessage(messages.busy);
  else if (starting && status?.kind === "loading") line = intl.formatMessage(messages.loading);
  else if (finishing) line = intl.formatMessage(messages.finishing);
  const problem =
    error === null
      ? null
      : error.startsWith("ended:")
        ? intl.formatMessage(endedMessage, {
            key: selectKey(error.slice(6)),
            reason: error.slice(6),
          })
        : intl.formatMessage(errorMessage, { key: selectKey(error), message: error });

  return (
    <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1.5">
      <ToggleButton
        isSelected={listening}
        isDisabled={finishing}
        onChange={() => (refused ? refuseVisitor(intl) : dictation.toggle())}
        className="gap-1.5 px-2 text-xs"
        data-guide="dictation-toggle"
        data-listening={listening || undefined}
      >
        <Mic aria-hidden className={listening ? "text-error-fg" : undefined} />
        <FormattedMessage {...messages.toggle} />
      </ToggleButton>
      {processors.length > 1 && !listening && !finishing && (
        <Select
          label={intl.formatMessage(messages.processor)}
          value={dictation.processorId}
          onChange={(id) => dictation.choose(String(id))}
          className="min-w-40"
        >
          {processors.map((p) => (
            <SelectItem key={p.processor.id} id={p.processor.id}>
              {p.descriptor.name}
            </SelectItem>
          ))}
        </Select>
      )}
      {listening && (
        <>
          <Waves level={dictation.level} />
          <span
            className="font-mono text-xs tabular-nums text-fg-muted"
            title={intl.formatMessage(messages.elapsed)}
            data-guide="dictation-time"
          >
            <span className="sr-only">{intl.formatMessage(messages.elapsed)} </span>
            {clock(dictation.seconds)}
          </span>
        </>
      )}
      {line && (
        <span
          className="text-xs text-fg-muted"
          data-guide="dictation-status"
          data-status={finishing ? "finishing" : status?.kind}
        >
          {line}
        </span>
      )}
      <span role="status" className="sr-only" data-guide="dictation-announce">
        {announced}
      </span>
      {problem && (
        <span role="alert" className="text-xs text-error-fg" data-guide="dictation-error">
          {problem}
        </span>
      )}
      {keepError && (
        <span role="alert" className="text-xs text-error-fg" data-guide="dictation-keep-error">
          {intl.formatMessage(keepFailedMessage, { reason: keepError })}
        </span>
      )}
    </div>
  );
}

/** Bars of the sound wave: the latest levels, newest last. */
const BARS = 5;

/**
 * A sound wave driven by the microphone's level: five bars, the latest levels scrolling in. With
 * reduced motion, one bar whose length is the level, without the scrolling.
 */
function Waves({ level }: { level: LevelMeter }) {
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const value = useSyncExternalStore(
    (listener) => level.subscribe(listener),
    () => level.get(),
  );
  const [history, setHistory] = useState<readonly number[]>(() => Array(BARS).fill(0));
  useEffect(() => {
    setHistory((previous) => [...previous.slice(1), value]);
  }, [value]);
  // Speech is quiet in full-scale terms: a square root spreads it over the bar.
  const scale = (v: number) => Math.min(1, Math.sqrt(Math.min(1, v * 4)));
  if (reduced) {
    return (
      <span
        aria-hidden
        className="h-1.5 w-12 overflow-hidden bg-subtle"
        data-guide="dictation-wave"
        data-level={value.toFixed(3)}
      >
        <span
          className="block h-full bg-ok-fg"
          style={{ width: `${Math.round(scale(value) * 100)}%` }}
        />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      className="flex h-5 items-center gap-0.5"
      data-guide="dictation-wave"
      data-level={value.toFixed(3)}
    >
      {history.map((v, index) => (
        <span
          // Bars are positions: the levels move through them.
          key={index}
          className="w-1 bg-ok-fg transition-[height] duration-75"
          style={{ height: `${Math.round(20 + scale(v) * 80)}%` }}
        />
      ))}
    </span>
  );
}

/** The answer's recordings, each played back in memory. */
function Recordings({
  projectId,
  recordings,
}: {
  projectId: string;
  recordings: readonly VoiceRecording[];
}) {
  const intl = useIntl();
  const player = useRef<RecordingPlayer | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => () => player.current?.stop(), []);

  const toggle = async (recording: VoiceRecording) => {
    player.current ??= new RecordingPlayer();
    if (playing === recording.asset) {
      player.current.stop();
      return;
    }
    setFailed(null);
    setLoading(recording.asset);
    try {
      const { rate, samples } = await readRecording(projectId, recording);
      setLoading(null);
      setPlaying(recording.asset);
      player.current.play(samples, rate, () =>
        setPlaying((current) => (current === recording.asset ? null : current)),
      );
    } catch (error) {
      setLoading(null);
      setFailed(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div className="flex flex-col gap-1" data-guide="dictation-recordings">
      <span className="text-xs text-fg-muted">
        <FormattedMessage {...messages.recordings} />
      </span>
      <ul className="flex flex-col gap-1">
        {recordings.map((recording, index) => {
          const active = playing === recording.asset;
          const name = intl.formatMessage(recordingMessage, {
            n: index + 1,
            seconds: recording.duration,
          });
          return (
            <li
              key={recording.asset}
              className="flex items-center gap-2 text-sm"
              data-guide="dictation-recording"
              data-playing={active || undefined}
            >
              <IconButton
                icon={active ? Square : Play}
                label={`${intl.formatMessage(active ? messages.stopPlaying : messages.play)}: ${name}`}
                noTooltip
                onPress={() => void toggle(recording)}
                isDisabled={loading !== null}
                data-guide="dictation-play"
              />
              {name}
            </li>
          );
        })}
      </ul>
      {failed && (
        <p role="alert" className="text-xs text-error-fg">
          {intl.formatMessage(playFailedMessage, { reason: failed })}
        </p>
      )}
    </div>
  );
}
