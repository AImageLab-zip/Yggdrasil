/**
 * Replay mode's controls and captions, made to read on a screen recording. Over the viewer: the
 * agent's words as subtitles at the bottom, what it last looked at or retried in a quiet line
 * above them, and a small card for each commit, which stays a moment. Under it: the player (play
 * and pause, steps back and forward, the position with a mark at each commit, the speed, real or
 * compressed time).
 */
import { IconButton, Tooltip } from "@yggdrasil/ui";
import { FollowViewContext } from "@yggdrasil/viewer-shell";
import { Clock, Pause, Play, SkipBack, SkipForward, X } from "lucide-react";
import { type ReactNode, useRef, useSyncExternalStore } from "react";
import {
  ToggleButton as RACToggleButton,
  ToggleButtonGroup as RACToggleButtonGroup,
  Slider,
  SliderThumb,
  SliderTrack,
} from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  useIntl,
} from "react-intl";
import { errorMessage } from "../errors.ts";
import { type ReplayDocument, ReplayFormatError } from "./document.ts";
import { objectColor } from "./layers.ts";
import { recentStep } from "./state.ts";
import { subtitleAt } from "./subtitles.ts";
import { type ReplayClock, SPEEDS, type Speed } from "./time.ts";
import type { ReplayState } from "./useReplay.ts";

/** How long a commit's card stays, in display seconds. */
export const CARD_SECONDS = 4;
/** How long a look or an error stays in the status line, in display seconds. */
export const STATUS_SECONDS = 3;

const messages = defineMessages({
  player: { id: "replay.player", defaultMessage: "Replay" },
  play: { id: "replay.play", defaultMessage: "Play" },
  pause: { id: "replay.pause", defaultMessage: "Pause" },
  back: { id: "replay.back", defaultMessage: "Previous step" },
  forward: { id: "replay.forward", defaultMessage: "Next step" },
  position: { id: "replay.position", defaultMessage: "Position" },
  speed: { id: "replay.speed", defaultMessage: "Speed" },
  realTime: { id: "replay.realTime", defaultMessage: "Real time" },
  realTimeHint: {
    id: "replay.realTimeHint",
    defaultMessage: "Off: each pause between two steps lasts at most 2 seconds at 1×.",
  },
  close: { id: "replay.close", defaultMessage: "Close replay" },
  loading: { id: "replay.loading", defaultMessage: "Decrypting the replay…" },
  commitHeading: { id: "replay.commitHeading", defaultMessage: "Committed" },
  mismatch: {
    id: "replay.mismatch",
    defaultMessage: "This replay's grid is not this series' volume: its masks are not shown.",
  },
});

const speedText = defineMessage<{ speed: number }>({
  id: "replay.speedValue",
  defaultMessage: "{speed}×",
});
const clockText = defineMessage<{ at: string; total: string }>({
  id: "replay.clock",
  defaultMessage: "{at} / {total}",
});
const stepText = defineMessage<{ step: number; count: number }>({
  id: "replay.step",
  defaultMessage: "Step {step} of {count}",
});
const looked = defineMessage<{ tool: string; text: string }>({
  id: "replay.looked",
  defaultMessage: "{tool}: {text}",
});
const failed = defineMessage<{ tool: string; text: string }>({
  id: "replay.failed",
  defaultMessage: "{tool} did not answer: {text}",
});
const confidenceText = defineMessage<{ confidence: number }>({
  id: "replay.confidence",
  defaultMessage: "Confidence {confidence}/5",
});
const invalid = defineMessage<{ detail: string }>({
  id: "replay.invalid",
  defaultMessage: "Not a readable agent replay ({detail}).",
});
const commitMark = defineMessage<{ name: string }>({
  id: "replay.commitMark",
  defaultMessage: "Commit: {name}",
});

/** Minutes and seconds (`m:ss`), or hours too (`h:mm:ss`). */
export function clockOf(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** A run's length for people ("12 min 5 s"), in the reader's locale. */
export function durationText(intl: IntlShape, seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  const parts: string[] = [];
  const unit = (value: number, name: "hour" | "minute" | "second") =>
    intl.formatNumber(value, { style: "unit", unit: name, unitDisplay: "narrow" });
  if (minutes >= 60) parts.push(unit(Math.floor(minutes / 60), "hour"));
  if (minutes > 0) parts.push(unit(minutes % 60, "minute"));
  parts.push(unit(whole % 60, "second"));
  return parts.join(" ");
}

/** Why a replay could not be shown, for the reader. */
export function replayError(intl: IntlShape, error: unknown): string {
  return error instanceof ReplayFormatError
    ? intl.formatMessage(invalid, { detail: error.message })
    : errorMessage(intl, error);
}

/** The first line of `text`, at most `max` characters (whole words where it can). */
function firstLine(text: string, max = 160): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length <= max ? line : `${line.slice(0, max).replace(/\s+\S*$/, "")}…`;
}

const smallButton =
  "inline-flex h-7 min-w-9 items-center justify-center gap-1 rounded-control border border-line px-2 text-xs outline-none data-focus-visible:focus-ring data-hovered:bg-subtle data-selected:border-signal-600 data-selected:bg-signal-600 data-selected:text-on-fill";

/** The player's controls over a replay's clock. */
export function ReplayControls({
  doc,
  clock,
  stepObjects,
  onClose,
}: {
  doc: ReplayDocument;
  clock: ReplayClock;
  /** The object instance each step acts on (`replayFrames`): the commits' colours. */
  stepObjects: readonly (number | null)[];
  onClose: () => void;
}) {
  const intl = useIntl();
  const state = useSyncExternalStore(clock.subscribe, clock.getSnapshot);
  const { time, total, times, step, playing, speed, real } = state;
  const first = doc.steps[0]?.t ?? 0;
  const at = step >= 0 ? (doc.steps[step]?.t ?? first) - first : 0;
  const commits = doc.steps.flatMap((s, n) => (s.kind === "commit" ? [n] : []));
  const nameOf = (n: number) => {
    const s = doc.steps[n];
    if (s?.kind !== "commit") return "";
    return doc.objects[s.object]?.name ?? "";
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5" data-guide="replay-controls">
      <div className="flex items-center gap-0.5">
        <IconButton
          icon={SkipBack}
          label={intl.formatMessage(messages.back)}
          onPress={() => clock.back()}
          isDisabled={step <= 0 && time === 0}
        />
        <IconButton
          icon={playing ? Pause : Play}
          label={intl.formatMessage(playing ? messages.pause : messages.play)}
          onPress={() => clock.toggle()}
          data-guide="replay-play"
        />
        <IconButton
          icon={SkipForward}
          label={intl.formatMessage(messages.forward)}
          onPress={() => clock.forward()}
          isDisabled={time >= total}
        />
      </div>
      <Slider
        aria-label={intl.formatMessage(messages.position)}
        minValue={0}
        maxValue={Math.max(total, 0.001)}
        step={0.05}
        value={Math.min(time, total)}
        onChange={(value) => clock.seek(Array.isArray(value) ? (value[0] ?? 0) : value)}
        formatOptions={{ style: "unit", unit: "second", maximumFractionDigits: 0 }}
        className="min-w-40 flex-1"
        data-guide="replay-scrubber"
      >
        <SliderTrack className="relative h-7 w-full">
          <div
            aria-hidden
            className="absolute top-1/2 h-1 w-full -translate-y-1/2 rounded-full bg-track"
          />
          <div
            aria-hidden
            className="absolute start-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-signal-600"
            style={{ width: `${(Math.min(time, total) / total) * 100}%` }}
          />
          {commits.map((n) => (
            <span
              key={n}
              aria-hidden
              title={intl.formatMessage(commitMark, { name: nameOf(n) })}
              className="absolute top-1/2 h-3.5 w-1 -translate-x-1/2 -translate-y-1/2 rounded-sm rtl:translate-x-1/2"
              style={{
                insetInlineStart: `${((times[n] ?? 0) / total) * 100}%`,
                backgroundColor: stepColor(stepObjects, n),
              }}
              data-guide="replay-commit-mark"
            />
          ))}
          <SliderThumb className="top-1/2 size-3.5 rounded-full border-2 border-signal-600 bg-surface outline-none data-focus-visible:focus-ring" />
        </SliderTrack>
      </Slider>
      <span className="font-mono text-xs text-fg-muted tabular-nums" data-guide="replay-clock">
        {intl.formatMessage(clockText, { at: clockOf(at), total: clockOf(doc.duration) })}
        {" · "}
        {intl.formatMessage(stepText, { step: step + 1, count: doc.steps.length })}
      </span>
      <RACToggleButtonGroup
        aria-label={intl.formatMessage(messages.speed)}
        selectionMode="single"
        disallowEmptySelection
        selectedKeys={[String(speed)]}
        onSelectionChange={(keys) => {
          const [key] = [...keys];
          const next = SPEEDS.find((s) => String(s) === key);
          if (next !== undefined) clock.setSpeed(next as Speed);
        }}
        className="flex gap-0.5"
        data-guide="replay-speed"
      >
        {SPEEDS.map((s) => (
          <RACToggleButton key={s} id={String(s)} className={smallButton}>
            {intl.formatMessage(speedText, { speed: s })}
          </RACToggleButton>
        ))}
      </RACToggleButtonGroup>
      <Tooltip content={intl.formatMessage(messages.realTimeHint)}>
        <RACToggleButton
          isSelected={real}
          onChange={(next) => clock.setReal(next)}
          className={smallButton}
          data-guide="replay-real-time"
        >
          <Clock aria-hidden className="size-3.5" />
          {intl.formatMessage(messages.realTime)}
        </RACToggleButton>
      </Tooltip>
      <IconButton
        icon={X}
        label={intl.formatMessage(messages.close)}
        onPress={onClose}
        className="ms-auto"
        data-guide="replay-close"
      />
    </div>
  );
}

/** The colour of the object step `n` acts on. */
function stepColor(stepObjects: readonly (number | null)[], n: number): string {
  const instance = stepObjects[n];
  return instance === null || instance === undefined
    ? "var(--ygg-fg-muted)"
    : objectColor(instance);
}

/**
 * The viewer in replay mode: `children` (the viewer) with the commit card over it, and under it
 * the captions and the player. The wrapper is the same whether a replay is open or not, so the
 * viewer is not mounted again when one opens.
 */
export function ReplayStage({
  replay,
  onClose,
  children,
}: {
  replay: ReplayState;
  onClose: () => void;
  children: ReactNode;
}) {
  const intl = useIntl();
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1">
        <FollowViewContext.Provider value={replay.status === "ready" ? replay.follow : null}>
          {children}
        </FollowViewContext.Provider>
        {replay.status === "ready" && (
          <>
            <Subtitles replay={replay} />
            <CommitCard replay={replay} />
          </>
        )}
      </div>
      {replay.status !== "off" && (
        <section
          aria-label={intl.formatMessage(messages.player)}
          className="flex shrink-0 flex-col gap-2 border-t border-line bg-canvas px-3 py-2 text-fg"
          data-guide="replay-player"
        >
          {replay.status === "loading" && (
            <div className="flex items-center gap-2">
              <p role="status" className="flex-1 text-sm text-fg-muted">
                <FormattedMessage {...messages.loading} />
              </p>
              <IconButton icon={X} label={intl.formatMessage(messages.close)} onPress={onClose} />
            </div>
          )}
          {replay.status === "error" && (
            <div className="flex items-center gap-2">
              <p role="alert" className="flex-1 text-sm text-error-fg">
                {replayError(intl, replay.error)}
              </p>
              <IconButton icon={X} label={intl.formatMessage(messages.close)} onPress={onClose} />
            </div>
          )}
          {replay.status === "ready" && (
            <>
              {replay.mismatch && (
                <p role="alert" className="text-xs text-warn-fg">
                  <FormattedMessage {...messages.mismatch} />
                </p>
              )}
              <ReplayControls
                doc={replay.doc}
                clock={replay.clock}
                stepObjects={replay.stepObjects}
                onClose={onClose}
              />
            </>
          )}
        </section>
      )}
    </div>
  );
}

type Ready = Extract<ReplayState, { status: "ready" }>;

/**
 * The agent's words as subtitles over the bottom of the viewer (white on a dark, blurred backdrop,
 * about 15 px, at most 70% of the viewer's width), a piece at a time for a few seconds on screen,
 * fading in and out; above them, small and quiet, what it last looked at or retried. Nothing shows
 * before its first words or once they are over.
 */
function Subtitles({ replay }: { replay: Ready }) {
  const intl = useIntl();
  const { doc, clock, frame, step } = replay;
  const { time, times, speed } = useSyncExternalStore(clock.subscribe, clock.getSnapshot);
  const said = frame.say === null ? undefined : doc.steps[frame.say];
  const subtitle = subtitleAt(frame.say, said?.kind === "say" ? said.text : "", times, time, speed);
  // The last subtitle stays rendered, transparent, so it fades out rather than vanishing.
  const last = useRef<{ key: string; text: string } | null>(null);
  if (subtitle) last.current = { key: `${subtitle.step}:${subtitle.piece}`, text: subtitle.text };
  const recent = recentStep(doc.steps, times, step, time, STATUS_SECONDS * speed, [
    "look",
    "error",
  ]);
  const status = recent === null ? undefined : doc.steps[recent];
  const statusText =
    status?.kind === "look"
      ? intl.formatMessage(looked, { tool: status.tool, text: firstLine(status.text, 70) })
      : status?.kind === "error"
        ? intl.formatMessage(failed, { tool: status.tool, text: firstLine(status.text, 70) })
        : null;
  return (
    <div
      className="pointer-events-none absolute inset-x-0 bottom-[7%] z-10 flex flex-col items-center gap-1.5 px-4 @container"
      data-guide="replay-subtitles"
    >
      {statusText && (
        <p
          key={recent}
          className="max-w-[70%] rounded-full bg-black/45 px-2.5 py-0.5 text-[0.6875rem] text-white/75 backdrop-blur-sm motion-safe:animate-quip"
          data-guide="replay-status"
        >
          {statusText}
        </p>
      )}
      <div aria-live="polite" className="flex max-w-[70%] justify-center">
        {last.current && (
          <span
            key={last.current.key}
            className={`rounded-panel bg-black/60 px-3 py-1.5 text-center leading-snug text-balance text-white shadow-overlay backdrop-blur-sm transition-opacity duration-300 wrap-break-word motion-safe:animate-quip ${subtitle ? "opacity-100" : "opacity-0"}`}
            style={{ fontSize: "clamp(0.875rem, 1.2cqi + 0.5rem, 1.0625rem)" }}
            data-guide="replay-caption"
          >
            {subtitle ? subtitle.text : ""}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * The latest commit, for a moment, small in the viewer's top corner: its colour, its object, the
 * agent's confidence as five pips, and the start of its notes.
 */
function CommitCard({ replay }: { replay: Ready }) {
  const intl = useIntl();
  const { doc, clock, step } = replay;
  const { time, times, speed } = useSyncExternalStore(clock.subscribe, clock.getSnapshot);
  const recent = recentStep(doc.steps, times, step, time, CARD_SECONDS * speed, ["commit"]);
  const commit = recent === null ? undefined : doc.steps[recent];
  if (commit?.kind !== "commit" || recent === null) return null;
  const name = doc.objects[commit.object]?.name ?? "";
  return (
    <div
      role="status"
      key={recent}
      className="pointer-events-none absolute end-3 top-3 z-10 flex w-60 max-w-[45%] flex-col gap-1 rounded-panel border border-white/10 bg-black/60 px-2.5 py-2 text-white shadow-overlay backdrop-blur-sm motion-safe:animate-quip"
      data-guide="replay-commit"
    >
      <span className="flex items-center gap-1.5 text-[0.8125rem] font-medium wrap-anywhere">
        <span
          aria-hidden
          className="size-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: stepColor(replay.stepObjects, recent) }}
        />
        <span className="sr-only">
          <FormattedMessage {...messages.commitHeading} />:{" "}
        </span>
        {name}
        {commit.confidence !== null && (
          <span
            role="img"
            aria-label={intl.formatMessage(confidenceText, { confidence: commit.confidence })}
            className="ms-auto flex shrink-0 gap-0.5"
            data-guide="replay-confidence"
          >
            {[1, 2, 3, 4, 5].map((pip) => (
              <span
                key={pip}
                className={`size-1.5 rounded-full ${pip <= (commit.confidence ?? 0) ? "bg-white" : "bg-white/25"}`}
              />
            ))}
          </span>
        )}
      </span>
      {commit.notes && (
        <p className="max-h-[3lh] overflow-hidden text-[0.6875rem] leading-snug text-white/70 wrap-break-word">
          {commit.notes}
        </p>
      )}
    </div>
  );
}
