/**
 * The pop-out windows (spec §12). The task panel and the tool palette move to a Document
 * Picture-in-Picture window that floats above the page, so the viewer keeps the whole browser
 * window (a second screen, a tablet beside the scanner console). The viewer and the tool palette
 * move to an ordinary browser window instead (`window.open`), which the user can resize, maximise
 * and put full screen, while the page keeps the worklist and the task panel. Where Document
 * Picture-in-Picture is missing only the viewer's window is offered.
 *
 * The zones stay in this page's React tree: each renders through a portal into a container node
 * the shell made once, and only that node moves between the page and the window. Nothing is
 * remounted (answers being typed, open sections, scroll position stay), nothing is serialized, and
 * the window holds what the page holds: DOM in memory, never a Blob or a URL (the viewer's window
 * is the opener's blank document, with no address of its own). Lock and sign-out close it
 * (`closePopOut`), and so do leaving the workspace and leaving or reloading the page.
 */
import { type ReactNode, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { UNSAFE_PortalProvider } from "react-aria";
import { createPortal } from "react-dom";
import {
  currentPopOutWindow,
  relayAnimationFrames,
  setPopOutWindow,
  watchPopOutWindow,
} from "./windows.ts";

/** The Document Picture-in-Picture API (Chromium 116+), absent from TypeScript's DOM library. */
interface DocumentPictureInPicture extends EventTarget {
  readonly window: Window | null;
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
}

function api(): DocumentPictureInPicture | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { documentPictureInPicture?: DocumentPictureInPicture })
    .documentPictureInPicture;
}

/** What goes to the window with the tool palette. */
export type PopOutKind = "tasks" | "viewer";

/** Whether this browser can open the pop-out window for `kind`. */
export function canPopOut(kind?: PopOutKind): boolean {
  const viewer = typeof window !== "undefined" && typeof window.open === "function";
  if (kind === "viewer") return viewer;
  if (kind === "tasks") return api() !== undefined;
  return viewer || api() !== undefined;
}

/** The open shells' ways to close their windows. */
const closers = new Set<() => void>();

/** Closes the pop-out window, if one is open (Lock, sign-out). */
export function closePopOut(): void {
  for (const close of [...closers]) close();
  api()?.window?.close();
}

/** The attributes of `<html>` the styles depend on: theme, language, direction. */
const ROOT_ATTRIBUTES = ["class", "lang", "dir", "data-theme", "style"];

/**
 * Keeps `target`'s stylesheets and root attributes those of `source` (the development server
 * adds and replaces style elements as files change). Returns the function that stops.
 */
function mirrorStyles(source: Document, target: Document): () => void {
  let copies: Node[] = [];
  const copyHead = () => {
    for (const node of copies) target.head.removeChild(node);
    copies = [...source.querySelectorAll('style, link[rel="stylesheet"]')].map((node) =>
      target.head.appendChild(target.importNode(node, true)),
    );
  };
  const copyRoot = () => {
    for (const name of ROOT_ATTRIBUTES) {
      const value = source.documentElement.getAttribute(name);
      if (value === null) target.documentElement.removeAttribute(name);
      else target.documentElement.setAttribute(name, value);
    }
  };
  copyHead();
  copyRoot();
  const head = new MutationObserver(copyHead);
  head.observe(source.head, { childList: true, subtree: true, characterData: true });
  const root = new MutationObserver(copyRoot);
  root.observe(source.documentElement, { attributes: true, attributeFilter: ROOT_ATTRIBUTES });
  return () => {
    head.disconnect();
    root.disconnect();
  };
}

/**
 * The open pop-out window, or null, kept current: what listens on the page's window for the
 * user's input (the process log, the session's active time) listens on this one too.
 */
export function usePopOutWindow(): Window | null {
  return useSyncExternalStore(watchPopOutWindow, currentPopOutWindow, () => null);
}

/**
 * The events Cornerstone's tools follow on the page's `document` once a drag or a key starts on a
 * viewport (`mouseDownListener`, `touchStartListener`, `keyDownListener`): while the viewer is in
 * the pop-out window they happen in the window's document instead.
 */
const FOLLOWED = ["mousemove", "mouseup", "touchmove", "touchend", "touchcancel", "keyup"] as const;

/**
 * Dispatches again on `to` (the page's document) the events of `from` (the window's) that the
 * viewers' tools follow there. Coordinates stay right: the tools measure them against the
 * viewport's element, which is in the window. Returns the function that stops.
 */
export function forwardFollowedEvents(from: Document, to: Document): () => void {
  const view = to.defaultView;
  if (!view) return () => {};
  const forward = (event: Event) => {
    try {
      if (event.type.startsWith("mouse")) {
        to.dispatchEvent(new view.MouseEvent(event.type, event as MouseEvent));
      } else if (event.type.startsWith("touch")) {
        const touch = event as TouchEvent;
        to.dispatchEvent(
          new view.TouchEvent(event.type, {
            bubbles: true,
            cancelable: true,
            touches: [...touch.touches],
            targetTouches: [...touch.targetTouches],
            changedTouches: [...touch.changedTouches],
            altKey: touch.altKey,
            ctrlKey: touch.ctrlKey,
            metaKey: touch.metaKey,
            shiftKey: touch.shiftKey,
          }),
        );
      } else {
        to.dispatchEvent(new view.KeyboardEvent(event.type, event as KeyboardEvent));
      }
    } catch {
      // A browser without touch events: nothing follows them.
    }
  };
  for (const type of FOLLOWED) from.addEventListener(type, forward, { passive: true });
  return () => {
    for (const type of FOLLOWED) from.removeEventListener(type, forward);
  };
}

export interface PopOut {
  /** The open window, or null. */
  readonly window: Window | null;
  /** What went there with the tools. */
  readonly kind: PopOutKind;
  /**
   * Opens the window for `kind`. Call it from a press, synchronously: browsers open a window
   * only on the user's gesture. `blocked` runs when the browser refused (a popup blocker).
   */
  readonly open: (
    kind: PopOutKind,
    size: { width: number; height: number; left?: number; top?: number },
    title: string,
    blocked: () => void,
  ) => void;
  readonly close: () => void;
}

/** How often the page checks whether the user closed the viewer's window. */
const CLOSED_CHECK_MS = 500;

/** The viewer window's features: an ordinary popup window, resizable, at `size`. */
export function windowFeatures(size: {
  width: number;
  height: number;
  left?: number;
  top?: number;
}): string {
  const features = [
    "popup=yes",
    `width=${Math.round(size.width)}`,
    `height=${Math.round(size.height)}`,
    ...(size.left === undefined ? [] : [`left=${Math.round(size.left)}`]),
    ...(size.top === undefined ? [] : [`top=${Math.round(size.top)}`]),
  ];
  return features.join(",");
}

/** The shell's pop-out window: one at a time, closed when the shell unmounts. */
export function usePopOut(): PopOut {
  const [state, setState] = useState<{ window: Window; kind: PopOutKind } | null>(null);
  const close = useCallback(() => setState(null), []);
  useEffect(() => {
    if (!state) return;
    const { window: child, kind } = state;
    const stop = mirrorStyles(document, child.document);
    setPopOutWindow(child);
    closers.add(close);
    // The user closed it (or reloaded it, or a Lock did): the zones go back to the page.
    child.addEventListener("pagehide", close);
    // The page goes (another address, a reload): the window goes with it.
    const leave = () => child.close();
    window.addEventListener("pagehide", leave);
    // The viewer's window may cover the page: its frames keep the viewer drawing.
    const relay = kind === "viewer" ? relayAnimationFrames(window, child) : undefined;
    // An ordinary window closed by the user does not always say so before it goes.
    const check =
      kind === "viewer"
        ? setInterval(() => {
            if (child.closed) close();
          }, CLOSED_CHECK_MS)
        : undefined;
    return () => {
      stop();
      relay?.();
      clearInterval(check);
      closers.delete(close);
      setPopOutWindow(null);
      window.removeEventListener("pagehide", leave);
      try {
        child.removeEventListener("pagehide", close);
      } catch {
        // Gone already.
      }
      child.close();
    };
  }, [state, close]);
  return {
    window: state?.window ?? null,
    kind: state?.kind ?? "tasks",
    open: (kind, size, title, blocked) => {
      const ready = (opened: Window) => {
        opened.document.title = title;
        opened.document.body.className = "bg-surface text-fg";
        setState({ window: opened, kind });
      };
      if (kind === "viewer") {
        // Opened here, in the press, or the popup blocker refuses it.
        const opened = window.open("", "_blank", windowFeatures(size));
        if (opened) ready(opened);
        else blocked();
        return;
      }
      const pip = api();
      if (!pip) return blocked();
      pip.requestWindow({ width: size.width, height: size.height }).then(ready, blocked);
    },
    close,
  };
}

/**
 * A zone's container node, made once for the shell's lifetime: what portals into it survives
 * moving between the page and the pop-out window.
 */
export function useZoneNode(className: string): HTMLDivElement {
  const [node] = useState(() => document.createElement("div"));
  node.className = className;
  return node;
}

/**
 * Holds `node` where this placeholder is rendered (the page, or the pop-out window). The node
 * moves in as the placeholder is attached, before the effects of what renders into it: a viewer
 * measures and enables its element in a document, never in a detached node.
 */
export function ZoneSlot({
  node,
  className,
  ...rest
}: { node: HTMLElement; className?: string } & Record<`data-${string}`, string | undefined>) {
  const hold = useCallback(
    (slot: HTMLDivElement | null) => {
      if (slot && node.parentNode !== slot) slot.appendChild(node);
    },
    [node],
  );
  return <div ref={hold} className={className} {...rest} />;
}

/**
 * Renders `children` into `node`, with React Aria's overlays (popovers, menus, tooltips) in the
 * document that holds it: the page's body, or the pop-out window's.
 */
export function Zone({
  node,
  popOut,
  host,
  children,
}: {
  node: HTMLElement;
  popOut: Window | null;
  /** Where the page's overlays go (the workspace's dark theme), else the page's body. */
  host?: HTMLElement | null;
  children: ReactNode;
}) {
  return createPortal(
    <UNSAFE_PortalProvider getContainer={() => popOut?.document.body ?? host ?? document.body}>
      {children}
    </UNSAFE_PortalProvider>,
    node,
  );
}

/**
 * The pop-out window's layout: the tool palette above the task panel, or above the viewer (on the
 * dark canvas, as on the page).
 */
export function PopOutWindow({
  popOut,
  toolbar,
  content,
  kind,
  label,
}: {
  popOut: Window;
  toolbar: HTMLElement;
  /** The task panel's zone node, or the viewer's. */
  content: HTMLElement;
  kind: "tasks" | "viewer";
  label: string;
}) {
  const Content = kind === "viewer" ? "main" : "section";
  // The window is the workspace's reading room too: dark, its overlays included.
  useEffect(() => {
    popOut.document.body.setAttribute("data-theme", "dark");
  }, [popOut]);
  return createPortal(
    <div
      data-theme="dark"
      className="flex h-dvh flex-col bg-canvas text-fg"
      data-guide="pop-out-window"
      data-pop-out={kind}
    >
      <div className="shrink-0 bg-surface">
        <ZoneSlot node={toolbar} />
      </div>
      <Content
        aria-label={label}
        {...(kind === "viewer" && { "data-theme": "dark" })}
        className={
          kind === "viewer"
            ? "relative flex min-h-0 flex-1 flex-col bg-ink-950"
            : "min-h-0 flex-1 overflow-y-auto"
        }
      >
        <ZoneSlot node={content} className={kind === "viewer" ? "contents" : undefined} />
      </Content>
    </div>,
    popOut.document.body,
  );
}
