/**
 * The texts over an image, kept quiet: the image comes first. A view always shows its orientation
 * letters, its position and its plane's cell, small and muted. The rest is detail (thickness and
 * zoom, the window, the scale bar, the plane's name): hidden until the pointer is over the view or
 * the view has the keyboard focus, for a moment after its value changes, and always while the
 * reader keeps "details" on, a preference of this device.
 *
 * A hidden detail stays in the page (opacity only), so it holds its place, a screen reader still
 * reads it, and nothing moves when it appears.
 */
import { type HTMLAttributes, useEffect, useRef, useState, useSyncExternalStore } from "react";

/** Where this device keeps the "details" choice: "on", or absent (the default, off). */
export const VIEWER_DETAILS_KEY = "ygg.viewer.details";

/** How long a detail stays after its value changed, in milliseconds. */
export const DETAIL_LINGER_MS = 1500;

const listeners = new Set<() => void>();

function read(): boolean {
  // Outside a browser (a test in Node) there is no choice to read.
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(VIEWER_DETAILS_KEY) === "on";
  } catch {
    return false;
  }
}

let details = read();

function apply(next: boolean): void {
  if (next === details) return;
  details = next;
  for (const listener of listeners) listener();
}

// Another tab's choice reaches this one.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === VIEWER_DETAILS_KEY) apply(read());
  });
}

/** Whether every view shows its details all the time. */
export function viewerDetails(): boolean {
  return details;
}

export function setViewerDetails(next: boolean): void {
  if (next === details) return;
  try {
    if (next) localStorage.setItem(VIEWER_DETAILS_KEY, "on");
    else localStorage.removeItem(VIEWER_DETAILS_KEY);
  } catch {
    // Storage refused (a private window): the choice lasts for this page's life.
  }
  apply(next);
}

/** Turns the details on or off, for a menu item or a shortcut. */
export function toggleViewerDetails(): void {
  setViewerDetails(!details);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** The "details" choice, kept current. */
export function useViewerDetails(): boolean {
  return useSyncExternalStore(subscribe, viewerDetails, viewerDetails);
}

/**
 * Whether a detail whose value is `value` shows whatever the pointer does: always while "details"
 * is on, and for `DETAIL_LINGER_MS` after `value` changed. A value that arrives (from undefined,
 * as a view opens) is not a change.
 */
export function useDetailShown(value?: string | number | undefined): boolean {
  const always = useViewerDetails();
  const [changed, setChanged] = useState(false);
  const previous = useRef(value);
  useEffect(() => {
    const before = previous.current;
    previous.current = value;
    if (before === undefined || value === undefined || before === value) {
      setChanged(false);
      return;
    }
    setChanged(true);
    const timer = setTimeout(() => setChanged(false), DETAIL_LINGER_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return always || changed;
}

/** On a view's element: its details follow its pointer and its keyboard focus. */
export const OVERLAY_VIEW = "group/view";

const OVER_IMAGE = "pointer-events-none absolute [text-shadow:0_0_1px_black,0_0_2px_black]";
/** A readout over the image: no box behind it, legible on bright anatomy by its shadow. */
export const OVERLAY_TEXT = `${OVER_IMAGE} font-mono text-xs text-white/85`;
/** A text that is always there (an orientation letter): smaller and muted. */
export const OVERLAY_QUIET = `${OVER_IMAGE} font-mono text-[11px] leading-4 text-white/60`;

const DETAIL =
  "opacity-0 transition-opacity duration-100 ease-out motion-reduce:transition-none group-hover/view:opacity-100 group-focus-visible/view:opacity-100 data-[detail=on]:opacity-100";

/**
 * A detail of a view marked `OVERLAY_VIEW`. `value` is what it reads, when a change of it is
 * worth a moment on screen (the zoom, the window); leave it out for a text that never changes.
 */
export function OverlayDetail({
  value,
  className,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { value?: string | number | undefined }) {
  const shown = useDetailShown(value);
  return (
    <div
      {...rest}
      className={className ? `${DETAIL} ${className}` : DETAIL}
      data-detail={shown ? "on" : "off"}
    />
  );
}

/**
 * A view's position among its slices or images, always there: `45 / 89` in the pixel font. The
 * sentence (`label`, "Slice 45 of 89") is its text for screen readers and for whoever reads the
 * element's text; the short form is drawn from an attribute, so it is not said twice. A single
 * image draws no short form (`1 / 1` says nothing).
 */
export function OverlayPosition({
  label,
  index,
  count,
  ...rest
}: HTMLAttributes<HTMLParagraphElement> & { label: string; index: number; count: number }) {
  return (
    <p
      {...rest}
      className="whitespace-nowrap font-pixel text-sm leading-4 text-white/65 tabular-nums"
    >
      <span className="sr-only">{label}</span>
      {/* A single image has no place to tell: nothing is drawn over it. */}
      {count > 1 && (
        <span
          aria-hidden="true"
          className="before:content-[attr(data-compact)]"
          data-compact={`${index} / ${count}`}
        />
      )}
    </p>
  );
}
