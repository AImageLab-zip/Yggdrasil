import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ModalityPlugin, ViewerData, ViewerProps } from "@yggdrasil/plugin-api";
import type { ModalityDescriptor } from "@yggdrasil/specs";
import { Button, MenuItem, Popover, PopoverTrigger } from "@yggdrasil/ui";
import { expectNoAxeViolations } from "@yggdrasil/ui/testing";
import { Info } from "lucide-react";
import { Component, type ReactNode, useState } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  COMPACT_QUERY,
  closePopOut,
  ModeSwitch,
  RailPanel,
  ShortcutConflictError,
  SidePanel,
  ToolbarGroup,
  useShell,
  useShortcut,
  useUndo,
  ViewerSlot,
  WorkspaceShell,
  type WorkspaceShellProps,
} from "../src/index.ts";
import { NARROW_QUERY } from "../src/media.ts";

afterEach(() => vi.unstubAllGlobals());
// The reader's layout choices (the worklist pinned, the panels' widths) are this browser's.
beforeEach(() => localStorage.clear());

/** Picks an entry of the top bar's More menu. */
async function more(name: string) {
  await userEvent.click(screen.getByRole("button", { name: "More" }));
  await userEvent.click(screen.getByRole("menuitem", { name: new RegExp(`^${name}`) }));
}

/** Opens the toolbar's Layout entry and returns its choices. */
async function layoutChoices() {
  await userEvent.click(screen.getByRole("button", { name: /^Layout/ }));
  return screen.getByRole("radiogroup", { name: "Layout" });
}

/** A plugin viewer that uses every shell API. */
function PointViewer({ target, layout }: ViewerProps) {
  const { stack } = useUndo();
  const [points, setPoints] = useState(0);
  useShortcut({
    id: "test.point",
    keys: "p",
    label: "Add a point",
    group: "Points",
    run: () => add(),
  });
  const add = () => {
    setPoints((n) => n + 1);
    stack.push({
      label: "Add a point",
      undo: () => setPoints((n) => n - 1),
      redo: () => setPoints((n) => n + 1),
    });
  };
  return (
    <>
      <ToolbarGroup label="Points" data-guide="points-tools">
        <Button onPress={add}>Point</Button>
      </ToolbarGroup>
      <SidePanel title="Point list" data-guide="point-list">
        <p>{points} points</p>
      </SidePanel>
      <p>
        {layout} viewer of {target.id}: {points} points
      </p>
    </>
  );
}

function StackViewer({ layout }: ViewerProps) {
  return <p>{layout} viewer</p>;
}

function descriptor(layouts: [string, ...string[]]): ModalityDescriptor {
  return {
    id: "test.points",
    version: "1.0.0",
    name: "Points",
    category: "volumetric-radiology",
    coordinateSpaces: ["voxel"],
    formats: [{ id: "raw", name: "Raw" }],
    layouts,
    annotationTypes: [],
  };
}

const plugin: ModalityPlugin = {
  descriptor: descriptor(["mpr", "stack", "mpr-3d"]),
  viewers: { mpr: PointViewer, stack: StackViewer },
};

/** A series without assets: the test viewers read nothing. */
const NO_DATA: ViewerData = {
  assets: [],
  read: () => Promise.reject(new Error("no assets")),
};

/** A page's own panel in the side bar. */
function About() {
  return (
    <RailPanel id="info">
      <p>About the image</p>
    </RailPanel>
  );
}

function Shell(props: Partial<WorkspaceShellProps> & { children?: ReactNode }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <WorkspaceShell
      header={
        <>
          <span>Demo project</span>
          <ModeSwitch />
        </>
      }
      worklist={<p>Patients</p>}
      taskPanel={
        <>
          <p>No tasks.</p>
          <About />
        </>
      }
      rail={{
        items: [{ id: "info", icon: Info, label: "Info", keys: "shift+i" }],
        open,
        onOpenChange: setOpen,
      }}
      {...props}
    >
      {props.children ?? (
        <ViewerSlot
          plugin={plugin}
          target={{ kind: "series", id: "s1" }}
          data={NO_DATA}
          layout="mpr"
          fallback={<p>No viewer</p>}
        />
      )}
    </WorkspaceShell>
  );
}

function renderShell(ui: ReactNode) {
  return render(<IntlProvider locale="en">{ui}</IntlProvider>);
}

const zone = (guide: string) => document.querySelector<HTMLElement>(`[data-guide="${guide}"]`);

describe("WorkspaceShell", () => {
  test("embedded: no landmarks or Guide button, and keys only while the focus is inside", async () => {
    renderShell(
      <>
        <button type="button">Outside</button>
        <Shell embedded />
      </>,
    );
    expect(screen.queryByRole("main")).toBeNull();
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.getByRole("region", { name: "Viewer" })).toBeDefined();
    expect(zone("guide-button")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Outside" }));
    await userEvent.keyboard("f");
    expect(zone("workspace")?.hasAttribute("data-focus-mode")).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Hide the worklist" }));
    await userEvent.keyboard("f");
    expect(zone("workspace")?.hasAttribute("data-focus-mode")).toBe(true);
    await expectNoAxeViolations();
  });

  test("embedded: lays out by its own width, not the window's", () => {
    const width = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    try {
      // Wide: the worklist docked and open, as on a desktop.
      width.mockReturnValue(new DOMRect(0, 0, 1200, 700));
      const wide = renderShell(<Shell embedded />);
      expect(zone("workspace")?.getAttribute("data-layout")).toBe("desktop");
      expect(screen.getByRole("button", { name: "Hide the worklist" })).toBeDefined();
      wide.unmount();
      // Narrower than 1024 px: the worklist a drawer that starts closed.
      width.mockReturnValue(new DOMRect(0, 0, 800, 700));
      const narrow = renderShell(<Shell embedded />);
      expect(zone("workspace")?.getAttribute("data-layout")).toBe("desktop");
      expect(screen.queryByRole("button", { name: "Hide the worklist" })).toBeNull();
      narrow.unmount();
      // Narrower than 520 px: laid out as on a phone.
      width.mockReturnValue(new DOMRect(0, 0, 500, 700));
      renderShell(<Shell embedded />);
      expect(zone("workspace")?.getAttribute("data-layout")).toBe("phone");
    } finally {
      width.mockRestore();
    }
  });

  test("lays out the four zones with guide anchors; the side zones collapse", async () => {
    renderShell(<Shell />);
    expect(zone("workspace-top-bar")?.textContent).toContain("Demo project");
    expect(screen.getByRole("complementary", { name: "Worklist" }).textContent).toContain(
      "Patients",
    );
    const viewer = screen.getByRole("main", { name: "Viewer" });
    expect(zone("workspace")?.getAttribute("data-theme")).toBe("dark");
    expect(viewer.textContent).toContain("mpr viewer of s1: 0 points");
    // This page says nothing of a work column: it shows in annotation mode only.
    expect(screen.queryByRole("complementary", { name: "Tasks" })).toBeNull();
    // Plugins fill the toolbar and side panel slots; the page fills the side bar's panels.
    const toolbar = screen.getByRole("toolbar", { name: "Viewer tools" });
    expect(within(toolbar).getByRole("group", { name: "Points" })).toBeDefined();
    const bar = screen.getByRole("navigation", { name: "Side bar" });
    await userEvent.click(within(bar).getByRole("button", { name: "Info" }));
    const panel = zone("rail-panel") as HTMLElement;
    expect(within(panel).getByRole("heading", { name: "Info" })).toBeDefined();
    expect(panel.textContent).toContain("About the image");
    expect(within(panel).getByRole("region", { name: "Point list" })).toBeDefined();
    for (const guide of ["workspace-viewer", "viewer-toolbar", "workspace-more", "undo", "redo"]) {
      expect(zone(guide), guide).not.toBeNull();
    }
    await expectNoAxeViolations();

    const hide = screen.getByRole("button", { name: "Hide the worklist" });
    expect(hide.getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(hide);
    expect(zone("workspace-worklist")?.hidden).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Show the worklist" }));
    expect(zone("workspace-worklist")?.hidden).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Close the panel" }));
    expect(zone("rail-panel")).toBeNull();
    // Its key opens the side bar's panel and closes it again.
    await userEvent.keyboard("{Shift>}I{/Shift}");
    expect(zone("rail-panel")).not.toBeNull();
    await userEvent.keyboard("{Shift>}I{/Shift}");
    expect(zone("rail-panel")).toBeNull();
  });

  test("panels resize from their inner edge and keep their place when closed", async () => {
    localStorage.clear();
    renderShell(<Shell />);
    const edge = screen.getByRole("separator", { name: "Worklist width" });
    expect(edge.getAttribute("aria-valuenow")).toBe("320");
    expect(edge.getAttribute("aria-controls")).toBe(zone("workspace-worklist")?.id);
    edge.focus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    expect(edge.getAttribute("aria-valuenow")).toBe("352");
    expect(zone("worklist-place")?.style.width).toBe("352px");
    await userEvent.keyboard("{End}");
    expect(edge.getAttribute("aria-valuenow")).toBe(edge.getAttribute("aria-valuemax"));
    await userEvent.keyboard("{Home}");
    expect(edge.getAttribute("aria-valuenow")).toBe(edge.getAttribute("aria-valuemin"));
    // The side bar's panel sits at the end: ArrowLeft widens it.
    await userEvent.click(screen.getByRole("button", { name: "Info" }));
    const panel = screen.getByRole("separator", { name: "Panel width" });
    panel.focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(panel.getAttribute("aria-valuenow")).toBe("316");
    expect(localStorage.getItem("ygg-workspace-tasks-width")).toBe("316");

    // Closed, a panel gives its space back to the viewer, and opens again at its width.
    await userEvent.click(screen.getByRole("button", { name: "Info" }));
    expect(zone("rail-panel-place")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Hide the worklist" }));
    expect(zone("worklist-place")?.hidden).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Info" }));
    expect(zone("rail-panel-place")?.style.width).toBe("316px");
    await expectNoAxeViolations();
  });

  test("F hides everything but the viewer and a floating tool palette", async () => {
    renderShell(<Shell />);
    await userEvent.keyboard("f");
    expect(zone("workspace")?.dataset.focusMode).toBe("true");
    for (const guide of ["workspace-top-bar", "workspace-worklist", "workspace-task-panel"]) {
      expect(zone(guide)?.hidden, guide).toBe(true);
    }
    const palette = zone("tool-palette");
    expect(palette?.getAttribute("role")).toBe("toolbar");
    expect(within(palette as HTMLElement).getByRole("button", { name: "Point" })).toBeDefined();
    expect(zone("viewer-toolbar")).toBeNull();
    await expectNoAxeViolations();

    await userEvent.click(screen.getByRole("button", { name: "Exit focus mode" }));
    expect(zone("workspace")?.dataset.focusMode).toBeUndefined();
    expect(zone("workspace-top-bar")?.hidden).toBe(false);
    await more("Focus mode");
    expect(zone("tool-palette")).not.toBeNull();
    await userEvent.keyboard("f");
    expect(zone("viewer-toolbar")).not.toBeNull();
  });

  test("annotation mode shows the work column; the worklist becomes a drawer", async () => {
    // Something armed (a brush) is put down by the first Escape.
    let armed = true;
    const cancel = () => {
      const was = armed;
      armed = false;
      return was;
    };
    function Annotating() {
      const [active, setActive] = useState(false);
      return <Shell annotate={{ active, onChange: setActive, cancel }} />;
    }
    renderShell(<Annotating />);
    await userEvent.click(screen.getByRole("button", { name: "Info" }));
    expect(zone("point-list")).not.toBeNull();
    await userEvent.click(screen.getByRole("radio", { name: "Annotate" }));
    expect(zone("workspace")?.dataset.annotating).toBe("true");
    // The work column shows at the start; the worklist, not pinned beside it, is closed.
    expect(zone("workspace-task-panel")?.hidden).toBe(false);
    expect(zone("worklist-place")?.hidden).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Show the worklist" }));
    expect(zone("worklist-place")?.hidden).toBe(false);
    expect(zone("worklist-place")?.dataset.pinned).toBeUndefined();
    expect(zone("workspace-task-panel")?.hidden).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Hide the worklist" }));
    expect(zone("worklist-place")?.hidden).toBe(true);
    expect(zone("point-list")).toBeNull();
    // The More menu folds the work column and brings it back.
    await more("Hide the task panel");
    expect(zone("workspace-task-panel")?.hidden).toBe(true);
    await more("Show the task panel");
    expect(zone("workspace-task-panel")?.hidden).toBe(false);
    // The tools stay in the toolbar, above the image; focus mode floats them.
    const toolbar = zone("viewer-toolbar");
    expect(within(toolbar as HTMLElement).getByRole("button", { name: "Point" })).toBeDefined();
    await expectNoAxeViolations();

    // Escape puts down what is armed, then leaves; Shift+A enters again; View leaves.
    await userEvent.keyboard("{Escape}");
    expect(zone("workspace")?.dataset.annotating).toBe("true");
    await userEvent.keyboard("{Escape}");
    expect(zone("workspace")?.dataset.annotating).toBeUndefined();
    expect(zone("worklist-place")?.hidden).toBe(false);
    expect(zone("viewer-toolbar")).not.toBeNull();
    await userEvent.keyboard("{Shift>}A{/Shift}");
    expect(zone("workspace")?.dataset.annotating).toBe("true");
    await userEvent.click(screen.getByRole("radio", { name: "View" }));
    expect(zone("workspace")?.dataset.annotating).toBeUndefined();
  });

  /** A page whose worklist picks items, in view mode unless `active`. */
  function Browsing() {
    const [active, setActive] = useState(false);
    function Picker() {
      const { dismissPanels, keepWorklist } = useShell();
      return (
        <>
          <Button onPress={dismissPanels}>Open P-0001</Button>
          <Button onPress={keepWorklist}>Unfold P-0002</Button>
        </>
      );
    }
    const [picker] = useState(() => <Picker />);
    return <Shell annotate={{ active, onChange: setActive }} worklist={picker} />;
  }

  test("view mode: the worklist stays while items are picked, until the reader hides it", async () => {
    const { unmount } = renderShell(<Browsing />);
    const place = () => zone("worklist-place") as HTMLElement;
    // Docked, with no work column and nothing to pin it to.
    expect(place().dataset.pinned).toBe("true");
    expect(screen.queryByRole("complementary", { name: "Tasks" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Keep the worklist open" })).toBeNull();
    // Picks, Escape and presses elsewhere leave it, and the focus, where they are.
    for (const name of ["Unfold P-0002", "Open P-0001"]) {
      const row = screen.getByRole("button", { name });
      await userEvent.click(row);
      expect(place().hidden).toBe(false);
      expect(document.activeElement).toBe(row);
    }
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Point" }));
    expect(place().hidden).toBe(false);
    // Its close button hides it, and the focus goes to the toggle.
    await userEvent.click(screen.getByRole("button", { name: "Close the worklist" }));
    expect(place().hidden).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show the worklist" }));
    // The choice is this browser's: the next visit opens without it, and its key shows it again.
    unmount();
    renderShell(<Browsing />);
    expect(place().hidden).toBe(true);
    await userEvent.keyboard("t");
    expect(place().hidden).toBe(false);
    expect(localStorage.getItem("ygg-workspace-worklist")).toBe("shown");
    await expectNoAxeViolations();
  });

  test("View | Annotate swaps the worklist for the tasks, in one place and at one width", async () => {
    renderShell(<Browsing />);
    const list = zone("worklist-place") as HTMLElement;
    const tasks = zone("task-panel-place") as HTMLElement;
    const edge = screen.getByRole("separator", { name: "Worklist width" });
    edge.focus();
    await userEvent.keyboard("{ArrowRight}");
    const width = list.style.width;
    expect([list.hidden, tasks.hidden]).toEqual([false, true]);
    // A row of the list has the focus as the list goes: the focus moves to the mode switch.
    screen.getByRole("button", { name: "Open P-0001" }).focus();
    await userEvent.keyboard("{Shift>}A{/Shift}");
    expect([list.hidden, tasks.hidden]).toEqual([true, false]);
    expect(tasks.style.width).toBe(width);
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Annotate" }));
    // A drawer opened over the tasks is annotation mode's: the next visit there starts without it.
    await userEvent.keyboard("t");
    expect(list.dataset.pinned).toBeUndefined();
    await userEvent.click(screen.getByRole("radio", { name: "View" }));
    expect([list.hidden, tasks.hidden]).toEqual([false, true]);
    expect(list.style.width).toBe(width);
    await userEvent.click(screen.getByRole("radio", { name: "Annotate" }));
    expect([list.hidden, tasks.hidden]).toEqual([true, false]);
  });

  test("beside the tasks the worklist is a drawer that closes on a pick, unless pinned", async () => {
    function Picker() {
      const { dismissPanels, keepWorklist } = useShell();
      return (
        <>
          <Button onPress={dismissPanels}>Open P-0001</Button>
          <Button onPress={keepWorklist}>Unfold P-0002</Button>
        </>
      );
    }
    const { unmount } = renderShell(<Shell work worklist={<Picker />} />);
    // With a work column on screen the worklist starts closed, and opens over the start edge.
    expect(zone("worklist-place")?.hidden).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Show the worklist" }));
    expect(zone("worklist-place")?.hidden).toBe(false);
    expect(document.activeElement).toBe(zone("workspace-worklist"));
    await expectNoAxeViolations();
    // Escape closes it; so does its key, a press outside, and picking an item.
    await userEvent.keyboard("{Escape}");
    expect(zone("worklist-place")?.hidden).toBe(true);
    // A press outside closes it and still reaches what was pressed.
    await userEvent.keyboard("t");
    await userEvent.click(screen.getByRole("button", { name: "Point" }));
    expect(zone("worklist-place")?.hidden).toBe(true);
    expect(screen.getByRole("main").textContent).toContain("1 points");
    await userEvent.keyboard("t");
    expect(zone("worklist-place")?.hidden).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Open P-0001" }));
    expect(zone("worklist-place")?.hidden).toBe(true);
    // A row that only unfolds what is under it keeps the drawer open.
    await userEvent.keyboard("t");
    await userEvent.click(screen.getByRole("button", { name: "Unfold P-0002" }));
    expect(zone("worklist-place")?.hidden).toBe(false);
    await userEvent.keyboard("{Escape}");
    // Pinned, it docks beside the work column and stays after a pick.
    await userEvent.keyboard("t");
    await userEvent.click(screen.getByRole("button", { name: "Keep the worklist open" }));
    expect(zone("worklist-place")?.dataset.pinned).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Open P-0001" }));
    expect(zone("worklist-place")?.hidden).toBe(false);
    expect(localStorage.getItem("ygg-workspace-worklist-pin")).toBe("pinned");
    // The choice is this browser's: the next visit opens the same way.
    unmount();
    renderShell(<Shell work worklist={<Picker />} />);
    expect(zone("worklist-place")?.hidden).toBe(false);
    expect(zone("worklist-place")?.dataset.pinned).toBe("true");
  });

  test("on a tablet in portrait the worklist is a drawer only, whatever was pinned", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === NARROW_QUERY,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    // Pinned on a wider screen: docked here, it would leave the viewer no width.
    localStorage.setItem("ygg-workspace-worklist-pin", "pinned");
    renderShell(<Shell work worklist={<p>items</p>} />);
    expect(zone("worklist-place")?.hidden).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Show the worklist" }));
    expect(zone("worklist-place")?.hidden).toBe(false);
    expect(zone("worklist-place")?.dataset.pinned).toBeUndefined();
    expect(screen.queryByRole("button", { name: "Keep the worklist open" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(zone("worklist-place")?.hidden).toBe(true);
    // The choice is kept for the wider screen.
    expect(localStorage.getItem("ygg-workspace-worklist-pin")).toBe("pinned");
  });

  test("the tools are one row of icons above the image, each named by its tooltip", async () => {
    renderShell(<Shell />);
    const toolbar = zone("viewer-toolbar") as HTMLElement;
    // Above the image, inside the viewer's area: not beside it.
    expect(screen.getByRole("main", { name: "Viewer" }).contains(toolbar)).toBe(true);
    expect(toolbar.getAttribute("aria-orientation")).toBe("horizontal");
    // Icons only, with no way to show names in the bar.
    expect(zone("undo")?.textContent).toBe("");
    expect(within(toolbar).getByRole("button", { name: "Point" })).toBeDefined();
    expect(screen.queryByRole("button", { name: /tool names/ })).toBeNull();
    // Undo and redo first, the viewer's tools next, Layout pushed to the end.
    const end = zone("viewer-toolbar-end") as HTMLElement;
    const layout = screen.getByRole("button", { name: "Layout: Three planes" });
    expect(end.contains(layout)).toBe(true);
    const points = zone("points-tools") as HTMLElement;
    expect(end.contains(points)).toBe(false);
    expect(
      (zone("undo") as HTMLElement).compareDocumentPosition(points) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The keyboard brings each tool's name and key.
    (zone("undo") as HTMLElement).focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement?.getAttribute("data-guide")).toBe("redo");
    await expectNoAxeViolations();
  });

  test("the More menu holds what is not needed at every moment", async () => {
    const onAsk = vi.fn();
    renderShell(
      <Shell
        guideUntaken
        onGuide={() => {}}
        menu={
          <MenuItem id="ask" onAction={onAsk}>
            Ask
          </MenuItem>
        }
      />,
    );
    // The tour not taken yet shows on the button itself.
    const button = screen.getByRole("button", { name: "More" });
    expect(button.querySelector('[data-guide="guide-dot"]')).not.toBeNull();
    await userEvent.click(button);
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Keyboard shortcuts?",
      "Focus modeF",
      "Pop out the viewer",
      "Guide",
      "Ask",
    ]);
    await expectNoAxeViolations();
    await userEvent.click(screen.getByRole("menuitem", { name: "Ask" }));
    expect(onAsk).toHaveBeenCalledOnce();
    await more("Keyboard shortcuts");
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeDefined();
  });

  test("a closed project shows Annotate unavailable, with the reason", async () => {
    const onChange = vi.fn();
    renderShell(<Shell annotate={{ active: false, onChange, closed: "Read-only." }} />);
    const annotate = screen.getByRole("radio", { name: "Annotate" });
    expect(annotate.getAttribute("aria-disabled")).toBe("true");
    expect(annotate.getAttribute("aria-describedby")).not.toBeNull();
    await userEvent.click(annotate);
    await userEvent.keyboard("{Shift>}A{/Shift}");
    expect(onChange).not.toHaveBeenCalled();
    expect(zone("workspace")?.dataset.annotating).toBeUndefined();
  });

  test("focus mode keeps where the work stands on screen", async () => {
    renderShell(<Shell focusStatus={<span>All changes synced</span>} />);
    expect(zone("focus-status")).toBeNull();
    await more("Focus mode");
    expect(zone("focus-status")?.textContent).toBe("All changes synced");
  });

  test("with nothing open the worklist is docked, and stays in view mode on the pick", async () => {
    // Hidden on the last visit: with nothing open it shows all the same, and picking keeps it.
    localStorage.setItem("ygg-workspace-worklist", "hidden");
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <Shell
          needsItem={!open}
          worklist={<Button onPress={() => setOpen(true)}>Open P-0001</Button>}
        />
      );
    }
    renderShell(<Page />);
    // No way to close it: there is nothing else to show.
    expect(zone("worklist-place")?.dataset.pinned).toBe("true");
    expect(screen.getByRole("button", { name: "Hide the worklist" }).ariaDisabled).toBe("true");
    expect(screen.queryByRole("button", { name: "Close the worklist" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Open P-0001" }));
    expect(zone("worklist-place")?.hidden).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Hide the worklist" }));
    expect(zone("worklist-place")?.hidden).toBe(true);
  });

  test("annotating with nothing open, the worklist's pin takes the choice for what opens", async () => {
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <Shell
          needsItem={!open}
          work={open}
          annotate={{ active: true, onChange: () => {} }}
          worklist={<Button onPress={() => setOpen(true)}>Open P-0001</Button>}
        />
      );
    }
    const { unmount } = renderShell(<Page />);
    const pin = () => screen.getByRole("button", { name: "Keep the worklist open" });
    expect(pin().getAttribute("aria-pressed")).toBe("false");
    // Not pinned: once an item is open, it gives its place to the tasks.
    await userEvent.click(screen.getByRole("button", { name: "Open P-0001" }));
    expect(zone("worklist-place")?.hidden).toBe(true);
    unmount();
    // Pinned before picking: it stays beside the work column.
    renderShell(<Page />);
    await userEvent.click(pin());
    expect(pin().getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Open P-0001" }));
    expect(zone("worklist-place")?.hidden).toBe(false);
    expect(zone("worklist-place")?.dataset.pinned).toBe("true");
  });

  test("annotation mode with nothing open keeps the worklist", () => {
    renderShell(<Shell needsItem annotate={{ active: true, onChange: () => {} }} />);
    expect(zone("worklist-place")?.hidden).toBe(false);
    expect(zone("workspace-task-panel")?.hidden).toBe(false);
  });

  test("keys typed into a field are not shortcuts", async () => {
    renderShell(
      <Shell
        taskPanel={<input aria-label="Note" />}
        annotate={{ active: true, onChange: () => {} }}
      />,
    );
    await userEvent.type(screen.getByRole("textbox", { name: "Note" }), "f");
    expect(zone("workspace")?.dataset.focusMode).toBeUndefined();
  });

  test("a plugin claiming taken keys fails loudly", () => {
    class Boundary extends Component<{ children: ReactNode }, { error?: unknown }> {
      override state: { error?: unknown } = {};
      static getDerivedStateFromError(error: unknown) {
        return { error };
      }
      override render() {
        const { error } = this.state;
        return error ? (
          <p>{error instanceof ShortcutConflictError && error.message}</p>
        ) : (
          this.props.children
        );
      }
    }
    function Greedy() {
      useShortcut({ id: "greedy.fill", keys: "F", label: "Fill", group: "Greedy", run: () => {} });
      return null;
    }
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    renderShell(
      <Shell>
        <Boundary>
          <Greedy />
        </Boundary>
      </Shell>,
    );
    spy.mockRestore();
    expect(
      screen.getByText("greedy.fill cannot use f: shell.focus-mode already does"),
    ).toBeDefined();
  });

  test("? opens a cheat sheet of every registered shortcut", async () => {
    const { rerender } = renderShell(<Shell />);
    await userEvent.keyboard("?");
    const sheet = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    const row = (id: string) => sheet.querySelector(`[data-guide="shortcut-${id}"]`);
    expect(row("shell.focus-mode")?.textContent).toBe("Focus mode on or offF");
    expect(row("shell.shortcuts")?.textContent).toBe("Show keyboard shortcuts?");
    expect(row("shell.redo")?.textContent).toBe("RedoCtrl+Shift+Z");
    expect(row("test.point")?.textContent).toBe("Add a pointP");
    expect(within(sheet).getByRole("heading", { name: "Points" })).toBeDefined();
    await expectNoAxeViolations();
    // Shortcuts typed inside the dialog are ignored; Escape closes it.
    await userEvent.keyboard("f");
    expect(zone("workspace")?.dataset.focusMode).toBeUndefined();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();

    // The viewer's shortcuts leave with it.
    rerender(
      <IntlProvider locale="en">
        <Shell>
          <p>Empty</p>
        </Shell>
      </IntlProvider>,
    );
    await more("Guide");
    expect(
      screen.getByRole("dialog").querySelector('[data-guide="shortcut-test.point"]'),
    ).toBeNull();
  });

  test("Guide starts the page's guide when there is one", async () => {
    const onGuide = vi.fn();
    renderShell(<Shell onGuide={onGuide} />);
    await more("Guide");
    expect(onGuide).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("plugins push commands on the undo stack; buttons and keys walk it", async () => {
    const { rerender } = renderShell(<Shell undoScope="s1" />);
    const undo = () => zone("undo") as HTMLButtonElement;
    const redo = () => zone("redo") as HTMLButtonElement;
    const viewer = screen.getByRole("main");
    expect(undo().getAttribute("aria-disabled") === "true").toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Point" }));
    await userEvent.keyboard("p");
    expect(viewer.textContent).toContain("2 points");
    expect(undo().getAttribute("aria-label")).toBe("Undo: Add a point");
    await userEvent.click(undo());
    expect(viewer.textContent).toContain("1 points");
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(viewer.textContent).toContain("0 points");
    expect(undo().getAttribute("aria-disabled") === "true").toBe(true);
    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    expect(viewer.textContent).toContain("1 points");
    await userEvent.click(redo());
    expect(viewer.textContent).toContain("2 points");
    expect(redo().getAttribute("aria-disabled") === "true").toBe(true);

    // Another item on screen: nothing left to undo.
    rerender(
      <IntlProvider locale="en">
        <Shell undoScope="s2" />
      </IntlProvider>,
    );
    expect(undo().getAttribute("aria-disabled") === "true").toBe(true);
  });

  test("on phones the viewer fills the screen and panels open as bottom sheets", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === COMPACT_QUERY,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    function Picker() {
      const { dismissPanels } = useShell();
      return <Button onPress={dismissPanels}>Open P-0001</Button>;
    }
    renderShell(<Shell worklist={<Picker />} />);
    expect(zone("workspace")?.dataset.layout).toBe("phone");
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.getByRole("main").textContent).toContain("mpr viewer");
    await expectNoAxeViolations();

    await userEvent.click(screen.getByRole("button", { name: "Worklist" }));
    const worklist = screen.getByRole("dialog", { name: "Worklist" });
    expect(zone("worklist-sheet")).not.toBeNull();
    await expectNoAxeViolations();
    await userEvent.click(within(worklist).getByRole("button", { name: "Open P-0001" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    // View mode has no task panel: the sheet is the side bar's, the open item's details.
    expect(screen.queryByRole("button", { name: "Tasks" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Item details" }));
    const details = screen.getByRole("dialog", { name: "Item details" });
    expect(details.textContent).toContain("No tasks.");
    // The plugin's side panel follows into the sheet.
    expect(within(details).getByRole("region", { name: "Point list" })).toBeDefined();
    await act(async () => {
      await userEvent.keyboard("{Escape}");
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("ViewerSlot", () => {
  test("uses the manifest's layout and switches between the plugin's viewers", async () => {
    renderShell(<Shell />);
    // One entry of the toolbar, which says the layout shown and opens the choices, each named.
    expect(screen.getByRole("button", { name: "Layout: Three planes" })).toBeDefined();
    const layouts = await layoutChoices();
    // mpr-3d has no viewer component, so it is not offered.
    expect(
      within(layouts)
        .getAllByRole("radio")
        .map((r) => r.getAttribute("aria-label")),
    ).toEqual(["Three planes", "Image by image"]);
    expect(
      within(layouts).getByRole("radio", { name: "Three planes" }).getAttribute("aria-checked"),
    ).toBe("true");
    await userEvent.click(within(layouts).getByRole("radio", { name: "Image by image" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("main").textContent).toContain("stack viewer");
    expect(screen.getByRole("button", { name: "Layout: Image by image" })).toBeDefined();
    expect(document.querySelector('[data-guide="points-tools"]')).toBeNull();
  });

  test("offers only the layouts the plugin says suit the series' assets", async () => {
    const suited: ModalityPlugin = {
      ...plugin,
      layoutsFor: (assets) =>
        assets.every(({ meta }) => meta.format === "dicom") ? ["mpr", "stack"] : ["mpr"],
    };
    const asset = (format: string) => ({
      id: format,
      meta: { kind: "asset" as const, format, mediaType: "application/octet-stream" },
    });
    const slot = (format: string) => (
      <Shell>
        <ViewerSlot
          plugin={suited}
          target={{ kind: "series", id: "s1" }}
          data={{ ...NO_DATA, assets: [asset(format)] }}
          layout="stack"
          fallback="none"
        />
      </Shell>
    );
    const { rerender } = renderShell(slot("dicom"));
    expect(screen.getByRole("main").textContent).toContain("stack viewer");
    const layouts = await layoutChoices();
    expect(
      within(layouts)
        .getAllByRole("radio")
        .map((r) => r.getAttribute("aria-label")),
    ).toEqual(["Three planes", "Image by image"]);
    await userEvent.keyboard("{Escape}");
    // A NIfTI file: no stack, and the manifest's stack falls back to the first suited layout.
    rerender(<IntlProvider locale="en">{slot("nifti")}</IntlProvider>);
    expect(screen.queryByRole("button", { name: /^Layout/ })).toBeNull();
    expect(screen.getByRole("main").textContent).toContain("mpr viewer");
  });

  test("names the volume layouts, the 3D rendering alone among them", async () => {
    const volumes: ModalityPlugin = {
      descriptor: descriptor(["mpr", "mpr-3d", "3d", "plane"]),
      viewers: { mpr: StackViewer, "mpr-3d": StackViewer, "3d": StackViewer, plane: StackViewer },
    };
    renderShell(
      <Shell>
        <ViewerSlot
          plugin={volumes}
          target={{ kind: "series", id: "s1" }}
          data={NO_DATA}
          fallback="none"
        />
      </Shell>,
    );
    const layouts = await layoutChoices();
    expect(
      within(layouts)
        .getAllByRole("radio")
        .map((r) => r.getAttribute("aria-label")),
    ).toEqual(["Three planes", "Three planes and 3D", "3D", "One plane"]);
    await userEvent.click(within(layouts).getByRole("radio", { name: "3D" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("main").textContent).toContain("3d viewer");
  });

  test("falls back to the first layout, and to the fallback without viewers", () => {
    const single: ModalityPlugin = {
      descriptor: descriptor(["single"]),
      viewers: { single: StackViewer },
    };
    const { rerender } = renderShell(
      <Shell>
        <ViewerSlot
          plugin={single}
          target={{ kind: "series", id: "s1" }}
          data={NO_DATA}
          layout="mpr"
          fallback="none"
        />
      </Shell>,
    );
    expect(screen.getByRole("main").textContent).toContain("single viewer");
    expect(screen.queryByRole("button", { name: /^Layout/ })).toBeNull();
    rerender(
      <IntlProvider locale="en">
        <Shell>
          <ViewerSlot
            plugin={{ descriptor: single.descriptor }}
            target={{ kind: "series", id: "s1" }}
            data={NO_DATA}
            fallback={<p>No viewer for this series yet.</p>}
          />
        </Shell>
      </IntlProvider>,
    );
    expect(screen.getByRole("main").textContent).toContain("No viewer for this series yet.");
  });
});

/**
 * A Document Picture-in-Picture stand-in: an iframe's window, which `close` empties as the
 * browser's would (pagehide).
 */
function fakePictureInPicture() {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const win = frame.contentWindow as Window;
  let open: Window | null = null;
  win.close = () => {
    if (!open) return;
    open = null;
    win.dispatchEvent(new Event("pagehide"));
  };
  vi.stubGlobal("documentPictureInPicture", {
    get window() {
      return open;
    },
    requestWindow: async () => {
      open = win;
      return win;
    },
  });
  return win;
}

/**
 * An ordinary window stand-in for `window.open`: an iframe's window, which `close` marks closed
 * and empties as the browser's would (pagehide). `null` stands for a popup blocker.
 */
function fakeWindowOpen(blocked = false) {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const win = frame.contentWindow as Window;
  let closed = false;
  Object.defineProperty(win, "closed", { get: () => closed, configurable: true });
  win.close = () => {
    if (closed) return;
    closed = true;
    win.dispatchEvent(new Event("pagehide"));
  };
  const open = vi.fn((_url?: string, _target?: string, _features?: string) => {
    if (blocked) return null;
    closed = false;
    return win;
  });
  vi.stubGlobal("open", open);
  return { win, open, reopen: () => (closed = false) };
}

function Counter() {
  const [count, setCount] = useState(0);
  return (
    <>
      <Button onPress={() => setCount((n) => n + 1)}>{`Count ${count}`}</Button>
      <PopoverTrigger>
        <Button>Details</Button>
        <Popover title="Details">
          <p>More about it</p>
        </Popover>
      </PopoverTrigger>
    </>
  );
}

describe("pop-out window", () => {
  test("without Document Picture-in-Picture, only the viewer's window is offered", async () => {
    fakeWindowOpen();
    renderShell(<Shell annotate={{ active: true, onChange: () => {} }} />);
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.queryByRole("menuitem", { name: "Pop out panel" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Pop out the viewer" })).toBeDefined();
  });

  test("moves the task panel and tools without remounting them, and comes back", async () => {
    const style = document.createElement("style");
    style.textContent = ".x { color: red }";
    document.head.append(style);
    const win = fakePictureInPicture();
    renderShell(<Shell taskPanel={<Counter />} annotate={{ active: true, onChange: () => {} }} />);
    await userEvent.click(screen.getByRole("button", { name: "Count 0" }));
    await more("Pop out panel");
    const pip = within(win.document.body);
    // The state survived the move: the zone's nodes moved, React kept them.
    expect(pip.getByRole("button", { name: "Count 1" })).toBeDefined();
    expect(pip.getByRole("toolbar", { name: "Viewer tools" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Count 1" })).toBeNull();
    expect(zone("task-panel-place")?.hidden).toBe(true);
    // The More menu offers the way back, and nothing to fold while the panel is away.
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("menuitem", { name: "Dock panel" })).toBeDefined();
    expect(zone("toggle-tasks")).toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(win.document.head.textContent).toContain(".x { color: red }");
    expect(win.document.title).toBe("Tasks and tools");
    // Keys typed in the window reach the shell's shortcuts.
    await act(async () => {
      win.document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "p", bubbles: true }));
    });
    expect(screen.getByRole("main").textContent).toContain("1 points");
    // Overlays open in the window that holds their button.
    await userEvent.click(pip.getByRole("button", { name: "Details" }));
    expect(pip.getByRole("dialog", { name: "Details" }).textContent).toContain("More about it");
    expect(screen.queryByRole("dialog", { name: "Details" })).toBeNull();
    await userEvent.keyboard("{Escape}");

    // The button travels with the tools: in the window, it puts them back.
    await userEvent.click(pip.getByRole("button", { name: "Dock panel" }));
    expect(screen.getByRole("button", { name: "Count 1" })).toBeDefined();
    expect(win.document.body.textContent).toBe("");
    expect(zone("task-panel-place")?.hidden).toBe(false);

    // A Lock closes it (`closePopOut`), as the user closing the window does.
    await more("Pop out panel");
    expect(pip.getByRole("button", { name: "Count 1" })).toBeDefined();
    act(() => closePopOut());
    expect(screen.getByRole("button", { name: "Count 1" })).toBeDefined();
    expect(screen.getByRole("toolbar", { name: "Viewer tools" })).toBeDefined();
    style.remove();
  });

  test("moves the viewer and tools to an ordinary window, keeping its state", async () => {
    fakePictureInPicture();
    const { win, open } = fakeWindowOpen();
    renderShell(
      <Shell taskPanel={<p>No tasks.</p>} annotate={{ active: true, onChange: () => {} }} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Point" }));
    await more("Pop out the viewer");
    const pip = within(win.document.body);
    // The viewer kept its state; the page keeps the task panel and says where the viewer is.
    expect(pip.getByText("mpr viewer of s1: 1 points")).toBeDefined();
    expect(pip.getByRole("toolbar", { name: "Viewer tools" })).toBeDefined();
    expect(pip.getByRole("main", { name: "Viewer" })).toBeDefined();
    expect(win.document.title).toBe("Viewer");
    // An ordinary popup window, opened in the press, at the viewer's size at least, plus the
    // toolbar's one row above it.
    expect(open).toHaveBeenCalledOnce();
    const [url, target, features] = open.mock.calls[0] ?? [];
    expect([url, target]).toEqual(["", "_blank"]);
    expect(features).toMatch(/^popup=yes,width=480,height=401,left=-?\d+,top=-?\d+$/);
    expect(screen.queryByText(/mpr viewer of s1/)).toBeNull();
    expect(zone("workspace-task-panel")?.hidden).toBe(false);
    expect(zone("viewer-away")?.textContent).toContain("Viewer is in the pop-out window.");
    // One window at a time: the task panel's pop-out is not offered meanwhile.
    expect(pip.queryByRole("menuitem", { name: "Pop out panel" })).toBeNull();
    // React's handlers inside the viewer still work in the window (a portal zone).
    await userEvent.click(pip.getByRole("button", { name: "Point" }));
    expect(pip.getByText("mpr viewer of s1: 2 points")).toBeDefined();

    // A drag the viewer's tools follow on the page's document: the window's events reach it.
    const moves = vi.fn();
    document.addEventListener("mousemove", moves);
    win.document.body.dispatchEvent(
      new (win as Window & typeof globalThis).MouseEvent("mousemove", {
        bubbles: true,
        clientX: 12,
        clientY: 34,
      }),
    );
    document.removeEventListener("mousemove", moves);
    expect(moves).toHaveBeenCalledOnce();
    expect(moves.mock.calls[0]?.[0]).toMatchObject({ clientX: 12, clientY: 34 });

    // The page's button brings it back, with its state.
    await userEvent.click(
      within(zone("viewer-away") as HTMLElement).getByRole("button", {
        name: "Put the viewer back",
      }),
    );
    expect(screen.getByText("mpr viewer of s1: 2 points")).toBeDefined();
    expect(win.document.body.textContent).toBe("");
    expect(zone("viewer-away")).toBeNull();

    // While it is out, the page's animation frames go through the relay; closing the window (the
    // user's close button) brings the viewer back and the page's own frames.
    const ownFrames = window.requestAnimationFrame;
    await more("Pop out the viewer");
    expect(within(win.document.body).getByText("mpr viewer of s1: 2 points")).toBeDefined();
    expect(window.requestAnimationFrame).not.toBe(ownFrames);
    act(() => win.close());
    expect(screen.getByText("mpr viewer of s1: 2 points")).toBeDefined();
    expect(window.requestAnimationFrame).toBe(ownFrames);
  });

  test("a window the browser blocked says so, and the viewer stays", async () => {
    const { open } = fakeWindowOpen(true);
    const onNotice = vi.fn();
    const { unmount } = renderShell(<Shell onNotice={onNotice} />);
    await more("Pop out the viewer");
    expect(open).toHaveBeenCalledOnce();
    expect(onNotice).toHaveBeenCalledWith({
      title: "The browser blocked the window. Allow pop-ups for this site and try again.",
      tone: "error",
    });
    expect(zone("viewer-away")).toBeNull();
    expect(screen.getByRole("main").textContent).toContain("viewer of s1");
    unmount();

    // Without the app's toasts, the shell shows it under the top bar.
    renderShell(<Shell />);
    await more("Pop out the viewer");
    expect(screen.getByRole("alert").textContent).toContain("The browser blocked the window.");
  });

  test("leaving the workspace closes the viewer's window", async () => {
    const { win } = fakeWindowOpen();
    const { unmount } = renderShell(<Shell />);
    await more("Pop out the viewer");
    expect(win.closed).toBe(false);
    unmount();
    expect(win.closed).toBe(true);
  });
});
