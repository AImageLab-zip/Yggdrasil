// @vitest-environment node
// Guided creation without a language model: the scripted driver's questions and answers, the
// moves on the log through the typed operations, the decisions' states, the plain sentences of
// "Review and create", and an example applied as accepted changes.
import { createIntl } from "react-intl";
import { describe, expect, it } from "vitest";
import { registry } from "../../plugins.ts";
import { stepsToPublish } from "../../processors/connect.ts";
import { serialize } from "../canonical.ts";
import { readDraft } from "../model.ts";
import { STARTER_TEMPLATES } from "../templates.ts";
import { canCreate, decisionStates, type PrivacyFacts } from "./decisions.ts";
import { describeManifest } from "./describeManifest.ts";
import {
  type Answer,
  type DecisionId,
  type DriverContext,
  type LogEntry,
  type Memory,
  openQuestion,
  type ProposalEntry,
  pass,
  type Question,
  stageOf,
} from "./driver.ts";
import {
  applyOperations,
  closeQuestions,
  collect,
  playTurn,
  startOverLoses,
  startOverText,
  takeTurn,
  undoneChoice,
  undoOperations,
  undoPlan,
} from "./engine.ts";
import { applyExample, exampleLine, exampleParts } from "./examples.ts";
import { formatSay } from "./say.ts";
import {
  changeableShapes,
  parseNames,
  scriptedDriver,
  shapeQuestion,
  shapesFor,
  thingsOf,
} from "./scripted.ts";
import { type Act, allRows, type FormValues, type StageRow } from "./stages.ts";
import { conversationAt, decodeConversation, encodeConversation } from "./store.ts";

const intl = createIntl({ locale: "en-GB", messages: {}, onError: () => {} });
const EMPTY = serialize({ manifestVersion: 1, modalities: [], tasks: [] });
const operations = { registry };
const UNDECIDED: PrivacyFacts = { titled: true, sites: 0 };
const DECIDED: PrivacyFacts = { titled: true, sites: 1 };

interface State {
  entries: readonly LogEntry[];
  memory: Memory;
  text: string;
}

function contextFor(state: State, privacy = UNDECIDED): DriverContext {
  const states = decisionStates({ ...state, problems: [], privacy });
  return {
    text: state.text,
    registry,
    decisions: {
      images: states.images.state,
      marks: states.marks.state,
      readers: states.readers.state,
      models: states.models.state,
      privacy: states.privacy.state,
    },
    entries: state.entries,
    memory: state.memory,
    models: [],
    rows: (text) =>
      allRows({ text: text ?? state.text, registry, memory: state.memory, offered: [], intl }),
    format: (say) => formatSay(intl, registry, say),
  };
}

let ids = 0;
const newId = () => `e${++ids}`;
const driver = scriptedDriver();

/** The person's answer to the open question, as the screen plays it. */
async function answer(state: State, given: Answer, privacy = UNDECIDED): Promise<State> {
  const next = {
    ...state,
    entries: [
      ...closeQuestions(state.entries),
      { id: newId(), kind: "answer" as const, text: { plain: "" } },
    ],
  };
  return takeTurn(
    driver,
    next,
    (sink) => driver.receive(given, contextFor(next, privacy), sink),
    (s) => contextFor(s, privacy),
    operations,
    newId,
  );
}

async function begin(text = EMPTY): Promise<State> {
  const state = { entries: [], memory: {}, text };
  return playTurn(
    state,
    await collect((sink) => driver.next(contextFor(state), sink)),
    operations,
    newId,
  );
}

const keyOf = (state: State) => openQuestion(state.entries)?.question.key;

const rowOf = (state: State, id: string): StageRow => {
  const row = allRows({ ...state, registry, offered: [], intl }).find((r) => r.id === id);
  if (!row) throw new Error(`no row ${id}`);
  return row;
};

/** A row's act, as the screen plays it. */
async function act(state: State, decision: DecisionId, done: Act | undefined): Promise<State> {
  if (!done) throw new Error("nothing to do");
  return takeTurn(
    driver,
    state,
    async (sink) =>
      sink.propose({
        decision,
        chosen: true,
        operations: done.operations ?? [],
        ...(done.plan && { plan: done.plan }),
      }),
    (s) => contextFor(s),
    operations,
    newId,
  );
}

/** Ticks a row, or fills in its form. */
const tick = (state: State, id: string, values?: FormValues) => {
  const row = rowOf(state, id);
  return act(state, row.stage, values ? row.form?.act(values) : row.apply);
};

/** "Go on", as the screen plays it. */
async function goOn(state: State, privacy = UNDECIDED): Promise<State> {
  const stage = stageOf(state.memory);
  if (!stage) throw new Error("no stage");
  const next = {
    ...state,
    entries: closeQuestions(state.entries),
    memory: pass(state.memory, stage),
  };
  return playTurn(
    next,
    await collect((sink) => driver.next(contextFor(next, privacy), sink)),
    operations,
    newId,
  );
}

describe("the scripted driver", () => {
  it("leads through the stages, each asked once, and ends on the review", async () => {
    let state = await begin();
    expect(keyOf(state)).toBe("stage.images");
    state = await tick(state, "ygg.volume@1");
    expect(readDraft(state.text).modalities.map((m) => m.plugin)).toEqual(["ygg.volume@1"]);
    // Ticking stays on the stage: the question is still open, and nothing else is asked.
    expect(keyOf(state)).toBe("stage.images");

    state = await goOn(state);
    expect(keyOf(state)).toBe("stage.marks");
    state = await tick(state, "ygg.segmentation.labelmap@1", {
      names: "Liver\nTumour, Portal vein\nliver",
    });
    const [task] = readDraft(state.text).tasks;
    expect(task).toMatchObject({
      type: "ygg.segmentation.labelmap@1",
      name: "Structures",
      modality: "volume",
    });
    expect(((task?.config?.labels ?? []) as { name: string }[]).map((label) => label.name)).toEqual(
      ["Liver", "Tumour", "Portal vein"],
    );

    state = await goOn(state);
    expect(keyOf(state)).toBe("stage.readers");
    state = await tick(state, "readers-two");
    expect(readDraft(state.text).tasks[0]).toMatchObject({ readers: 2 });

    state = await goOn(state);
    expect(keyOf(state)).toBe("stage.models");
    state = await goOn(state);
    expect(keyOf(state)).toBe("stage.privacy");
    state = await goOn(state, DECIDED);
    expect(keyOf(state)).toBe("done");
    expect(state.entries.filter((entry) => entry.kind === "question")).toHaveLength(6);
  });

  it("goes back to a stage and on again to the first one not passed", async () => {
    let state = await begin();
    state = await tick(state, "ygg.volume@1");
    state = await goOn(state);
    const context = contextFor(state);
    state = playTurn(
      state,
      await collect((sink) => driver.reopen("images", context, sink)),
      operations,
      newId,
    );
    expect([stageOf(state.memory), keyOf(state)]).toEqual(["images", "stage.images"]);
    state = await goOn(state);
    expect(stageOf(state.memory)).toBe("marks");
  });

  it("offers a mask only where readers can paint it", () => {
    const mask = "ygg.segmentation.labelmap@1";
    for (const { descriptor } of registry.modalities()) {
      const images = applyOperations(
        EMPTY,
        [{ name: "add_modality", input: { plugin: `${descriptor.id}@1` } }],
        operations,
      ).text;
      for (const level of ["series", "asset"]) {
        const operation = {
          name: "add_task" as const,
          input: { name: "Cells", items: ["Glia"], level },
        };
        if (!shapesFor(operation, [mask], images, registry).includes(mask)) continue;
        const input = { ...operation.input, type: mask };
        const [task] = readDraft(
          applyOperations(images, [{ name: "add_task", input }], operations).text,
        ).tasks;
        expect(
          task?.level === "asset" || descriptor.coordinateSpaces.includes("voxel"),
          `${descriptor.id} at ${level}`,
        ).toBe(true);
      }
    }
  });

  it("offers a mask among the ways to mark cells on a 2D image, and adds it to the image", () => {
    const images = applyOperations(
      EMPTY,
      [{ name: "add_modality", input: { plugin: "ygg.image2d@1", name: "Ritagli istologici" } }],
      operations,
    ).text;
    const mask = "ygg.segmentation.labelmap@1";
    const ways = ["ygg.geometry.point@1", "ygg.geometry.polygon@1", mask];
    const input = { name: "Cells", items: ["Piramidale", "Interneurone", "Glia"] };
    expect(shapesFor({ name: "add_task", input }, ways, images, registry)).toEqual(ways);
    const [task] = readDraft(
      applyOperations(images, [{ name: "add_task", input: { ...input, type: mask } }], operations)
        .text,
    ).tasks;
    expect(task?.level).toBe("asset");
  });

  it("changes how a task's things are marked from What to mark, its labels and readers kept", async () => {
    let state = await begin();
    state = await tick(state, "ygg.image2d@1");
    const cells = applyOperations(
      state.text,
      [
        {
          name: "add_task",
          input: { type: "ygg.segmentation.labelmap@1", name: "Cells", items: ["Glia", "Neuron"] },
        },
        {
          name: "set_reading_plan",
          input: { task: "cells", plan: { kind: "n-independent", n: 2 }, correction: true },
        },
      ],
      operations,
    );
    state = { ...state, text: cells.text };
    // The row of the mask holds the task, and says it can be marked another way.
    expect(rowOf(state, "ygg.segmentation.labelmap@1").used).toMatchObject([
      { id: "cells", reshape: "cells" },
    ]);
    const [found] = changeableShapes({ text: state.text, registry });
    if (!found) throw new Error("cannot be changed");
    const question: Question = shapeQuestion(
      found.operation,
      found.types,
      thingsOf(["Glia", "Neuron"], found.task),
      contextFor(state),
    );
    expect(formatSay(intl, registry, question.text)).toBe(
      "Glia and Neuron: how should they be marked?",
    );
    // The three others: the one it has is not a change.
    expect(question.options?.map((option) => option.id)).toEqual([
      "ygg.geometry.point@1",
      "ygg.geometry.box@1",
      "ygg.geometry.polygon@1",
    ]);
    state = await answer(state, {
      kind: "option",
      key: "marks.shape",
      option: "ygg.geometry.polygon@1",
      ...(question.context && { context: question.context }),
    });
    const [task, ...others] = readDraft(state.text).tasks;
    expect(others).toEqual([]);
    expect(task).toMatchObject({ id: "cells", type: "ygg.geometry.polygon@1", readers: 2 });
    expect(task?.config?.labels).toEqual(readDraft(cells.text).tasks[0]?.config?.labels);
    expect(task?.correction).toBeUndefined();
    expect(describeManifest(readDraft(state.text), registry, intl)).toContain(
      "Readers trace outlines around Glia and Neuron on 2d images.",
    );
  });

  it("reads names one per line, or by commas, once each", () => {
    expect(parseNames(" Liver \n\nTumour;  portal   vein ,LIVER")).toEqual([
      "Liver",
      "Tumour",
      "portal vein",
    ]);
  });
});

describe("moves on the log", () => {
  it("starts over from the draft's settings, and says when that loses something", async () => {
    const draft = serialize({
      manifestVersion: 1,
      settings: { retentionMonths: 12 },
      modalities: [{ id: "volume", plugin: "ygg.volume@1" }],
      tasks: [],
      guides: { intro: "Read carefully." },
    });
    expect(startOverText(draft)).toBe(
      serialize({
        manifestVersion: 1,
        settings: { retentionMonths: 12 },
        modalities: [],
        tasks: [],
      }),
    );
    expect(startOverText(EMPTY)).toBe(EMPTY);
    // Only a question asked, nothing in the draft: nothing to lose.
    const asked = await begin();
    expect(startOverLoses(asked.entries, EMPTY)).toBe(false);
    expect(startOverLoses(asked.entries, draft)).toBe(true);
    const answered = await tick(asked, "ygg.volume@1");
    expect(startOverLoses(answered.entries, answered.text)).toBe(true);
  });

  it("logs a refused operation with its reason and leaves the draft unchanged", async () => {
    let state = await begin();
    state = await tick(state, "ygg.volume@1");
    state = await tick(state, "ygg.value.text@1", { name: "Notes" });
    const images = state.entries.find(
      (entry): entry is ProposalEntry =>
        entry.kind === "proposal" && entry.proposal.decision === "images",
    );
    if (!images) throw new Error("no images card");
    // Undo the images now that a task is on them: removing the entry is refused.
    const reverse = undoOperations(images);
    expect(reverse).toEqual([{ name: "remove_modality", input: { modality: "volume" } }]);
    const result = applyOperations(state.text, reverse ?? [], operations);
    expect(result.applied).toBe(false);
    expect(result.text).toBe(state.text);
    expect(result.problems[0]?.code).toBe("in-use");
  });

  it("puts a task's reading plan back on Undo", async () => {
    let state = await begin();
    state = await tick(state, "ygg.volume@1");
    state = await tick(state, "ygg.value.text@1", { name: "Notes" });
    state = await tick(state, "readers-two");
    const plan = state.entries.find(
      (entry): entry is ProposalEntry =>
        entry.kind === "proposal" && entry.proposal.decision === "readers",
    );
    const reverse = undoOperations(plan as ProposalEntry) ?? [];
    const undone = applyOperations(state.text, reverse, operations);
    expect(undone.applied).toBe(true);
    expect(readDraft(undone.text).tasks[0]?.readers).toBeUndefined();
  });
});

describe("a choice made on the list", () => {
  const TWO = { kind: "n-independent" as const, n: 2 };
  const statuses = (state: State) =>
    state.entries.flatMap((entry) => (entry.kind === "proposal" ? [entry.status] : []));
  const withTask = async () => {
    const images = await tick(await begin(), "ygg.volume@1");
    return tick(images, "ygg.value.text@1", { name: "Notes" });
  };
  const proposing = (state: State, operation: string, input: unknown): State =>
    playTurn(
      state,
      [
        {
          propose: {
            decision: "readers",
            chosen: false,
            operations: [{ name: operation as "set_reading_plan", input }],
          },
        },
      ],
      operations,
      newId,
    );

  it("sets aside the waiting proposal that would set the same, and only that", async () => {
    const plan = { task: "notes", plan: TWO };
    const known = { task: "notes", knownAnswers: true };
    const base = proposing(
      proposing(await withTask(), "set_reading_plan", plan),
      "set_study_options",
      known,
    );
    const read = await tick(base, "readers-two");
    expect(statuses(read).slice(2)).toEqual(["dismissed", "pending", "accepted"]);
    // One person reads each patient of a reader's folder: two readers are no longer proposed.
    const folders = await tick(base, "folders-readers", { count: "2" });
    expect(statuses(folders).slice(2)).toEqual(["dismissed", "pending", "accepted"]);
    // Batches say nothing of how many read.
    const batches = await tick(base, "folders-batches", { count: "2" });
    expect(statuses(batches).slice(2)).toEqual(["pending", "pending", "accepted"]);
  });

  it("replaces the line of an earlier choice of the same, which Undo brings back", async () => {
    const one = await tick(await withTask(), "folders-readers", { count: "2" });
    const two = await tick(one, "twice");
    expect(statuses(two).slice(2)).toEqual(["replaced", "accepted"]);
    const last = two.entries.at(-1) as ProposalEntry;
    expect(statuses({ ...two, entries: undoneChoice(two.entries, last.id) }).slice(2)).toEqual([
      "accepted",
      "undone",
    ]);
    expect(undoPlan(two.memory, last).folders).toEqual(one.memory.folders);
    const read = await tick(await tick(two, "readers-two"), "readers-one");
    expect(statuses(read).slice(2)).toEqual(["replaced", "accepted", "replaced", "accepted"]);
  });
});

describe("decisions", () => {
  it("start open, turn decided, violet while a proposal waits, amber on a problem", () => {
    const base = { entries: [], memory: {}, problems: [], privacy: UNDECIDED };
    const empty = decisionStates({ ...base, text: EMPTY });
    expect(Object.values(empty).map((status) => status.state)).toEqual([
      "open",
      "open",
      "open",
      "open",
      "open",
    ]);
    const volume = applyOperations(
      EMPTY,
      [{ name: "add_modality", input: { plugin: "ygg.volume@1" } }],
      operations,
    ).text;
    expect(decisionStates({ ...base, text: volume }).images.state).toBe("decided");
    // A problem in what was decided needs attention; one in an open decision does not.
    const problem = {
      pointer: "/modalities/0/formats",
      code: "x",
      source: "schema" as const,
      detail: "",
    };
    expect(decisionStates({ ...base, text: volume, problems: [problem] }).images.state).toBe(
      "attention",
    );
    expect(decisionStates({ ...base, text: EMPTY, problems: [problem] }).images.state).toBe("open");
    const waiting: LogEntry = {
      id: "p",
      kind: "proposal",
      status: "pending",
      proposal: { decision: "readers", chosen: false, operations: [] },
    };
    expect(decisionStates({ ...base, text: volume, entries: [waiting] }).readers.state).toBe(
      "proposed",
    );
    expect(
      decisionStates({ ...base, text: volume, privacy: { ...DECIDED, sites: 0 } }).privacy.state,
    ).toBe("open");
    expect(decisionStates({ ...base, text: volume, privacy: DECIDED }).privacy.state).toBe(
      "decided",
    );
  });
});

describe("describeManifest", () => {
  it("says the project in plain sentences", () => {
    const text = applyOperations(
      EMPTY,
      [
        { name: "add_modality", input: { plugin: "ygg.volume@1", name: "CT" } },
        {
          name: "add_task",
          input: {
            type: "ygg.segmentation.labelmap@1",
            name: "Structures",
            items: ["Liver", "Tumour", "Portal vein"],
          },
        },
        {
          name: "set_reading_plan",
          input: { task: "structures", plan: { kind: "n-independent", n: 2 } },
        },
        { name: "set_settings", input: { retentionMonths: 60 } },
      ],
      operations,
    ).text;
    expect(describeManifest(readDraft(text), registry, intl)).toEqual([
      "Readers see CT (volumes).",
      "Readers paint Liver, Tumour and Portal vein on CT.",
      "Each item is read by 2 readers, independently.",
      "The data is kept 60 months after the project ends.",
    ]);
  });

  it("describes every starter template without falling back to type names", () => {
    for (const template of STARTER_TEMPLATES) {
      const sentences = describeManifest(readDraft(template.text), registry, intl);
      expect(sentences.length, template.id).toBeGreaterThan(2);
      expect(sentences.join(" "), template.id).not.toMatch(/ygg\./);
    }
    const brain = STARTER_TEMPLATES.find((t) => t.id === "brain-tumour-mri")?.text ?? "";
    expect(describeManifest(readDraft(brain), registry, intl)).toContain(
      "Readers answer “Grade” for each patient, choosing one of Low-grade glioma and High-grade glioma.",
    );
  });
});

describe("models still to connect", () => {
  it("are kept with whatever conversation follows, and older choices read as before", () => {
    const step = { id: "helper", trigger: "manual", access: "per-job" } as const;
    const kept = decodeConversation(
      encodeConversation({ entries: [], memory: {}, base: 0, unconnected: [step] }),
    );
    expect(conversationAt(kept, 1)).toEqual({
      entries: [],
      memory: {},
      base: 1,
      unconnected: [step],
    });
    expect(stepsToPublish([step], [step, { ...step, id: "other" }])).toEqual([
      { ...step, id: "other" },
    ]);
    const older = decodeConversation(
      JSON.stringify({ v: 1, entries: [], memory: { models: ["a"] } }),
    );
    expect(older.memory.models).toEqual([{ id: "a" }]);
  });
});

describe("a conversation kept before the stages", () => {
  it("goes on from the stage it had reached, its old question closed", () => {
    const kept = (memory: object, key: string) =>
      decodeConversation(
        JSON.stringify({
          v: 1,
          memory,
          entries: [{ id: "q", kind: "question", question: { key, text: { plain: "?" } } }],
        }),
      );
    const readers = kept({ marksDone: true, assistant: true }, "readers");
    expect(readers.memory).toEqual({ assistant: true, passed: ["images", "marks"] });
    expect(openQuestion(readers.entries)).toBeUndefined();
    expect(stageOf(kept({ marksDone: true, readersDone: true }, "models").memory)).toBe("models");
    // The review's question is today's too.
    expect(openQuestion(kept({}, "done").entries)).toBeDefined();
  });
});

describe("examples", () => {
  const brain = STARTER_TEMPLATES.find((t) => t.id === "brain-tumour-mri");
  if (!brain) throw new Error("no brain template");

  it("say in one line what they set up", () => {
    expect(exampleLine(brain.text, registry, intl)).toBe(
      "Brain MRI: paint 3 structures, classify and a patient form of 2 fields",
    );
  });

  it("apply through the normaliser as accepted changes, then the open decisions are asked", async () => {
    const applied = applyExample(brain, { registry, legacyProcessors: false }, {});
    expect(applied.memory).toEqual({ passed: ["images"] });
    expect(exampleParts(applied.text, registry, intl)).toEqual([
      "Images: Brain MRI (Volumes), 4 sequences",
      "Task “Tumour segmentation”: paint 3 structures",
      "Task “Grade”: classify",
      "Patient form: Age at diagnosis and IDH status",
      "Timepoints: Baseline and Follow-up",
      "Reading: 2 readers per item",
    ]);
    const state = { entries: [], memory: applied.memory, text: applied.text };
    const states = decisionStates({ ...state, problems: [], privacy: UNDECIDED });
    expect([states.images.state, states.marks.state, states.readers.state]).toEqual([
      "decided",
      "decided",
      "decided",
    ]);
    expect(canCreate(states)).toBe(false);
    // From what readers do on them: its tasks are ticked there, and the rest can be seen.
    expect(stageOf(state.memory)).toBe("marks");
  });
});
