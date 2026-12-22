/**
 * Replay mode's stage and player. Over the viewer there is one thing only, and briefly: a commit,
 * as one quiet line in the viewer's corner. Everything else is under the image, so nothing hides
 * what the agent is talking about: which model it is and what it does now, what it says (one line
 * at a time), the run as a track of its steps (each commit marked in its object's colour, the
 * steps to come dimmed), the run's own time and the speed. At the end: what the run committed and
 * what to watch next. The run's steps, to read and jump to, are in the work column
 * (`ReplayRun.tsx`).
 */
import type { VolumeGeometry } from "@yggdrasil/specs";
import { cn, selectedCellClasses, Tooltip } from "@yggdrasil/ui";
import { FollowViewContext, ShellContext, ToolAction } from "@yggdrasil/viewer-shell";
import { Clock, Pause, Play, RotateCcw, SkipBack, SkipForward, X } from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Button as RACButton, ToggleButton as RACToggleButton } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  useIntl,
} from "react-intl";
import { errorMessage } from "../errors.ts";
import { type CommittedObject, runOutcome, stepAction, stepText } from "./describe.ts";
import { type ReplayDocument, ReplayFormatError, type ReplayStep } from "./document.ts";
import { objectColor } from "./layers.ts";
import { recentStep } from "./state.ts";
import { subtitleAt, subtitleChunks } from "./subtitles.ts";
import { type ReplayClock, SPEEDS, type Speed } from "./time.ts";
import type { ReplayState } from "./useReplay.ts";

/** How long a commit's line stays over the viewer, in display seconds at 1×. */
export const CARD_SECONDS = 4;

const messages = defineMessages({
  player: { id: "replay.player", defaultMessage: "Replay" },
  play: { id: "replay.play", defaultMessage: "Play" },
  pause: { id: "replay.pause", defaultMessage: "Pause" },
  back: { id: "replay.back", defaultMessage: "Previous step" },
  forward: { id: "replay.forward", defaultMessage: "Next step" },
  position: { id: "replay.position", defaultMessage: "Steps of the run" },
  realTime: { id: "replay.realTime", defaultMessage: "Real time" },
  realTimeHint: {
    id: "replay.realTimeHint",
    defaultMessage: "Off: each pause between two steps lasts at most 2 seconds at 1×.",
  },
  speedHint: { id: "replay.speedHint", defaultMessage: "Press to change the speed" },
  close: { id: "replay.close", defaultMessage: "Close replay" },
  loading: { id: "replay.loading", defaultMessage: "Decrypting the replay…" },
  mismatch: {
    id: "replay.mismatch",
    defaultMessage: "This replay's grid is not this series' volume: its masks are not shown.",
  },
  keysGroup: { id: "replay.keys.group", defaultMessage: "Agent replay" },
  keysToggle: { id: "replay.keys.toggle", defaultMessage: "Play or pause the replay" },
  finished: { id: "replay.end.title", defaultMessage: "Run finished" },
  nothing: { id: "replay.end.nothing", defaultMessage: "Nothing committed" },
  again: { id: "replay.end.again", defaultMessage: "Watch again" },
});

const speedText = defineMessage<{ speed: number }>({
  id: "replay.speedValue",
  defaultMessage: "{speed}×",
});
const speedLabel = defineMessage<{ speed: number }>({
  id: "replay.speed",
  defaultMessage: "Speed {speed}×",
});
const clockText = defineMessage<{ at: string; total: string }>({
  id: "replay.clock",
  defaultMessage: "{at} / {total}",
});
const stepCount = defineMessage<{ step: number; count: number }>({
  id: "replay.step",
  defaultMessage: "Step {step} of {count}",
});
const valueText = defineMessage<{ step: number; count: number; action: string }>({
  id: "replay.valueText",
  defaultMessage: "Step {step} of {count}: {action}",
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
  defaultMessage: "Committed {name}",
});
export const committedCount = defineMessage<{ committed: number; objects: number }>({
  id: "replay.end.committed",
  defaultMessage: "{committed} of {objects, plural, one {# object} other {# objects}} committed",
});
const endFacts = defineMessage<{ steps: number; duration: string }>({
  id: "replay.end.facts",
  defaultMessage: "{steps, plural, one {# step} other {# steps}} in {duration} of agent time",
});
const nextRun = defineMessage<{ model: string }>({
  id: "replay.end.next",
  defaultMessage: "Next run: {model}",
});
const announceCommit = defineMessage<{ name: string }>({
  id: "replay.announce.commit",
  defaultMessage: "Committed {name}.",
});
const announceCommitSure = defineMessage<{ name: string; confidence: number }>({
  id: "replay.announce.commitConfidence",
  defaultMessage: "Committed {name}, confidence {confidence} of 5.",
});
const announceEnd = defineMessage<{ outcome: string }>({
  id: "replay.announce.end",
  defaultMessage: "Run finished: {outcome}.",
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

/** The colour of the object step `n` acts on, or null for a step on none. */
export function stepColor(stepObjects: readonly (number | null)[], n: number): string | null {
  const instance = stepObjects[n];
  return instance === null || instance === undefined ? null : objectColor(instance);
}

/** The agent's confidence as five square pips, the given ones lit. */
export function ConfidencePips({ confidence }: { confidence: number }) {
  const intl = useIntl();
  return (
    <span
      role="img"
      aria-label={intl.formatMessage(confidenceText, { confidence })}
      className="flex shrink-0 items-center gap-0.5"
      data-guide="replay-confidence"
    >
      {[1, 2, 3, 4, 5].map((pip) => (
        <span
          key={pip}
          data-lit={pip <= confidence || undefined}
          className={cn("size-1.5", pip <= confidence ? "bg-fg" : "bg-ink-500")}
        />
      ))}
    </span>
  );
}

/** One object the run committed: its colour, its name and, if given, its confidence. */
export function CommittedTag({ object }: { object: CommittedObject }) {
  return (
    <span
      className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-xs"
      data-guide="replay-committed"
    >
      <span
        aria-hidden
        className="size-2.5 shrink-0"
        style={{ backgroundColor: objectColor(object.instance) }}
      />
      <span className="min-w-0 wrap-anywhere">{object.name}</span>
      {object.confidence !== null && <ConfidencePips confidence={object.confidence} />}
    </span>
  );
}

/** The step shown, whether the clock plays and whether the run is over, as React state. */
export function useReplayStep(clock: ReplayClock) {
  const step = useSyncExternalStore(clock.subscribe, () => clock.getSnapshot().step);
  const playing = useSyncExternalStore(clock.subscribe, () => clock.getSnapshot().playing);
  const ended = useSyncExternalStore(clock.subscribe, () => {
    const { time, total } = clock.getSnapshot();
    return time >= total;
  });
  return { step, playing, ended };
}

/** The latest step at or before `n` that is not the agent's words: what it does now. */
function doingAt(steps: readonly ReplayStep[], n: number): number | null {
  for (let at = Math.min(n, steps.length - 1); at >= 0; at--) {
    if (steps[at]?.kind !== "say") return at;
  }
  return null;
}

/**
 * The run as a track of its steps, one cell each (runs of steps on the same object joined into
 * one, in its colour), a taller mark at each commit, the steps to come dimmed and a playhead at
 * the moment shown. A slider over the steps: the arrow keys step, Home and End go to the ends,
 * Page Up and Page Down jump ten steps; a press or a drag goes to the step under the pointer.
 */
function StepTrack({
  doc,
  clock,
  stepObjects,
  geometry,
}: {
  doc: ReplayDocument;
  clock: ReplayClock;
  stepObjects: readonly (number | null)[];
  geometry: VolumeGeometry | undefined;
}) {
  const intl = useIntl();
  const { time, times, step, total } = useSyncExternalStore(clock.subscribe, clock.getSnapshot);
  const count = doc.steps.length;
  const groups = useMemo(() => {
    const out: { start: number; length: number; color: string | null }[] = [];
    for (let n = 0; n < count; n++) {
      const color = stepColor(stepObjects, n);
      const last = out.at(-1);
      if (last && last.color === color) last.length++;
      else out.push({ start: n, length: 1, color });
    }
    return out;
  }, [count, stepObjects]);
  const commits = useMemo(
    () =>
      doc.steps.flatMap((s, n) =>
        s.kind === "commit" ? [{ n, name: doc.objects[s.object]?.name ?? "" }] : [],
      ),
    [doc],
  );
  // Where the playhead is, in steps: the step shown and how far the clock is towards the next.
  const from = times[step] ?? 0;
  const to = times[step + 1] ?? total;
  const into = step < 0 ? 0 : Math.min(1, Math.max(0, (time - from) / Math.max(to - from, 1e-6)));
  const at = count === 0 ? 0 : Math.max(0, step + into) / count;
  const current = Math.max(0, step);
  const shown = doc.steps[current];

  const track = useRef<HTMLDivElement>(null);
  const goToPointer = (clientX: number) => {
    const node = track.current;
    const box = node?.getBoundingClientRect();
    if (!node || !box || box.width === 0 || count === 0) return;
    const rtl = getComputedStyle(node).direction === "rtl";
    const fraction = (clientX - box.left) / box.width;
    const along = rtl ? 1 - fraction : fraction;
    clock.goTo(Math.min(count - 1, Math.max(0, Math.floor(along * count))));
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.currentTarget.focus();
    goToPointer(event.clientX);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) goToPointer(event.clientX);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const ahead = rtl ? "ArrowLeft" : "ArrowRight";
    const behind = rtl ? "ArrowRight" : "ArrowLeft";
    switch (event.key) {
      case ahead:
      case "ArrowUp":
        clock.forward();
        break;
      case behind:
      case "ArrowDown":
        clock.back();
        break;
      case "PageUp":
        clock.goTo(current - 10);
        break;
      case "PageDown":
        clock.goTo(current + 10);
        break;
      case "Home":
        clock.seek(0);
        break;
      case "End":
        clock.seek(total);
        break;
      default:
        return;
    }
    event.preventDefault();
  };
  const percent = (value: number) => `${value * 100}%`;
  return (
    <div
      ref={track}
      role="slider"
      tabIndex={0}
      aria-label={intl.formatMessage(messages.position)}
      aria-valuemin={1}
      aria-valuemax={Math.max(count, 1)}
      aria-valuenow={current + 1}
      aria-valuetext={
        shown
          ? intl.formatMessage(valueText, {
              step: current + 1,
              count,
              action: stepAction(intl, doc, shown, geometry),
            })
          : undefined
      }
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onKeyDown={onKeyDown}
      className="relative h-7 min-w-20 flex-1 cursor-pointer touch-none outline-none focus-visible:focus-ring @max-lg:order-first @max-lg:basis-full"
      data-guide="replay-scrubber"
    >
      <div aria-hidden className="absolute inset-x-0 top-1/2 flex h-2 -translate-y-1/2 gap-px">
        {groups.map((group) => (
          <span
            key={group.start}
            className={cn("h-full min-w-px", group.color === null && "bg-ink-500")}
            style={{
              flexGrow: group.length,
              flexBasis: 0,
              ...(group.color !== null && { backgroundColor: group.color }),
            }}
          />
        ))}
      </div>
      {commits.map(({ n, name }) => (
        <span
          key={n}
          aria-hidden
          title={intl.formatMessage(commitMark, { name })}
          className="absolute top-1/2 h-4 w-1 -translate-x-1/2 -translate-y-1/2 rtl:translate-x-1/2"
          style={{
            insetInlineStart: percent((n + 0.5) / Math.max(count, 1)),
            backgroundColor: stepColor(stepObjects, n) ?? undefined,
          }}
          data-guide="replay-commit-mark"
        />
      ))}
      {/* The steps to come, dimmed: the run so far reads at full strength. */}
      <div
        aria-hidden
        className="absolute inset-y-0 end-0 bg-canvas/60"
        style={{ insetInlineStart: percent(at) }}
      />
      <span
        aria-hidden
        className="absolute top-1/2 h-5 w-0.5 -translate-x-1/2 -translate-y-1/2 bg-signal-600 outline-1 outline-canvas rtl:translate-x-1/2"
        style={{ insetInlineStart: percent(at) }}
        data-guide="replay-playhead"
      />
    </div>
  );
}

const quietButton = `inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-control border border-transparent font-mono text-xs tabular-nums text-fg-muted outline-none data-focus-visible:focus-ring data-hovered:bg-subtle data-hovered:text-fg ${selectedCellClasses}`;

/** The player's controls over a replay's clock. */
export function ReplayControls({
  doc,
  clock,
  stepObjects,
  geometry,
  onClose,
}: {
  doc: ReplayDocument;
  clock: ReplayClock;
  /** The object instance each step acts on (`replayFrames`): the steps' and commits' colours. */
  stepObjects: readonly (number | null)[];
  /** The volume, for its slices' numbers. */
  geometry?: VolumeGeometry | undefined;
  onClose: () => void;
}) {
  const intl = useIntl();
  const state = useSyncExternalStore(clock.subscribe, clock.getSnapshot);
  const { time, total, step, playing, speed, real } = state;
  const first = doc.steps[0]?.t ?? 0;
  const at = step >= 0 ? (doc.steps[step]?.t ?? first) - first : 0;
  const nextSpeed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length] as Speed;
  return (
    // A narrow player gives the step track its own row, above the buttons.
    <div
      className="@container flex min-w-0 flex-wrap items-center gap-x-1.5"
      data-guide="replay-controls"
    >
      <div className="flex shrink-0 items-center">
        <ToolAction
          icon={SkipBack}
          label={intl.formatMessage(messages.back)}
          shortcut="replay.back"
          onPress={() => clock.back()}
          isDisabled={step <= 0 && time === 0}
        />
        <ToolAction
          icon={playing ? Pause : Play}
          label={intl.formatMessage(playing ? messages.pause : messages.play)}
          shortcut="replay.toggle"
          onPress={() => clock.toggle()}
          data-guide="replay-play"
        />
        <ToolAction
          icon={SkipForward}
          label={intl.formatMessage(messages.forward)}
          shortcut="replay.forward"
          onPress={() => clock.forward()}
          isDisabled={time >= total}
        />
      </div>
      <StepTrack doc={doc} clock={clock} stepObjects={stepObjects} geometry={geometry} />
      <span
        className="shrink-0 px-1 font-mono text-xs whitespace-nowrap text-fg-muted tabular-nums"
        data-guide="replay-clock"
      >
        {intl.formatMessage(clockText, { at: clockOf(at), total: clockOf(doc.duration) })}
        <span className="sr-only">
          {" · "}
          {intl.formatMessage(stepCount, { step: step + 1, count: doc.steps.length })}
        </span>
      </span>
      <Tooltip content={intl.formatMessage(messages.speedHint)}>
        <RACButton
          aria-label={intl.formatMessage(speedLabel, { speed })}
          onPress={() => clock.setSpeed(nextSpeed)}
          className={cn(quietButton, "min-w-9 px-1.5")}
          data-guide="replay-speed"
        >
          {intl.formatMessage(speedText, { speed })}
        </RACButton>
      </Tooltip>
      <Tooltip
        content={
          <span className="flex max-w-64 flex-col gap-0.5">
            {intl.formatMessage(messages.realTime)}
            <span className="opacity-75">{intl.formatMessage(messages.realTimeHint)}</span>
          </span>
        }
      >
        <RACToggleButton
          aria-label={intl.formatMessage(messages.realTime)}
          isSelected={real}
          onChange={(next) => clock.setReal(next)}
          className={cn(quietButton, "w-7")}
          data-guide="replay-real-time"
        >
          <Clock aria-hidden className="size-4" />
        </RACToggleButton>
      </Tooltip>
      <ToolAction
        icon={X}
        label={intl.formatMessage(messages.close)}
        onPress={onClose}
        data-guide="replay-close"
      />
    </div>
  );
}

/** About how many characters of the caption fit on one line `width` pixels wide, at 14 px. */
function charsFor(width: number): number {
  return Math.max(32, Math.floor(width / 7.6));
}

/**
 * Over the controls: the model and what it does now, and its words, one line at a time (a long
 * comment in pieces of a line, each a few seconds; the whole of it is in the run's steps). Once
 * the words are over, their last line stays, dimmed, until the agent speaks again.
 */
function NowLine({ replay }: { replay: Ready }) {
  const intl = useIntl();
  const { doc, clock, frame, step } = replay;
  const { time, times, speed } = useSyncExternalStore(clock.subscribe, clock.getSnapshot);
  const line = useRef<HTMLParagraphElement>(null);
  const [chars, setChars] = useState(90);
  useLayoutEffect(() => {
    const node = line.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setChars(charsFor(entry.contentRect.width));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const said = frame.say === null ? undefined : doc.steps[frame.say];
  const words = said?.kind === "say" ? said.text : "";
  const subtitle = subtitleAt(frame.say, words, times, time, speed, chars);
  // Once the words are over (or were jumped past), their last piece stays, dimmed.
  const lastPiece = useMemo(() => subtitleChunks(words, chars).at(-1) ?? "", [words, chars]);
  const shownWords = subtitle ? subtitle.text : lastPiece;
  const doing = doingAt(doc.steps, step);
  const action =
    doing === null ? null : stepAction(intl, doc, doc.steps[doing] as ReplayStep, replay.geometry);
  return (
    <div className="flex min-w-0 flex-col px-1" data-guide="replay-now">
      <p className="flex min-h-4 min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-fg-muted">
        <span aria-hidden className="size-2 shrink-0 bg-model" />
        <span className="font-medium wrap-anywhere text-model-fg" data-guide="replay-model">
          {doc.agent.model}
        </span>
        {action && (
          <>
            <span aria-hidden>·</span>
            <span className="min-w-0 wrap-anywhere" data-guide="replay-doing">
              {action}
            </span>
          </>
        )}
      </p>
      <p
        ref={line}
        // A screen reader hears the words once, whole (`Announcer`), not piece by piece.
        aria-hidden
        className={cn(
          "min-h-5 min-w-0 wrap-break-word text-sm transition-colors duration-300 motion-reduce:transition-none",
          subtitle ? "text-fg" : "text-fg-muted",
        )}
        data-guide="replay-caption"
      >
        {shownWords}
      </p>
    </div>
  );
}

/** The run to watch after this one: its model, once read, and how to play it. */
export interface NextRun {
  readonly model: string | null;
  readonly onPlay: () => void;
}

/** At the end of a run: what it committed, its length, and what to watch next. */
function EndLine({ replay, next }: { replay: Ready; next: NextRun | null }) {
  const intl = useIntl();
  const { doc, clock } = replay;
  const outcome = useMemo(() => runOutcome(doc), [doc]);
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-1"
      data-guide="replay-end"
    >
      <div className="flex min-w-0 flex-1 basis-72 flex-col">
        <p className="flex min-h-4 min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-fg-muted">
          <span aria-hidden className="size-2 shrink-0 bg-model" />
          <span className="font-medium wrap-anywhere text-model-fg">{doc.agent.model}</span>
          <span aria-hidden>·</span>
          <span className="font-medium text-fg">{intl.formatMessage(messages.finished)}</span>
          <span aria-hidden>·</span>
          <span>
            {intl.formatMessage(endFacts, {
              steps: doc.steps.length,
              duration: durationText(intl, doc.duration),
            })}
          </span>
        </p>
        <p className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-3 text-sm">
          {outcome.committed.length === 0 ? (
            <span className="text-fg-muted">{intl.formatMessage(messages.nothing)}</span>
          ) : (
            <>
              <span className="text-xs text-fg-muted">
                {intl.formatMessage(committedCount, {
                  committed: outcome.committed.length,
                  objects: outcome.objects,
                })}
              </span>
              {outcome.committed.map((object) => (
                <CommittedTag key={object.instance} object={object} />
              ))}
            </>
          )}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <RACButton
          onPress={() => {
            clock.seek(0);
            clock.play();
          }}
          className="inline-flex h-7 items-center gap-1.5 rounded-control border border-line-strong px-2 text-sm font-medium outline-none data-focus-visible:focus-ring data-hovered:border-fg data-hovered:bg-subtle"
          data-guide="replay-again"
        >
          <RotateCcw aria-hidden className="size-4" />
          {intl.formatMessage(messages.again)}
        </RACButton>
        {next && (
          <RACButton
            onPress={next.onPlay}
            className="inline-flex min-h-7 items-center gap-1.5 rounded-control bg-fg px-2 text-start text-sm font-medium text-surface outline-none data-focus-visible:focus-ring data-hovered:bg-ink-700"
            data-guide="replay-next"
          >
            <SkipForward aria-hidden className="size-4 shrink-0" />
            <span className="wrap-anywhere">
              {intl.formatMessage(nextRun, { model: next.model ?? "…" })}
            </span>
          </RACButton>
        )}
      </div>
    </div>
  );
}

/**
 * What a screen reader is told, politely and not on every tick: while the run plays, the agent's
 * words (whole, once) and each commit; when the reader steps or jumps, the step reached; at the
 * end, what the run committed.
 */
function Announcer({ replay }: { replay: Ready }) {
  const intl = useIntl();
  const { doc, clock, geometry } = replay;
  const { step, playing, ended } = useReplayStep(clock);
  const [said, setSaid] = useState("");
  const told = useRef<number | null>(null);
  useEffect(() => {
    if (ended) {
      const outcome = runOutcome(doc);
      setSaid(
        intl.formatMessage(announceEnd, {
          outcome:
            outcome.committed.length === 0
              ? intl.formatMessage(messages.nothing)
              : intl.formatMessage(committedCount, {
                  committed: outcome.committed.length,
                  objects: outcome.objects,
                }),
        }),
      );
      told.current = null;
      return;
    }
    if (step < 0 || told.current === step) return;
    told.current = step;
    const shown = doc.steps[step] as ReplayStep;
    if (shown.kind === "commit") {
      const name = doc.objects[shown.object]?.name ?? "";
      setSaid(
        shown.confidence === null
          ? intl.formatMessage(announceCommit, { name })
          : intl.formatMessage(announceCommitSure, { name, confidence: shown.confidence }),
      );
    } else if (shown.kind === "say") {
      setSaid(shown.text.slice(0, 600));
    } else if (!playing) {
      const text = stepText(shown)?.split("\n")[0]?.slice(0, 200);
      setSaid([stepAction(intl, doc, shown, geometry), text].filter(Boolean).join(": "));
    }
  }, [doc, intl, step, playing, ended, geometry]);
  return (
    <div aria-live="polite" className="sr-only" data-guide="replay-announcer">
      {said}
    </div>
  );
}

/**
 * The latest commit, for a moment, as one quiet line in the viewer's top start corner (free of the
 * viewers' own marks): its colour, its object and the agent's confidence. Its notes are in the
 * run's steps.
 */
function CommitLine({ replay }: { replay: Ready }) {
  const intl = useIntl();
  const { doc, clock, step } = replay;
  const { time, times, speed, total } = useSyncExternalStore(clock.subscribe, clock.getSnapshot);
  if (time >= total) return null;
  const recent = recentStep(doc.steps, times, step, time, CARD_SECONDS * speed, ["commit"]);
  const commit = recent === null ? undefined : doc.steps[recent];
  if (commit?.kind !== "commit" || recent === null) return null;
  const name = doc.objects[commit.object]?.name ?? "";
  return (
    <div
      // The announcer tells it; this is for the eye.
      aria-hidden
      key={recent}
      className="pointer-events-none absolute start-2 top-2 z-10 flex max-w-[45%] items-center gap-1.5 bg-black/70 px-2 py-1 text-xs text-white motion-safe:animate-quip"
      data-guide="replay-commit"
    >
      <span
        className="size-2.5 shrink-0"
        style={{ backgroundColor: stepColor(replay.stepObjects, recent) ?? undefined }}
      />
      <span className="min-w-0 wrap-anywhere">{intl.formatMessage(commitMark, { name })}</span>
      {commit.confidence !== null && (
        <span className="flex shrink-0 gap-0.5" data-confidence={commit.confidence}>
          {[1, 2, 3, 4, 5].map((pip) => (
            <span
              key={pip}
              className={cn(
                "size-1.5",
                pip <= (commit.confidence ?? 0) ? "bg-white" : "bg-white/30",
              )}
            />
          ))}
        </span>
      )}
    </div>
  );
}

/**
 * The replay's keys, listed under their own group in the `?` cheat sheet while a run is open:
 * Space plays and pauses, the arrows step. They give way to anything else on the same keys (they
 * are fallbacks), and leave the keys to a control that uses them itself.
 */
export function ReplayKeys({ clock }: { clock: ReplayClock }) {
  const intl = useIntl();
  const registry = useContext(ShellContext)?.shortcuts;
  useEffect(() => {
    if (!registry) return;
    const group = intl.formatMessage(messages.keysGroup);
    const owns = (event: globalThis.KeyboardEvent, selector: string) =>
      event.target instanceof Element && event.target.closest(selector) !== null;
    // A button keeps its Space; a slider, a radio group, tabs and menus their arrows.
    const pressable = "button, a, input, select, [role='button'], [role='slider'], [role='radio']";
    const arrows = "[role='slider'], [role='radio'], [role='tab'], [role='menu'], [role='listbox']";
    const offs = [
      registry.register({
        id: "replay.toggle",
        keys: "space",
        label: intl.formatMessage(messages.keysToggle),
        group,
        fallback: true,
        run: (event) => (owns(event, pressable) ? false : clock.toggle()),
      }),
      registry.register({
        id: "replay.back",
        keys: "arrowleft",
        label: intl.formatMessage(messages.back),
        group,
        fallback: true,
        run: (event) => (owns(event, arrows) ? false : clock.back()),
      }),
      registry.register({
        id: "replay.forward",
        keys: "arrowright",
        label: intl.formatMessage(messages.forward),
        group,
        fallback: true,
        run: (event) => (owns(event, arrows) ? false : clock.forward()),
      }),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [registry, clock, intl]);
  return null;
}

/**
 * The viewer in replay mode: `children` (the viewer) with a commit's line over it, and under it
 * the player. The wrapper is the same whether a replay is open or not, so the viewer is not
 * mounted again when one opens.
 */
export function ReplayStage({
  replay,
  onClose,
  next = null,
  children,
}: {
  replay: ReplayState;
  onClose: () => void;
  /** The run to watch after this one, offered at the end, if any. */
  next?: NextRun | null;
  children: ReactNode;
}) {
  const intl = useIntl();
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1">
        <FollowViewContext.Provider value={replay.status === "ready" ? replay.follow : null}>
          {children}
        </FollowViewContext.Provider>
        {replay.status === "ready" && <CommitLine replay={replay} />}
      </div>
      {replay.status !== "off" && (
        <section
          aria-label={intl.formatMessage(messages.player)}
          className="flex shrink-0 flex-col gap-1 border-t border-line bg-canvas px-2 py-1.5 text-fg"
          data-guide="replay-player"
        >
          {replay.status === "loading" && (
            <div className="flex items-center gap-2">
              <p role="status" className="flex-1 px-1 text-sm text-fg-muted">
                <FormattedMessage {...messages.loading} />
              </p>
              <ToolAction icon={X} label={intl.formatMessage(messages.close)} onPress={onClose} />
            </div>
          )}
          {replay.status === "error" && (
            <div className="flex items-center gap-2">
              <p role="alert" className="flex-1 px-1 text-sm text-error-fg">
                {replayError(intl, replay.error)}
              </p>
              <ToolAction icon={X} label={intl.formatMessage(messages.close)} onPress={onClose} />
            </div>
          )}
          {replay.status === "ready" && (
            <ReadyPlayer replay={replay} onClose={onClose} next={next} />
          )}
        </section>
      )}
    </div>
  );
}

type Ready = Extract<ReplayState, { status: "ready" }>;

function ReadyPlayer({
  replay,
  onClose,
  next,
}: {
  replay: Ready;
  onClose: () => void;
  next: NextRun | null;
}) {
  const { ended } = useReplayStep(replay.clock);
  return (
    <>
      {replay.mismatch && (
        <p role="alert" className="px-1 text-xs text-warn-fg">
          <FormattedMessage {...messages.mismatch} />
        </p>
      )}
      {ended ? <EndLine replay={replay} next={next} /> : <NowLine replay={replay} />}
      <ReplayControls
        doc={replay.doc}
        clock={replay.clock}
        stepObjects={replay.stepObjects}
        geometry={replay.geometry}
        onClose={onClose}
      />
      <Announcer replay={replay} />
    </>
  );
}
