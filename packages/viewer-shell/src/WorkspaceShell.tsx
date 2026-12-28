/**
 * The annotation workspace (spec §12): a short top bar, then, at the start edge, the worklist in
 * view mode and the work column (the open item's tasks) in annotation mode, one in the other's
 * place and at its width, the viewer on the dark canvas under its toolbar (one row of icons, each
 * named by its tooltip, wrapping onto another row where they do not fit), and the side bar
 * (`rail.tsx`) with its panels. In view mode the worklist stays while items are picked, until the
 * reader hides it (kept by the browser). Beside the work column it is a drawer over the start edge:
 * it opens from the top bar, closes once an item is picked, and can be pinned open. `F` hides
 * everything but the viewer and a floating tool palette; on phones the viewer fills the screen and
 * the panels open as bottom sheets. Annotation mode is the header's View | Annotate (`Shift+A`; `Esc` leaves). The top bar's More menu holds
 * what is not needed at every moment: the keyboard shortcuts, focus mode, pop out (`popout.tsx`),
 * the guide and the page's own entries. The shell never assumes a rendering library: viewers come
 * from modality plugins (`ViewerSlot`).
 */
import { Button, cn, Dialog, IconButton, Menu, MenuItem, MenuTrigger, Sheet } from "@yggdrasil/ui";
import {
  CircleHelp,
  Ellipsis,
  Info,
  Keyboard,
  ListTree,
  Maximize2,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
  PictureInPicture,
  PictureInPicture2,
  Pin,
  PinOff,
  Redo2,
  SquareCheckBig,
  Undo2,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { UNSAFE_PortalProvider } from "react-aria";
import { Group, Toolbar } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { CheatSheet } from "./CheatSheet.tsx";
import {
  ShellContext,
  type ShellContextValue,
  TOOLBAR_END,
  TOOLBAR_SECTIONS,
  type ToolbarSection,
  useShell,
  useShortcut,
  useUndo,
} from "./context.ts";
import { COMPACT_QUERY, NARROW_QUERY, useMediaQuery } from "./media.ts";
import {
  PanelHandle,
  START_WIDTH,
  usePanelWidth,
  useStoredChoice,
  WORKLIST_KEY,
  WORKLIST_PIN_KEY,
  WORKLIST_WIDTH,
} from "./panels.tsx";
import {
  canPopOut,
  forwardFollowedEvents,
  PopOutWindow,
  usePopOut,
  useZoneNode,
  Zone,
  ZoneSlot,
} from "./popout.tsx";
import { Rail, type RailProps } from "./rail.tsx";
import { ShortcutRegistry } from "./shortcuts.ts";
import { TOOLBAR_GROUP_CLASSES } from "./slots.tsx";
import { KeyCaps, ToolAction, ToolButton, useShortcutKeys } from "./ToolButton.tsx";
import { UndoStack } from "./undo.ts";

const messages = defineMessages({
  worklist: { id: "viewerShell.worklist", defaultMessage: "Worklist" },
  tasks: { id: "viewerShell.tasks", defaultMessage: "Tasks" },
  details: { id: "viewerShell.details", defaultMessage: "Item details" },
  viewer: { id: "viewerShell.viewer", defaultMessage: "Viewer" },
  toolbar: { id: "viewerShell.toolbar", defaultMessage: "Viewer tools" },
  showWorklist: { id: "viewerShell.showWorklist", defaultMessage: "Show the worklist" },
  hideWorklist: { id: "viewerShell.hideWorklist", defaultMessage: "Hide the worklist" },
  toggleWorklist: { id: "viewerShell.toggleWorklist", defaultMessage: "Worklist on or off" },
  pinWorklist: { id: "viewerShell.pinWorklist", defaultMessage: "Keep the worklist open" },
  pinnedNote: {
    id: "viewerShell.pinnedNote",
    defaultMessage: "On: it stays beside the tasks. Off: it closes once you pick an item.",
  },
  closeWorklist: { id: "viewerShell.closeWorklist", defaultMessage: "Close the worklist" },
  showTasks: { id: "viewerShell.showTasks", defaultMessage: "Show the task panel" },
  hideTasks: { id: "viewerShell.hideTasks", defaultMessage: "Hide the task panel" },
  resizeWorklist: { id: "viewerShell.resizeWorklist", defaultMessage: "Worklist width" },
  popOutGroup: { id: "viewerShell.popOutGroup", defaultMessage: "Pop out" },
  popOutMenu: { id: "viewerShell.popOutMenu", defaultMessage: "Pop out" },
  resizeTasks: { id: "viewerShell.resizeTasks", defaultMessage: "Task panel width" },
  focusMode: { id: "viewerShell.focusMode", defaultMessage: "Focus mode" },
  more: { id: "viewerShell.more", defaultMessage: "More" },
  exitFocusMode: { id: "viewerShell.exitFocusMode", defaultMessage: "Exit focus mode" },
  shortcuts: { id: "viewerShell.shortcuts", defaultMessage: "Keyboard shortcuts" },
  guide: { id: "viewerShell.guide", defaultMessage: "Guide" },
  history: { id: "viewerShell.history", defaultMessage: "History" },
  undo: { id: "viewerShell.undo", defaultMessage: "Undo" },
  redo: { id: "viewerShell.redo", defaultMessage: "Redo" },
  workspaceGroup: { id: "viewerShell.group.workspace", defaultMessage: "Workspace" },
  toggleFocusMode: { id: "viewerShell.toggleFocusMode", defaultMessage: "Focus mode on or off" },
  showShortcuts: { id: "viewerShell.showShortcuts", defaultMessage: "Show keyboard shortcuts" },
  enterAnonymize: {
    id: "viewerShell.enterAnonymize",
    defaultMessage: "Anonymize this picture",
  },
  exitAnonymize: { id: "viewerShell.exitAnonymize", defaultMessage: "Leave Anonymize" },
  exitAnnotateLabel: {
    id: "viewerShell.exitAnnotateLabel",
    defaultMessage: "Exit annotation mode",
  },
  enterAnnotate: { id: "viewerShell.enterAnnotate", defaultMessage: "Enter annotation mode" },
  popOut: { id: "viewerShell.popOut", defaultMessage: "Pop out panel" },
  popIn: { id: "viewerShell.popIn", defaultMessage: "Dock panel" },
  popOutTitle: { id: "viewerShell.popOutTitle", defaultMessage: "Tasks and tools" },
  popOutViewer: { id: "viewerShell.popOutViewer", defaultMessage: "Pop out the viewer" },
  popInViewer: { id: "viewerShell.popInViewer", defaultMessage: "Put the viewer back" },
  viewerAway: {
    id: "viewerShell.viewerAway",
    defaultMessage: "Viewer is in the pop-out window.",
  },
  popOutBlocked: {
    id: "viewerShell.popOutBlocked",
    defaultMessage: "The browser blocked the window. Allow pop-ups for this site and try again.",
  },
});

const undoThis = defineMessage<{ label: string }>({
  id: "viewerShell.undoThis",
  defaultMessage: "Undo: {label}",
});
const redoThis = defineMessage<{ label: string }>({
  id: "viewerShell.redoThis",
  defaultMessage: "Redo: {label}",
});

export interface WorkspaceShellProps {
  /**
   * The top bar's content, between the worklist toggle and the More menu: what is open, then the
   * page's own controls (the sync state, the mode switch, "Next item").
   */
  header: ReactNode;
  /** A notice under the top bar, across the page (a demo project's to its visitors). */
  notice?: ReactNode;
  /**
   * The worklist: docked at the start edge, where the reader shows or hides it; beside a work
   * column, a drawer there unless pinned.
   */
  worklist: ReactNode;
  /**
   * The task panel, in the work column (in a sheet on a phone). Mounted throughout (hidden when
   * the column is), so what it renders into the side bar (`RailPanel`) comes from it too.
   */
  taskPanel: ReactNode;
  /**
   * Whether the work column shows, in the worklist's place: annotation mode, on an item with
   * tasks for this member. Left out, it shows throughout annotation mode.
   */
  work?: boolean;
  /**
   * Nothing is open: the worklist shows, docked, whatever the reader's choice, until something
   * is.
   */
  needsItem?: boolean;
  /**
   * The page's own entries of the top bar's More menu (`MenuItem`s and `MenuSection`s, each with
   * its `onAction`), after the shell's: the assistant, the account.
   */
  menu?: ReactNode;
  /** The side bar's items and the panel open (`rail.tsx`); none, no side bar. */
  rail?: RailProps;
  /**
   * Where the work stands (the sync state, the task progress), kept on screen in focus mode, in
   * the floating toolbar, when the top bar and the panels are hidden.
   */
  focusStatus?: ReactNode;
  /** The viewer area, on the dark canvas. */
  children: ReactNode;
  /** Starts the page's guide. Without it, Guide opens the keyboard shortcuts. */
  onGuide?: () => void;
  /** The page's tour is still to be taken: the More button shows a dot. */
  guideUntaken?: boolean;
  /**
   * Shows a short message to the user (the app's toasts): a pop-out window the browser blocked.
   * Without it, the message shows under the top bar.
   */
  onNotice?: (notice: { title: string; tone: "error" }) => void;
  /** The undo stack is cleared whenever this changes (for example, the item on screen). */
  undoScope?: string;
  /** The page's own undo stack, when code outside the shell pushes to it too; else the shell's. */
  undo?: UndoStack;
  /**
   * Inside another page (the setup wizard's preview): the shell fills its container rather
   * than the window, takes keys only while the focus is inside it, uses no landmarks (the page has
   * its own) and has no Guide entry (the page's covers it). It lays out by its own width: its
   * worklist stays docked, but under 1024 px it is a drawer that starts closed and the work column
   * takes about a third of the width, so the image keeps the rest; under 520 px it is laid out as
   * on a phone (the image alone, the worklist and the tasks in sheets).
   */
  embedded?: boolean;
  /**
   * Annotation mode (spec §12), where the page has one: whether it is on, and the way in and out.
   * Without it there is no Annotate button.
   */
  annotate?: {
    readonly active: boolean;
    readonly onChange: (active: boolean) => void;
    /**
     * Escape's last step before it leaves: puts down what the page has armed that no shortcut of
     * its own cancels (a brush). Returns whether it did, in which case Escape stays.
     */
    readonly cancel?: () => boolean;
    /** The tool of the page's tasks armed now, which holds the primary button; null for none. */
    readonly tool?: { readonly disarm: () => void } | null;
    /**
     * Why annotation is closed now (a read-only or archived project), for a member who would
     * annotate otherwise: Annotate shows, unavailable, with this reason in its tooltip.
     */
    readonly closed?: string;
    /**
     * The mode in which parts of the picture are covered (spec §7), where the project has it: a
     * third choice of the switch. While it is on, `active` is not; Escape leaves it as it leaves
     * annotation mode, after `cancel`.
     */
    readonly anonymize?: {
      readonly active: boolean;
      readonly onChange: (active: boolean) => void;
    };
  };
}

/** Undo and redo, the toolbar's first group. */
function History() {
  const intl = useIntl();
  const { stack, state } = useUndo();
  return (
    <Group
      aria-label={intl.formatMessage(messages.history)}
      className={cn(TOOLBAR_GROUP_CLASSES, "ps-0 before:hidden")}
    >
      <ToolAction
        icon={Undo2}
        label={
          state.undoLabel === undefined
            ? intl.formatMessage(messages.undo)
            : intl.formatMessage(undoThis, { label: state.undoLabel })
        }
        shortcut="shell.undo"
        isDisabled={!state.canUndo}
        onPress={() => stack.undo()}
        data-guide="undo"
      />
      <ToolAction
        icon={Redo2}
        label={
          state.redoLabel === undefined
            ? intl.formatMessage(messages.redo)
            : intl.formatMessage(redoThis, { label: state.redoLabel })
        }
        shortcut="shell.redo"
        isDisabled={!state.canRedo}
        onPress={() => stack.redo()}
        data-guide="redo"
      />
    </Group>
  );
}

/** The shell's own shortcuts. */
function ShellShortcuts({
  onCheatSheet,
  onWorklist,
  annotate,
  popOut,
}: {
  onCheatSheet: () => void;
  /** Opens or closes the worklist; none where it cannot be closed (nothing open, a phone). */
  onWorklist: (() => void) | null;
  annotate: WorkspaceShellProps["annotate"];
  popOut: Window | null;
}) {
  const intl = useIntl();
  const { undo, focusMode, setFocusMode } = useShell();
  const group = intl.formatMessage(messages.workspaceGroup);
  // `A` alone shows the axial plane in the volume viewer: Shift+A (a capital A) annotates.
  useShortcut(
    annotate && !annotate.active && annotate.closed === undefined
      ? {
          id: "shell.annotate",
          keys: "shift+a",
          label: intl.formatMessage(messages.enterAnnotate),
          group,
          run: () => annotate.onChange(true),
        }
      : null,
  );
  const anonymize = annotate?.anonymize;
  useShortcut(
    anonymize && !anonymize.active
      ? {
          id: "shell.anonymize",
          keys: "shift+x",
          label: intl.formatMessage(messages.enterAnonymize),
          group,
          run: () => anonymize.onChange(true),
        }
      : null,
  );
  // Escape cancels what the tools have in progress first (a shape, a selection); then it leaves.
  useShortcut(
    annotate && (annotate.active || anonymize?.active)
      ? {
          id: "shell.exit-annotate",
          keys: "escape",
          label: intl.formatMessage(
            annotate.active ? messages.exitAnnotateLabel : messages.exitAnonymize,
          ),
          group,
          run: () => {
            // An open popover or dialog keeps Escape, even when the focus has left it.
            const dialogs = '[role="dialog"], [role="alertdialog"]';
            if (document.querySelector(dialogs) || popOut?.document.querySelector(dialogs)) {
              return false;
            }
            if (annotate.cancel?.()) return;
            if (annotate.active) annotate.onChange(false);
            else anonymize?.onChange(false);
          },
          fallback: true,
        }
      : null,
  );
  useShortcut(
    onWorklist
      ? {
          id: "shell.worklist",
          keys: "t",
          label: intl.formatMessage(messages.toggleWorklist),
          group,
          run: onWorklist,
        }
      : null,
  );
  useShortcut({
    id: "shell.focus-mode",
    keys: "f",
    label: intl.formatMessage(messages.toggleFocusMode),
    group,
    run: () => setFocusMode(!focusMode),
  });
  useShortcut({
    id: "shell.shortcuts",
    keys: "?",
    label: intl.formatMessage(messages.showShortcuts),
    group,
    run: onCheatSheet,
  });
  useShortcut({
    id: "shell.undo",
    keys: "mod+z",
    label: intl.formatMessage(messages.undo),
    group,
    run: () => undo.undo(),
  });
  useShortcut({
    id: "shell.redo",
    keys: "mod+shift+z",
    label: intl.formatMessage(messages.redo),
    group,
    run: () => undo.redo(),
  });
  return null;
}

/** A More menu entry's key, at its end. */
function MenuKey({ shortcut }: { shortcut: string }) {
  const keys = useShortcutKeys(shortcut);
  return keys ? <KeyCaps keys={keys} className="ms-auto ps-4 text-fg-muted" /> : null;
}

type SheetId = "worklist" | "tasks";

/** The viewer window's smallest opening size in CSS pixels (the user resizes it at will). */
const VIEWER_POP_OUT_MIN = { width: 480, height: 360 };
/** The height of the toolbar above the viewer in its window: one row of 36 px tool buttons. */
const POP_OUT_TOOLBAR_HEIGHT = 41;

/**
 * Scrolls a control that takes focus wholly into view in a scrolling bar: browsers leave a partly
 * shown one where it is. A ref callback (with its cleanup).
 */
function revealFocused(element: HTMLElement | null) {
  if (!element) return;
  const reveal = (event: FocusEvent) => {
    if (event.target instanceof Element) {
      event.target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  };
  element.addEventListener("focusin", reveal);
  return () => element.removeEventListener("focusin", reveal);
}

/** The sections before the toolbar's end. */
const TOOLBAR_START = TOOLBAR_SECTIONS.filter((section) => !TOOLBAR_END.includes(section));

/**
 * An embedded shell narrower than this lays out as a tablet's does (its worklist a drawer that
 * starts closed), and its work column takes a share of its width, so the image keeps most of it.
 */
const EMBEDDED_NARROW = 1024;
/** Narrower still, it lays out as a phone's: the image alone, the panels in sheets. */
const EMBEDDED_PHONE = 520;
/** The work column of a narrow embedded shell: this share of its width, within these bounds. */
const EMBEDDED_TASKS = { share: 0.36, min: 240 } as const;

export function WorkspaceShell({
  header,
  notice,
  worklist,
  taskPanel,
  work,
  needsItem = false,
  menu,
  children,
  onGuide,
  guideUntaken = false,
  undoScope,
  undo: pageUndo,
  embedded = false,
  annotate,
  rail,
  focusStatus,
  onNotice,
}: WorkspaceShellProps) {
  const intl = useIntl();
  // An embedded shell lays out by its own width rather than the window's: the setup wizard's
  // preview sits beside the conversation, far narrower than the window around it.
  const [boxWidth, setBoxWidth] = useState<number | null>(null);
  const tinyBox = embedded && boxWidth !== null && boxWidth < EMBEDDED_PHONE;
  const compact = useMediaQuery(COMPACT_QUERY) || tinyBox;
  const [shortcuts] = useState(() => new ShortcutRegistry());
  const [ownUndo] = useState(() => new UndoStack());
  const undo = pageUndo ?? ownUndo;
  const [focusMode, setFocusMode] = useState(false);
  // On a tablet in portrait the worklist is a drawer only (docked it left the viewer too little
  // width), and it starts closed.
  const narrow = useMediaQuery(NARROW_QUERY);
  // The reader's choices, kept by this browser: the worklist hidden in view mode, and pinned
  // open beside the work column.
  const [listChoice, setListChoice] = useStoredChoice(WORKLIST_KEY, LIST_CHOICES);
  const [pinChoice, setPinChoice] = useStoredChoice(WORKLIST_PIN_KEY, PIN_CHOICES);
  // The worklist opened or closed by hand, and whether it was docked then: a choice made on the
  // docked worklist says nothing of the drawer, and the other way round.
  const [asked, setAsked] = useState<{ open: boolean; pinned: boolean } | null>(null);
  const [tasksOpen, setTasksOpen] = useState(true);
  const [worklistWidth, setWorklistWidth] = usePanelWidth(WORKLIST_WIDTH);
  const [startWidth, setStartWidth] = usePanelWidth(START_WIDTH);
  const [railBody, setRailBody] = useState<HTMLElement | null>(null);
  const [sheet, setSheet] = useState<SheetId | null>(null);
  const [cheatSheet, setCheatSheet] = useState(false);
  const [toolbar, setToolbar] = useState<Record<ToolbarSection, HTMLElement | null>>(
    () =>
      Object.fromEntries(TOOLBAR_SECTIONS.map((section) => [section, null])) as Record<
        ToolbarSection,
        HTMLElement | null
      >,
  );
  // One stable ref per section, so the slots are set once rather than on every render.
  const sectionRefs = useMemo(
    () =>
      Object.fromEntries(
        TOOLBAR_SECTIONS.map((section) => [
          section,
          (node: HTMLElement | null) =>
            setToolbar((before) =>
              before[section] === node ? before : { ...before, [section]: node },
            ),
        ]),
      ) as Record<ToolbarSection, (node: HTMLElement | null) => void>,
    [],
  );
  const [sidePanels, setSidePanels] = useState<HTMLElement | null>(null);
  const worklistId = useId();
  const worklistTitleId = useId();
  const tasksId = useId();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const drawer = useRef<HTMLElement | null>(null);
  const [portalHost, setPortalHost] = useState<HTMLDivElement | null>(null);
  const [poppable] = useState(() => ({
    tasks: canPopOut("tasks"),
    viewer: canPopOut("viewer"),
  }));
  const popOut = usePopOut();
  // What went to the pop-out window with the tools: the task panel, or the viewer.
  const poppedKind = popOut.kind;
  const [blocked, setBlocked] = useState(false);
  const popped = popOut.window !== null;
  const tasksAway = popped && poppedKind === "tasks";
  const viewerAway = popped && poppedKind === "viewer";
  // The zones that can move to the pop-out window (`display: contents`: the layout is the page's).
  const toolbarNode = useZoneNode("contents");
  const tasksNode = useZoneNode("contents");
  const viewerNode = useZoneNode("relative min-h-0 flex-1 overflow-hidden");
  // The viewers' tools follow drags and keys on the page's document: the window's go there too.
  useEffect(() => {
    if (!viewerAway || !popOut.window) return;
    return forwardFollowedEvents(popOut.window.document, document);
  }, [viewerAway, popOut.window]);

  useEffect(() => {
    // Keys typed in the pop-out window reach the shortcuts too.
    const targets: (Window | HTMLElement | null)[] = embedded ? [root] : [window, popOut.window];
    const onKeyDown = (event: Event) => shortcuts.handle(event as KeyboardEvent);
    for (const target of targets) target?.addEventListener("keydown", onKeyDown);
    return () => {
      for (const target of targets) target?.removeEventListener("keydown", onKeyDown);
    };
  }, [shortcuts, embedded, root, popOut.window]);
  // Landmarks belong to the page around an embedded shell.
  const Main = embedded ? "section" : "main";
  const Aside = embedded ? "section" : "aside";
  const annotating = annotate?.active === true;
  const anonymizing = annotate?.anonymize?.active === true;
  const current: "view" | "annotate" | "anonymize" = annotating
    ? "annotate"
    : anonymizing
      ? "anonymize"
      : "view";
  const workOffered = work ?? current !== "view";
  const tasksShown = workOffered && !focusMode && tasksOpen && !tasksAway;
  useLayoutEffect(() => {
    if (!embedded || !root) return;
    // A box not laid out yet (or not at all, as in jsdom) measures 0: its width is unknown.
    const measure = () => setBoxWidth(root.getBoundingClientRect().width || null);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [embedded, root]);
  const narrowBox = embedded && boxWidth !== null && boxWidth < EMBEDDED_NARROW;
  const tasksWidth =
    narrowBox && boxWidth !== null
      ? Math.min(
          startWidth,
          Math.max(EMBEDDED_TASKS.min, Math.round(boxWidth * EMBEDDED_TASKS.share)),
        )
      : startWidth;
  // The worklist docks where there is no work column (view mode, or nothing open), and beside one
  // when the reader pinned it. Below `lg` it is a drawer. An embedded shell keeps it docked,
  // unless it is narrow itself.
  const pinnedOpen = pinChoice === "pinned";
  const pinned = needsItem || (embedded ? !narrowBox : !narrow && (!workOffered || pinnedOpen));
  // In the work column's place it stays while items are picked, until the reader hides it.
  const stays = pinned && !workOffered && !needsItem && !embedded;
  const inColumn = pinned && !workOffered && !embedded;
  const worklistAsked = asked && asked.pinned === pinned ? asked.open : null;
  // An embedded preview may have no worklist to show: then there is none, nor its toggle.
  const hasWorklist = worklist !== undefined && worklist !== null && worklist !== false;
  const worklistShown =
    hasWorklist &&
    !focusMode &&
    (needsItem || (worklistAsked ?? (stays ? listChoice !== "hidden" : pinned)));
  const worklistOver = worklistShown && !pinned;
  const showWorklist = (open: boolean) => {
    // The focus goes back to the worklist's toggle rather than nowhere.
    if (!open && drawer.current?.contains(document.activeElement)) {
      root?.querySelector<HTMLElement>('[data-guide="toggle-worklist"]')?.focus();
    }
    setAsked({ open, pinned });
    if (stays) setListChoice(open ? "shown" : "hidden");
  };
  const closeWorklist = () => showWorklist(false);
  // Shown because nothing was open, the list stays on the pick, though it was hidden last time.
  useEffect(() => {
    if (needsItem) setAsked({ open: true, pinned: true });
  }, [needsItem]);
  // The drawer takes the focus as it opens, so the keyboard is in it and Escape closes it.
  useEffect(() => {
    if (worklistOver) drawer.current?.focus();
  }, [worklistOver]);
  // A press outside the drawer closes it and still does what it was for (a tile of the patient
  // overview, a tool): nothing lies over the page to swallow it. Presses in what the drawer
  // opened (a filter's list, in the overlays' host) and on its own toggle are its own.
  useEffect(() => {
    if (!worklistOver) return;
    const onPress = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (drawer.current?.parentElement?.contains(target) || portalHost?.contains(target)) return;
      if (target.closest('[data-guide="toggle-worklist"]')) return;
      setAsked({ open: false, pinned: false });
    };
    document.addEventListener("pointerdown", onPress, true);
    return () => document.removeEventListener("pointerdown", onPress, true);
  }, [worklistOver, portalHost]);
  const railShown = !compact && !focusMode && rail !== undefined;
  const annotationTool = (current !== "view" && annotate?.tool) || null;
  const railOpen = railShown && rail?.open ? { open: rail.open, body: railBody } : null;
  const onModeChange = annotate?.onChange;
  const closed = annotate?.closed;
  const onAnonymize = annotate?.anonymize?.onChange;
  const mode = useMemo(
    () =>
      onModeChange
        ? {
            current,
            onChange: (next: "view" | "annotate" | "anonymize") => {
              if (next === "anonymize") onAnonymize?.(true);
              else if (next === "annotate") onModeChange(true);
              else if (current === "anonymize") onAnonymize?.(false);
              else onModeChange(false);
            },
            anonymize: onAnonymize !== undefined,
            ...(closed !== undefined && { closed }),
          }
        : null,
    [onModeChange, onAnonymize, closed, current],
  );
  // The tools float over the image in focus mode; elsewhere they are a row above it.
  const palette = focusMode && !popped;

  // What was opened or closed by hand is a mode's own.
  useLayoutEffect(() => setAsked(null), [current]);
  // Changed by its key, the mode can take away what holds the focus (a row of the worklist, a
  // task's control): the focus then goes to the mode switch rather than nowhere.
  const focused = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const before = focused.current;
    focused.current = null;
    if (!before || before === document.body) return;
    if (before.isConnected && !before.closest("[hidden]")) return;
    root?.querySelector<HTMLElement>(`[data-guide="${current}-mode"]`)?.focus();
  }, [current]);
  const annotateByKey = annotate && {
    ...annotate,
    onChange: (active: boolean) => {
      focused.current = document.activeElement;
      annotate.onChange(active);
    },
    ...(annotate.anonymize && {
      anonymize: {
        active: anonymizing,
        onChange: (active: boolean) => {
          focused.current = document.activeElement;
          annotate.anonymize?.onChange(active);
        },
      },
    }),
  };

  // The task panel's pop-out window belongs to annotation mode: leaving it brings the panel back.
  useEffect(() => {
    if (!annotating && tasksAway) popOut.close();
  }, [annotating, tasksAway]);

  // A new scope (another item on screen) clears the stack.
  useEffect(() => undo.clear(), [undo, undoScope]);

  const value = useMemo<ShellContextValue>(
    () => ({
      shortcuts,
      undo,
      focusMode,
      setFocusMode,
      compact,
      annotating,
      dismissPanels: () => {
        setSheet(null);
        // The drawer closes once an item is picked; a docked worklist stays.
        setAsked((before) => (before?.pinned ? before : null));
      },
      // The drawer's own state: a docked worklist is untouched, and stays as it is.
      keepWorklist: () => setAsked({ open: true, pinned: false }),
      toolbar,
      sidePanels,
      annotationTool,
      rail: railOpen,
      mode,
    }),
    [
      shortcuts,
      undo,
      focusMode,
      compact,
      annotating,
      toolbar,
      sidePanels,
      annotationTool,
      railOpen?.open,
      railOpen?.body,
      mode,
    ],
  );

  // Plugins' side panels (layers, presets, measurements): in the task sheet on a phone, else
  // under the side bar's first panel; hidden while annotating.
  const sidePanelSlot = <div ref={setSidePanels} hidden={annotating} className="flex flex-col" />;
  // A phone's sheet holds the tasks, or in view mode what the side bar does elsewhere.
  const sheetTitle = intl.formatMessage(workOffered ? messages.tasks : messages.details);
  const taskZone = <div className="flex min-h-0 flex-1 flex-col">{taskPanel}</div>;

  const tasksAside = (
    <div
      hidden={!tasksShown}
      className="relative shrink-0"
      style={{ width: tasksWidth }}
      data-guide="task-panel-place"
    >
      <Aside
        id={tasksId}
        aria-label={intl.formatMessage(messages.tasks)}
        hidden={!tasksShown}
        className="flex h-full flex-col overflow-y-auto border-e border-line bg-canvas"
        data-guide="workspace-task-panel"
      >
        {!tasksAway && <ZoneSlot node={tasksNode} className="contents" />}
      </Aside>
      {tasksShown && !narrowBox && (
        <PanelHandle
          side="start"
          label={intl.formatMessage(messages.resizeTasks)}
          controls={tasksId}
          bounds={START_WIDTH}
          width={startWidth}
          onWidth={setStartWidth}
          data-guide="resize-tasks"
        />
      )}
    </div>
  );

  /** The browser refused the window: the app's toast, else the page's own line. */
  const onBlocked = () => {
    const title = intl.formatMessage(messages.popOutBlocked);
    if (onNotice) onNotice({ title, tone: "error" });
    else setBlocked(true);
  };
  /** Moves the task panel and the tools to a floating window of their own. */
  const popOutTasks = () => {
    setBlocked(false);
    popOut.open(
      "tasks",
      { width: startWidth, height: Math.min(window.innerHeight, 900) },
      intl.formatMessage(messages.popOutTitle),
      onBlocked,
    );
  };
  /**
   * Moves the viewer and the tools to an ordinary window, opened over the viewer at its size:
   * the user then moves it, resizes it, maximises it or puts it full screen.
   */
  const popOutViewer = () => {
    setBlocked(false);
    const box = viewerNode.getBoundingClientRect();
    // The page's chrome above its content (the address bar, the tabs), to place it over the viewer.
    const chrome = Math.max(0, window.outerHeight - window.innerHeight);
    popOut.open(
      "viewer",
      {
        width: Math.max(VIEWER_POP_OUT_MIN.width, box.width),
        height: Math.max(VIEWER_POP_OUT_MIN.height, box.height) + POP_OUT_TOOLBAR_HEIGHT,
        left: window.screenX + box.left,
        top: window.screenY + chrome + box.top - POP_OUT_TOOLBAR_HEIGHT,
      },
      intl.formatMessage(messages.viewer),
      onBlocked,
    );
  };
  const offersPopOut = (poppable.viewer || poppable.tasks) && !compact && !embedded;
  const guide = onGuide ?? (() => setCheatSheet(true));
  /** The More menu's own entries, by key; the page's entries carry their own action. */
  const onMenu = (key: string | number) => {
    if (key === "shortcuts") setCheatSheet(true);
    else if (key === "focus") setFocusMode(true);
    else if (key === "tasks-panel") setTasksOpen((open) => !open);
    else if (key === "pop-out-tasks") popOutTasks();
    else if (key === "pop-out-viewer") popOutViewer();
    else if (key === "pop-in") popOut.close();
    else if (key === "guide") guide();
  };

  return (
    <ShellContext.Provider value={value}>
      <UNSAFE_PortalProvider getContainer={() => portalHost ?? document.body}>
        <ShellShortcuts
          onCheatSheet={() => setCheatSheet(true)}
          onWorklist={compact || needsItem ? null : () => showWorklist(!worklistShown)}
          annotate={annotateByKey}
          popOut={popOut.window}
        />
        <div
          ref={setRoot}
          className={cn(
            "flex flex-col overflow-hidden bg-canvas text-fg",
            // The viewport less the web app's maintenance banner, when one shows above.
            embedded ? "h-full" : "h-[calc(100dvh-var(--ygg-banner-height,0px))]",
          )}
          // The reading room: the whole workspace is dark, whatever the app's theme.
          data-theme="dark"
          data-guide="workspace"
          data-focus-mode={focusMode || undefined}
          data-annotating={annotating || undefined}
          data-layout={compact ? "phone" : "desktop"}
        >
          <header
            hidden={focusMode}
            className="flex h-11 shrink-0 items-center gap-1 overflow-hidden border-b border-line bg-surface ps-1.5 pe-1.5"
            data-guide="workspace-top-bar"
          >
            {!hasWorklist ? null : compact ? (
              <IconButton
                icon={ListTree}
                label={intl.formatMessage(messages.worklist)}
                onPress={() => setSheet("worklist")}
                data-guide="open-worklist"
              />
            ) : (
              <ToolAction
                icon={ListTree}
                label={intl.formatMessage(
                  worklistShown ? messages.hideWorklist : messages.showWorklist,
                )}
                shortcut="shell.worklist"
                aria-expanded={worklistShown}
                aria-controls={worklistId}
                isDisabled={needsItem}
                onPress={() => showWorklist(!worklistShown)}
                active={worklistShown}
                data-guide="toggle-worklist"
              />
            )}
            {/* What is open, then the page's controls: the words yield their room (they wrap)
                before a control does, and nothing scrolls sideways. A phone has no room for every
                control: there the bar's middle scrolls, and a swipe or the focus brings one in. */}
            <div
              ref={compact ? revealFocused : undefined}
              className={cn(
                "flex h-full min-w-0 flex-1 items-center gap-1.5 px-1",
                compact
                  ? "overflow-x-auto overflow-y-hidden [scrollbar-width:none]"
                  : "overflow-hidden",
              )}
              data-guide="workspace-top-bar-content"
            >
              {header}
            </div>
            {/* What is not needed at every moment, in one menu at every width. */}
            <MenuTrigger>
              <ToolAction
                icon={Ellipsis}
                label={intl.formatMessage(messages.more)}
                dot={!embedded && guideUntaken}
                data-guide="workspace-more"
              />
              <Menu placement="bottom end" onAction={onMenu} data-guide="workspace-more-menu">
                <MenuItem
                  id="shortcuts"
                  textValue={intl.formatMessage(messages.shortcuts)}
                  data-guide="open-shortcuts"
                >
                  <Keyboard aria-hidden />
                  {intl.formatMessage(messages.shortcuts)}
                  <MenuKey shortcut="shell.shortcuts" />
                </MenuItem>
                <MenuItem
                  id="focus"
                  textValue={intl.formatMessage(messages.focusMode)}
                  data-guide="focus-mode"
                >
                  <Maximize2 aria-hidden />
                  {intl.formatMessage(messages.focusMode)}
                  <MenuKey shortcut="shell.focus-mode" />
                </MenuItem>
                {!compact && workOffered && !tasksAway && (
                  <MenuItem id="tasks-panel" data-guide="toggle-tasks">
                    {tasksOpen ? <PanelLeftClose aria-hidden /> : <PanelLeftOpen aria-hidden />}
                    {intl.formatMessage(tasksOpen ? messages.hideTasks : messages.showTasks)}
                  </MenuItem>
                )}
                {offersPopOut && popped && (
                  <MenuItem id="pop-in" data-guide="pop-in">
                    {viewerAway ? (
                      <PictureInPicture aria-hidden />
                    ) : (
                      <PictureInPicture2 aria-hidden />
                    )}
                    {intl.formatMessage(viewerAway ? messages.popInViewer : messages.popIn)}
                  </MenuItem>
                )}
                {offersPopOut && !popped && annotating && poppable.tasks && (
                  <MenuItem id="pop-out-tasks" data-guide="pop-out">
                    <PictureInPicture2 aria-hidden />
                    {intl.formatMessage(messages.popOut)}
                  </MenuItem>
                )}
                {offersPopOut && !popped && poppable.viewer && (
                  <MenuItem id="pop-out-viewer" data-guide="pop-out-viewer">
                    <PictureInPicture aria-hidden />
                    {intl.formatMessage(messages.popOutViewer)}
                  </MenuItem>
                )}
                {!embedded && (
                  <MenuItem id="guide" data-guide="guide-button">
                    <CircleHelp aria-hidden />
                    {intl.formatMessage(messages.guide)}
                    {guideUntaken && (
                      <span aria-hidden className="ms-auto size-1.5 bg-guide-amber" />
                    )}
                  </MenuItem>
                )}
                {menu}
              </Menu>
            </MenuTrigger>
            {compact && (
              <IconButton
                icon={workOffered ? SquareCheckBig : Info}
                label={sheetTitle}
                onPress={() => setSheet("tasks")}
                data-guide="open-tasks"
              />
            )}
          </header>
          {notice && !focusMode && <div className="shrink-0">{notice}</div>}
          {blocked && (
            <p
              role="alert"
              className="shrink-0 border-b border-line bg-surface px-3 py-1.5 text-sm text-error-fg"
              data-guide="pop-out-blocked"
            >
              <FormattedMessage {...messages.popOutBlocked} />
            </p>
          )}
          <div className="relative flex min-h-0 flex-1">
            {!compact && (
              <div
                hidden={!worklistShown}
                className={cn(
                  "shrink-0",
                  pinned ? "relative" : "absolute inset-y-0 start-0 z-30 shadow-overlay",
                )}
                style={{ width: inColumn ? startWidth : worklistWidth }}
                data-guide="worklist-place"
                data-pinned={pinned || undefined}
              >
                <Aside
                  ref={(node: HTMLElement | null) => {
                    drawer.current = node;
                  }}
                  id={worklistId}
                  aria-labelledby={worklistTitleId}
                  hidden={!worklistShown}
                  tabIndex={-1}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape" || pinned || event.defaultPrevented) return;
                    // The drawer's Escape: the shortcuts (leaving annotation mode) never see it.
                    event.preventDefault();
                    closeWorklist();
                  }}
                  className="flex h-full flex-col border-e border-line bg-canvas outline-none"
                  data-guide="workspace-worklist"
                >
                  <div className="flex h-9 shrink-0 items-center gap-0.5 border-b border-line ps-3 pe-1">
                    <h2
                      id={worklistTitleId}
                      className="min-w-0 flex-1 wrap-break-word text-xs font-semibold tracking-wider text-fg-muted uppercase"
                    >
                      {intl.formatMessage(messages.worklist)}
                    </h2>
                    {!embedded && !narrow && (workOffered || annotating) && (
                      <ToolButton
                        icon={pinnedOpen ? Pin : PinOff}
                        label={intl.formatMessage(messages.pinWorklist)}
                        note={intl.formatMessage(messages.pinnedNote)}
                        className="size-7"
                        isSelected={pinnedOpen}
                        onChange={(next) => {
                          setPinChoice(next ? "pinned" : "unpinned");
                          // It stays on screen as it changes place.
                          if (!needsItem) setAsked({ open: true, pinned: next });
                        }}
                        data-guide="pin-worklist"
                      />
                    )}
                    {(!pinned || stays) && (
                      <ToolAction
                        icon={X}
                        label={intl.formatMessage(messages.closeWorklist)}
                        className="size-7"
                        onPress={closeWorklist}
                        data-guide="close-worklist"
                      />
                    )}
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col">{worklist}</div>
                </Aside>
                {worklistShown && (
                  <PanelHandle
                    side="start"
                    label={intl.formatMessage(messages.resizeWorklist)}
                    controls={worklistId}
                    {...(inColumn
                      ? { bounds: START_WIDTH, width: startWidth, onWidth: setStartWidth }
                      : {
                          bounds: WORKLIST_WIDTH,
                          width: worklistWidth,
                          onWidth: setWorklistWidth,
                        })}
                    data-guide="resize-worklist"
                  />
                )}
              </div>
            )}
            {!compact && tasksAside}
            <Main
              aria-label={intl.formatMessage(messages.viewer)}
              className="relative flex min-w-0 flex-1 flex-col bg-ink-950"
              data-guide="workspace-viewer"
            >
              {/* The toolbar, across the image's width only; floating over it in focus mode. */}
              {!popped && <ZoneSlot node={toolbarNode} className="contents" />}
              {viewerAway ? (
                <div
                  className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-fg-muted"
                  data-guide="viewer-away"
                >
                  <p role="status">
                    <FormattedMessage {...messages.viewerAway} />
                  </p>
                  <Button onPress={() => popOut.close()}>
                    <PictureInPicture aria-hidden />
                    <FormattedMessage {...messages.popInViewer} />
                  </Button>
                </div>
              ) : (
                <ZoneSlot node={viewerNode} className="contents" />
              )}
            </Main>
            {railShown && rail && (
              <Rail
                {...rail}
                onBody={setRailBody}
                sidePanels={annotating ? undefined : sidePanelSlot}
              />
            )}
          </div>
        </div>
        {compact && (
          <>
            <Sheet
              isOpen={sheet === "worklist"}
              onOpenChange={(open) => !open && setSheet(null)}
              data-guide="worklist-sheet"
            >
              <Dialog title={intl.formatMessage(messages.worklist)} className="h-[70dvh]">
                <div className="flex min-h-0 flex-1 flex-col">{worklist}</div>
              </Dialog>
            </Sheet>
            <Sheet
              isOpen={sheet === "tasks"}
              onOpenChange={(open) => !open && setSheet(null)}
              data-guide="task-sheet"
            >
              <Dialog title={sheetTitle}>
                {taskZone}
                {sidePanelSlot}
              </Dialog>
            </Sheet>
          </>
        )}
        <Zone node={toolbarNode} popOut={popOut.window} host={portalHost}>
          <Toolbar
            aria-label={intl.formatMessage(messages.toolbar)}
            // What does not fit goes on another row, never out of sight behind a scroll.
            className={cn(
              "flex flex-wrap items-center",
              palette
                ? "absolute start-1/2 top-3 z-10 max-w-[90%] -translate-x-1/2 gap-y-1 rounded-panel border border-line bg-surface p-1 shadow-overlay rtl:translate-x-1/2"
                : "shrink-0 gap-y-0.5 border-b border-line bg-surface px-1 py-0.5",
            )}
            data-tool-bar
            data-guide={palette ? "tool-palette" : "viewer-toolbar"}
          >
            <History />
            {/* Plugins' groups go here, by section, so Tab enters the toolbar on the first tool. */}
            {TOOLBAR_START.map((section) => (
              <div key={section} ref={sectionRefs[section]} className="contents" />
            ))}
            {/* Layout, Image, Overlays and Reset the view, pushed to the end of the row (of the
                last row, when the tools wrap); in the palette, after the tools. */}
            <div
              className={palette ? "contents" : "ms-auto flex flex-wrap items-center gap-y-0.5"}
              data-guide="viewer-toolbar-end"
            >
              {TOOLBAR_END.map((section) => (
                <div key={section} ref={sectionRefs[section]} className="contents" />
              ))}
            </div>
            {palette && (
              <Group
                aria-label={intl.formatMessage(messages.focusMode)}
                className={TOOLBAR_GROUP_CLASSES}
              >
                {focusStatus && (
                  <span className="flex items-center gap-1.5 px-1" data-guide="focus-status">
                    {focusStatus}
                  </span>
                )}
                <ToolAction
                  icon={Minimize2}
                  label={intl.formatMessage(messages.exitFocusMode)}
                  shortcut="shell.focus-mode"
                  onPress={() => setFocusMode(false)}
                  data-guide="exit-focus-mode"
                />
              </Group>
            )}
            {/* In the pop-out window: the way back, with the tools that went there. */}
            {popped && (
              <Group
                aria-label={intl.formatMessage(messages.popOutGroup)}
                className={TOOLBAR_GROUP_CLASSES}
              >
                <ToolAction
                  icon={viewerAway ? PictureInPicture : PictureInPicture2}
                  label={intl.formatMessage(viewerAway ? messages.popInViewer : messages.popIn)}
                  onPress={() => popOut.close()}
                  data-guide={viewerAway ? "pop-out-viewer" : "pop-out"}
                />
              </Group>
            )}
          </Toolbar>
        </Zone>
        {!compact && (
          <Zone node={tasksNode} popOut={tasksAway ? popOut.window : null} host={portalHost}>
            {taskZone}
          </Zone>
        )}
        <Zone node={viewerNode} popOut={viewerAway ? popOut.window : null} host={portalHost}>
          {children}
        </Zone>
        {popOut.window && (
          <PopOutWindow
            popOut={popOut.window}
            toolbar={toolbarNode}
            content={viewerAway ? viewerNode : tasksNode}
            kind={poppedKind}
            label={intl.formatMessage(viewerAway ? messages.viewer : messages.tasks)}
          />
        )}
        <CheatSheet isOpen={cheatSheet} onOpenChange={setCheatSheet} />
      </UNSAFE_PortalProvider>
      {/* Overlays of the workspace (popovers, menus, dialogs) open here: in its dark theme. */}
      <div ref={setPortalHost} data-theme="dark" className="contents text-fg" />
    </ShellContext.Provider>
  );
}

const LIST_CHOICES = ["shown", "hidden"] as const;
const PIN_CHOICES = ["pinned", "unpinned"] as const;
