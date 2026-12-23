// @vitest-environment node
// Guided creation without a language model: the scripted driver's questions and answers, the
// moves on the log through the typed operations, the decisions' states, the plain sentences of
// "Review and create", and an example applied as accepted changes.
import { createIntl } from "react-intl";
import { describe, expect, it } from "vitest";
import { registry } from "../../plugins.ts";
import { serialize } from "../canonical.ts";
import { readDraft } from "../model.ts";
import { STARTER_TEMPLATES } from "../templates.ts";
import { canCreate, decisionStates, type PrivacyFacts } from "./decisions.ts";
import { describeManifest } from "./describeManifest.ts";
import {
  type Answer,
  type DriverContext,
  type LogEntry,
  type Memory,
  openQuestion,
  type ProposalEntry,
  pendingProposals,
} from "./driver.ts";
import {
  applyOperations,
  closeQuestions,
  collect,
  playTurn,
  startOverLoses,
  startOverText,
  takeTurn,
  undoOperations,
} from "./engine.ts";
import { applyExample, exampleLine, exampleParts } from "./examples.ts";
import { formatSay } from "./say.ts";
import {
  decisionQuestion,
  nextQuestion,
  offeredIntents,
  parseNames,
  scriptedDriver,
  shapesFor,
} from "./scripted.ts";

const intl = createIntl({ locale: "en-GB", messages: {}, onError: () => {} });
const EMPTY = serialize({ manifestVersion: 1, modalities: [], tasks: [] });
const operations = { registry };
const UNDECIDED: PrivacyFacts = { titled: true, sites: 0, declared: false, keyed: false };
const DECIDED: PrivacyFacts = { titled: true, sites: 1, declared: true, keyed: true };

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

describe("the scripted driver", () => {
  it("asks for the images first, offering every registered modality plugin", async () => {
    const state = await begin();
    const question = openQuestion(state.entries)?.question;
    expect(question?.key).toBe("images");
    expect(question?.options?.map((option) => option.id)).toEqual(
      registry.modalities().map((plugin) => `${plugin.descriptor.id}@1`),
    );
  });

  it("offers only what the images take, grouped by intent", () => {
    const withVolume = applyOperations(
      EMPTY,
      [{ name: "add_modality", input: { plugin: "ygg.volume@1" } }],
      operations,
    ).text;
    expect(offeredIntents(withVolume, registry).map((intent) => intent.id)).toEqual([
      "outline",
      "boxes",
      "points",
      "classify",
      "grade",
      "measure",
      "note",
    ]);
    const withVideo = applyOperations(
      EMPTY,
      [{ name: "add_modality", input: { plugin: "ygg.video@1" } }],
      operations,
    ).text;
    expect(offeredIntents(withVideo, registry).map((intent) => intent.id)).toContain("phases");
    // Forms only: answers per patient, nothing drawn.
    const forms = applyOperations(
      EMPTY,
      [{ name: "add_modality", input: { plugin: "ygg.forms@1" } }],
      operations,
    ).text;
    expect(offeredIntents(forms, registry).map((intent) => intent.id)).toEqual([
      "classify",
      "grade",
      "measure",
      "note",
    ]);
  });

  it("walks the decisions in order, each answer a chosen change applied at once", async () => {
    let state = await begin();
    state = await answer(state, { kind: "option", key: "images", option: "ygg.volume@1" });
    expect(readDraft(state.text).modalities.map((m) => m.plugin)).toEqual(["ygg.volume@1"]);
    expect(keyOf(state)).toBe("marks");

    state = await answer(state, { kind: "option", key: "marks", option: "outline" });
    expect(keyOf(state)).toBe("marks.names");
    state = await answer(state, {
      kind: "input",
      key: "marks.names",
      values: { names: "Liver\nTumour, Portal vein\nliver" },
      context: { intent: "outline" },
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
    expect(keyOf(state)).toBe("marks.more");

    state = await answer(state, { kind: "option", key: "marks.more", option: "done" });
    expect(keyOf(state)).toBe("readers");
    state = await answer(state, { kind: "option", key: "readers", option: "two" });
    expect(readDraft(state.text).tasks[0]).toMatchObject({
      readers: 2,
      split: { design: "balanced" },
    });
    // Two readers on an outline: a correction stage is proposed, not applied.
    const [waiting] = pendingProposals(state.entries);
    expect(waiting?.proposal.chosen).toBe(false);
    expect(readDraft(state.text).tasks[0]?.correction).toBeUndefined();
    expect(keyOf(state)).toBe("models");

    state = await answer(state, { kind: "option", key: "models", option: "none" });
    expect(state.memory.models).toBe("none");
    expect(keyOf(state)).toBe("privacy");
    // Privacy decided outside the log (the full editor's pieces): the review is offered.
    const done = await collect((sink) => driver.next(contextFor(state, DECIDED), sink));
    expect(done).toEqual([{ ask: expect.objectContaining({ key: "done" }) }]);
  });

  it("names a classification's question and its answers", async () => {
    let state = await begin();
    state = await answer(state, { kind: "option", key: "images", option: "ygg.image2d@1" });
    state = await answer(state, { kind: "option", key: "marks", option: "classify" });
    state = await answer(state, {
      kind: "input",
      key: "marks.names",
      values: { name: "Diagnosis", names: "Melanoma\nNevus" },
      context: { intent: "classify", asksName: "true" },
    });
    expect(readDraft(state.text).tasks[0]).toMatchObject({
      name: "Diagnosis",
      type: "ygg.classification.single@1",
    });
  });

  it("asks every question as a multiple choice unless its answers exclude each other", async () => {
    const state = await begin();
    const images = openQuestion(state.entries)?.question;
    expect(images?.multiple).toBe(true);
    // Clinical forms have no images: chosen on their own.
    expect(images?.options?.filter((option) => option.exclusive).map((o) => o.id)).toEqual([
      "ygg.forms@1",
    ]);
    const withVolume = {
      ...state,
      text: applyOperations(
        EMPTY,
        [{ name: "add_modality", input: { plugin: "ygg.volume@1" } }],
        operations,
      ).text,
    };
    const context = contextFor(withVolume);
    expect(nextQuestion(context)).toMatchObject({ key: "marks", multiple: true });
    // Models: several at once, or none for now, which goes alone.
    const offered = {
      ...context,
      models: [
        { id: "m1", name: "One" },
        { id: "m2", name: "Two" },
      ],
    };
    const models = decisionQuestion("models", offered);
    expect(models.multiple).toBe(true);
    expect(models.options?.find((option) => option.id === "none")?.exclusive).toBe(true);
    // Without models to offer, the one answer is to go on.
    expect(decisionQuestion("models", context).multiple).toBeUndefined();
    // One reading plan for every task.
    const withTask = applyOperations(
      context.text,
      [{ name: "add_task", input: { type: "ygg.value.text@1", name: "Notes" } }],
      operations,
    ).text;
    const readers = decisionQuestion("readers", { ...context, text: withTask });
    expect(readers.key).toBe("readers");
    expect(readers.multiple).toBeUndefined();
  });

  it("adds every image type chosen, each its own change with Undo", async () => {
    let state = await begin();
    state = await answer(state, {
      kind: "options",
      key: "images",
      options: ["ygg.volume@1", "ygg.image2d@1"],
    });
    expect(readDraft(state.text).modalities.map((m) => m.plugin)).toEqual([
      "ygg.volume@1",
      "ygg.image2d@1",
    ]);
    const cards = state.entries.filter(
      (entry): entry is ProposalEntry => entry.kind === "proposal" && entry.status === "accepted",
    );
    expect(cards.map((card) => card.added?.modalities)).toEqual([["volume"], ["image2d"]]);
    expect(keyOf(state)).toBe("marks");
  });

  it("asks the names of each thing to mark chosen together, in turn", async () => {
    let state = await begin();
    state = await answer(state, { kind: "option", key: "images", option: "ygg.volume@1" });
    // Ticked in another order: added in the catalog's.
    state = await answer(state, {
      kind: "options",
      key: "marks",
      options: ["note", "grade", "outline"],
    });
    expect(openQuestion(state.entries)?.question).toMatchObject({
      key: "marks.names",
      context: { intent: "outline", next: "grade note" },
    });
    state = await answer(state, {
      kind: "input",
      key: "marks.names",
      values: { names: "Liver" },
      context: { intent: "outline", next: "grade note" },
    });
    expect(openQuestion(state.entries)?.question).toMatchObject({
      key: "marks.names",
      context: { intent: "grade", asksName: "true", next: "note" },
    });
    state = await answer(state, {
      kind: "input",
      key: "marks.names",
      values: { name: "Severity", names: "Mild\nSevere" },
      context: { intent: "grade", asksName: "true", next: "note" },
    });
    // The note needs no names: added at once, then the next question.
    expect(readDraft(state.text).tasks.map((task) => task.type)).toEqual([
      "ygg.segmentation.labelmap@1",
      "ygg.classification.ordinal@1",
      "ygg.value.text@1",
    ]);
    expect(keyOf(state)).toBe("marks.more");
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
    state = await answer(state, { kind: "option", key: "images", option: "ygg.image2d@1" });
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
    const marks = decisionQuestion("marks", contextFor(state));
    const change = marks.options?.find((option) => option.id === "shape:cells");
    expect(change).toMatchObject({ exclusive: true, help: { v: { way: "Painted mask" } } });
    state = await answer(state, { kind: "option", key: "marks", option: "shape:cells" });
    const question = openQuestion(state.entries)?.question;
    expect(question && formatSay(intl, registry, question.text)).toBe(
      "Glia and Neuron: how should they be marked?",
    );
    // The three others: the one it has is not a change.
    expect(question?.options?.map((option) => option.id)).toEqual([
      "ygg.geometry.point@1",
      "ygg.geometry.box@1",
      "ygg.geometry.polygon@1",
    ]);
    state = await answer(state, {
      kind: "option",
      key: "marks.shape",
      option: "ygg.geometry.polygon@1",
      ...(question?.context && { context: question.context }),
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

  it("remembers every model chosen, or none", async () => {
    const base = await begin();
    const context = contextFor(base);
    const chosen = await collect((sink) =>
      driver.receive({ kind: "options", key: "models", options: ["m1", "m2"] }, context, sink),
    );
    expect(chosen).toContainEqual({ remember: { models: ["m1", "m2"] } });
    const none = await collect((sink) =>
      driver.receive({ kind: "option", key: "models", option: "none" }, context, sink),
    );
    expect(none).toEqual([{ remember: { models: "none" } }]);
  });

  it("shows the answers of a multiple choice as one list", () => {
    expect(
      formatSay(intl, registry, {
        list: [{ modality: "ygg.volume@1", part: "name" }, { plain: "Photos" }],
      }),
    ).toBe("Volumes and Photos");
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
    const answered = await answer(asked, { kind: "option", key: "images", option: "ygg.volume@1" });
    expect(startOverLoses(answered.entries, answered.text)).toBe(true);
  });

  it("logs a refused operation with its reason and leaves the draft unchanged", async () => {
    let state = await begin();
    state = await answer(state, { kind: "option", key: "images", option: "ygg.volume@1" });
    state = await answer(state, { kind: "option", key: "marks", option: "note" });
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
    state = await answer(state, { kind: "option", key: "images", option: "ygg.volume@1" });
    state = await answer(state, { kind: "option", key: "marks", option: "note" });
    state = await answer(state, { kind: "option", key: "marks.more", option: "done" });
    state = await answer(state, { kind: "option", key: "readers", option: "everyone" });
    const plan = state.entries.find(
      (entry): entry is ProposalEntry =>
        entry.kind === "proposal" && entry.proposal.decision === "readers",
    );
    const reverse = undoOperations(plan as ProposalEntry) ?? [];
    const undone = applyOperations(state.text, reverse, operations);
    expect(undone.applied).toBe(true);
    expect(readDraft(undone.text).tasks[0]?.split).toBeUndefined();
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
    expect(applied.memory).toEqual({ marksDone: true, readersDone: true });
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
    expect(nextQuestion(contextFor(state)).key).toBe("models");
  });
});
