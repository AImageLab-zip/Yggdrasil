import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { geometryTypes } from "@yggdrasil/annotation-geometry";
import { uuidv7 } from "@yggdrasil/crypto";
import { PluginRegistry } from "@yggdrasil/plugin-api";
import type { Selector, Task } from "@yggdrasil/specs";
import { expectNoAxeViolations } from "@yggdrasil/ui/testing";
import { PointerValue, type ShapeLayer, ShownValues, UndoStack } from "@yggdrasil/viewer-shell";
import { useState } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import { AnnotateSection } from "./AnnotateSection.tsx";
import type { OpenedAnnotation } from "./api.ts";
import type { AssignedTo } from "./assigned.ts";
import { LabelmapStore, type WorkspaceLabelmaps } from "./labelmaps.ts";
import { LeaveHooks } from "./leave.ts";
import { AnnotationSession, type Backend, SaveError } from "./session.ts";
import { setReaderLabelsOnShapes } from "./shapeLabels.ts";
import { setShapeListOpen } from "./shapeList.ts";
import { useWorkspaceShapes } from "./shapes.ts";
import type { Section } from "./tasks.ts";

afterEach(() => {
  cleanup();
  setShapeListOpen(false);
  setReaderLabelsOnShapes(null);
});

const registry = new PluginRegistry();
for (const type of geometryTypes) registry.registerAnnotationType(type);

const tasks: Task[] = [
  {
    id: "landmarks",
    name: "Landmarks",
    type: "ygg.geometry.point@1",
    level: "series",
    modality: "ct",
    required: true,
    config: {
      labels: [
        { id: "centre", name: "Lesion centre", color: "#E5484D" },
        { id: "spine", name: "Spine", color: "#30A46C" },
      ],
    },
  },
];
const seriesId = uuidv7();
const READER = uuidv7();
const point = (x: number): Selector => ({
  space: "patient-LPS",
  frameOfReference: "series",
  geometry: { type: "Point", coordinates: [x, 2, 3] },
});

/** A workspace without labelmap tasks. */
const noLabelmaps = (session: AnnotationSession): WorkspaceLabelmaps => ({
  ready: async () => {},
  layer: {
    labelmaps: [],
    opacity: 0.55,
    tool: null,
    geometry: () => {},
    stroke: () => {},
    disarm: () => {},
  },
  tasks: new Map(),
  tool: null,
  brush: {
    mode: "brush",
    size: 10,
    ranged: false,
    range: {},
    tolerance: 100,
    toleranceShare: 0.08,
    grow3d: false,
    reach: 30,
    follow: true,
  },
  picking: null,
  setPicking: () => {},
  pointer: new PointerValue(),
  values: new ShownValues(),
  geometry: undefined,
  geometryOf: () => undefined,
  millimetres: () => true,
  brushSize: () => ({ size: 10, max: 100 }),
  setBrushSize: () => {},
  store: new LabelmapStore(
    {
      read: async () => new Uint8Array(),
      parse: async () => {
        throw new Error("no masks");
      },
      write: async () => uuidv7(),
      saveDraft: async () => {},
      loadDrafts: async () => [],
      deleteDraft: async () => {},
    },
    session,
  ),
  arm: () => {},
  disarm: () => {},
  setBrush: () => {},
  paintOver: () => ({ on: false, locked: false }),
  setPaintOver: () => {},
  opacity: 0.55,
  setOpacity: () => {},
  labelDisplay: () => ({ visible: true, opacity: 1 }),
  setLabelDisplay: () => {},
  interpolate: () => undefined,
  shown: new Set(),
  toggle: () => {},
  setShown: () => {},
  visible: () => true,
  setVisible: () => {},
  holds: () => false,
  answered: () => false,
  unticked: () => new Set(),
  setTicked: () => {},
  start: async () => {},
  unreadable: () => undefined,
  paint: () => "locked",
  copyFrame: async () => "locked",
  interpolateFrames: async () => "locked",
  accept: () => 0,
  clear: () => "unchanged",
  onImage: undefined,
  paintFrames: async () => "unchanged",
});

function backend() {
  const stamp = () => new Date().toISOString();
  return {
    create: vi.fn<Backend["create"]>(async (_info, id, body, status) => ({
      id,
      revision: 1,
      status,
      body,
      updatedAt: stamp(),
    })),
    revise: vi.fn<Backend["revise"]>(async (_info, server, body, status) => ({
      ...server,
      revision: server.revision + 1,
      status,
      body,
      updatedAt: stamp(),
    })),
    submit: vi.fn<Backend["submit"]>(async (server) => ({ ...server, status: "submitted" })),
    remove: vi.fn<Backend["remove"]>(async () => {}),
    fetchMine: vi.fn<Backend["fetchMine"]>(async () => null),
    saveLocal: vi.fn<Backend["saveLocal"]>(async () => {}),
    deleteLocal: vi.fn<Backend["deleteLocal"]>(async () => {}),
  } satisfies Backend;
}

/** The section with its shapes, and the layer the viewers would get. */
function renderShapes(
  session: AnnotationSession,
  undo: UndoStack,
  {
    annotations = [],
    opinions = false,
    items = tasks,
    others,
    gone = new Set<string>(),
  }: {
    annotations?: OpenedAnnotation[];
    opinions?: boolean;
    items?: Task[];
    /** Tasks only other people annotate. */
    others?: ReadonlyMap<string, AssignedTo>;
    /** What the server keeps of the reader's dismissals; changed as they dismiss. */
    gone?: Set<string>;
  } = {},
) {
  const manifest = { manifestVersion: 1, modalities: [], tasks: items } as never;
  const section: Section = {
    level: "series",
    target: { kind: "series", id: seriesId },
    tasks: items,
  };
  const layer: { current?: ShapeLayer } = {};
  const leave = new LeaveHooks();
  const Host = () => {
    const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set(gone));
    const shapes = useWorkspaceShapes({
      dismissed: {
        ids,
        set: (id, dismissed) => {
          if (dismissed) gone.add(id);
          else gone.delete(id);
          setIds(new Set(gone));
        },
      },
      session,
      manifest,
      registry,
      annotations,
      userId: READER,
      opinions,
      canWrite: true,
      others,
      seriesId,
      image: undefined,
      onImage: () => {},
      undo,
    });
    layer.current = shapes.layer;
    return (
      <AnnotateSection
        projectId={uuidv7()}
        submission="explicit"
        section={section}
        heading="Series · CT"
        slots={session.getSnapshot()}
        session={session}
        registry={registry}
        context={{ items, path: { series: seriesId }, answer: () => undefined }}
        userId={READER}
        canWrite
        assignedTo={(task) => others?.get(task.id)}
        active={undefined}
        onActivate={() => {}}
        onChange={() => {}}
        onSubmitted={() => {}}
        taskName={(task) => String(task.name)}
        shapes={shapes}
        labelmaps={noLabelmaps(session)}
        annotations={annotations}
        toolKeys={new Map([["landmarks", "p"]])}
        leave={leave}
      />
    );
  };
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages}>
        <Host />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { ...view, layer, leave };
}

describe("geometry tasks in the panel", () => {
  it("offer no tool, and no shape to change, on a task assigned to other people", async () => {
    const session = new AnnotationSession(backend());
    const undo = new UndoStack();
    const mine = renderShapes(session, undo);
    await userEvent.click(screen.getByRole("radio", { name: "Spine" }));
    act(() => mine.layer.current?.add({ kind: "series", id: seriesId }, point(1)));
    expect(mine.layer.current?.shapes[0]?.editable).toBe(true);
    mine.unmount();
    const { layer, container } = renderShapes(session, undo, {
      others: new Map([["landmarks", "nobody"]]),
    });
    expect(screen.getByText(/^Nobody is assigned to this task yet\./)).toBeTruthy();
    expect(layer.current?.shapes[0]?.editable).toBe(false);
    for (const label of screen.queryAllByRole("radio")) await userEvent.click(label);
    expect(layer.current?.tool).toBeNull();
    expect(container.querySelector('[aria-label^="Delete"]')).toBeNull();
    session.dispose();
  });

  it("arm the tool with a label, list the shapes drawn, delete and undo them, and submit", async () => {
    const api = backend();
    const session = new AnnotationSession(api);
    const undo = new UndoStack();
    const { layer, container, leave } = renderShapes(session, undo);
    const user = userEvent.setup();

    expect(screen.getByText("No shapes yet.")).toBeTruthy();
    expect(layer.current?.tool).toBeNull();
    await user.click(screen.getByRole("radio", { name: "Spine" }));
    expect(layer.current?.tool).toMatchObject({
      taskId: "landmarks",
      geometry: "Point",
      level: "series",
      labelId: "spine",
      color: "#30A46C",
    });
    expect(layer.current?.series).toBe(seriesId);
    await expectNoAxeViolations();

    // The viewer reports two points: two annotations, listed and drawn with the label's colour.
    act(() => layer.current?.add({ kind: "series", id: seriesId }, point(1)));
    act(() => layer.current?.add({ kind: "series", id: seriesId }, point(2)));
    // The list is collapsed: its disclosure counts them, and the selected shape (the last drawn)
    // is listed alone; nothing selected, none is.
    const disclosure = screen.getByRole("button", { name: "Shapes (2)" });
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    expect(screen.getByText("Spine 2")).toBeTruthy();
    act(() => layer.current?.select(null));
    await waitFor(() => expect(screen.queryAllByRole("listitem")).toHaveLength(0));
    await user.click(disclosure);
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    expect(localStorage.getItem("ygg-shape-list")).toBe("open");
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
    expect(screen.getByText("Spine 1")).toBeTruthy();
    expect(layer.current?.shapes.map((shape) => shape.selector)).toEqual([point(1), point(2)]);
    expect(layer.current?.shapes[0]).toMatchObject({ color: "#30A46C", editable: true, own: true });
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2), { timeout: 5000 });
    expect(api.create.mock.calls[0]?.[2]).toEqual({ body: { label: "spine" }, selector: point(1) });

    // A move from the viewer, then a deletion from the panel; both undo.
    const first = layer.current?.shapes[0]?.key ?? "";
    act(() => layer.current?.change(first, point(7)));
    expect(layer.current?.shapes[0]?.selector).toEqual(point(7));
    const items = container.querySelectorAll('[data-guide="shape-item"]');
    await user.click(
      within(items[1] as HTMLElement).getByRole("button", { name: "Delete Spine 2" }),
    );
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    act(() => {
      undo.undo();
    });
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
    expect(layer.current?.shapes.map((shape) => shape.selector)).toEqual([point(7), point(2)]);
    act(() => {
      undo.undo();
    });
    expect(layer.current?.shapes[0]?.selector).toEqual(point(1));
    await expectNoAxeViolations();

    // Delete on a row deletes its shape, from the list alone (the last row, as reported).
    const rows = container.querySelectorAll('[data-guide="shape-select"]');
    (rows[1] as HTMLElement).focus();
    await user.keyboard("{Delete}");
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    act(() => {
      undo.undo();
    });
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));

    // Leaving annotation mode submits both shapes (explicit submission); no chip says so.
    act(() => leave.run());
    await waitFor(
      () =>
        expect(
          [...session.getSnapshot().values()]
            .filter((state) => state.value !== undefined)
            .map((state) => state.server?.status),
        ).toEqual(["submitted", "submitted"]),
      { timeout: 5000 },
    );
    expect(screen.queryByText("Submitted")).toBeNull();
    session.dispose();
  }, 20_000);
});

describe("relabelling", () => {
  it("gives the selected shape another label from its row, autosaved and undoable", async () => {
    const api = backend();
    const session = new AnnotationSession(api);
    const undo = new UndoStack();
    const { layer, container } = renderShapes(session, undo);
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: "Spine" }));
    act(() => layer.current?.add({ kind: "series", id: seriesId }, point(1)));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1), { timeout: 5000 });
    // Drawing selects the new shape: its row offers the label control.
    const edit = container.querySelector('[data-guide="shape-edit"]') as HTMLElement;
    expect(edit).toBeTruthy();
    await user.click(within(edit).getByRole("radio", { name: "Lesion centre" }));
    expect(layer.current?.shapes[0]).toMatchObject({ label: "Lesion centre", color: "#E5484D" });
    await waitFor(() => expect(api.revise).toHaveBeenCalled(), { timeout: 5000 });
    expect(api.revise.mock.calls.at(-1)?.[2]).toEqual({
      body: { label: "centre" },
      selector: point(1),
    });
    // Numbered per label: the only Lesion centre has no number.
    expect(screen.queryByText("Lesion centre 1")).toBeNull();
    expect(screen.getAllByText("Lesion centre").length).toBeGreaterThan(0);
    await expectNoAxeViolations();
    act(() => {
      undo.undo();
    });
    expect(layer.current?.shapes[0]).toMatchObject({ label: "Spine" });
    session.dispose();
  }, 20_000);
});

describe("relabelling from a long label list", () => {
  it("filters more than eight labels as one types, and relabels with the pick", async () => {
    const anatomy = [
      "Liver",
      "Spleen",
      "Pancreas",
      "Left kidney",
      "Right kidney",
      "Aorta",
      "Stomach",
      "Gallbladder",
      "Duodenum",
      "Left adrenal gland",
    ];
    const first = tasks[0] as Task;
    const many: Task[] = [
      {
        ...first,
        config: {
          labels: anatomy.map((name, n) => ({
            id: `l${n}`,
            name,
            color: `#${(0x203040 + n * 0x101010).toString(16).toUpperCase()}`,
          })),
        },
      },
    ];
    const api = backend();
    const session = new AnnotationSession(api);
    const undo = new UndoStack();
    const { layer, container } = renderShapes(session, undo, { items: many });
    const user = userEvent.setup();
    // Up to twelve labels: one list, a row each.
    const list = container.querySelector('[data-guide="shape-labels"]') as HTMLElement;
    await user.click(within(list).getByRole("radio", { name: "Spleen" }));
    act(() => layer.current?.add({ kind: "series", id: seriesId }, point(1)));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1), { timeout: 5000 });
    const edit = container.querySelector('[data-guide="shape-edit"]') as HTMLElement;
    // Ten labels: a combo box, not a select.
    const box = within(edit).getByRole("combobox", { name: "Label" });
    expect(within(edit).queryByRole("button", { name: /^Label/ })).toBeNull();
    expect((box as HTMLInputElement).value).toBe("Spleen");
    await user.clear(box);
    await user.type(box, "kid");
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["Left kidney", "Right kidney"]);
    await user.click(screen.getByRole("option", { name: "Right kidney" }));
    expect(layer.current?.shapes[0]).toMatchObject({ label: "Right kidney" });
    await waitFor(() => expect(api.revise).toHaveBeenCalled(), { timeout: 5000 });
    expect(api.revise.mock.calls.at(-1)?.[2]).toEqual({
      body: { label: "l4" },
      selector: point(1),
    });
    await expectNoAxeViolations();
    act(() => {
      undo.undo();
    });
    expect(layer.current?.shapes[0]).toMatchObject({ label: "Spleen" });
    session.dispose();
  }, 20_000);
});

describe("a hole in progress", () => {
  it("goes when the reader takes the saved version of its polygon", async () => {
    const first = tasks[0] as Task;
    const outlines: Task[] = [{ ...first, id: "outline", type: "ygg.geometry.polygon@1" }];
    const ring = (size: number): Selector => ({
      space: "patient-LPS",
      frameOfReference: "series",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0, 3],
            [size, 0, 3],
            [size, size, 3],
            [0, size, 3],
            [0, 0, 3],
          ],
        ],
      },
    });
    const api = backend();
    const session = new AnnotationSession(api);
    const undo = new UndoStack();
    const { layer, container } = renderShapes(session, undo, { items: outlines });
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: "Spine" }));
    act(() => layer.current?.add({ kind: "series", id: seriesId }, ring(10)));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1), { timeout: 5000 });
    const key = layer.current?.shapes[0]?.key ?? "";
    // A hole in progress, then another device changes the polygon.
    await user.click(screen.getByRole("button", { name: "Cut a hole" }));
    expect(layer.current?.tool?.hole).toBe(key);
    act(() =>
      layer.current?.sketch({ kind: "series", id: seriesId }, "Polygon", [
        [2, 2, 3],
        [4, 2, 3],
      ]),
    );
    expect(layer.current?.sketches).toHaveLength(1);
    const created = await api.create.mock.results[0]?.value;
    const theirs = {
      ...created,
      revision: 2,
      body: { body: { label: "spine" }, selector: ring(20) },
    };
    api.revise.mockRejectedValueOnce(new SaveError("conflict", "revision-conflict"));
    api.fetchMine.mockResolvedValue(theirs);
    act(() => layer.current?.change(key, ring(12)));
    const saved = await screen.findByRole(
      "button",
      { name: "Use server version" },
      { timeout: 5000 },
    );
    expect(container.querySelector('[data-guide="annotation-conflict"]')).toBeTruthy();
    await user.click(saved);
    expect(layer.current?.shapes[0]?.selector).toEqual(ring(20));
    expect(layer.current?.sketches).toHaveLength(0);
    expect(layer.current?.tool).toBeNull();
    session.dispose();
  }, 20_000);
});

describe("others' shapes", () => {
  /** A saved shape of `author`'s with `status`. */
  const saved = (author: string, status: string, x: number): OpenedAnnotation =>
    ({
      row: {
        id: uuidv7(),
        task: "landmarks@1",
        target: { kind: "series", id: seriesId },
        status,
        deletedAt: null,
        provenance: { actor: { kind: "user", id: author }, method: "manual" },
      },
      body: { label: "centre" },
      payload: { body: { label: "centre" }, selector: point(x) },
    }) as never;

  it("show submitted work in opinions mode only, never others' drafts, and never as editable", () => {
    const other = uuidv7();
    const annotations = [
      saved(other, "submitted", 1),
      saved(other, "draft", 2),
      saved(READER, "accepted", 3),
    ];
    const session = new AnnotationSession(backend());
    const annotating = renderShapes(session, new UndoStack(), { annotations });
    // Annotating: the reader's own saved shapes only (here, outside the session: read-only).
    expect(annotating.layer.current?.shapes.map((shape) => [shape.selector, shape.own])).toEqual([
      [point(3), true],
    ]);
    expect(annotating.layer.current?.tool).toBeNull();
    cleanup();
    const reviewing = renderShapes(session, new UndoStack(), { annotations, opinions: true });
    const shapes = reviewing.layer.current?.shapes ?? [];
    expect(shapes.map((shape) => [shape.selector, shape.own, shape.editable])).toEqual([
      [point(1), false, false],
      [point(3), true, false],
    ]);
    expect(shapes[0]?.color).toBe("#E5484D");
    // Opinions mode draws nothing.
    expect(reviewing.layer.current?.series).toBeNull();
    session.dispose();
  });
});

describe("the list on a volume", () => {
  it("follows the slice shown, lists all on request, and moves the view to a shape picked", async () => {
    setShapeListOpen(true);
    const api = backend();
    const session = new AnnotationSession(api);
    const undo = new UndoStack();
    const { layer, container } = renderShapes(session, undo);
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: "Spine" }));
    act(() => layer.current?.add({ kind: "series", id: seriesId }, point(1)));
    act(() => layer.current?.add({ kind: "series", id: seriesId }, point(2)));
    act(() => layer.current?.add({ kind: "series", id: seriesId }, point(3)));
    act(() => layer.current?.select(null));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(3));
    // No region statistics: one compact row per shape.
    expect(container.querySelector('[data-guide="shape-measurement"]')).toBeNull();
    const [first, second] = layer.current?.shapes.map((shape) => shape.key) ?? [];

    // The axial view shows the first shape: the list follows it.
    const view = {};
    act(() =>
      layer.current?.slices?.report(view, {
        seriesId,
        view: "axial",
        sliced: true,
        shapes: [first ?? ""],
      }),
    );
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    expect(screen.getByText("Spine 1")).toBeTruthy();
    expect(
      (screen.getByRole("radio", { name: "This slice" }) as HTMLInputElement).checked ||
        screen.getByRole("radio", { name: "This slice" }).getAttribute("aria-checked") === "true",
    ).toBe(true);
    // Scrolled to an empty slice.
    act(() =>
      layer.current?.slices?.report(view, { seriesId, view: "axial", sliced: true, shapes: [] }),
    );
    await screen.findByText("Nothing on this slice.");

    // All lists them all; picking one selects it and asks the views to show it.
    await user.click(screen.getByRole("radio", { name: "All" }));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(3));
    const revealed = vi.fn((_selector: Selector) => true);
    const stop = layer.current?.revealers?.join(revealed);
    await user.click(screen.getByRole("button", { name: "Spine 2" }));
    expect(layer.current?.selected).toBe(second);
    expect(revealed).toHaveBeenCalledWith(point(2));
    stop?.();
    await expectNoAxeViolations();

    // Another series' view: no switch, the whole list.
    act(() =>
      layer.current?.slices?.report(view, {
        seriesId: "other",
        view: "stack",
        sliced: true,
        shapes: [],
      }),
    );
    await waitFor(() => expect(screen.queryByRole("radio", { name: "All" })).toBeNull());
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    session.dispose();
  }, 20_000);
});

describe("labels on shapes", () => {
  const teeth: Task[] = [
    {
      id: "teeth",
      name: "Teeth",
      type: "ygg.geometry.polygon@1",
      level: "series",
      modality: "ct",
      config: {
        labels: [
          { id: "11", name: "Tooth 11", color: "#E5484D" },
          { id: "caries", name: "Caries", color: "#30A46C" },
        ],
        labelsOnShapes: true,
      },
    },
  ];
  const square = (x: number): Selector => ({
    space: "patient-LPS",
    frameOfReference: "series",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [x, 0, 0],
          [x + 4, 0, 0],
          [x + 4, 4, 0],
          [x, 4, 0],
          [x, 0, 0],
        ],
      ],
    },
  });

  it("caption each shape as the task says, and the reader's choice wins", async () => {
    const session = new AnnotationSession(backend());
    const { layer } = renderShapes(session, new UndoStack(), { items: teeth });
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: "Tooth 11" }));
    act(() => layer.current?.add({ kind: "series", id: seriesId }, square(0)));
    await user.click(screen.getAllByRole("radio", { name: "Caries" })[0] as HTMLElement);
    act(() => layer.current?.add({ kind: "series", id: seriesId }, square(10)));
    // A code-like ID as it is; a short name as it is.
    await waitFor(() =>
      expect(layer.current?.shapes.map((shape) => shape.caption)).toEqual(["11", "Caries"]),
    );
    act(() => setReaderLabelsOnShapes(false));
    await waitFor(() =>
      expect(layer.current?.shapes.map((shape) => shape.caption)).toEqual([undefined, undefined]),
    );
    expect(localStorage.getItem("ygg-labels-on-shapes")).toBe("off");
  });
});

describe("imported shapes", () => {
  const target = { kind: "series" as const, id: seriesId };
  const boxAt = (x: number): Selector => ({
    space: "voxel",
    frameOfReference: "series",
    geometry: { type: "Box", min: [x, 0, 4], max: [x + 5, 5, 6] },
  });
  const outlineAt = (x: number): Selector => ({
    space: "voxel",
    frameOfReference: "series",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [x, 0, 4],
          [x + 9, 0, 4],
          [x + 9, 9, 4],
          [x, 9, 4],
          [x, 0, 4],
        ],
      ],
    },
  });
  const labels = [
    { id: "cover", name: "Cover", color: "#E5484D" },
    { id: "keep", name: "Keep", color: "#30A46C" },
  ];
  const taskOf = (type: string): Task =>
    ({
      id: "marks",
      name: "Marks",
      type: `${type}@1`,
      level: "series",
      modality: "ct",
      required: true,
      independent: false,
      derive: "any",
      importedVisibility: "always",
      config: { labels },
    }) as Task;
  const imported = (selector: Selector, label = "cover"): OpenedAnnotation =>
    ({
      row: {
        id: uuidv7(),
        task: "marks@1",
        target,
        status: "submitted",
        dataset: "Plates",
        deletedAt: null,
        created: "2026-12-01T10:00:00Z",
        provenance: { actor: { kind: "user", id: uuidv7() }, method: "manual" },
      },
      body: { label },
      payload: { body: { label }, selector },
    }) as never;
  const rowsOf = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLElement>('[data-guide="shape-item"]')].map((row) => [
      row.querySelector('[data-guide="shape-select"]')?.textContent,
      row.dataset.untouched === "true",
    ]);
  const relabel = async (container: HTMLElement, name: string) => {
    const user = userEvent.setup();
    const edit = container.querySelector('[data-guide="shape-edit"]') as HTMLElement;
    await user.click(within(edit).getByRole("radio", { name }));
  };
  const setUp = (type = "ygg.geometry.box", annotations = [boxAt(0), boxAt(10), boxAt(20)]) => {
    const session = new AnnotationSession(backend());
    const undo = new UndoStack();
    const truth = annotations.map((selector) => imported(selector));
    const gone = new Set<string>();
    const options = { annotations: truth, items: [taskOf(type)], gone };
    const view = renderShapes(session, undo, options);
    return { ...view, session, undo, truth, gone, options };
  };

  it("are in the list and the counts from the start, collapsed like the reader's own", async () => {
    const { container, session } = setUp();
    expect(screen.queryByText("No shapes yet.")).toBeNull();
    expect(container.querySelector('[data-guide="shape-count"]')?.textContent).toBe("3 shapes");
    expect(rowsOf(container)).toEqual([]);
    act(() => setShapeListOpen(true));
    expect(rowsOf(container)).toEqual([
      ["Cover 1", true],
      ["Cover 2", true],
      ["Cover 3", true],
    ]);
    // Nothing of the reader's: nothing to clear, and nothing to tell apart.
    expect(container.querySelector('[data-guide="shape-clear"]')).toBeNull();
    expect(container.querySelector('[data-guide="shape-yours"]')).toBeNull();
    await expectNoAxeViolations();
    session.dispose();
  });

  it.each([
    ["ygg.geometry.box", boxAt(0), boxAt(10)],
    ["ygg.geometry.polygon", outlineAt(0), outlineAt(20)],
    ["ygg.geometry.point", point(1), point(2)],
  ])(
    "%s: a click on one shows its row, whose label makes the reader's copy",
    async (type, a, b) => {
      const { container, layer, session, undo, truth } = setUp(type, [a, b]);
      const [, second] = truth;
      act(() => layer.current?.select(`saved|${second?.row.id}`));
      expect(rowsOf(container)).toEqual([["Cover 2", true]]);
      await relabel(container, "Keep");
      // The copy stands for it, selected, in its place; the other stays untouched.
      const [copy] = [...session.getSnapshot().values()];
      expect(copy?.derivedFrom).toEqual([second?.row.id]);
      expect(copy?.value).toEqual({ body: { label: "keep" }, selector: b });
      expect(layer.current?.shapes).toHaveLength(2);
      expect(layer.current?.shapes.find(({ key }) => key === layer.current?.selected)?.label).toBe(
        "Keep",
      );
      act(() => setShapeListOpen(true));
      expect(rowsOf(container)).toEqual([
        ["Cover", true],
        ["Keep", false],
      ]);
      // One step back, still selected; and forward again.
      act(() => void undo.undo());
      expect(session.getSnapshot().size).toBe(0);
      expect(layer.current?.selected).toBe(`saved|${second?.row.id}`);
      expect(undo.undo()).toBeUndefined();
      act(() => void undo.redo());
      expect(rowsOf(container)).toEqual([
        ["Cover", true],
        ["Keep", false],
      ]);
      expect(layer.current?.selected).toBe([...session.getSnapshot().keys()][0]);
      session.dispose();
    },
    20_000,
  );

  it("relabel by keyboard on the row's label buttons, which keep the focus", async () => {
    const { container, layer, session } = setUp();
    const user = userEvent.setup();
    act(() => setShapeListOpen(true));
    container.querySelectorAll<HTMLElement>('[data-guide="shape-select"]')[1]?.focus();
    await user.keyboard("{Enter}");
    const edit = container.querySelector('[data-guide="shape-edit"]') as HTMLElement;
    act(() => within(edit).getByRole("radio", { name: "Cover" }).focus());
    await user.keyboard("{ArrowRight}{Enter}");
    expect(rowsOf(container)[1]).toEqual(["Keep", false]);
    expect(layer.current?.selected).toBe([...session.getSnapshot().keys()][0]);
    const keep = within(edit).getByRole("radio", { name: "Keep" });
    expect(document.activeElement).toBe(keep);
    expect(keep.getAttribute("aria-checked")).toBe("true");
    session.dispose();
  });

  it("keep a row in its place when the reader moves the shape", () => {
    const { container, layer, session, truth } = setUp();
    act(() => setShapeListOpen(true));
    act(() => layer.current?.change(`saved|${truth[0]?.row.id}`, boxAt(40)));
    expect(rowsOf(container).map(([, untouched]) => untouched)).toEqual([false, true, true]);
    session.dispose();
  });

  it("take a hole into the reader's copy", async () => {
    const { layer, session, truth } = setUp("ygg.geometry.polygon", [outlineAt(0)]);
    const key = `saved|${truth[0]?.row.id}`;
    act(() => layer.current?.select(key));
    await userEvent.setup().click(screen.getByRole("button", { name: "Cut a hole" }));
    expect(layer.current?.tool?.hole).toBe(key);
    act(() => layer.current?.sketch(target, "Polygon", [[1, 1, 4]]));
    expect(layer.current?.sketches).toHaveLength(1);
    const cut = outlineAt(1);
    act(() => layer.current?.cut(key, cut));
    const [copy] = [...session.getSnapshot().values()];
    expect(copy?.value).toEqual({ body: { label: "cover" }, selector: cut });
    expect(session.getSketches().size).toBe(0);
    expect(layer.current?.tool).toBeNull();
    session.dispose();
  });

  it("leave the image and the list when deleted, for good, in one undo step", async () => {
    const { container, layer, leave, session, undo, truth, gone, options } = setUp();
    const user = userEvent.setup();
    const id = truth[1]?.row.id ?? "";
    act(() => setShapeListOpen(true));
    container.querySelectorAll<HTMLElement>('[data-guide="shape-select"]')[1]?.focus();
    await user.keyboard("{Delete}");
    expect(layer.current?.shapes.map(({ key }) => key)).not.toContain(`saved|${id}`);
    expect(container.querySelector('[data-guide="shape-count"]')?.textContent).toBe("2 shapes");
    expect([...gone]).toEqual([id]);
    act(() => void undo.undo());
    expect(layer.current?.shapes).toHaveLength(3);
    expect(gone.size).toBe(0);
    expect(undo.undo()).toBeUndefined();
    act(() => void undo.redo());
    expect(layer.current?.shapes).toHaveLength(2);
    // Submitted twice, it is in neither answer.
    for (let round = 0; round < 2; round += 1) {
      await act(async () => leave.run());
      await waitFor(() => expect(session.getSnapshot().size).toBe(2));
      const sources = [...session.getSnapshot().values()].flatMap((state) => state.derivedFrom);
      expect(sources).toEqual([truth[0]?.row.id, truth[2]?.row.id]);
    }
    session.dispose();
    // The page again: the server's list keeps it away.
    cleanup();
    const later = new AnnotationSession(backend());
    const reloaded = renderShapes(later, new UndoStack(), options);
    expect(reloaded.layer.current?.shapes).toHaveLength(2);
    later.dispose();
  });

  it("do not come back when the reader deletes the copy they made of one", async () => {
    const { container, layer, session, undo, truth, gone } = setUp();
    const user = userEvent.setup();
    const id = truth[1]?.row.id ?? "";
    act(() => layer.current?.select(`saved|${id}`));
    await relabel(container, "Keep");
    await user.click(screen.getByRole("button", { name: "Delete Keep" }));
    expect(layer.current?.shapes).toHaveLength(2);
    expect([...gone]).toEqual([id]);
    // One step brings the copy back, and the original stays behind it.
    act(() => void undo.undo());
    expect(layer.current?.shapes.map(({ label }) => label).sort()).toEqual([
      "Cover",
      "Cover",
      "Keep",
    ]);
    expect(gone.size).toBe(0);
    act(() => void undo.redo());
    expect(layer.current?.shapes).toHaveLength(2);
    // Back past the relabelling: the original as it came.
    act(() => void undo.undo());
    act(() => void undo.undo());
    expect(session.getSnapshot().size).toBe(0);
    expect(layer.current?.shapes.map(({ label }) => label)).toEqual(["Cover", "Cover", "Cover"]);
    session.dispose();
  });

  it("left as they were stay when the reader clears their own", async () => {
    const { layer, session, truth, gone } = setUp();
    const user = userEvent.setup();
    act(() => layer.current?.change(`saved|${truth[0]?.row.id}`, boxAt(40)));
    await user.click(screen.getByRole("button", { name: "Delete your shapes" }));
    expect(screen.getByRole("alertdialog").textContent).toContain("Those you left as they were");
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(session.getSnapshot().size).toBe(0);
    expect(layer.current?.shapes).toHaveLength(2);
    expect([...gone]).toEqual([truth[0]?.row.id]);
    session.dispose();
  });

  it("are accepted as they are on submit, with the reader's changes, on a required task", async () => {
    const { layer, leave, session, truth } = setUp();
    act(() => layer.current?.change(`saved|${truth[0]?.row.id}`, boxAt(40)));
    await act(async () => leave.run());
    await waitFor(() => {
      const states = [...session.getSnapshot().values()];
      expect(states).toHaveLength(3);
      expect(states.every((state) => state.server?.status === "submitted")).toBe(true);
    });
    expect(layer.current?.shapes).toHaveLength(3);
    session.dispose();
  });

  it("answer a required task by themselves", async () => {
    const { leave, session } = setUp();
    await act(async () => leave.run());
    await waitFor(() => expect(session.getSnapshot().size).toBe(3));
    session.dispose();
  });
});
