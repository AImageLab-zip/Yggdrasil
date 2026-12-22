/**
 * The timeline of phases (`ygg.temporal.phases@1`) under a video player or a waveform viewer: a
 * track per label, each phase a band from its marker to the next one, and the position as a line.
 * It zooms (buttons, Ctrl+wheel) and follows the position. A marker is a slider: dragging it, or ←
 * and → while it has focus, moves it by one frame (a recording: 10 ms; Shift: ten times as far),
 * never past its neighbours; a click jumps there; right-click (or Shift+F10, or a long press) opens
 * its menu: jump, change its label, remove. Right-click on a track starts that label's phase there.
 * Every change goes to the host (`TimelineLayer.onChange`), which autosaves it as the answer.
 */
import { Menu, MenuItem, MenuSection } from "@yggdrasil/ui";
import {
  frameAt,
  type PhaseMark,
  type PhaseTask,
  timecode,
  useTimelineLayer,
} from "@yggdrasil/viewer-shell";
import { ChevronDown, ChevronRight, ZoomIn, ZoomOut } from "lucide-react";
import {
  type Key,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  useEffect,
  useRef,
  useState,
  type WheelEvent,
} from "react";
import { Button as RACButton } from "react-aria-components";
import { defineMessage, defineMessages, useIntl } from "react-intl";

const messages = defineMessages({
  timeline: { id: "timeline.group", defaultMessage: "Timeline" },
  zoomIn: { id: "timeline.zoomIn", defaultMessage: "Zoom in on the timeline" },
  zoomOut: { id: "timeline.zoomOut", defaultMessage: "Zoom out of the timeline" },
  jump: { id: "timeline.jump", defaultMessage: "Jump here" },
  changeTo: { id: "timeline.changeTo", defaultMessage: "Change to" },
  remove: { id: "timeline.remove", defaultMessage: "Remove" },
  menu: { id: "timeline.menu", defaultMessage: "Phase" },
});
const toggle = defineMessage<{ count: number }>({
  id: "timeline.toggle",
  defaultMessage: "Phases ({count})",
});
const markerName = defineMessage<{ task: string; label: string }>({
  id: "timeline.marker",
  defaultMessage: "{task}: start of {label}",
});
const startHere = defineMessage<{ label: string }>({
  id: "timeline.startHere",
  defaultMessage: "Start {label} here",
});
const frameValue = defineMessage<{ frame: number; time: string }>({
  id: "timeline.frameValue",
  defaultMessage: "Frame {frame}, {time}",
});
const viewRange = defineMessage<{ start: string; end: string }>({
  id: "timeline.view",
  defaultMessage: "{start} – {end}",
});

const MAX_ZOOM = 256;
/** A recording's markers move by this many seconds a key press. */
const SIGNAL_STEP = 0.01;

export interface PhaseTimelineProps {
  readonly seriesId: string;
  /** The axis's length in seconds. */
  readonly duration: number;
  /** A video's frames' times: markers sit on frames. Absent: a recording, in seconds. */
  readonly times?: readonly number[];
  /** The position now, in seconds. */
  readonly time: number;
  /** Shows a time or a frame. */
  readonly seek: (to: { readonly time: number } | { readonly frame: number }) => void;
  /** On the video player's dark bar, or on the waveform viewer's surface. */
  readonly tone: "overlay" | "surface";
  readonly className?: string;
}

type OpenMenu =
  | { readonly kind: "marker"; readonly taskId: string; readonly index: number }
  | {
      readonly kind: "track";
      readonly taskId: string;
      readonly label: string;
      readonly at: PhaseMark;
      /** Where the menu opens, as a fraction of the track's width. */
      readonly x: number;
    };

interface Drag {
  readonly taskId: string;
  readonly index: number;
  readonly startX: number;
  readonly moved: boolean;
  readonly at: PhaseMark;
}

const clamp = (value: number, low: number, high: number) =>
  Math.min(Math.max(value, low), Math.max(low, high));

export function PhaseTimeline({
  seriesId,
  duration,
  times,
  time,
  seek,
  tone,
  className = "",
}: PhaseTimelineProps) {
  const intl = useIntl();
  const layer = useTimelineLayer();
  const [open, setOpen] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [viewStart, setViewStart] = useState(0);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const tracks = useRef<HTMLDivElement>(null);
  const tasks = layer?.seriesId === seriesId ? layer.tasks : [];
  const span = duration > 0 ? duration / zoom : 1;
  const start = clamp(viewStart, 0, duration - span);

  // The position stays in view: off screen, the view moves to it.
  useEffect(() => {
    if (zoom === 1) return;
    if (time < start || time > start + span) setViewStart(clamp(time - span * 0.1, 0, duration));
  }, [time, start, span, zoom, duration]);

  // Ctrl+wheel zooms: the event must be cancellable to keep the page from zooming.
  useEffect(() => {
    const element = tracks.current;
    if (!element) return;
    const prevent = (event: globalThis.WheelEvent) => {
      if (event.ctrlKey || event.metaKey || (zoom > 1 && event.shiftKey)) event.preventDefault();
    };
    element.addEventListener("wheel", prevent, { passive: false });
    return () => element.removeEventListener("wheel", prevent);
  }, [zoom, open, tasks.length]);

  if (tasks.length === 0 || duration <= 0) return null;

  const x = (seconds: number) => ((seconds - start) / span) * 100;
  /** The time under a pointer at `clientX` over a track `box`. */
  const timeAt = (clientX: number, box: DOMRect) => {
    // Time runs from the inline start: right to left in a right-to-left page.
    const offset = document.dir === "rtl" ? box.right - clientX : clientX - box.left;
    return clamp(start + (offset / Math.max(1, box.width)) * span, 0, duration);
  };
  /** A marker of `label` at `seconds`: on a video, on the frame shown then. */
  const place = (label: string, seconds: number): PhaseMark => {
    if (times && times.length > 0) {
      const frame = frameAt(times, seconds);
      return { label, time: times[frame] ?? 0, frame };
    }
    return { label, time: Math.round(clamp(seconds, 0, duration) * 1e6) / 1e6 };
  };
  /** Marker `index` of `markers` moved to `at`, kept between its neighbours. */
  const bounded = (markers: readonly PhaseMark[], index: number, at: PhaseMark): PhaseMark => {
    const previous = markers[index - 1];
    const next = markers[index + 1];
    if (times && times.length > 0) {
      const frame = clamp(
        at.frame ?? 0,
        previous?.frame !== undefined ? previous.frame + 1 : 0,
        next?.frame !== undefined ? next.frame - 1 : times.length - 1,
      );
      return { label: at.label, time: times[frame] ?? 0, frame };
    }
    const seconds = clamp(
      at.time,
      previous ? previous.time + 0.001 : 0,
      next ? next.time - 0.001 : duration,
    );
    return { label: at.label, time: Math.round(seconds * 1e6) / 1e6 };
  };
  const axis = { duration, ...(times && times.length > 0 && { frames: times.length }) };
  const change = (task: PhaseTask, markers: readonly PhaseMark[]) => {
    if (!task.editable) return;
    const sorted = [...markers].sort((a, b) => a.time - b.time);
    layer?.onChange?.(task.taskId, sorted, axis);
  };
  const seekMarker = (marker: PhaseMark) =>
    seek(marker.frame !== undefined ? { frame: marker.frame } : { time: marker.time });
  const nudge = (task: PhaseTask, index: number, steps: number) => {
    const marker = task.markers[index];
    if (!marker || !task.editable) return;
    const moved = bounded(
      task.markers,
      index,
      marker.frame !== undefined
        ? { label: marker.label, time: marker.time, frame: marker.frame + steps }
        : { label: marker.label, time: marker.time + steps * SIGNAL_STEP },
    );
    if (moved.time === marker.time && moved.frame === marker.frame) return;
    change(
      task,
      task.markers.map((item, i) => (i === index ? moved : item)),
    );
    seekMarker(moved);
  };
  const zoomBy = (factor: number, around = time) => {
    const next = clamp(zoom * factor, 1, MAX_ZOOM);
    const nextSpan = duration / next;
    const fraction = span > 0 ? (around - start) / span : 0;
    setZoom(next);
    setViewStart(clamp(around - fraction * nextSpan, 0, duration - nextSpan));
  };

  const onMarkerKey = (task: PhaseTask, index: number) => (event: KeyboardEvent<HTMLElement>) => {
    const marker = task.markers[index];
    if (!marker) return;
    const far = event.shiftKey ? 10 : 1;
    const handled = (() => {
      switch (event.key) {
        case "ArrowLeft":
        case "ArrowDown":
          nudge(task, index, -far);
          return true;
        case "ArrowRight":
        case "ArrowUp":
          nudge(task, index, far);
          return true;
        case "Enter":
        case " ":
          seekMarker(marker);
          return true;
        case "Delete":
        case "Backspace":
          if (!task.editable) return false;
          change(
            task,
            task.markers.filter((_, i) => i !== index),
          );
          return true;
        case "ContextMenu":
          anchor.current = event.currentTarget;
          setMenu({ kind: "marker", taskId: task.taskId, index });
          return true;
        case "F10":
          if (!event.shiftKey) return false;
          anchor.current = event.currentTarget;
          setMenu({ kind: "marker", taskId: task.taskId, index });
          return true;
        default:
          return false;
      }
    })();
    if (handled) {
      // The marker takes its keys: the player's shortcuts leave them alone.
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onMarkerDown = (task: PhaseTask, index: number) => (event: PointerEvent<HTMLElement>) => {
    event.stopPropagation();
    const marker = task.markers[index];
    if (event.button !== 0 || !marker) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ taskId: task.taskId, index, startX: event.clientX, moved: false, at: marker });
  };
  const onMarkerMove = (task: PhaseTask) => (event: PointerEvent<HTMLElement>) => {
    if (!drag || drag.taskId !== task.taskId || !task.editable) return;
    const box = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!box) return;
    const moved = drag.moved || Math.abs(event.clientX - drag.startX) > 3;
    if (!moved) return;
    const at = bounded(task.markers, drag.index, place(drag.at.label, timeAt(event.clientX, box)));
    setDrag({ ...drag, moved, at });
  };
  const onMarkerUp = (task: PhaseTask) => () => {
    if (!drag || drag.taskId !== task.taskId) return;
    setDrag(null);
    const marker = task.markers[drag.index];
    if (!marker) return;
    if (drag.moved && task.editable) {
      change(
        task,
        task.markers.map((item, i) => (i === drag.index ? drag.at : item)),
      );
      seekMarker(drag.at);
    } else seekMarker(marker);
  };

  const onTrackDown = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const at = place("", timeAt(event.clientX, event.currentTarget.getBoundingClientRect()));
    seekMarker(at);
  };
  const onTrackMenu = (task: PhaseTask, label: string) => (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    const at = place(label, timeAt(event.clientX, box));
    anchor.current = null;
    setMenu({
      kind: "track",
      taskId: task.taskId,
      label,
      at,
      x:
        (document.dir === "rtl" ? box.right - event.clientX : event.clientX - box.left) /
        Math.max(1, box.width),
    });
  };
  const onWheel = (event: WheelEvent<HTMLElement>) => {
    const box = tracks.current?.getBoundingClientRect();
    if ((event.ctrlKey || event.metaKey) && box) {
      zoomBy(event.deltaY < 0 ? 1.5 : 1 / 1.5, timeAt(event.clientX, box));
    } else if (zoom > 1 && (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY))) {
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      setViewStart(
        clamp(start + (delta / Math.max(1, box?.width ?? 1)) * span, 0, duration - span),
      );
    }
  };

  const menuTask = menu ? tasks.find((task) => task.taskId === menu.taskId) : undefined;
  const menuMarker = menu?.kind === "marker" && menuTask ? menuTask.markers[menu.index] : undefined;
  const onMenu = (key: Key) => {
    if (!menu || !menuTask) return;
    const id = String(key);
    if (menu.kind === "track") {
      if (id === "jump") seekMarker(menu.at);
      else if (id === "start") {
        change(menuTask, [
          ...menuTask.markers.filter(
            (marker) => (marker.frame ?? marker.time) !== (menu.at.frame ?? menu.at.time),
          ),
          menu.at,
        ]);
        seekMarker(menu.at);
      }
      return;
    }
    if (!menuMarker) return;
    if (id === "jump") seekMarker(menuMarker);
    else if (id === "remove")
      change(
        menuTask,
        menuTask.markers.filter((_, i) => i !== menu.index),
      );
    else if (id.startsWith("label:")) {
      const label = id.slice("label:".length);
      change(
        menuTask,
        menuTask.markers.map((marker, i) => (i === menu.index ? { ...marker, label } : marker)),
      );
    }
  };

  const overlay = tone === "overlay";
  const muted = overlay ? "text-white/80" : "text-fg-muted";
  const trackBg = overlay ? "bg-white/10" : "bg-subtle";
  const button = overlay
    ? "inline-flex h-6 shrink-0 items-center gap-1 rounded-control px-1.5 text-xs text-white outline-none hover:bg-white/15 focus-visible:focus-ring"
    : "inline-flex h-6 shrink-0 items-center gap-1 rounded-control px-1.5 text-xs text-fg outline-none hover:bg-subtle focus-visible:focus-ring";
  const count = tasks.reduce((sum, task) => sum + task.labels.length, 0);
  const valueText = (marker: PhaseMark) =>
    marker.frame !== undefined
      ? intl.formatMessage(frameValue, { frame: marker.frame + 1, time: timecode(marker.time) })
      : timecode(marker.time);

  return (
    <section
      className={`flex min-w-0 flex-col gap-0.5 ${overlay ? "text-white" : "text-fg"} ${className}`}
      aria-label={intl.formatMessage(messages.timeline)}
      data-guide="timeline"
    >
      <div className="flex items-center gap-1">
        <RACButton
          className={button}
          aria-expanded={open}
          onPress={() => setOpen((on) => !on)}
          data-guide="timeline-toggle"
        >
          {open ? (
            <ChevronDown aria-hidden className="size-3.5" />
          ) : (
            <ChevronRight aria-hidden className="size-3.5" />
          )}
          {intl.formatMessage(toggle, { count })}
        </RACButton>
        {open && (
          <>
            <RACButton
              aria-label={intl.formatMessage(messages.zoomOut)}
              className={button}
              isDisabled={zoom <= 1}
              onPress={() => zoomBy(1 / 2)}
              data-guide="timeline-zoom-out"
            >
              <ZoomOut aria-hidden className="size-3.5" />
            </RACButton>
            <RACButton
              aria-label={intl.formatMessage(messages.zoomIn)}
              className={button}
              isDisabled={zoom >= MAX_ZOOM}
              onPress={() => zoomBy(2)}
              data-guide="timeline-zoom-in"
            >
              <ZoomIn aria-hidden className="size-3.5" />
            </RACButton>
            <span className={`ms-auto font-mono text-xs ${muted}`} data-guide="timeline-view">
              {intl.formatMessage(viewRange, {
                start: timecode(start),
                end: timecode(start + span),
              })}
            </span>
          </>
        )}
      </div>
      {open && (
        <div
          ref={tracks}
          className="flex max-h-48 flex-col overflow-y-auto"
          onWheel={onWheel}
          data-guide="timeline-tracks"
          data-zoom={zoom}
        >
          {tasks.map((task) => {
            const phases = task.markers.map((marker, index) => {
              const shown =
                drag && drag.taskId === task.taskId && drag.index === index && drag.moved
                  ? drag.at
                  : marker;
              const next = task.markers[index + 1];
              const nextShown =
                next &&
                drag &&
                drag.taskId === task.taskId &&
                drag.index === index + 1 &&
                drag.moved
                  ? drag.at
                  : next;
              return { marker: shown, index, end: nextShown ? nextShown.time : duration };
            });
            return task.labels.map((label) => (
              <div
                key={`${task.taskId}-${label.id}`}
                className="flex h-6 min-w-0 items-center gap-2"
                data-guide="timeline-track"
                data-task={task.taskId}
                data-label={label.id}
              >
                <span className={`w-28 shrink-0 truncate text-xs ${muted}`} title={label.name}>
                  {tasks.length > 1 ? `${task.name}: ${label.name}` : label.name}
                </span>
                {/* biome-ignore lint/a11y/noStaticElementInteractions: pointer only; the markers (sliders) and the player's keys are the keyboard's way */}
                <div
                  className={`relative h-5 min-w-0 flex-1 overflow-hidden ${trackBg} ${task.editable ? "cursor-crosshair" : ""}`}
                  onPointerDown={onTrackDown}
                  onContextMenu={onTrackMenu(task, label.id)}
                >
                  {phases
                    .filter(({ marker }) => marker.label === label.id)
                    .map(({ marker, index, end }) => (
                      <span
                        key={`band-${index}`}
                        aria-hidden
                        className="pointer-events-none absolute inset-y-0.5 opacity-60"
                        style={{
                          insetInlineStart: `${x(marker.time)}%`,
                          width: `${Math.max(0, x(end) - x(marker.time))}%`,
                          backgroundColor: label.color,
                        }}
                        data-guide="timeline-phase"
                      />
                    ))}
                  {menu?.kind === "track" &&
                    menu.taskId === task.taskId &&
                    menu.label === label.id && (
                      <span
                        ref={(element) => {
                          if (element) anchor.current = element;
                        }}
                        aria-hidden
                        className="pointer-events-none absolute inset-y-0 w-px"
                        style={{ insetInlineStart: `${menu.x * 100}%` }}
                      />
                    )}
                  {phases
                    .filter(({ marker }) => marker.label === label.id)
                    .map(({ marker, index }) => {
                      const previous = task.markers[index - 1];
                      const next = task.markers[index + 1];
                      const frames = marker.frame !== undefined;
                      return (
                        // A marker is a slider: ← → move it, and its menu holds the rest.
                        <div
                          key={`marker-${index}`}
                          role="slider"
                          tabIndex={0}
                          aria-label={intl.formatMessage(markerName, {
                            task: task.name,
                            label: label.name,
                          })}
                          aria-orientation="horizontal"
                          aria-readonly={!task.editable || undefined}
                          aria-valuemin={
                            frames
                              ? previous?.frame !== undefined
                                ? previous.frame + 1
                                : 0
                              : (previous?.time ?? 0)
                          }
                          aria-valuemax={
                            frames
                              ? next?.frame !== undefined
                                ? next.frame - 1
                                : Math.max(0, (times?.length ?? 1) - 1)
                              : (next?.time ?? duration)
                          }
                          aria-valuenow={frames ? marker.frame : marker.time}
                          aria-valuetext={valueText(marker)}
                          className={`absolute inset-y-0 w-3 -translate-x-1/2 border-2 outline-none focus-visible:focus-ring rtl:translate-x-1/2 ${overlay ? "border-white" : "border-fg"} ${task.editable ? "cursor-ew-resize" : "cursor-pointer"}`}
                          style={{
                            insetInlineStart: `${x(marker.time)}%`,
                            backgroundColor: label.color,
                          }}
                          onKeyDown={onMarkerKey(task, index)}
                          onPointerDown={onMarkerDown(task, index)}
                          onPointerMove={onMarkerMove(task)}
                          onPointerUp={onMarkerUp(task)}
                          onPointerCancel={() => setDrag(null)}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            anchor.current = event.currentTarget;
                            setMenu({ kind: "marker", taskId: task.taskId, index });
                          }}
                          data-guide="timeline-marker"
                          data-frame={marker.frame}
                          data-time={marker.time}
                        />
                      );
                    })}
                  <span
                    aria-hidden
                    // The dark edge keeps it apart from a green label's intervals.
                    className="pointer-events-none absolute inset-y-0 w-0.5 bg-signal-600 outline-1 outline-surface"
                    style={{ insetInlineStart: `${x(time)}%` }}
                    data-guide="timeline-position"
                  />
                </div>
              </div>
            ));
          })}
        </div>
      )}
      {menu && menuTask && (
        <Menu
          aria-label={intl.formatMessage(messages.menu)}
          anchor={{
            triggerRef: anchor,
            isOpen: true,
            onOpenChange: (isOpen) => {
              if (!isOpen) setMenu(null);
            },
          }}
          placement="top start"
          onAction={onMenu}
          onClose={() => setMenu(null)}
          data-guide="timeline-menu"
        >
          {menu.kind === "track" ? (
            <>
              {menuTask.editable && (
                <MenuItem id="start">
                  {intl.formatMessage(startHere, {
                    label:
                      menuTask.labels.find((label) => label.id === menu.label)?.name ?? menu.label,
                  })}
                </MenuItem>
              )}
              <MenuItem id="jump">{intl.formatMessage(messages.jump)}</MenuItem>
            </>
          ) : (
            <>
              <MenuItem id="jump">{intl.formatMessage(messages.jump)}</MenuItem>
              {menuTask.editable && menuTask.labels.length > 1 && (
                <MenuSection title={intl.formatMessage(messages.changeTo)}>
                  {menuTask.labels
                    .filter((label) => label.id !== menuMarker?.label)
                    .map((label) => (
                      <MenuItem key={label.id} id={`label:${label.id}`} textValue={label.name}>
                        <span
                          aria-hidden
                          className="inline-block size-3 shrink-0"
                          style={{ backgroundColor: label.color }}
                        />
                        {label.name}
                      </MenuItem>
                    ))}
                </MenuSection>
              )}
              {menuTask.editable && (
                <MenuItem id="remove" danger>
                  {intl.formatMessage(messages.remove)}
                </MenuItem>
              )}
            </>
          )}
        </Menu>
      )}
    </section>
  );
}
