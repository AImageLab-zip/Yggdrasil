/**
 * Side panels the reader resizes (spec §12): a separator on the panel's inner edge, dragged or
 * moved with the arrow keys (Home and End go to the narrowest and widest). Each width is kept per
 * browser in localStorage: layout only, never patient data.
 */
import { cn } from "@yggdrasil/ui";
import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export interface PanelBounds {
  /** The localStorage key of the width. */
  key: string;
  initial: number;
  min: number;
  max: number;
}

/** The worklist as a drawer (over the whole work column, at first), or pinned beside it. */
export const WORKLIST_WIDTH: PanelBounds = {
  key: "ygg-workspace-worklist-width",
  initial: 320,
  min: 208,
  max: 480,
};
/** A panel of the side bar (`Rail`), beside its icons. */
export const RAIL_PANEL_WIDTH: PanelBounds = {
  key: "ygg-workspace-tasks-width",
  initial: 300,
  min: 256,
  max: 640,
};

/**
 * What docks at the start edge: the worklist in view mode, the work column (the task panel) in
 * annotation mode. One width, so the image keeps its place as the one takes the other's.
 */
export const START_WIDTH: PanelBounds = {
  key: "ygg-workspace-annotate-width",
  initial: 320,
  min: 288,
  max: 560,
};

/** Arrow keys move the edge by this much; with Shift, four times as far. */
const STEP = 16;

const clamp = (bounds: PanelBounds, width: number) =>
  Math.round(Math.min(bounds.max, Math.max(bounds.min, width)));

function storedWidth(bounds: PanelBounds): number {
  try {
    const value = Number(globalThis.localStorage?.getItem(bounds.key) ?? Number.NaN);
    return Number.isFinite(value) ? clamp(bounds, value) : bounds.initial;
  } catch {
    return bounds.initial;
  }
}

/** A panel's width, read once from this browser and written back as it changes. */
export function usePanelWidth(bounds: PanelBounds): [number, (width: number) => void] {
  const [width, setWidth] = useState(() => storedWidth(bounds));
  useEffect(() => {
    try {
      globalThis.localStorage?.setItem(bounds.key, String(width));
    } catch {
      // Storage refused (a private window): the width lasts as long as the page.
    }
  }, [bounds.key, width]);
  return [width, useCallback((next: number) => setWidth(clamp(bounds, next)), [bounds])];
}

/**
 * A choice among `values` this browser keeps (a panel pinned): null until the
 * reader makes it, so its default can follow what is on screen. Layout only, never patient data.
 */
export function useStoredChoice<T extends string>(
  key: string,
  values: readonly T[],
): [T | null, (value: T) => void] {
  const [choice, setChoice] = useState<T | null>(() => {
    try {
      const stored = globalThis.localStorage?.getItem(key);
      return values.find((value) => value === stored) ?? null;
    } catch {
      return null;
    }
  });
  const choose = useCallback(
    (value: T) => {
      setChoice(value);
      try {
        globalThis.localStorage?.setItem(key, value);
      } catch {
        // Storage refused (a private window): the choice lasts as long as the page.
      }
    },
    [key],
  );
  return [choice, choose];
}

/** Where the reader's choice of the worklist shown or hidden in view mode is kept. */
export const WORKLIST_KEY = "ygg-workspace-worklist";
/** Where their choice of the worklist pinned open beside the work column or not is kept. */
export const WORKLIST_PIN_KEY = "ygg-workspace-worklist-pin";

export interface PanelHandleProps {
  /** The panel's side: its handle sits on the opposite (inner) edge. */
  side: "start" | "end";
  label: string;
  /** The id of the panel it resizes. */
  controls: string;
  bounds: PanelBounds;
  width: number;
  onWidth: (width: number) => void;
  "data-guide"?: string;
}

/** The separator on a panel's inner edge (WAI-ARIA window splitter). */
export function PanelHandle({
  side,
  label,
  controls,
  bounds,
  width,
  onWidth,
  ...rest
}: PanelHandleProps) {
  const drag = useRef<{ x: number; width: number; sign: number } | null>(null);
  /** +1 when moving the pointer to the right widens the panel, -1 when it narrows it. */
  const sign = (element: Element) => {
    const rtl = getComputedStyle(element).direction === "rtl";
    return (side === "start" ? 1 : -1) * (rtl ? -1 : 1);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, width, sign: sign(event.currentTarget) };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start) return;
    onWidth(start.width + start.sign * (event.clientX - start.x));
  };
  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? STEP * 4 : STEP;
    // In a right-to-left page ArrowLeft points at the inline end.
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const towardsEnd = rtl ? "ArrowLeft" : "ArrowRight";
    const towardsStart = rtl ? "ArrowRight" : "ArrowLeft";
    const widen = side === "start" ? towardsEnd : towardsStart;
    const narrow = side === "start" ? towardsStart : towardsEnd;
    let next: number | undefined;
    if (event.key === widen) next = width + step;
    else if (event.key === narrow) next = width - step;
    else if (event.key === "Home") next = bounds.min;
    else if (event.key === "End") next = bounds.max;
    if (next === undefined) return;
    // The viewer's shortcuts never see a key that moved the edge.
    event.preventDefault();
    event.stopPropagation();
    onWidth(next);
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: a focusable window splitter; <hr> takes no focus
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controls}
      aria-valuenow={width}
      aria-valuemin={bounds.min}
      aria-valuemax={bounds.max}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onKeyDown={onKeyDown}
      className={cn(
        "group absolute inset-y-0 z-10 w-2 cursor-col-resize touch-none outline-none focus-visible:focus-ring",
        side === "start" ? "-end-1" : "-start-1",
      )}
      {...rest}
    >
      <div
        aria-hidden
        className="mx-auto h-full w-0.5 bg-transparent group-hover:bg-line-strong group-focus-visible:bg-fg"
      />
    </div>
  );
}
