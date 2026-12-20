/**
 * The waveform viewer (spec §5): a recording's channels (ECG leads, EEG derivations) drawn
 * on a canvas, one lane each, at a paper speed (mm/s) and a gain (mm/mV), over an ECG grid, with
 * display filters. Samples are read by range through the host's decrypting reader
 * (`@yggdrasil/deid/signal`), in memory only, never through a Blob or URL. Not Cornerstone: a
 * recording is no image.
 *
 * Annotations are the workspace's signal tasks (`SignalLayerContext`): each task's marks are the
 * reader's answer, drawn as shaded intervals and event lines in their labels' colours. With a
 * label armed in the toolbar, dragging across the waveform marks an interval and clicking marks an
 * event (Alt: on the channel under the pointer only); a mark's edges drag to move, and Delete
 * removes the selected mark. Without one, dragging pans and a click sets the cursor; Shift+drag
 * and Shift+← → select a range, which Enter marks. The cursor and selection go to the task panel,
 * whose signal fields mark them too.
 */
import { openSignal, type SignalSource, type SignalWindow } from "@yggdrasil/deid/signal";
import { timecode, type ViewerProps } from "@yggdrasil/plugin-api";
import { cn, Menu, MenuItem, MenuTrigger } from "@yggdrasil/ui";
import {
  LOADING_ONLY,
  type SignalMark,
  type SignalTaskLayer,
  SizeObserver,
  ToolAction,
  ToolButton,
  ToolbarGroup,
  useShortcut,
  useSignalLayer,
  useViewerCell,
  ViewerSpinner,
} from "@yggdrasil/viewer-shell";
import { Filter, Gauge, Grid3x3, MoveHorizontal, Pencil, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type Key, Slider, SliderThumb, SliderTrack } from "react-aria-components";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { PhaseTimeline } from "./PhaseTimeline.tsx";
import {
  centreOf,
  columns,
  type Filters,
  filtered,
  GAINS,
  hitMark,
  type Lane,
  lanes as layoutLanes,
  millivoltsPer,
  NO_FILTERS,
  PX_PER_MM,
  pixelsPerUnit,
  SPEEDS,
  secondsPerPixel,
  timeStep,
  valueRange,
} from "./waveform.ts";

const messages = defineMessages({
  group: { id: "signalViewer.group", defaultMessage: "Waveform viewer" },
  tools: { id: "signalViewer.tools", defaultMessage: "Waveform tools" },
  speed: { id: "signalViewer.speed", defaultMessage: "Paper speed" },
  gain: { id: "signalViewer.gain", defaultMessage: "Gain" },
  filters: { id: "signalViewer.filters", defaultMessage: "Display filters" },
  highPass: { id: "signalViewer.highPass", defaultMessage: "High-pass 0.5 Hz (baseline)" },
  lowPass: { id: "signalViewer.lowPass", defaultMessage: "Low-pass 40 Hz" },
  notch50: { id: "signalViewer.notch50", defaultMessage: "Notch 50 Hz" },
  notch60: { id: "signalViewer.notch60", defaultMessage: "Notch 60 Hz" },
  grid: { id: "signalViewer.grid", defaultMessage: "ECG grid" },
  mark: { id: "signalViewer.mark", defaultMessage: "Mark with" },
  markOff: { id: "signalViewer.markOff", defaultMessage: "Nothing (pan)" },
  remove: { id: "signalViewer.remove", defaultMessage: "Remove the selected mark" },
  position: { id: "signalViewer.position", defaultMessage: "Position in the recording" },
  cursorLeft: { id: "signalViewer.cursorLeft", defaultMessage: "Move the cursor left" },
  cursorRight: { id: "signalViewer.cursorRight", defaultMessage: "Move the cursor right" },
  selectLeft: { id: "signalViewer.selectLeft", defaultMessage: "Extend left" },
  selectRight: { id: "signalViewer.selectRight", defaultMessage: "Extend right" },
  pageBack: { id: "signalViewer.pageBack", defaultMessage: "Previous page" },
  pageForward: { id: "signalViewer.pageForward", defaultMessage: "Next page" },
  start: { id: "signalViewer.start", defaultMessage: "Go to the start" },
  end: { id: "signalViewer.end", defaultMessage: "Go to the end" },
  markHere: {
    id: "signalViewer.markHere",
    defaultMessage: "Mark with armed label",
  },
  clear: { id: "signalViewer.clear", defaultMessage: "Clear the selection" },
  gainUp: { id: "signalViewer.gainUp", defaultMessage: "More gain" },
  gainDown: { id: "signalViewer.gainDown", defaultMessage: "Less gain" },
  faster: { id: "signalViewer.faster", defaultMessage: "Faster paper (zoom in)" },
  slower: { id: "signalViewer.slower", defaultMessage: "Slower paper (zoom out)" },
  loading: { id: "signalViewer.loading", defaultMessage: "Loading the recording…" },
  failed: { id: "signalViewer.failed", defaultMessage: "Recording failed to load." },
  notSignal: {
    id: "signalViewer.notSignal",
    defaultMessage: "No readable recording.",
  },
  marks: { id: "signalViewer.marks", defaultMessage: "Marks on this recording" },
});
const canvasLabel = defineMessage<{ channels: number; duration: string }>({
  id: "signalViewer.canvas",
  defaultMessage:
    "Waveform of {channels, plural, one {# channel} other {# channels}}, {duration} long",
});
const speedValue = defineMessage<{ speed: number }>({
  id: "signalViewer.speedValue",
  defaultMessage: "{speed} mm/s",
});
const gainValue = defineMessage<{ gain: number }>({
  id: "signalViewer.gainValue",
  defaultMessage: "{gain} mm/mV",
});
const markValue = defineMessage<{ task: string; label: string }>({
  id: "signalViewer.markValue",
  defaultMessage: "{task}: {label}",
});
const where = defineMessage<{ start: string; end: string; duration: string }>({
  id: "signalViewer.where",
  defaultMessage: "{start} – {end} of {duration}",
});
const cursorText = defineMessage<{ time: string }>({
  id: "signalViewer.cursor",
  defaultMessage: "Cursor {time}",
});
const selectionText = defineMessage<{ start: string; end: string }>({
  id: "signalViewer.selection",
  defaultMessage: "Selection {start} – {end}",
});
const markText = defineMessage<{ task: string; label: string; start: string; end: string }>({
  id: "signalViewer.markText",
  defaultMessage: "{task}: {label} at {start}–{end}",
});

const BACKGROUND = "#0c0e11";
const TRACE = "#d8f3dc";
const GRID_MINOR = "rgba(229, 72, 77, 0.14)";
const GRID_MAJOR = "rgba(229, 72, 77, 0.32)";
const TEXT = "rgba(255, 255, 255, 0.78)";
/** How far a press may move and still be a click, in pixels. */
const CLICK = 4;
/** How near a mark's edge a press grabs it, in pixels. */
const NEAR = 5;
/** The bottom band of the canvas that holds the time axis. */
const AXIS = 18;

type Status =
  | { kind: "loading" }
  | { kind: "ready"; source: SignalSource }
  | { kind: "error"; message: "failed" | "notSignal" };

/** An armed label: marking a task's label. */
interface Armed {
  readonly taskId: string;
  readonly label: string;
}

/** The selected mark of a task, by its place in the task's marks. */
interface Selected {
  readonly taskId: string;
  readonly index: number;
}

/** A pointer gesture in progress. */
type Drag =
  | { kind: "pan"; x: number; start: number; moved: boolean }
  | { kind: "select"; from: number; to: number; x: number; moved: boolean }
  | {
      kind: "mark";
      from: number;
      to: number;
      x: number;
      moved: boolean;
      channel: number | undefined;
    }
  | { kind: "edge"; taskId: string; index: number; part: "start" | "end"; moved: boolean };

/** The test hooks of a waveform viewer (`globalThis.__yggViewers`, end-to-end tests only). */
export interface SignalHook {
  readonly kind: "signal";
  readonly duration: number;
  readonly channels: readonly string[];
  /** Where time `time` of channel `channel`'s lane is in the page (client pixels). */
  clientPoint(time: number, channel: number): [number, number];
  /** The view: the seconds at its edges, the paper speed and the gain. */
  view(): { start: number; end: number; speed: number; gain: number };
  /** The samples shown of a channel at a time (filtered), or NaN where none are loaded. */
  value(channel: number, time: number): number;
}

const nearest = <T extends number>(list: readonly T[], value: number) =>
  list.reduce((best, item) => (Math.abs(item - value) < Math.abs(best - value) ? item : best));

/** The marks of a task as the viewer draws them, with its colours. */
interface TaskMarks {
  readonly task: SignalTaskLayer;
  readonly colors: ReadonlyMap<string, string>;
  readonly names: ReadonlyMap<string, string>;
}

export default function SignalViewer({ target, assets, read }: ViewerProps) {
  const intl = useIntl();
  const { active } = useViewerCell();
  const layer = useSignalLayer();
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [size, setSize] = useState<[number, number]>([0, 0]);
  const [start, setStart] = useState(0);
  const [speed, setSpeed] = useState(25);
  const [gain, setGain] = useState(10);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [grid, setGrid] = useState(true);
  const [cursor, setCursor] = useState(0);
  const [selection, setSelection] = useState<[number, number] | null>(null);
  const [armed, setArmed] = useState<Armed | null>(null);
  const [selected, setSelected] = useState<Selected | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [loaded, setLoaded] = useState<{ from: number; to: number; windows: SignalWindow[] }>();
  const seriesId = target.id;
  const assetKey = assets.map((asset) => asset.id).join(",");
  const latest = useRef({ assets, read });
  latest.current = { assets, read };

  // Open the recording.
  useEffect(() => {
    let closed = false;
    setStatus({ kind: "loading" });
    setLoaded(undefined);
    const { assets: current, read: reader } = latest.current;
    if (!current.some((asset) => asset.meta.signal)) {
      setStatus({ kind: "error", message: "notSignal" });
      return;
    }
    openSignal(current, reader).then(
      (source) => {
        if (closed) return;
        setStatus({ kind: "ready", source });
        setStart(0);
        setCursor(0);
        setSelection(null);
      },
      () => {
        if (!closed) setStatus({ kind: "error", message: "failed" });
      },
    );
    return () => {
      closed = true;
    };
  }, [assetKey]);

  // Follow the host element's size.
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const observer = new SizeObserver(() => {
      setSize([element.clientWidth, element.clientHeight]);
    });
    observer.observe(element);
    setSize([element.clientWidth, element.clientHeight]);
    return () => observer.disconnect();
  }, []);

  const source = status.kind === "ready" ? status.source : undefined;
  const duration = source?.duration ?? 0;
  const channels = source?.channels ?? [];
  const [width, height] = size;
  const spp = secondsPerPixel(speed);
  const span = width * spp;
  const end = start + span;
  const plotHeight = Math.max(0, height - AXIS);
  const lanesOf = useMemo(
    () => layoutLanes(channels.length, plotHeight, 28),
    [channels.length, plotHeight],
  );
  const clampStart = (value: number) => Math.max(0, Math.min(Math.max(0, duration - span), value));

  // Read what the view shows, a page either side.
  useEffect(() => {
    if (!source || width === 0) return;
    if (loaded && loaded.from <= start && loaded.to >= Math.min(duration, end)) return;
    let closed = false;
    const from = Math.max(0, start - span);
    const to = Math.min(duration, end + span);
    source.read(from, to).then(
      (windows) => {
        if (!closed) setLoaded({ from, to, windows });
      },
      () => {
        if (!closed) setStatus({ kind: "error", message: "failed" });
      },
    );
    return () => {
      closed = true;
    };
  }, [source, start, end, span, width, duration, loaded]);

  const shown = useMemo(
    () => loaded?.windows.map((window) => filtered(window, filters)),
    [loaded, filters],
  );
  const ranges = useMemo(() => shown?.map((window) => valueRange(window.values)), [shown]);

  // The tasks' marks, with label colours and names.
  const tasks: TaskMarks[] = useMemo(
    () =>
      (layer?.tasks ?? []).map((task) => ({
        task,
        colors: new Map(task.labels.map((label) => [label.id, label.color])),
        names: new Map(task.labels.map((label) => [label.id, label.name])),
      })),
    [layer?.tasks],
  );
  const editable = (taskId: string) =>
    layer?.tasks.find((task) => task.taskId === taskId)?.editable === true;
  const armedTask = armed ? layer?.tasks.find((task) => task.taskId === armed.taskId) : undefined;
  // A task that went away, or stopped being editable, puts its label down.
  useEffect(() => {
    if (armed && !armedTask?.editable) setArmed(null);
  }, [armed, armedTask?.editable]);

  // Publish the cursor and selection.
  const onCursor = layer?.onCursor;
  const channelLabels = useMemo(() => channels.map((channel) => channel.label), [channels]);
  useEffect(() => {
    if (!source) return;
    onCursor?.({
      seriesId,
      time: cursor,
      ...(selection && { selection }),
      duration,
      channels: channelLabels,
    });
  }, [onCursor, seriesId, cursor, selection, duration, channelLabels, source]);
  useEffect(() => () => onCursor?.(null), [onCursor]);

  /** The cursor goes to `time`, and the view when it is off screen. */
  const showTime = (time: number) => {
    setCursor(time);
    setSelection(null);
    setStart((current) =>
      time < current || time > current + span ? clampStart(time - span / 4) : current,
    );
  };
  // The host asks for a time.
  const seek = layer?.seek;
  useEffect(() => {
    if (!seek || seek.seriesId !== seriesId || !source) return;
    showTime(seek.time);
  }, [seek, seriesId, source]);

  const timeAt = (x: number) => Math.max(0, Math.min(duration, start + x * spp));
  const xAt = (time: number) => (time - start) / spp;
  const channelAt = (y: number) => {
    const index = lanesOf.lanes.findIndex((lane) => y >= lane.top && y < lane.top + lane.height);
    return index >= 0 ? index : undefined;
  };

  const writeMarks = (taskId: string, marks: readonly SignalMark[]) => {
    if (!editable(taskId)) return;
    layer?.onChange?.(taskId, marks);
  };
  const addMark = (mark: SignalMark) => {
    if (!armed || !armedTask) return;
    const event = armedTask.kind === "event";
    const placed: SignalMark = event ? { ...mark, end: mark.start } : mark;
    if (
      event &&
      armedTask.marks.some(
        (other) =>
          other.start === placed.start &&
          other.label === placed.label &&
          String(other.channels) === String(placed.channels),
      )
    ) {
      return;
    }
    const next = [...armedTask.marks, placed];
    writeMarks(armedTask.taskId, next);
    setSelected({ taskId: armedTask.taskId, index: next.length - 1 });
  };
  const removeSelected = () => {
    if (!selected) return;
    const task = layer?.tasks.find((item) => item.taskId === selected.taskId);
    if (!task?.editable) return;
    writeMarks(
      task.taskId,
      task.marks.filter((_, i) => i !== selected.index),
    );
    setSelected(null);
  };
  const round = (seconds: number) => Math.round(Math.max(0, seconds) * 1e6) / 1e6;

  // Pointer gestures.
  const local = (event: React.PointerEvent) => {
    const box = event.currentTarget.getBoundingClientRect();
    return [event.clientX - box.left, event.clientY - box.top] as const;
  };
  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!source || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const [x, y] = local(event);
    const time = timeAt(x);
    const channel = channelAt(y);
    // A mark's edge (or an event) of an editable task under the pointer: drag it.
    for (const { task } of tasks) {
      if (!task.editable) continue;
      const hit = hitMark(task.marks, time, channel, NEAR * spp);
      if (hit && hit.part !== "body") {
        setSelected({ taskId: task.taskId, index: hit.index });
        setDrag({
          kind: "edge",
          taskId: task.taskId,
          index: hit.index,
          part: hit.part,
          moved: false,
        });
        return;
      }
    }
    if (armed && armedTask?.editable) {
      setDrag({
        kind: "mark",
        from: time,
        to: time,
        x,
        moved: false,
        channel: event.altKey ? channel : undefined,
      });
      return;
    }
    if (event.shiftKey) {
      setDrag({ kind: "select", from: time, to: time, x, moved: false });
      return;
    }
    setDrag({ kind: "pan", x, start, moved: false });
  };
  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drag) return;
    const [x] = local(event);
    switch (drag.kind) {
      case "pan": {
        const moved = drag.moved || Math.abs(x - drag.x) > CLICK;
        setStart(clampStart(drag.start - (x - drag.x) * spp));
        setDrag({ ...drag, moved });
        return;
      }
      case "select":
      case "mark": {
        const moved = drag.moved || Math.abs(x - drag.x) > CLICK;
        setDrag({ ...drag, to: timeAt(x), moved });
        if (drag.kind === "select" && moved) setSelection(order(drag.from, timeAt(x)));
        return;
      }
      case "edge": {
        const task = layer?.tasks.find((item) => item.taskId === drag.taskId);
        const mark = task?.marks[drag.index];
        if (!task || !mark) return;
        const time = round(timeAt(x));
        const next =
          mark.start === mark.end
            ? { ...mark, start: time, end: time }
            : drag.part === "start"
              ? { ...mark, start: Math.min(time, mark.end) }
              : { ...mark, end: Math.max(time, mark.start) };
        writeMarks(
          task.taskId,
          task.marks.map((item, i) => (i === drag.index ? next : item)),
        );
        setDrag({ ...drag, moved: true });
        return;
      }
    }
  };
  const onPointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drag) return;
    const [x, y] = local(event);
    const time = timeAt(x);
    setDrag(null);
    switch (drag.kind) {
      case "pan":
        if (!drag.moved) click(time, channelAt(y));
        return;
      case "select":
        if (!drag.moved) click(time, channelAt(y));
        return;
      case "mark": {
        const channels = drag.channel === undefined ? {} : { channels: [drag.channel] };
        if (armedTask?.kind === "event" || !drag.moved) {
          if (armedTask?.kind === "event") {
            addMark({
              label: armed?.label ?? "",
              start: round(time),
              end: round(time),
              ...channels,
            });
          } else click(time, channelAt(y));
          return;
        }
        const [a, b] = order(drag.from, time);
        addMark({ label: armed?.label ?? "", start: round(a), end: round(b), ...channels });
        return;
      }
      case "edge":
        return;
    }
  };
  /** A click: the cursor goes there, and the mark under it (if any) is selected. */
  const click = (time: number, channel: number | undefined) => {
    setCursor(time);
    setSelection(null);
    for (const { task } of tasks) {
      const hit = hitMark(task.marks, time, channel, NEAR * spp);
      if (hit) {
        setSelected({ taskId: task.taskId, index: hit.index });
        return;
      }
    }
    setSelected(null);
  };
  const onWheel = (event: React.WheelEvent) => {
    if (!source) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    setStart((current) => clampStart(current + delta * spp));
  };
  // Wheel events must be cancellable to keep the page from scrolling.
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const prevent = (event: WheelEvent) => event.preventDefault();
    element.addEventListener("wheel", prevent, { passive: false });
    return () => element.removeEventListener("wheel", prevent);
  }, []);

  // Draw.
  const pending =
    drag && (drag.kind === "mark" || drag.kind === "select") && drag.moved ? drag : null;
  useEffect(() => {
    const element = canvas.current;
    if (!element || width === 0 || height === 0) return;
    // The window that shows it: the page's, or the pop-out window's (another screen, maybe).
    const ratio = element.ownerDocument.defaultView?.devicePixelRatio || 1;
    element.width = Math.round(width * ratio);
    element.height = Math.round(height * ratio);
    const context = element.getContext("2d");
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.fillStyle = BACKGROUND;
    context.fillRect(0, 0, width, height);
    if (!source) return;
    const voltage = channels.some((channel) => millivoltsPer(channel.unit ?? "") !== undefined);
    if (grid && voltage) drawGrid(context, start, spp, width, plotHeight);
    // Marks under the traces.
    for (const { task, colors } of tasks) {
      task.marks.forEach((mark, index) => {
        const isSelected = selected?.taskId === task.taskId && selected.index === index;
        drawMark(
          context,
          mark,
          colors.get(mark.label) ?? "#888888",
          xAt,
          lanesOf.lanes,
          plotHeight,
          isSelected,
          task.editable,
        );
      });
    }
    if (pending) {
      const color =
        armedTask?.labels.find((label) => label.id === armed?.label)?.color ?? "#ffffff";
      const [a, b] = order(pending.from, pending.to);
      context.fillStyle =
        pending.kind === "mark" ? withAlpha(color, 0.25) : "rgba(255,255,255,0.12)";
      context.fillRect(xAt(a), 0, Math.max(1, xAt(b) - xAt(a)), plotHeight);
    }
    if (selection) {
      context.fillStyle = "rgba(255, 255, 255, 0.12)";
      context.fillRect(
        xAt(selection[0]),
        0,
        Math.max(1, xAt(selection[1]) - xAt(selection[0])),
        plotHeight,
      );
    }
    // Traces.
    context.font = "11px ui-monospace, monospace";
    channels.forEach((channel, c) => {
      const lane = lanesOf.lanes[c];
      const data = shown?.[c];
      if (!lane) return;
      context.fillStyle = TEXT;
      context.fillText(channel.label || `${c + 1}`, 4, lane.top + 12);
      if (!data) return;
      const range = ranges?.[c];
      const scale = pixelsPerUnit(channel.unit ?? "", gain, lane, range);
      const zero = millivoltsPer(channel.unit ?? "") === undefined ? centreOf(range) : 0;
      drawTrace(context, data, start, spp, width, lane, scale, zero);
    });
    // Cursor.
    context.strokeStyle = "rgba(255, 255, 255, 0.85)";
    context.setLineDash([4, 3]);
    context.beginPath();
    context.moveTo(Math.round(xAt(cursor)) + 0.5, 0);
    context.lineTo(Math.round(xAt(cursor)) + 0.5, plotHeight);
    context.stroke();
    context.setLineDash([]);
    // Time axis.
    const step = timeStep(spp);
    context.fillStyle = TEXT;
    for (let t = Math.ceil(start / step) * step; t <= end; t += step) {
      const x = xAt(t);
      context.fillRect(Math.round(x), plotHeight, 1, 4);
      context.fillText(timecode(t), x + 2, height - 4);
    }
  });

  // Keyboard: the active cell's shortcuts.
  const controls = !!source && active;
  const group = intl.formatMessage(messages.group);
  const shortcut = (id: string, keys: string, label: keyof typeof messages, run: () => unknown) =>
    controls
      ? { id: `signal.${id}`, keys, label: intl.formatMessage(messages[label]), group, run }
      : null;
  /** A cursor step: a millimetre of paper. */
  const step = 1 / speed;
  const show = (time: number) =>
    setStart((current) =>
      time < current || time > current + span ? clampStart(time - span / 2) : current,
    );
  const moveCursor = (delta: number) => {
    const next = Math.max(0, Math.min(duration, cursor + delta));
    setCursor(next);
    setSelection(null);
    show(next);
  };
  const extend = (delta: number) => {
    const anchor = selection ? (selection[0] === cursor ? selection[1] : selection[0]) : cursor;
    const next = Math.max(0, Math.min(duration, cursor + delta));
    setCursor(next);
    setSelection(order(anchor, next));
    show(next);
  };
  const markHere = () => {
    if (!armedTask?.editable || !armed) return;
    if (armedTask.kind === "event") {
      addMark({ label: armed.label, start: round(cursor), end: round(cursor) });
    } else if (selection) {
      addMark({ label: armed.label, start: round(selection[0]), end: round(selection[1]) });
      setSelection(null);
    }
  };
  const page = (direction: number) =>
    setStart((current) => clampStart(current + direction * span * 0.9));
  const stepGain = (direction: number) =>
    setGain(
      (current) =>
        GAINS[
          Math.max(
            0,
            Math.min(GAINS.length - 1, GAINS.indexOf(nearest(GAINS, current)) + direction),
          )
        ] ?? current,
    );
  const stepSpeed = (direction: number) =>
    setSpeed(
      (current) =>
        SPEEDS[
          Math.max(
            0,
            Math.min(SPEEDS.length - 1, SPEEDS.indexOf(nearest(SPEEDS, current)) + direction),
          )
        ] ?? current,
    );
  useShortcut(shortcut("cursor-left", "arrowleft", "cursorLeft", () => moveCursor(-step)));
  useShortcut(shortcut("cursor-right", "arrowright", "cursorRight", () => moveCursor(step)));
  useShortcut(shortcut("select-left", "shift+arrowleft", "selectLeft", () => extend(-step)));
  useShortcut(shortcut("select-right", "shift+arrowright", "selectRight", () => extend(step)));
  useShortcut(shortcut("page-back", "pageup", "pageBack", () => page(-1)));
  useShortcut(shortcut("page-forward", "pagedown", "pageForward", () => page(1)));
  useShortcut(shortcut("start", "home", "start", () => setStart(0)));
  useShortcut(shortcut("end", "end", "end", () => setStart(clampStart(duration))));
  useShortcut(shortcut("mark", "enter", "markHere", markHere));
  useShortcut(
    shortcut("clear", "escape", "clear", () => {
      // Nothing to clear: Escape goes on (it leaves annotation mode).
      if (selection === null && armed === null) return false;
      setSelection(null);
      setArmed(null);
    }),
  );
  useShortcut(shortcut("remove", "delete", "remove", removeSelected));
  useShortcut(shortcut("gain-up", "=", "gainUp", () => stepGain(1)));
  useShortcut(shortcut("gain-down", "-", "gainDown", () => stepGain(-1)));
  useShortcut(shortcut("faster", "]", "faster", () => stepSpeed(1)));
  useShortcut(shortcut("slower", "[", "slower", () => stepSpeed(-1)));

  // Test hooks.
  useEffect(() => {
    const hooks = globalThis.__yggViewers as Record<string, unknown> | undefined;
    if (!hooks) return;
    const element = canvas.current;
    if (!source || !element) {
      delete hooks[seriesId];
      return;
    }
    const hook: SignalHook = {
      kind: "signal",
      duration,
      channels: channelLabels,
      clientPoint(time, channel) {
        const box = element.getBoundingClientRect();
        const lane = lanesOf.lanes[channel];
        return [box.left + xAt(time), box.top + (lane?.middle ?? 0)];
      },
      view: () => ({ start, end, speed, gain }),
      value(channel, time) {
        const data = shown?.[channel];
        if (!data) return Number.NaN;
        return data.values[Math.round((time - data.start) * data.rate)] ?? Number.NaN;
      },
    };
    hooks[seriesId] = hook;
    return () => {
      delete hooks[seriesId];
    };
  });

  const selectedTask = selected
    ? layer?.tasks.find((task) => task.taskId === selected.taskId)
    : undefined;
  const filterKeys = new Set<Key>([
    ...(filters.highPass ? ["highPass"] : []),
    ...(filters.lowPass ? ["lowPass"] : []),
    ...(filters.notch === 50 ? ["notch50"] : []),
    ...(filters.notch === 60 ? ["notch60"] : []),
  ]);
  const markable = tasks.filter(({ task }) => task.editable);
  const marksList = tasks.flatMap(({ task, names }) =>
    task.marks.map((mark, index) => ({
      task,
      mark,
      index,
      name: names.get(mark.label) ?? mark.label,
    })),
  );
  return (
    <div
      className={cn("absolute inset-0 flex flex-col", status.kind === "loading" && LOADING_ONLY)}
      data-guide="signal-viewer"
      data-state={status.kind}
    >
      {controls && (
        <ToolbarGroup label={intl.formatMessage(messages.tools)} data-guide="signal-tools">
          <MenuTrigger>
            <ToolAction
              icon={MoveHorizontal}
              label={intl.formatMessage(messages.speed)}
              value={intl.formatMessage(speedValue, { speed })}
              opens
              data-guide="signal-speed"
            />
            <Menu
              aria-label={intl.formatMessage(messages.speed)}
              selectionMode="single"
              selectedKeys={[String(speed)]}
              onAction={(key) => setSpeed(Number(key))}
            >
              {SPEEDS.map((value) => (
                <MenuItem key={value} id={String(value)}>
                  {intl.formatMessage(speedValue, { speed: value })}
                </MenuItem>
              ))}
            </Menu>
          </MenuTrigger>
          <MenuTrigger>
            <ToolAction
              icon={Gauge}
              label={intl.formatMessage(messages.gain)}
              value={intl.formatMessage(gainValue, { gain })}
              opens
              data-guide="signal-gain"
            />
            <Menu
              aria-label={intl.formatMessage(messages.gain)}
              selectionMode="single"
              selectedKeys={[String(gain)]}
              onAction={(key) => setGain(Number(key))}
            >
              {GAINS.map((value) => (
                <MenuItem key={value} id={String(value)}>
                  {intl.formatMessage(gainValue, { gain: value })}
                </MenuItem>
              ))}
            </Menu>
          </MenuTrigger>
          <MenuTrigger>
            <ToolAction
              icon={Filter}
              label={intl.formatMessage(messages.filters)}
              {...(filterKeys.size > 0 && { value: intl.formatNumber(filterKeys.size) })}
              opens
              data-guide="signal-filters"
            />
            <Menu
              aria-label={intl.formatMessage(messages.filters)}
              selectionMode="multiple"
              selectedKeys={filterKeys}
              onSelectionChange={(keys) => {
                const chosen = keys === "all" ? new Set<Key>() : keys;
                const notch =
                  chosen.has("notch60") && !filterKeys.has("notch60")
                    ? 60
                    : chosen.has("notch50") && !filterKeys.has("notch50")
                      ? 50
                      : chosen.has("notch60")
                        ? 60
                        : chosen.has("notch50")
                          ? 50
                          : 0;
                setFilters({
                  highPass: chosen.has("highPass") ? 0.5 : 0,
                  lowPass: chosen.has("lowPass") ? 40 : 0,
                  notch,
                });
              }}
            >
              <MenuItem id="highPass">{intl.formatMessage(messages.highPass)}</MenuItem>
              <MenuItem id="lowPass">{intl.formatMessage(messages.lowPass)}</MenuItem>
              <MenuItem id="notch50">{intl.formatMessage(messages.notch50)}</MenuItem>
              <MenuItem id="notch60">{intl.formatMessage(messages.notch60)}</MenuItem>
            </Menu>
          </MenuTrigger>
          <ToolButton
            icon={Grid3x3}
            label={intl.formatMessage(messages.grid)}
            isSelected={grid}
            onChange={setGrid}
            data-guide="signal-grid"
          />
        </ToolbarGroup>
      )}
      {controls && markable.length > 0 && (
        <ToolbarGroup label={intl.formatMessage(messages.mark)} data-guide="signal-mark">
          <MenuTrigger>
            <ToolAction
              icon={Pencil}
              label={intl.formatMessage(messages.mark)}
              value={
                armed && armedTask
                  ? intl.formatMessage(markValue, {
                      task: armedTask.name,
                      label:
                        armedTask.labels.find((label) => label.id === armed.label)?.name ??
                        armed.label,
                    })
                  : intl.formatMessage(messages.markOff)
              }
              opens
              data-guide="signal-arm"
            />
            <Menu
              aria-label={intl.formatMessage(messages.mark)}
              onAction={(key) => {
                const [taskId, label] = String(key).split("\u0000");
                setArmed(taskId && label ? { taskId, label } : null);
              }}
            >
              <MenuItem id="">{intl.formatMessage(messages.markOff)}</MenuItem>
              {markable.flatMap(({ task }) =>
                task.labels.map((label) => (
                  <MenuItem
                    key={`${task.taskId}-${label.id}`}
                    id={`${task.taskId}\u0000${label.id}`}
                  >
                    <span
                      aria-hidden
                      className="inline-block size-3 shrink-0 rounded-full"
                      style={{ backgroundColor: label.color }}
                    />
                    {intl.formatMessage(markValue, { task: task.name, label: label.name })}
                  </MenuItem>
                )),
              )}
            </Menu>
          </MenuTrigger>
          {selectedTask?.editable && (
            <ToolAction
              icon={Trash2}
              label={intl.formatMessage(messages.remove)}
              onPress={removeSelected}
              data-guide="signal-remove"
            />
          )}
        </ToolbarGroup>
      )}
      <div ref={host} className="relative min-h-0 flex-1">
        <canvas
          ref={canvas}
          className={`absolute inset-0 size-full touch-none outline-none focus-visible:focus-ring ${armed ? "cursor-crosshair" : "cursor-grab"}`}
          style={{ width, height }}
          role="img"
          // Focusable, so its keys (← →, Enter, Delete) work after the toolbar is used.
          tabIndex={0}
          aria-label={intl.formatMessage(canvasLabel, {
            channels: channels.length,
            duration: timecode(duration),
          })}
          data-guide="signal-canvas"
          data-channels={channels.length}
          data-marks={marksList.length}
          data-start={start}
          data-speed={speed}
          data-gain={gain}
          data-armed={armed ? `${armed.taskId}:${armed.label}` : undefined}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => setDrag(null)}
          onWheel={onWheel}
        />
        {status.kind === "error" && (
          <Note alert>{intl.formatMessage(messages[status.message])}</Note>
        )}
      </div>
      {source && (
        <div
          className="flex items-center gap-3 border-t border-line bg-surface px-2 py-1 text-xs"
          data-guide="signal-bar"
        >
          <Slider
            aria-label={intl.formatMessage(messages.position)}
            className="min-w-24 flex-1"
            minValue={0}
            maxValue={Math.max(0, duration - span) || 0.000001}
            step={Math.max(spp, 0.001)}
            value={Math.min(start, Math.max(0, duration - span))}
            onChange={(value) => setStart(clampStart(value))}
            isDisabled={duration <= span}
            data-guide="signal-position-slider"
          >
            <SliderTrack className="relative h-5 w-full before:absolute before:top-1/2 before:h-0.5 before:w-full before:-translate-y-1/2 before:rounded-full before:bg-subtle">
              <SliderThumb className="top-1/2 size-4 rounded-full border border-line bg-fg outline-none focus-visible:focus-ring" />
            </SliderTrack>
          </Slider>
          <span className="shrink-0 font-mono" data-guide="signal-time">
            {intl.formatMessage(where, {
              start: timecode(start),
              end: timecode(Math.min(end, duration)),
              duration: timecode(duration),
            })}
          </span>
          <span className="shrink-0 font-mono" data-guide="signal-cursor">
            {selection
              ? intl.formatMessage(selectionText, {
                  start: timecode(selection[0]),
                  end: timecode(selection[1]),
                })
              : intl.formatMessage(cursorText, { time: timecode(cursor) })}
          </span>
        </div>
      )}
      {source && (
        <PhaseTimeline
          seriesId={seriesId}
          duration={duration}
          time={cursor}
          seek={(to) => {
            if ("time" in to) showTime(Math.max(0, Math.min(duration, to.time)));
          }}
          tone="surface"
          className="border-t border-line bg-surface px-2 py-1"
        />
      )}
      <ul
        className="sr-only"
        aria-label={intl.formatMessage(messages.marks)}
        data-guide="signal-marks"
      >
        {marksList.map(({ task, mark, index, name }) => (
          <li
            key={`${task.taskId}-${index}`}
            data-guide="signal-mark-item"
            data-task={task.taskId}
            data-label={mark.label}
            data-start={mark.start}
            data-end={mark.end}
            data-channels={mark.channels?.join(",")}
            data-selected={
              (selected?.taskId === task.taskId && selected.index === index) || undefined
            }
          >
            {intl.formatMessage(markText, {
              task: task.name,
              label: name,
              start: timecode(mark.start),
              end: timecode(mark.end),
            })}
          </li>
        ))}
      </ul>
      {/* A child of the root, which shows nothing else until the recording is ready. */}
      {status.kind === "loading" && (
        <ViewerSpinner
          label={intl.formatMessage(messages.loading)}
          className="pointer-events-none absolute inset-0"
        />
      )}
    </div>
  );
}

const order = (a: number, b: number): [number, number] => (a <= b ? [a, b] : [b, a]);

/** `#RRGGBB` with an alpha. */
function withAlpha(color: string, alpha: number): string {
  const value = Number.parseInt(color.slice(1), 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

/** The ECG paper: 1 mm and 5 mm squares at the screen's scale, scrolled with the time. */
function drawGrid(
  context: CanvasRenderingContext2D,
  start: number,
  spp: number,
  width: number,
  height: number,
) {
  const mm = PX_PER_MM;
  if (mm < 2) return;
  const offset = (start / spp) % mm;
  for (const major of [false, true]) {
    context.strokeStyle = major ? GRID_MAJOR : GRID_MINOR;
    context.beginPath();
    const every = major ? 5 * mm : mm;
    const shift = major ? (start / spp) % every : offset;
    for (let x = -shift; x < width; x += every) {
      context.moveTo(Math.round(x) + 0.5, 0);
      context.lineTo(Math.round(x) + 0.5, height);
    }
    for (let y = 0; y < height; y += every) {
      context.moveTo(0, Math.round(y) + 0.5);
      context.lineTo(width, Math.round(y) + 0.5);
    }
    context.stroke();
  }
}

/** A channel's trace in its lane: min–max columns where samples are dense, a line elsewhere. */
function drawTrace(
  context: CanvasRenderingContext2D,
  data: SignalWindow,
  start: number,
  spp: number,
  width: number,
  lane: Lane,
  scale: number,
  zero: number,
) {
  const y = (value: number) => lane.middle - (value - zero) * scale;
  context.save();
  context.beginPath();
  context.rect(0, lane.top, width, lane.height);
  context.clip();
  context.strokeStyle = TRACE;
  context.lineWidth = 1.2;
  context.beginPath();
  if (spp * data.rate > 2) {
    const { min, max } = columns(data, start, spp, width);
    let drawing = false;
    for (let x = 0; x < width; x++) {
      const low = min[x] ?? Number.NaN;
      const high = max[x] ?? Number.NaN;
      if (Number.isNaN(low)) {
        drawing = false;
        continue;
      }
      if (!drawing) context.moveTo(x, y(low));
      context.lineTo(x, y(low));
      context.lineTo(x, y(high));
      drawing = true;
    }
  } else {
    const first = Math.max(0, Math.floor((start - data.start) * data.rate) - 1);
    const last = Math.min(
      data.values.length,
      Math.ceil((start + width * spp - data.start) * data.rate) + 2,
    );
    let drawing = false;
    for (let i = first; i < last; i++) {
      const value = data.values[i] ?? Number.NaN;
      if (!Number.isFinite(value)) {
        drawing = false;
        continue;
      }
      const x = (data.start + i / data.rate - start) / spp;
      if (drawing) context.lineTo(x, y(value));
      else context.moveTo(x, y(value));
      drawing = true;
    }
  }
  context.stroke();
  context.restore();
}

/** A mark: an interval's band (over its channels' lanes, else all) or an event's line. */
function drawMark(
  context: CanvasRenderingContext2D,
  mark: SignalMark,
  color: string,
  xAt: (time: number) => number,
  lanes: readonly Lane[],
  height: number,
  selected: boolean,
  own: boolean,
) {
  const spans = mark.channels
    ? mark.channels.map((c) => lanes[c]).filter((lane): lane is Lane => lane !== undefined)
    : [{ top: 0, height, middle: height / 2 }];
  const x0 = xAt(mark.start);
  const x1 = xAt(mark.end);
  context.lineWidth = selected ? 2.5 : 1.5;
  context.setLineDash(own ? [] : [3, 3]);
  for (const lane of spans) {
    if (mark.end > mark.start) {
      context.fillStyle = withAlpha(color, selected ? 0.3 : 0.18);
      context.fillRect(x0, lane.top, Math.max(1, x1 - x0), lane.height);
    }
    context.strokeStyle = color;
    context.beginPath();
    context.moveTo(Math.round(x0) + 0.5, lane.top);
    context.lineTo(Math.round(x0) + 0.5, lane.top + lane.height);
    if (mark.end > mark.start) {
      context.moveTo(Math.round(x1) + 0.5, lane.top);
      context.lineTo(Math.round(x1) + 0.5, lane.top + lane.height);
    }
    context.stroke();
  }
  context.setLineDash([]);
  context.lineWidth = 1;
}

function Note({ children, alert = false }: { children: string; alert?: boolean }) {
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center">
      <p
        role={alert ? "alert" : "status"}
        className="max-w-sm rounded-control bg-surface px-3 py-2 text-sm text-fg-muted"
      >
        {children}
      </p>
    </div>
  );
}
