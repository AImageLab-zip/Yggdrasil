import { createContext, useContext, useEffect, useEffectEvent, useSyncExternalStore } from "react";
import type { Shortcut, ShortcutRegistry } from "./shortcuts.ts";
import type { UndoStack, UndoState } from "./undo.ts";

/**
 * The toolbar's sections, in the order they show (`ToolbarGroup`'s `section`): moving through the
 * image, a viewer's other tools, the current task's tools; then, at the toolbar's end, the layout,
 * what the image looks like, the overlays and the way back to the view it opened on.
 */
export const TOOLBAR_SECTIONS = [
  "navigate",
  "tools",
  "annotate",
  "layout",
  "view",
  "overlays",
  "reset",
] as const;
export type ToolbarSection = (typeof TOOLBAR_SECTIONS)[number];

/** The sections pushed to the toolbar's end, whatever the tools before them. */
export const TOOLBAR_END: readonly ToolbarSection[] = ["layout", "view", "overlays", "reset"];

/** What the shell offers the zones and plugins rendered inside it. */
export interface ShellContextValue {
  readonly shortcuts: ShortcutRegistry;
  readonly undo: UndoStack;
  /** Whether focus mode hides everything but the viewer and the floating tool palette. */
  readonly focusMode: boolean;
  readonly setFocusMode: (on: boolean) => void;
  /** Whether the phone layout is active: the viewer fills the screen, panels open as sheets. */
  readonly compact: boolean;
  /**
   * Closes what was opened to pick from: the worklist drawer when it is not pinned, and the
   * worklist or task sheet of the phone layout.
   */
  readonly dismissPanels: () => void;
  /**
   * The reader is on their way down the worklist (a patient's or a study's row unfolded): the
   * drawer stays open though an item is now on screen, until a pick closes it.
   */
  readonly keepWorklist: () => void;
  /**
   * Whether the workspace is in annotation mode (spec §12): answers editable, the current task's
   * tools in the toolbar. False where the page has no such mode.
   */
  readonly annotating: boolean;
  /**
   * Where `ToolbarGroup`s render, by section: the toolbar above the image, or the floating palette
   * in focus mode.
   */
  readonly toolbar: Readonly<Record<ToolbarSection, HTMLElement | null>>;
  /**
   * The tool of the page's tasks that holds the primary button (a brush, a drawing tool, smart
   * segment), if one is armed: a viewer's own tools show none selected meanwhile, and choosing one
   * puts it down (`disarm`).
   */
  readonly annotationTool: { readonly disarm: () => void } | null;
  /** Where `SidePanel`s render: in the side bar's Info panel. */
  readonly sidePanels: HTMLElement | null;
  /**
   * The side bar's panel open now (`RailPanel`): its item's ID and where its content renders;
   * null when none is open, or on a phone, where the task sheet shows everything.
   */
  readonly rail: { readonly open: string; readonly body: HTMLElement | null } | null;
  /** Annotation mode's way in and out, where the page has one (`ModeSwitch`). */
  readonly mode: {
    readonly current: "view" | "annotate" | "anonymize";
    readonly onChange: (mode: "view" | "annotate" | "anonymize") => void;
    /** Whether the switch offers Anonymize (covering parts of pictures, spec §7). */
    readonly anonymize: boolean;
    /** Why Annotate is unavailable now; it still shows, with this in its tooltip. */
    readonly closed?: string;
  } | null;
}

export const ShellContext = createContext<ShellContextValue | null>(null);

/** The surrounding `WorkspaceShell`; throws outside one. */
export function useShell(): ShellContextValue {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error("useShell needs a surrounding WorkspaceShell");
  return shell;
}

/**
 * Registers a shortcut while the calling component is mounted. A conflict throws during the
 * effect, so a plugin claiming taken keys fails loudly. `run` may change between renders without
 * re-registering.
 */
export function useShortcut(shortcut: Shortcut | null): void {
  const { shortcuts } = useShell();
  const run = useEffectEvent((event: KeyboardEvent) => shortcut?.run(event));
  const { id, keys, label, group, fallback } = shortcut ?? {};
  useEffect(() => {
    if (id === undefined || keys === undefined || label === undefined || group === undefined) {
      return;
    }
    return shortcuts.register({
      id,
      keys,
      label,
      group,
      run: (event) => run(event),
      ...(fallback && { fallback }),
    });
  }, [shortcuts, id, keys, label, group, fallback]);
}

/** The shell's undo stack and its current state. */
export function useUndo(): { readonly stack: UndoStack; readonly state: UndoState } {
  const { undo } = useShell();
  const state = useSyncExternalStore(
    (listener) => undo.subscribe(listener),
    () => undo.getState(),
  );
  return { stack: undo, state };
}

/** Every registered shortcut, kept current. */
export function useShortcutList(): readonly Shortcut[] {
  const { shortcuts } = useShell();
  return useSyncExternalStore(
    (listener) => shortcuts.subscribe(listener),
    () => shortcuts.list(),
  );
}
