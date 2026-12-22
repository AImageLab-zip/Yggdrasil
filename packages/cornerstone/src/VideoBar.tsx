/**
 * The video player's controls: play and pause at a chosen rate, step one frame (← →) or between
 * the frames a task annotates (its annotation frame rate, `annotationFrames`; Page Up and Page
 * Down), jump a second or ten either way (buttons; J and L ten seconds, K plays and pauses), go to
 * a typed frame or timecode, a scrubber marking the annotated frames, and the timeline of phases.
 * The stack viewer shows the frames; this bar only moves its player (`Playback`), and every move
 * but play pauses it.
 */
import { parseTimePosition } from "@yggdrasil/plugin-api";
import { Menu, MenuItem, MenuTrigger, Tooltip } from "@yggdrasil/ui";
import { annotationFrames, frameAt, timecode, useShortcut } from "@yggdrasil/viewer-shell";
import { Gauge, Hash, LocateFixed, Pause, Play, Repeat, StepBack, StepForward } from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Input,
  Button as RACButton,
  Slider,
  SliderThumb,
  SliderTrack,
  TextField,
  ToggleButton,
} from "react-aria-components";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { PhaseTimeline } from "./PhaseTimeline.tsx";
import type { Playback } from "./playback.ts";

/** Goes to the annotation frame nearest the one shown. */
export const NEAREST_KEY = "shift+f";

const messages = defineMessages({
  group: { id: "video.group", defaultMessage: "Video player" },
  play: { id: "video.play", defaultMessage: "Play" },
  pause: { id: "video.pause", defaultMessage: "Pause" },
  previous: { id: "video.previous", defaultMessage: "Previous annotation frame" },
  next: { id: "video.next", defaultMessage: "Next annotation frame" },
  nearest: { id: "video.nearest", defaultMessage: "Go to the nearest annotation frame" },
  previousFrame: { id: "video.previousFrame", defaultMessage: "Previous frame" },
  nextFrame: { id: "video.nextFrame", defaultMessage: "Next frame" },
  playPause: { id: "video.playPause", defaultMessage: "Play or pause" },
  goTo: { id: "video.goTo", defaultMessage: "Go to a frame or time" },
  goToField: { id: "video.goToField", defaultMessage: "Frame or time" },
  goToInvalid: {
    id: "video.goToInvalid",
    defaultMessage: "Frame (125) or time (1:02.5).",
  },
  rate: { id: "video.rate", defaultMessage: "Playback rate" },
  loop: { id: "video.loop", defaultMessage: "Loop" },
  position: { id: "video.position", defaultMessage: "Position in the video" },
  playLocked: {
    id: "video.playLocked",
    defaultMessage: "Annotation mode holds the frame: play in view mode (Esc).",
  },
  playHint: { id: "video.playHint", defaultMessage: "Esc to play" },
});
const where = defineMessage<{ time: string; duration: string; frame: number; frames: number }>({
  id: "video.where",
  defaultMessage: "{time} / {duration} · frame {frame} of {frames}",
});
const annotated = defineMessage<{ rate: number }>({
  id: "video.annotated",
  defaultMessage: "Annotating {rate} {rate, plural, one {frame} other {frames}}/s",
});
const rateName = defineMessage<{ rate: number }>({
  id: "video.rateValue",
  defaultMessage: "{rate}×",
});

/** The jump buttons: what each says and its name, by seconds. */
const jumps = {
  "-10": defineMessages({
    text: { id: "video.jumpBack10", defaultMessage: "−10 s" },
    label: { id: "video.back10", defaultMessage: "Back 10 seconds" },
  }),
  "-1": defineMessages({
    text: { id: "video.jumpBack1", defaultMessage: "−1 s" },
    label: { id: "video.back1", defaultMessage: "Back 1 second" },
  }),
  "1": defineMessages({
    text: { id: "video.jumpForward1", defaultMessage: "+1 s" },
    label: { id: "video.forward1", defaultMessage: "Forward 1 second" },
  }),
  "10": defineMessages({
    text: { id: "video.jumpForward10", defaultMessage: "+10 s" },
    label: { id: "video.forward10", defaultMessage: "Forward 10 seconds" },
  }),
} as const;

const RATES = [0.25, 0.5, 1, 2, 4] as const;
/** Annotated frames marked on the scrubber up to this many (beyond, the marks would merge). */
const MAX_MARKS = 600;

export interface VideoBarProps {
  /** The series on screen, whose phases the timeline shows. */
  readonly seriesId: string;
  /** Each frame's presentation time in seconds. */
  readonly times: readonly number[];
  readonly duration: number;
  /** The frame on screen. */
  readonly frame: number;
  /** The player: playing, its rate, and the frame it shows. */
  readonly playback: Playback;
  /** The annotation frame rate the step buttons and keys follow; every frame when absent. */
  readonly frameRate?: number;
  /** The viewer is the active cell: the bar shows and takes its keys. */
  readonly controls: boolean;
  /** The arrow keys are free (no shape is being edited with them). */
  readonly keys: boolean;
  /** The frame is held (annotation mode): no playing, only stepping. */
  readonly locked?: boolean;
}

/** How long the bar stays after a touch on the video (no pointer hovers there). */
const TOUCH_AWAKE_MS = 3000;
/** How far above the bar the pointer already brings it up, in CSS pixels. */
const WAKE_MARGIN = 16;

/**
 * Whether the bar shows: while the mouse is over it (or just above it), while it holds the
 * focus (keys, the go-to field), and for a moment after a touch on the video. Otherwise it fades
 * out so the frame's bottom is not covered; it still takes its keys.
 */
function useAwake(
  bar: RefObject<HTMLFieldSetElement | null>,
  shown: boolean,
  held: boolean,
): boolean {
  const [near, setNear] = useState(false);
  const [touched, setTouched] = useState(false);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    const element = bar.current;
    const viewer = element?.parentElement;
    if (!element || !viewer) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const move = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") {
        setTouched(true);
        clearTimeout(timer);
        timer = setTimeout(() => setTouched(false), TOUCH_AWAKE_MS);
        return;
      }
      const top = element.getBoundingClientRect().top - WAKE_MARGIN;
      setNear(event.clientY >= top);
    };
    const leave = () => setNear(false);
    const focusIn = () => setFocused(true);
    const focusOut = (event: FocusEvent) => {
      if (!element.contains(event.relatedTarget as Node | null)) setFocused(false);
    };
    viewer.addEventListener("pointermove", move);
    viewer.addEventListener("pointerdown", move);
    viewer.addEventListener("pointerleave", leave);
    element.addEventListener("focusin", focusIn);
    element.addEventListener("focusout", focusOut);
    return () => {
      clearTimeout(timer);
      viewer.removeEventListener("pointermove", move);
      viewer.removeEventListener("pointerdown", move);
      viewer.removeEventListener("pointerleave", leave);
      element.removeEventListener("focusin", focusIn);
      element.removeEventListener("focusout", focusOut);
    };
  }, [bar, shown]);
  return near || touched || focused || held;
}

export function VideoBar({
  seriesId,
  times,
  duration,
  frame,
  playback,
  frameRate,
  controls,
  keys,
  locked = false,
}: VideoBarProps) {
  const intl = useIntl();
  const { playing, rate, loop } = useSyncExternalStore(playback.subscribe, playback.snapshot);
  const marks = useMemo(() => annotationFrames(times, frameRate), [times, frameRate]);
  const count = times.length;

  const [typing, setTyping] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const bar = useRef<HTMLFieldSetElement>(null);
  const awake = useAwake(bar, controls, typing !== null);
  /** Shows the frame at `time` seconds, within the video. */
  const seekTime = (time: number) =>
    void playback.seek(frameAt(times, Math.min(Math.max(0, time), duration)));
  const jump = (seconds: number) => seekTime((times[playback.frame] ?? 0) + seconds);
  const goTo = (text: string) => {
    const typed = parseTimePosition(text);
    if (!typed) {
      setInvalid(true);
      return;
    }
    if ("frame" in typed) void playback.seek(typed.frame);
    else seekTime(typed.time);
    setTyping(null);
    setInvalid(false);
  };

  /** The annotation frame nearest the one shown; undefined when that one is one already. */
  const nearest = (() => {
    const current = playback.frame;
    if (!frameRate || marks.length === 0 || marks.includes(current)) return undefined;
    return marks.reduce((best, mark) =>
      Math.abs(mark - current) < Math.abs(best - current) ? mark : best,
    );
  })();

  const step = (direction: 1 | -1) => {
    const current = playback.frame;
    const target =
      direction > 0
        ? marks.find((mark) => mark > current)
        : marks.findLast((mark) => mark < current);
    if (target !== undefined) void playback.seek(target);
    else playback.pause();
  };

  const group = intl.formatMessage(messages.group);
  const playLabel = intl.formatMessage(playing ? messages.pause : messages.play);
  useShortcut(
    controls && !locked
      ? {
          id: "video.play",
          keys: "space",
          label: intl.formatMessage(messages.play),
          group,
          run: () => playback.toggle(),
        }
      : null,
  );
  // Annotation frames mean something only while a task annotates some (annotation mode).
  useShortcut(
    controls && frameRate
      ? {
          id: "video.previous",
          keys: "pageup",
          label: intl.formatMessage(messages.previous),
          group,
          run: () => step(-1),
        }
      : null,
  );
  useShortcut(
    controls && frameRate
      ? {
          id: "video.next",
          keys: "pagedown",
          label: intl.formatMessage(messages.next),
          group,
          run: () => step(1),
        }
      : null,
  );
  useShortcut(
    controls && nearest !== undefined
      ? {
          id: "video.nearest",
          keys: NEAREST_KEY,
          label: intl.formatMessage(messages.nearest),
          group,
          run: () => void playback.seek(nearest),
        }
      : null,
  );
  // A replay holds the frame (`locked`): its arrows step the run instead.
  useShortcut(
    controls && keys && !locked
      ? {
          id: "video.previous-frame",
          keys: "arrowleft",
          label: intl.formatMessage(messages.previousFrame),
          group,
          run: () => void playback.seek(playback.frame - 1),
        }
      : null,
  );
  useShortcut(
    controls && keys && !locked
      ? {
          id: "video.next-frame",
          keys: "arrowright",
          label: intl.formatMessage(messages.nextFrame),
          group,
          run: () => void playback.seek(playback.frame + 1),
        }
      : null,
  );
  // J K L as in video players; tools' keys on the same letters (angle, bidirectional, region grow)
  // win where a task arms them.
  useShortcut(
    controls
      ? {
          id: "video.back-10",
          keys: "j",
          label: intl.formatMessage(jumps["-10"].label),
          group,
          run: () => jump(-10),
          fallback: true,
        }
      : null,
  );
  useShortcut(
    controls
      ? {
          id: "video.play-pause",
          keys: "k",
          label: intl.formatMessage(messages.playPause),
          group,
          run: () => (locked ? playback.pause() : playback.toggle()),
          fallback: true,
        }
      : null,
  );
  useShortcut(
    controls
      ? {
          id: "video.forward-10",
          keys: "l",
          label: intl.formatMessage(jumps["10"].label),
          group,
          run: () => jump(10),
          fallback: true,
        }
      : null,
  );

  if (!controls) return null;
  const button =
    "inline-flex size-8 shrink-0 items-center justify-center rounded-control text-white outline-none hover:bg-white/15 focus-visible:focus-ring data-disabled:opacity-50 data-disabled:hover:bg-transparent";
  const time = times[frame] ?? 0;
  return (
    <fieldset
      ref={bar}
      className={`absolute inset-x-0 bottom-0 z-10 m-0 flex min-w-0 flex-col gap-1 border-0 bg-black/70 px-2 pt-1 pb-1.5 text-white transition-opacity duration-200 motion-reduce:transition-none ${awake ? "opacity-100" : "opacity-0"}`}
      data-guide="video-bar"
      data-awake={awake}
      aria-label={group}
    >
      <PhaseTimeline
        seriesId={seriesId}
        duration={duration}
        times={times}
        time={time}
        seek={(to) => ("frame" in to ? void playback.seek(to.frame) : seekTime(to.time))}
        tone="overlay"
      />
      <Slider
        aria-label={intl.formatMessage(messages.position)}
        minValue={0}
        maxValue={Math.max(0, count - 1)}
        value={frame}
        onChange={(value) => {
          void playback.seek(Array.isArray(value) ? (value[0] ?? 0) : value);
        }}
        className="w-full"
        data-guide="video-scrubber"
      >
        <SliderTrack className="relative h-5 w-full">
          <div aria-hidden className="absolute top-1/2 h-0.5 w-full -translate-y-1/2 bg-white/30" />
          {frameRate && marks.length <= MAX_MARKS && count > 1 && (
            <div aria-hidden className="absolute inset-0" data-guide="video-marks">
              {marks.map((mark) => (
                <span
                  key={mark}
                  className="absolute top-1/2 h-2.5 w-px -translate-y-1/2 bg-white/60"
                  style={{ left: `${(mark / (count - 1)) * 100}%` }}
                />
              ))}
            </div>
          )}
          <SliderThumb className="top-1/2 size-3.5 border-2 border-signal-600 bg-surface outline-none data-dragging:bg-signal-600 data-focus-visible:focus-ring" />
        </SliderTrack>
      </Slider>
      <div className="flex flex-wrap items-center gap-1">
        {/* Held in annotation mode (spec §12): it stays hoverable and says why. */}
        <Tooltip content={locked ? intl.formatMessage(messages.playLocked) : playLabel}>
          <RACButton
            aria-label={playLabel}
            {...(locked
              ? {
                  "aria-disabled": true,
                  "aria-description": intl.formatMessage(messages.playLocked),
                }
              : { onPress: () => playback.toggle() })}
            className={`${button} aria-disabled:opacity-40`}
            data-guide="video-play"
          >
            {playing ? (
              <Pause aria-hidden className="size-4" />
            ) : (
              <Play aria-hidden className="size-4" />
            )}
          </RACButton>
        </Tooltip>
        {locked && (
          <span className="px-1 text-xs text-white/80" data-guide="video-play-hint">
            {intl.formatMessage(messages.playHint)}
          </span>
        )}
        {(["-10", "-1"] as const).map((seconds) => (
          <RACButton
            key={seconds}
            aria-label={intl.formatMessage(jumps[seconds].label)}
            className={`${button} w-auto px-1.5 font-mono text-xs`}
            onPress={() => jump(Number(seconds))}
            data-guide={`video-jump${seconds}`}
          >
            {intl.formatMessage(jumps[seconds].text)}
          </RACButton>
        ))}
        <RACButton
          aria-label={intl.formatMessage(frameRate ? messages.previous : messages.previousFrame)}
          className={button}
          onPress={() => step(-1)}
          data-guide="video-previous"
        >
          <StepBack aria-hidden className="size-4" />
        </RACButton>
        <RACButton
          aria-label={intl.formatMessage(frameRate ? messages.next : messages.nextFrame)}
          className={button}
          onPress={() => step(1)}
          data-guide="video-next"
        >
          <StepForward aria-hidden className="size-4" />
        </RACButton>
        {(["1", "10"] as const).map((seconds) => (
          <RACButton
            key={seconds}
            aria-label={intl.formatMessage(jumps[seconds].label)}
            className={`${button} w-auto px-1.5 font-mono text-xs`}
            onPress={() => jump(Number(seconds))}
            data-guide={`video-jump+${seconds}`}
          >
            {intl.formatMessage(jumps[seconds].text)}
          </RACButton>
        ))}
        <ToggleButton
          aria-label={intl.formatMessage(messages.loop)}
          className={`${button} border border-transparent data-selected:border-signal-600 data-selected:bg-selected data-selected:text-selected-fg data-selected:hover:bg-selected`}
          isSelected={loop}
          onChange={(on) => playback.setLoop(on)}
          data-guide="video-loop"
        >
          <Repeat aria-hidden className="size-4" />
        </ToggleButton>
        <MenuTrigger>
          <RACButton
            aria-label={intl.formatMessage(messages.rate)}
            className={`${button} w-auto gap-1 px-2 font-mono text-xs`}
            data-guide="video-rate"
          >
            <Gauge aria-hidden className="size-4" />
            {intl.formatMessage(rateName, { rate })}
          </RACButton>
          <Menu
            aria-label={intl.formatMessage(messages.rate)}
            onAction={(key) => playback.setRate(Number(key))}
          >
            {RATES.map((value) => (
              <MenuItem key={value} id={String(value)}>
                {intl.formatMessage(rateName, { rate: value })}
              </MenuItem>
            ))}
          </Menu>
        </MenuTrigger>
        {typing === null ? (
          <>
            <RACButton
              aria-label={intl.formatMessage(messages.goTo)}
              className={button}
              onPress={() => {
                setTyping("");
                setInvalid(false);
              }}
              data-guide="video-goto"
            >
              <Hash aria-hidden className="size-4" />
            </RACButton>
            <p className="ms-1 min-w-0 truncate font-mono text-xs" data-guide="video-time">
              {intl.formatMessage(where, {
                time: timecode(time),
                duration: timecode(duration),
                frame: frame + 1,
                frames: count,
              })}
            </p>
          </>
        ) : (
          <TextField
            aria-label={intl.formatMessage(messages.goToField)}
            value={typing}
            onChange={(value) => {
              setTyping(value);
              setInvalid(false);
            }}
            isInvalid={invalid}
            autoFocus
            onKeyDown={(event) => {
              if (event.key === "Enter") goTo(typing);
              else if (event.key === "Escape") setTyping(null);
            }}
            onBlur={() => setTyping(null)}
            className="flex min-w-0 items-center gap-1"
            data-guide="video-goto-field"
          >
            <Input
              className="h-7 w-32 rounded-control border border-white/40 bg-black/40 px-2 font-mono text-xs text-white outline-none placeholder:text-white/60 focus-visible:focus-ring data-invalid:border-error"
              placeholder="125 · 1:02.5"
            />
            {invalid && (
              <span role="alert" className="text-xs text-error-fg" data-guide="video-goto-invalid">
                {intl.formatMessage(messages.goToInvalid)}
              </span>
            )}
          </TextField>
        )}
        {nearest !== undefined && controls && (
          // An icon, as every workspace control: its name and key are in the tooltip.
          <Tooltip content={`${intl.formatMessage(messages.nearest)} (Shift+F)`}>
            <RACButton
              aria-label={intl.formatMessage(messages.nearest)}
              aria-keyshortcuts="Shift+F"
              onPress={() => void playback.seek(nearest)}
              className={`${button} border border-white/40`}
              data-guide="video-nearest"
            >
              <LocateFixed aria-hidden className="size-4" />
            </RACButton>
          </Tooltip>
        )}
        {frameRate && (
          <p className="ms-auto truncate text-xs text-white/80" data-guide="video-rate-note">
            {intl.formatMessage(annotated, { rate: frameRate })}
          </p>
        )}
      </div>
    </fieldset>
  );
}
