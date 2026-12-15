import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { classificationTypes } from "@yggdrasil/annotation-classification";
import { valueTypes } from "@yggdrasil/annotation-values";
import { uuidv7 } from "@yggdrasil/crypto";
import { PluginRegistry } from "@yggdrasil/plugin-api";
import type { Task } from "@yggdrasil/specs";
import { expectNoAxeViolations } from "@yggdrasil/ui/testing";
import { PointerValue, ShownValues } from "@yggdrasil/viewer-shell";
import { useSyncExternalStore } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FieldContext } from "../fields/check.ts";
import { messages } from "../i18n/index.ts";
import { AnnotateSection } from "./AnnotateSection.tsx";
import type { OpenedAnnotation } from "./api.ts";
import { LabelmapStore, type WorkspaceLabelmaps } from "./labelmaps.ts";
import { LeaveHooks } from "./leave.ts";
import {
  AnnotationSession,
  type Backend,
  type LocalDraft,
  type ServerAnnotation,
  slotKey,
} from "./session.ts";
import type { WorkspaceShapes } from "./shapes.ts";
import { type Section, slotsOf } from "./tasks.ts";

afterEach(cleanup);

const registry = new PluginRegistry();
for (const type of [...classificationTypes, ...valueTypes]) registry.registerAnnotationType(type);

const tasks: Task[] = [
  {
    id: "finding",
    name: "Finding",
    type: "ygg.classification.single@1",
    level: "series",
    modality: "ct",
    required: true,
    config: {
      options: [
        { id: "normal", name: "Normal" },
        { id: "lesion", name: "Lesion" },
      ],
    },
  },
  {
    id: "description",
    name: "Lesion description",
    type: "ygg.value.text@1",
    level: "series",
    modality: "ct",
    showIf: { op: "eq", ref: "finding", value: "lesion" },
  },
];
const seriesId = uuidv7();
const section: Section = { level: "series", target: { kind: "series", id: seriesId }, tasks };
const manifest = { manifestVersion: 1, modalities: [], tasks } as never;
const FINDING = slotKey("finding", seriesId);
const READER = uuidv7();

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

/** A section without geometry tasks. */
const noShapes: WorkspaceShapes = {
  layer: {
    shapes: [],
    tool: null,
    series: null,
    selected: null,
    select: () => {},
    sketches: [],
    sketch: () => {},
    add: () => {},
    change: () => {},
    cut: () => {},
    remove: () => {},
    disarm: () => {},
  },
  tool: null,
  tasks: new Map(),
  arm: () => {},
  disarm: () => {},
  remove: () => {},
  select: () => {},
  relabel: () => {},
  cutHole: () => {},
  resolve: () => {},
  reveal: () => {},
  focus: () => {},
  place: () => false,
  pending: new Set(),
  taken: new Set(),
  adopt: () => {},
  adoptAll: () => {},
  groundTruthLeft: () => [],
  acceptGroundTruth: () => [],
  addShape: () => false,
  frameOf: () => undefined,
  copyToFrame: () => {},
  interpolated: new Map(),
  outOfView: () => {},
};

function renderSection(
  session: AnnotationSession,
  extra: {
    annotations?: OpenedAnnotation[];
    /** The reader; a fresh ID unless given. */
    userId?: string;
    /** The manifest's submission mode; these tests leave to submit unless they say `auto`. */
    submission?: "auto" | "explicit";
    /** Another section of the same series (its tasks also the show-if context). */
    section?: Section;
  } = {},
) {
  const shown = extra.section ?? section;
  const leave = new LeaveHooks();
  const Host = () => {
    const slots = useSyncExternalStore(
      (listener) => session.subscribe(listener),
      () => session.getSnapshot(),
    );
    const context: FieldContext = {
      items: shown.tasks,
      path: { series: seriesId },
      answer: (id, target) => {
        const value = slots.get(slotKey(id, target.id))?.value as { choice?: string } | undefined;
        return value?.choice;
      },
    };
    return (
      <AnnotateSection
        projectId={uuidv7()}
        submission={extra.submission ?? "explicit"}
        section={shown}
        heading="Series · CT"
        slots={slots}
        session={session}
        registry={registry}
        context={context}
        userId={extra.userId ?? READER}
        canWrite
        active={FINDING}
        onActivate={() => {}}
        onChange={(key, _task, value, derivedFrom) =>
          session.change(key, value, derivedFrom ? { derivedFrom } : {})
        }
        onSubmitted={() => {}}
        taskName={(task) => String(task.name)}
        shapes={noShapes}
        labelmaps={noLabelmaps(session)}
        annotations={extra.annotations ?? []}
        toolKeys={new Map()}
        leave={leave}
      />
    );
  };
  const rendered = render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages}>
        <Host />
      </IntlProvider>
    </QueryClientProvider>,
  );
  /** Leaves annotation mode: with explicit submission, the section submits (spec §6). */
  const leaveMode = () => act(() => leave.run());
  return { ...rendered, leaveMode };
}

describe("AnnotateSection", () => {
  it("shows the tasks with show-if, requires answers to submit, and submits them", async () => {
    const api = backend();
    const session = new AnnotationSession(api);
    session.load(slotsOf(manifest, [section]), new Map(), []);
    const { leaveMode } = renderSection(session);
    const user = userEvent.setup();

    expect(screen.getByRole("radiogroup", { name: "Finding" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Lesion description" })).toBeNull();
    // No Submit button, no status chips: leaving annotation mode submits.
    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
    // Nothing answered: nothing to submit.
    leaveMode();
    expect(screen.queryByRole("alert")).toBeNull();

    await user.click(screen.getByRole("radio", { name: /Lesion/ }));
    const description = await screen.findByRole("textbox", { name: "Lesion description" });
    await user.type(description, "Hyperdense");
    await expectNoAxeViolations();

    leaveMode();
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Submitted")).toBeNull();
    expect(api.create.mock.calls.map((call) => call[3])).toEqual(["submitted", "submitted"]);
    session.dispose();
  });

  it("auto submission: a complete answer is submitted as it saves, with no Submit button", async () => {
    const api = backend();
    const session = new AnnotationSession(api, {
      localMs: 10,
      serverMs: 50,
      retryMs: 50,
      maxRetryMs: 200,
    });
    session.setSubmission("auto");
    session.load(slotsOf(manifest, [section]), new Map(), []);
    renderSection(session, { submission: "auto" });
    const user = userEvent.setup();

    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
    await user.click(screen.getByRole("radio", { name: /Lesion/ }));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(api.create.mock.calls[0]?.[3]).toBe("submitted");
    // An edit of the submitted answer stays submitted: a submitted revision.
    await user.click(screen.getByRole("radio", { name: /Normal/ }));
    await waitFor(() => expect(api.revise).toHaveBeenCalledTimes(1));
    expect(api.revise.mock.calls[0]?.[3]).toBe("submitted");
    session.dispose();
  });

  it("a task of a type this app cannot show (relations, withdrawn) does not block Submit", async () => {
    const api = backend();
    const session = new AnnotationSession(api);
    const relation = {
      id: "same-lesion",
      name: "Same lesion",
      type: "ygg.relation.link@1",
      level: "series",
      modality: "ct",
      required: true,
      config: { relations: [{ id: "same", name: "Same lesion as" }] },
    } as Task;
    const withRelation: Section = { ...section, tasks: [...tasks, relation] };
    session.load(slotsOf(manifest, [withRelation]), new Map(), []);
    const { leaveMode } = renderSection(session, { section: withRelation });
    const user = userEvent.setup();

    expect(screen.getByText("Same lesion: not available here.")).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: /Normal/ }));
    leaveMode();
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(api.create.mock.calls[0]?.[3]).toBe("submitted");
    session.dispose();
  });

  it("deletes a hidden task's draft even when every shown answer is submitted", async () => {
    const api = backend();
    const session = new AnnotationSession(api);
    const stamp = new Date().toISOString();
    const finding: ServerAnnotation = {
      id: uuidv7(),
      revision: 1,
      status: "submitted",
      body: { choice: "normal" },
      updatedAt: stamp,
    };
    // Written on another device while "Lesion" was chosen there, then hidden.
    const description: ServerAnnotation = {
      id: uuidv7(),
      revision: 1,
      status: "draft",
      body: { text: "Hyperdense" },
      updatedAt: stamp,
    };
    session.load(
      slotsOf(manifest, [section]),
      new Map([
        [FINDING, finding],
        [slotKey("description", seriesId), description],
      ]),
      [],
    );
    const { leaveMode } = renderSection(session);
    expect(screen.queryByRole("textbox", { name: "Lesion description" })).toBeNull();
    leaveMode();
    await waitFor(() => expect(api.remove).toHaveBeenCalledTimes(1));
    expect(api.remove.mock.calls[0]?.[0]).toMatchObject({ id: description.id });
    expect(api.submit).not.toHaveBeenCalled();
    session.dispose();
  });

  it("offers the choice when the server moved on since the device draft", async () => {
    const api = backend();
    const session = new AnnotationSession(api);
    const server: ServerAnnotation = {
      id: uuidv7(),
      revision: 2,
      status: "draft",
      body: { choice: "normal" },
      updatedAt: new Date().toISOString(),
    };
    const draft: LocalDraft = {
      id: server.id,
      taskId: "finding",
      target: section.target,
      base: 1,
      body: { choice: "lesion" },
      savedAt: new Date().toISOString(),
    };
    session.load(slotsOf(manifest, [section]), new Map([[FINDING, server]]), [draft]);
    const { container } = renderSection(session);
    const user = userEvent.setup();

    const card = container.querySelector('[data-guide="annotation-conflict"]') as HTMLElement;
    expect(card.textContent).toContain("Changed elsewhere.");
    // The reader's answer is in the field, locked; the saved one is shown beside it.
    const saved = within(card).getByRole("radiogroup", { name: "Server version" });
    expect(within(saved).getByRole("radio", { name: /Normal/ })).toHaveProperty("checked", true);
    const radios = screen.getAllByRole("radio", { name: /Lesion/ });
    expect(radios[0]).toHaveProperty("checked", true);
    expect(radios[0]).toHaveProperty("disabled", true);
    await expectNoAxeViolations();

    await user.click(within(card).getByRole("button", { name: "Keep my answer" }));
    await waitFor(() => expect(api.revise).toHaveBeenCalledTimes(1));
    expect(api.revise.mock.calls[0]?.[1]).toMatchObject({ revision: 2 });
    expect(api.revise.mock.calls[0]?.[2]).toEqual({ choice: "lesion" });
    await waitFor(() =>
      expect(container.querySelector('[data-guide="annotation-conflict"]')).toBeNull(),
    );
    session.dispose();
  });

  it("lists processor proposals: use one as the reader's answer", async () => {
    const api = backend();
    const session = new AnnotationSession(api);
    session.load(slotsOf(manifest, [section]), new Map(), []);
    const proposalId = uuidv7();
    const proposal = {
      row: {
        id: proposalId,
        task: "finding@1",
        target: section.target,
        status: "proposal",
        deletedAt: null,
        provenance: { actor: { kind: "processor", id: "classifier", version: "2.0.0" } },
      },
      body: { choice: "lesion" },
    } as unknown as OpenedAnnotation;
    const { leaveMode } = renderSection(session, { annotations: [proposal] });
    const user = userEvent.setup();

    const item = screen.getByText("Processor classifier 2.0.0").closest("li") as HTMLElement;
    expect(within(item).queryByRole("button", { name: "Accept" })).toBeNull();
    await expectNoAxeViolations();
    await user.click(within(item).getByRole("button", { name: "Use" }));
    expect(session.get(FINDING)?.value).toEqual({ choice: "lesion" });
    leaveMode();
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    const finding = api.create.mock.calls.find((call) => call[0].taskId === "finding");
    expect(finding?.[4]).toEqual([proposalId]);
    session.dispose();
  });

  it("hides every processor proposal with one switch, remembered on this device", async () => {
    const api = backend();
    const session = new AnnotationSession(api);
    session.load(slotsOf(manifest, [section]), new Map(), []);
    const proposal = (version: string) =>
      ({
        row: {
          id: uuidv7(),
          task: "finding@1",
          target: section.target,
          status: "proposal",
          deletedAt: null,
          provenance: { actor: { kind: "processor", id: "classifier", version } },
        },
        body: { choice: "lesion" },
      }) as unknown as OpenedAnnotation;
    renderSection(session, { annotations: [proposal("1.0.0"), proposal("2.0.0")] });
    const user = userEvent.setup();

    expect(screen.getByText("Processor proposals (2)")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Hide all processor proposals" }));
    expect(screen.queryByText("Processor classifier 2.0.0")).toBeNull();
    expect(localStorage.getItem("ygg-proposals-hidden")).toBe("1");
    await user.click(screen.getByRole("button", { name: "Show the processor proposals" }));
    expect(screen.getByText("Processor classifier 2.0.0")).toBeTruthy();
    expect(localStorage.getItem("ygg-proposals-hidden")).toBeNull();
    session.dispose();
  });

  it("in a correction stage, lists the readers' annotations for another annotator to correct", async () => {
    const api = backend();
    const session = new AnnotationSession(api);
    const corrected: Section = {
      ...section,
      tasks: section.tasks.map((task) =>
        task.id === "finding" ? { ...task, correction: true } : task,
      ),
    };
    session.load(slotsOf(manifest, [corrected]), new Map(), []);
    const readingId = uuidv7();
    const reading = {
      row: {
        id: readingId,
        task: "finding@1",
        target: section.target,
        status: "submitted",
        deletedAt: null,
        correction: false,
        provenance: { actor: { kind: "user", id: uuidv7() } },
      },
      body: { choice: "lesion" },
    } as unknown as OpenedAnnotation;
    const { leaveMode } = renderSection(session, { annotations: [reading], section: corrected });
    const user = userEvent.setup();

    const list = screen.getByText("To correct").closest("section");
    const item = (list as HTMLElement).querySelector("li") as HTMLElement;
    expect(within(item).getByText("Reader 1")).toBeTruthy();
    await expectNoAxeViolations();
    await user.click(within(item).getByRole("button", { name: "Use" }));
    expect(session.get(FINDING)?.value).toEqual({ choice: "lesion" });
    leaveMode();
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    const finding = api.create.mock.calls.find((call) => call[0].taskId === "finding");
    expect(finding?.[4]).toEqual([readingId]);
    session.dispose();
  });

  it("shows no readings to correct to one of the readers", () => {
    const session = new AnnotationSession(backend());
    const corrected: Section = {
      ...section,
      tasks: section.tasks.map((task) =>
        task.id === "finding" ? { ...task, correction: true } : task,
      ),
    };
    session.load(slotsOf(manifest, [corrected]), new Map(), []);
    const reading = (author: string) =>
      ({
        row: {
          id: uuidv7(),
          task: "finding@1",
          target: section.target,
          status: "submitted",
          deletedAt: null,
          correction: false,
          provenance: { actor: { kind: "user", id: author } },
        },
        body: { choice: "lesion" },
      }) as unknown as OpenedAnnotation;
    renderSection(session, {
      annotations: [reading(READER), reading(uuidv7())],
      section: corrected,
    });
    expect(screen.queryByText("To correct")).toBeNull();
    session.dispose();
  });

  it("shows a proposal that does not verify as such, and it cannot be taken over (M2)", async () => {
    const api = backend();
    const session = new AnnotationSession(api);
    session.load(slotsOf(manifest, [section]), new Map(), []);
    // What the worker returns for a payload the server sealed to the epoch key itself.
    const injected = {
      row: {
        id: uuidv7(),
        task: "finding@1",
        target: section.target,
        status: "proposal",
        deletedAt: null,
        provenance: { actor: { kind: "processor", id: "classifier", version: "2.0.0" } },
      },
      error: "authentication-failed",
    } as unknown as OpenedAnnotation;
    renderSection(session, { annotations: [injected] });
    const item = screen.getByText("Processor classifier 2.0.0").closest("li") as HTMLElement;
    expect(within(item).getByText(/Cannot be verified: not usable/)).toBeTruthy();
    expect(within(item).getByRole("button", { name: "Use" })).toHaveProperty("disabled", true);
    await expectNoAxeViolations();
    session.dispose();
  });
});
