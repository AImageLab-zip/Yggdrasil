import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { HangingProtocol, ModalityPlugin, ViewerProps } from "@yggdrasil/plugin-api";
import { Button } from "@yggdrasil/ui";
import { expectNoAxeViolations } from "@yggdrasil/ui/testing";
import { useEffect, useRef, useState } from "react";
import { IntlProvider } from "react-intl";
import { describe, expect, test } from "vitest";
import {
  AUTO_GRID,
  assignSeries,
  autoGrid,
  type HangingSeries,
  HangingView,
  NavigationLink,
  ToolbarGroup,
  useShortcut,
  useViewerCell,
  ViewerSlot,
  WorkspaceShell,
  type WorldPoint,
  withAutoGrid,
} from "../src/index.ts";

const SEQUENCES = [
  { id: "T1", name: "T1 weighted" },
  { id: "T1c", name: "T1 post-contrast" },
  { id: "T2", name: "T2" },
  { id: "FLAIR", name: "T2-FLAIR" },
];

const QUAD: HangingProtocol = {
  rows: 2,
  columns: 2,
  linked: true,
  cells: ["t1", "t1c", "t2", "flair"].map((sequence) => ({ sequence, layout: "plane" })),
};

const series = (...items: [string, string | undefined][]): HangingSeries[] =>
  items.map(([id, sequence]) => ({ id, sequence, label: sequence ?? id }));

describe("assignSeries", () => {
  test("matches cells to sequences by ID or name, ignoring case and punctuation", () => {
    const assigned = assignSeries(
      QUAD,
      series(["a", "FLAIR"], ["b", "T2"], ["c", "T1c"], ["d", "T1"]),
      SEQUENCES,
    );
    expect(assigned.map((item) => item?.id)).toEqual(["d", "c", "b", "a"]);
    const byName: HangingProtocol = { ...QUAD, cells: [{ sequence: "t2 flair" }] };
    expect(assignSeries(byName, series(["a", "T2"], ["b", "FLAIR"]), SEQUENCES)[0]?.id).toBe("b");
  });

  test("fills cells left empty with the other series, in manifest sequence order", () => {
    const other = [
      { id: "T1w", name: "T1w" },
      { id: "Gd", name: "Gadolinium" },
      { id: "T2w", name: "T2w" },
    ];
    // No rule matches: the grid takes the series in the manifest's order.
    const assigned = assignSeries(
      QUAD,
      series(["x", "T2w"], ["y", undefined], ["z", "T1w"], ["w", "Gd"]),
      other,
    );
    expect(assigned.map((item) => item?.id)).toEqual(["z", "w", "x", "y"]);
    // A missing sequence leaves its cell empty when nothing else remains.
    expect(
      assignSeries(QUAD, series(["a", "T1"], ["b", "T2"]), SEQUENCES).map((item) => item?.id),
    ).toEqual(["a", undefined, "b", undefined]);
  });
});

test("a navigation link reaches every other member until it leaves", () => {
  const link = new NavigationLink();
  const seen: [string, WorldPoint | null][] = [];
  const a = link.join((point) => seen.push(["a", point]));
  const b = link.join((point) => seen.push(["b", point]));
  link.join((point) => seen.push(["c", point]));
  a.navigate([1, 2, 3]);
  b.leave();
  a.navigate([4, 5, 6]);
  expect(seen).toEqual([
    ["b", [1, 2, 3]],
    ["c", [1, 2, 3]],
    ["c", [4, 5, 6]],
  ]);
  // A viewer without patient geometry sends its place by index.
  const fractions: (number | undefined)[] = [];
  const d = link.join((point, fraction) => fractions.push(point === null ? fraction : -1));
  a.navigate(null, 0.5);
  d.leave();
  expect(fractions).toEqual([0.5]);
});

/** A viewer that follows and moves the cells' shared position, with a tool and a key. */
function CellViewer({ target, layout }: ViewerProps) {
  const { active, link } = useViewerCell();
  const [at, setAt] = useState("start");
  const navigate = useRef<(point: WorldPoint) => void>(undefined);
  useEffect(() => {
    if (!link) return;
    const joined = link.join((point) => setAt(point?.join(",") ?? "none"));
    navigate.current = joined.navigate;
    return joined.leave;
  }, [link]);
  const move = () => {
    setAt("moved");
    navigate.current?.([1, 2, 3]);
  };
  // The same ID in every cell: only the active cell may register it.
  useShortcut(
    active ? { id: "cell.move", keys: "m", label: "Move", group: "Cells", run: move } : null,
  );
  return (
    <>
      {active && (
        <ToolbarGroup label="Cell tools" data-guide="cell-tools">
          <Button onPress={move}>Move {target.id}</Button>
        </ToolbarGroup>
      )}
      <p>
        {layout} viewer of {target.id} at {at}
      </p>
    </>
  );
}

const plugin: ModalityPlugin = {
  descriptor: {
    id: "test.volume",
    version: "1.0.0",
    name: "Volumes",
    category: "volumetric-radiology",
    coordinateSpaces: ["voxel"],
    formats: [{ id: "raw", name: "Raw" }],
    layouts: ["mpr", "plane"],
    hangingProtocols: ["single", "quad"],
    annotationTypes: [],
  },
  viewers: { mpr: CellViewer, plane: CellViewer },
  hangingProtocols: { single: { rows: 1, columns: 1, cells: [{}] }, quad: QUAD },
};

function Study({ protocol }: { protocol?: string }) {
  return (
    <IntlProvider locale="en">
      <WorkspaceShell header="Demo" worklist="Patients" taskPanel="Tasks">
        <HangingView
          plugin={plugin}
          protocol={protocol}
          series={series(["s-flair", "FLAIR"], ["s-t1", "T1"], ["s-t2", "T2"], ["s-t1c", "T1c"])}
          sequences={SEQUENCES}
          renderSeries={(item, layout) => (
            <ViewerSlot
              plugin={plugin}
              target={{ kind: "series", id: item.id }}
              data={{ assets: [], read: () => Promise.reject(new Error("none")) }}
              layout={layout ?? "mpr"}
              fallback="none"
            />
          )}
          fallback="no protocol"
        />
      </WorkspaceShell>
    </IntlProvider>
  );
}

describe("HangingView", () => {
  test("lays out the manifest's protocol: cells by sequence, one active, navigation linked", async () => {
    render(<Study protocol="quad" />);
    const cells = screen
      .getAllByRole("region")
      .filter((cell) => cell.dataset.guide === "hanging-cell");
    expect(cells.map((cell) => cell.textContent)).toEqual([
      "plane viewer of s-t1 at startT1",
      "plane viewer of s-t1c at startT1c",
      "plane viewer of s-t2 at startT2",
      "plane viewer of s-flair at startFLAIR",
    ]);
    // No layout switch inside a protocol's cells; one set of tools, the active cell's.
    expect(screen.queryByRole("button", { name: /^Layout/ })).toBeNull();
    expect(document.querySelectorAll('[data-guide="cell-tools"]')).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Move s-t1" })).toBeDefined();

    // Moving the active cell moves the others, not itself.
    await userEvent.click(screen.getByRole("button", { name: "Move s-t1" }));
    expect(cells.map((cell) => cell.querySelector("p")?.textContent)).toEqual([
      "plane viewer of s-t1 at moved",
      "plane viewer of s-t1c at 1,2,3",
      "plane viewer of s-t2 at 1,2,3",
      "plane viewer of s-flair at 1,2,3",
    ]);

    // Another cell becomes active from its label; its viewer gets the tools and the key.
    const t2 = cells[2];
    if (!t2) throw new Error("no T2 cell");
    await userEvent.click(within(t2).getByRole("button", { name: "T2: make active" }));
    expect(t2.dataset.active).toBe("true");
    expect(cells[0]?.dataset.active).toBe("false");
    expect(screen.queryByRole("button", { name: "Move s-t1" })).toBeNull();
    await act(async () => {
      await userEvent.keyboard("m");
    });
    expect(cells[0]?.querySelector("p")?.textContent).toBe("plane viewer of s-t1 at 1,2,3");
    expect(t2.querySelector("p")?.textContent).toBe("plane viewer of s-t2 at moved");
    await expectNoAxeViolations();
  });

  test("double-clicking a cell enlarges it over the others, and again puts it back", async () => {
    render(<Study protocol="quad" />);
    const cells = screen
      .getAllByRole("region")
      .filter((cell) => cell.dataset.guide === "hanging-cell");
    const t2 = cells[2];
    if (!t2) throw new Error("no T2 cell");
    await userEvent.dblClick(t2);
    expect(t2.dataset.enlarged).toBe("true");
    expect(t2.dataset.active).toBe("true");
    // The others keep their viewers underneath.
    expect(cells[0]?.textContent).toContain("plane viewer of s-t1");
    await userEvent.dblClick(t2);
    expect(t2.dataset.enlarged).toBeUndefined();
  });

  test("switches protocols; the single protocol shows the first sequence alone", async () => {
    render(<Study />);
    // Without a manifest choice, the descriptor's first protocol that fills its cells.
    const main = screen.getByRole("main");
    expect(main.textContent).toContain("mpr viewer of s-t1 at start");
    // Alone, the viewer keeps its layout switch and needs no cell label.
    expect(screen.getByRole("button", { name: /^Layout/ })).toBeDefined();
    expect(main.querySelector('[data-guide="hanging-cell-label"]')).toBeNull();
    // The protocols are one entry of the toolbar, which opens them by name.
    await userEvent.click(screen.getByRole("button", { name: "Hanging protocol" }));
    const protocols = screen.getByRole("radiogroup", { name: "Hanging protocol" });
    expect(
      within(protocols).getByRole("radio", { name: "One series" }).getAttribute("aria-checked"),
    ).toBe("true");
    await userEvent.click(within(protocols).getByRole("radio", { name: /^2 × 2: / }));
    expect(main.querySelectorAll('[data-guide="hanging-cell"]')).toHaveLength(4);
  });
  test("a study that cannot fill the protocol opens in one that it can, on a filled cell", () => {
    render(
      <IntlProvider locale="en">
        <WorkspaceShell header="Demo" worklist="Patients" taskPanel="Tasks">
          <HangingView
            plugin={plugin}
            protocol="quad"
            series={series(["s-flair", "FLAIR"])}
            sequences={SEQUENCES}
            renderSeries={(item) => <p>{`viewer of ${item.id}`}</p>}
            fallback="no protocol"
          />
        </WorkspaceShell>
      </IntlProvider>,
    );
    const main = screen.getByRole("main");
    expect(
      main.querySelector('[data-guide="hanging-protocol"]')?.getAttribute("data-protocol"),
    ).toBe("single");
    expect(main.textContent).toContain("viewer of s-flair");
    // Chosen anyway, the grid makes the filled cell the active one.
    fireEvent.click(screen.getByRole("button", { name: "Hanging protocol" }));
    fireEvent.click(screen.getByRole("radio", { name: /^2 × 2: / }));
    const cells = [...main.querySelectorAll<HTMLElement>('[data-guide="hanging-cell"]')];
    expect(cells.find((cell) => cell.dataset.active === "true")?.dataset.series).toBe("s-flair");
  });

  test("a cell names the volume it shows; the viewer gets it through the slot", () => {
    function VolumeViewer({ target, volume }: ViewerProps) {
      return <p>{`${target.id} volume ${volume ?? "first"}`}</p>;
    }
    const echoes: ModalityPlugin = {
      ...plugin,
      descriptor: { ...plugin.descriptor, hangingProtocols: ["echoes"] },
      viewers: { mpr: VolumeViewer },
      hangingProtocols: {
        echoes: {
          rows: 1,
          columns: 3,
          cells: [
            { sequence: "t1" },
            { sequence: "t2", volume: 1 },
            { sequence: "flair", volume: 0 },
          ],
        },
      },
    };
    render(
      <IntlProvider locale="en">
        <WorkspaceShell header="Demo" worklist="Patients" taskPanel="Tasks">
          <HangingView
            plugin={echoes}
            series={series(["s-flair", "FLAIR"], ["s-t1", "T1"], ["s-t2", "T2"])}
            sequences={SEQUENCES}
            renderSeries={(item, layout, volume) => (
              <ViewerSlot
                plugin={echoes}
                target={{ kind: "series", id: item.id }}
                data={{ assets: [], read: () => Promise.reject(new Error("none")) }}
                layout={layout ?? "mpr"}
                volume={volume}
                fallback="none"
              />
            )}
            fallback="no protocol"
          />
        </WorkspaceShell>
      </IntlProvider>,
    );
    const cells = [...document.querySelectorAll('[data-guide="hanging-cell"] p')];
    expect(cells.map((cell) => cell.textContent)).toEqual([
      "s-t1 volume first",
      "s-t2 volume 1",
      "s-flair volume 0",
    ]);
  });

  test("the host keeps the chosen protocol, and each cell knows its place in it", async () => {
    const choices: string[] = [];
    render(
      <IntlProvider locale="en">
        <WorkspaceShell header="Demo" worklist="Patients" taskPanel="Tasks">
          <HangingView
            plugin={plugin}
            chosen="quad"
            onChoose={(next) => choices.push(next)}
            series={series(["s-flair", "FLAIR"], ["s-t1", "T1"], ["s-t2", "T2"], ["s-t1c", "T1c"])}
            sequences={SEQUENCES}
            renderSeries={(item, _layout, _volume, place) => (
              <p>{`${item.id} in ${place.protocol} cell ${place.cell}`}</p>
            )}
            fallback="no protocol"
          />
        </WorkspaceShell>
      </IntlProvider>,
    );
    const main = screen.getByRole("main");
    // The address' protocol opens, not the descriptor's first.
    expect(
      [...main.querySelectorAll('[data-guide="hanging-cell"] p')].map((cell) => cell.textContent),
    ).toEqual([
      "s-t1 in quad cell 0",
      "s-t1c in quad cell 1",
      "s-t2 in quad cell 2",
      "s-flair in quad cell 3",
    ]);
    await userEvent.click(screen.getByRole("button", { name: "Hanging protocol" }));
    await userEvent.click(screen.getByRole("radio", { name: "One series" }));
    expect(choices).toEqual(["single"]);
    expect(main.textContent).toContain("s-t1 in single cell 0");
  });
});

describe("the automatic grid", () => {
  test("is as square as it can be, never taller than wide", () => {
    const shape = (count: number) => {
      const grid = autoGrid(count);
      return [grid.rows, grid.columns, grid.cells.length];
    };
    expect(shape(1)).toEqual([1, 1, 1]);
    expect(shape(2)).toEqual([1, 2, 2]);
    expect(shape(4)).toEqual([2, 2, 4]);
    expect(shape(5)).toEqual([2, 3, 5]);
    expect(shape(7)).toEqual([3, 3, 7]);
    expect(autoGrid(5).linked).toBeUndefined();
  });

  test("lays out a modality without protocols; one with its own keeps them", () => {
    expect(withAutoGrid(plugin, 4)).toBe(plugin);
    const photos: ModalityPlugin = {
      ...plugin,
      descriptor: { ...plugin.descriptor, hangingProtocols: undefined },
      hangingProtocols: undefined,
    };
    expect(withAutoGrid(photos, 1)).toBe(photos);
    const laid = withAutoGrid(photos, 5);
    expect(laid.descriptor.hangingProtocols).toEqual([AUTO_GRID]);
    expect(laid.hangingProtocols?.[AUTO_GRID]).toEqual(autoGrid(5));
  });

  test("shows a study's photographs together; a click or Open shows one alone", async () => {
    const photos: ModalityPlugin = {
      ...plugin,
      descriptor: { ...plugin.descriptor, layouts: ["mpr"], hangingProtocols: undefined },
      hangingProtocols: undefined,
    };
    const views = [
      { id: "frontal", name: "Frontal" },
      { id: "right", name: "Right" },
      { id: "left", name: "Left" },
      { id: "upper", name: "Upper" },
      { id: "lower", name: "Lower" },
    ];
    const opened: string[] = [];
    render(
      <IntlProvider locale="en">
        <WorkspaceShell header="Demo" worklist="Patients" taskPanel="Tasks">
          <HangingView
            plugin={photos}
            series={series(
              ["p-lower", "lower"],
              ["p-upper", "upper"],
              ["p-frontal", "frontal"],
              ["p-left", "left"],
              ["p-right", "right"],
            )}
            sequences={views}
            renderSeries={(item) => <p>photo {item.id}</p>}
            onOpenSeries={(item) => opened.push(item.id)}
            fallback="no protocol"
          />
        </WorkspaceShell>
      </IntlProvider>,
    );
    const grid = document.querySelector<HTMLElement>('[data-guide="hanging-protocol"]');
    expect(grid?.dataset.protocol).toBe(AUTO_GRID);
    expect(grid?.style.gridTemplateColumns).toBe("repeat(3, minmax(0, 1fr))");
    const cells = screen
      .getAllByRole("region")
      .filter((cell) => cell.dataset.guide === "hanging-cell");
    // In the entry's sequence order, whatever order they came in.
    expect(cells.map((cell) => cell.dataset.series)).toEqual([
      "p-frontal",
      "p-right",
      "p-left",
      "p-upper",
      "p-lower",
    ]);
    // No protocols to switch between.
    expect(screen.queryByRole("button", { name: "Hanging protocol" })).toBeNull();
    const left = cells[2];
    if (!left) throw new Error("no third cell");
    fireEvent.pointerDown(left, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(left, { button: 0, clientX: 11, clientY: 10 });
    expect(opened).toEqual(["p-left"]);
    // A drag (a pan) opens nothing.
    fireEvent.pointerDown(left, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(left, { button: 0, clientX: 60, clientY: 40 });
    expect(opened).toEqual(["p-left"]);
    await userEvent.click(screen.getByRole("button", { name: "Open upper alone" }));
    expect(opened).toEqual(["p-left", "p-upper"]);
    await expectNoAxeViolations();
  });
});
