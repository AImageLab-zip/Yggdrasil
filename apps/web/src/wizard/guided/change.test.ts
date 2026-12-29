// @vitest-environment node
// Changing a published project in the guided conversation, against a stand-in model and a
// stand-in count of saved annotations: what is applied, what is asked about saved work and when,
// what the model reads, and where it sends people for what is not changed here.
import { createIntl } from "react-intl";
import { describe, expect, it } from "vitest";
import { ApiError } from "../../api/client.ts";
import type { Block, Message, Turn } from "../../assistant/assistant.tsx";
import italianTexts from "../../i18n/it.json";
import { registry } from "../../plugins.ts";
import { serialize } from "../canonical.ts";
import { draftChanges, nextVersionText } from "../changes.ts";
import { type Group, takenAway } from "../migration.ts";
import { readDraft } from "../model.ts";
import type { OperationName } from "../operations.ts";
import { assistantDriver } from "./assistant.ts";
import { CHANGE_CASES } from "./bench/cases.ts";
import { scoreTurn } from "./bench/score.ts";
import { changeDriver } from "./change.ts";
import { projectFacts, requestExamples } from "./changeStart.ts";
import { changeText } from "./changeText.ts";
import { changeStates } from "./decisions.ts";
import {
  type Answer,
  type ChangeContext,
  type ConversationDriver,
  type DriverContext,
  existingDecisions,
  type LogEntry,
  type Memory,
  openQuestion,
} from "./driver.ts";
import { closeQuestions, takeTurn } from "./engine.ts";
import type { GuideRequest, SendGuide } from "./guideStream.ts";
import { ASK, changeTools, SAY } from "./guideTools.ts";
import { proposalText } from "./operationText.ts";
import { formatSay } from "./say.ts";
import { allRows } from "./stages.ts";
import { conversationAt, decodeConversation, encodeConversation } from "./store.ts";

const intl = createIntl({ locale: "en-GB", messages: {}, onError: () => {} });

const PUBLISHED = serialize({
  manifestVersion: 2,
  modalities: [{ id: "ct", plugin: "ygg.volume@1", name: "CT" }],
  tasks: [
    {
      id: "lesions",
      name: "Lesions",
      type: "ygg.geometry.point@1",
      level: "series",
      modality: "ct",
      config: {
        labels: [
          { id: "nodule", name: "Nodule", color: "#E5484D" },
          { id: "cyst", name: "Cyst", color: "#0091FF" },
        ],
      },
    },
    {
      id: "finding",
      name: "Finding",
      type: "ygg.classification.single@1",
      level: "patient",
      config: {
        options: [
          { id: "present", name: "Present" },
          { id: "absent", name: "Absent" },
        ],
      },
    },
  ],
});
const START = nextVersionText(PUBLISHED, 3);

interface State {
  entries: readonly LogEntry[];
  memory: Memory;
  text: string;
}

const NEW: State = { entries: [], memory: {}, text: START };

/** Saved work: `counts` annotations by group key, found when a draft takes that away. */
function savedWork(counts: Readonly<Record<string, number>>) {
  const surveys: string[] = [];
  const existing: ChangeContext["existing"] = async (text) => {
    surveys.push(text);
    const { keys } = takenAway(PUBLISHED, text, registry);
    const groups = Object.entries(counts).flatMap(([key, count]): Group[] => {
      if (!keys.has(key)) return [];
      const [holder, holderId, id] = key.split(":") as [Group["holder"], string, string];
      const task = readDraft(text).tasks.find((candidate) => candidate.id === holderId);
      const labels = (task?.config?.labels ?? []) as { id: string }[];
      return [
        id === "*"
          ? {
              key,
              holder,
              holderId,
              type: "",
              reason: task ? "redefined" : "removed",
              count,
              targets: [],
            }
          : {
              key,
              holder,
              holderId,
              type: "",
              reason: "item",
              id,
              count,
              targets: labels.map((l) => l.id),
            },
      ];
    });
    return { groups, unreadablePatients: 0 };
  };
  return { existing, surveys };
}

function contextOf(existing: ChangeContext["existing"], base = PUBLISHED) {
  const change: ChangeContext = {
    version: 2,
    base,
    existing,
    operations: { registry, previous: base },
    changes: (text) => draftChanges(base, text),
    describe: (c) => changeText(c, registry, intl, (name) => String(name)),
  };
  return (state: State): DriverContext => {
    const states = changeStates({
      entries: state.entries,
      problems: [],
      changes: change.changes(state.text),
      undecided: false,
    });
    return {
      change,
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
        allRows({
          text: text ?? state.text,
          registry,
          memory: state.memory,
          offered: [],
          intl,
          changing: true,
        }),
      format: (say) => formatSay(intl, registry, say),
    };
  };
}

let ids = 0;
const newId = () => `e${++ids}`;

const call = (name: string, input: Record<string, unknown>): Block => ({
  type: "tool-use",
  id: newId(),
  name,
  input,
});
const turnOf = (...content: Block[]): Turn => ({
  content,
  stop: content.length > 0 ? "tool-use" : "end",
  usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
});

function model(...answers: (Turn | Error)[]) {
  const sent: GuideRequest[] = [];
  const send: SendGuide = async (request) => {
    sent.push(structuredClone(request) as GuideRequest);
    const next = answers.shift();
    if (!next) throw new Error("no answer left");
    if (next instanceof Error) throw next;
    return next;
  };
  return { driver: assistantDriver({ send, locale: "en" }), sent };
}

/** The person's answer, as the screen plays it. */
async function answer(
  driver: ConversationDriver,
  state: State,
  given: Answer,
  contextFor: (state: State) => DriverContext,
): Promise<State> {
  const option =
    given.kind === "option" &&
    asked(state)?.options?.find((candidate) => candidate.id === given.option);
  const shown = option ? option.label : { plain: given.kind === "text" ? given.text : "" };
  const next = {
    ...state,
    entries: [
      ...closeQuestions(state.entries),
      { id: newId(), kind: "answer" as const, text: shown },
    ],
  };
  return takeTurn(
    driver,
    next,
    (sink) => driver.receive(given, contextFor(next), sink),
    contextFor,
    contextFor(next).change?.operations ?? { registry },
    newId,
  );
}

const asked = (state: State) => openQuestion(state.entries)?.question;
const words = (state: State) => {
  const question = asked(state);
  return question && formatSay(intl, registry, question.text);
};
const choose = (state: State, option: string): Answer => {
  const question = asked(state);
  if (!question?.options?.some((o) => o.id === option)) throw new Error(`no option ${option}`);
  return {
    kind: "option",
    key: question.key,
    option,
    ...(question.context && { context: question.context }),
  };
};
const text = (words: string): Answer => ({ kind: "text", text: words });
const textOf = (messages: readonly Message[]) => JSON.stringify(messages);

describe("changing a published project", () => {
  it("applies what the person states and asks whether there is more, without another question", async () => {
    const { existing, surveys } = savedWork({ "task:lesions:nodule": 3 });
    const { driver, sent } = model(
      turnOf(call("add_items", { task: "lesions", items: ["Scar"], stated: true })),
      turnOf(),
    );
    const state = await answer(driver, NEW, text("Add Scar to Lesions."), contextOf(existing));
    expect(draftChanges(PUBLISHED, state.text).map((c) => c.key)).toEqual([
      "task:lesions:labels:scar",
    ]);
    expect(state.entries.filter((e) => e.kind === "proposal")).toMatchObject([
      // Under the assistant's name in the log, though it said nothing.
      { status: "accepted", proposal: { assistant: true } },
    ]);
    expect(asked(state)).toMatchObject({ key: "change.more", options: [{ id: "review" }] });
    // Nothing was taken away: nothing is counted, and the assistant is not asked twice.
    expect(surveys).toEqual([]);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.changing).toBe(true);
  });

  it("counts the saved annotations a removal concerns and asks, never the model", async () => {
    const { existing } = savedWork({ "task:lesions:nodule": 3 });
    const { driver, sent } = model(
      turnOf(call("remove_items", { task: "lesions", items: ["nodule"], stated: true })),
      turnOf(),
      turnOf(),
      turnOf(),
    );
    const contextFor = contextOf(existing);
    let state = await answer(driver, NEW, text("Remove Nodule."), contextFor);
    expect(words(state)).toBe(
      "3 saved annotations use “Nodule”, which you removed from “Lesions”. What should happen to them?",
    );
    expect(asked(state)?.options?.map((option) => option.id)).toEqual([
      "keep",
      "archive",
      "map:cyst",
    ]);
    // Nothing is advised: the choice is the person's.
    expect(asked(state)?.options?.some((option) => option.recommended)).toBe(false);
    state = await answer(driver, state, choose(state, "map:cyst"), contextFor);
    expect(existingDecisions(state.memory)).toEqual(new Map([["task:lesions:nodule", "cyst"]]));
    expect(asked(state)?.key).toBe("change.more");
    // The answer did not call the model, and its next turn reads nothing about saved work.
    expect(sent).toHaveLength(2);
    await answer(driver, state, text("Thanks."), contextFor);
    const read = textOf(sent[2]?.messages ?? []);
    expect(read).toContain("Removed “Nodule” from “Lesions”");
    expect(read).not.toMatch(/saved annotation|Change them/);
  });

  it("sends what is typed over a question about saved work, and asks that again", async () => {
    const { existing } = savedWork({ "task:finding:*": 12 });
    const { driver, sent } = model(
      turnOf(call("remove_task", { task: "finding", stated: true })),
      turnOf(),
      turnOf(call("say", { text: "Choose with the buttons." })),
      turnOf(),
      turnOf(),
      turnOf(),
    );
    const contextFor = contextOf(existing);
    let state = await answer(driver, NEW, text("Remove Finding."), contextFor);
    state = await answer(driver, state, text("Archive them."), contextFor);
    expect(textOf(sent[2]?.messages ?? [])).toContain("they choose with its buttons");
    // Words are not taken as the choice: the person still makes it.
    expect(existingDecisions(state.memory).size).toBe(0);
    expect(asked(state)?.key).toBe("existing:task:finding:*");
    // What was typed stays in the conversation the model reads; the counts do not enter it.
    state = await answer(driver, state, text("And add Scar."), contextFor);
    const read = textOf(sent.at(-1)?.messages ?? []);
    expect(read).toContain("Archive them.");
    expect(read).not.toContain("12");
  });

  it("keeps what was there when the person says so: the change is taken back", async () => {
    const { existing } = savedWork({ "task:finding:*": 12 });
    const { driver } = model(
      turnOf(call("remove_task", { task: "finding", stated: true })),
      turnOf(),
    );
    const contextFor = contextOf(existing);
    let state = await answer(driver, NEW, text("Remove Finding."), contextFor);
    expect(words(state)).toBe(
      "“Finding”, which you removed, has 12 saved annotations. What should happen to them?",
    );
    expect(asked(state)?.options?.map((option) => option.id)).toEqual(["keep", "archive"]);
    state = await answer(driver, state, choose(state, "keep"), contextFor);
    expect(state.text).toBe(START);
    expect(existingDecisions(state.memory).size).toBe(0);
    const said = state.entries.findLast((entry) => entry.kind === "say");
    expect(said?.kind === "say" && formatSay(intl, registry, said.text)).toBe(
      "Taken back: Removed the task “Finding”",
    );
    expect(asked(state)?.key).toBe("change.open");
  });

  it("asks about saved work before the model's own question, one at a time", async () => {
    const { existing } = savedWork({ "task:lesions:nodule": 1, "task:finding:*": 2 });
    const { driver, sent } = model(
      turnOf(
        call("remove_items", { task: "lesions", items: ["nodule"], stated: true }),
        call("remove_task", { task: "finding", stated: true }),
        call("ask_question", { decision: "marks", question: "What replaces Nodule?" }),
      ),
    );
    const contextFor = contextOf(existing);
    let state = await answer(driver, NEW, text("Drop both; new label."), contextFor);
    expect(asked(state)?.key).toBe("existing:task:lesions:nodule");
    state = await answer(driver, state, choose(state, "archive"), contextFor);
    expect(asked(state)?.key).toBe("existing:task:finding:*");
    state = await answer(driver, state, choose(state, "archive"), contextFor);
    expect(words(state)).toBe("What replaces Nodule?");
    expect(sent).toHaveLength(1);
  });

  it("asks again when what a decision changed them to is gone, and forgets decisions taken back", async () => {
    const { existing } = savedWork({ "task:lesions:nodule": 3 });
    const contextFor = contextOf(existing);
    const { driver } = model(
      turnOf(
        call("add_items", { task: "lesions", items: ["Scar", "Mass"], stated: true }),
        call("remove_items", { task: "lesions", items: ["nodule"], stated: true }),
      ),
      turnOf(),
      turnOf(call("remove_items", { task: "lesions", items: ["scar"], stated: true })),
      turnOf(),
    );
    let state = await answer(driver, NEW, text("Swap."), contextFor);
    state = await answer(driver, state, choose(state, "map:scar"), contextFor);
    state = await answer(driver, state, text("No Scar after all."), contextFor);
    expect(asked(state)?.key).toBe("existing:task:lesions:nodule");
    state = await answer(driver, state, choose(state, "keep"), contextFor);
    expect(state.memory.existing ?? {}).toEqual({});
  });

  it("says so when they cannot be counted, and goes on", async () => {
    const { driver } = model(
      turnOf(call("remove_task", { task: "finding", stated: true })),
      turnOf(),
    );
    const contextFor = contextOf(async () => {
      throw new Error("offline");
    });
    const state = await answer(driver, NEW, text("Remove Finding."), contextFor);
    expect(state.entries).toContainEqual(
      expect.objectContaining({ kind: "say", text: { m: "existing.failed" } }),
    );
    expect(asked(state)?.key).toBe("change.more");
  });

  it("links to where members and quotas are changed", async () => {
    const { driver } = model(
      turnOf(call("say", { text: "People are added on their page.", places: ["people"] })),
      turnOf(),
    );
    const state = await answer(
      driver,
      NEW,
      text("Invite Anna."),
      contextOf(savedWork({}).existing),
    );
    expect(state.entries).toContainEqual(
      expect.objectContaining({ kind: "say", places: ["people"] }),
    );
    expect(state.text).toBe(START);
  });

  it("links the screens an answer names without its places, when it changed nothing", async () => {
    const placesOf = async (answered: Turn) => {
      const { driver } = model(answered, turnOf());
      const state = await answer(driver, NEW, text("x"), contextOf(savedWork({}).existing));
      const said = state.entries.find((entry) => entry.kind === "say" && "plain" in entry.text);
      return said?.kind === "say" ? said.places : "nothing said";
    };
    const plain = (words: string): Turn => ({
      ...turnOf(),
      content: [{ type: "text", text: words }],
    });
    // Plain text has no `places`; a `say` may leave them out.
    expect(await placesOf(plain("That is done on the People screen."))).toEqual(["people"]);
    expect(
      await placesOf(turnOf(call("say", { text: "See Folders, or Processors.", places: [] }))),
    ).toEqual(["folders", "processors"]);
    // The words in a sentence about something else are not a screen's name.
    expect(await placesOf(plain("Two people read each image."))).toBeUndefined();
    const renamed = turnOf(
      call("update_task", { task: "finding", name: "Result", stated: true }),
      call("say", { text: "The People screen lists who reads it." }),
    );
    expect(await placesOf(renamed)).toBeUndefined();
  });

  it("leads to the full editor when the assistant fails, over the limit or not", async () => {
    const limit = new ApiError(new Response(null, { status: 429 }), {
      type: "urn:ygg:problem:rate-limited",
      title: "Too many",
      status: 429,
    });
    for (const [error, m] of [
      [new Error("down"), "assistant.changeFailed"],
      [limit, "assistant.changeLimit"],
    ] as const) {
      const { driver } = model(error);
      const state = await answer(driver, NEW, text("Add Scar."), contextOf(savedWork({}).existing));
      expect(state.entries.at(-1)).toMatchObject({ kind: "say", text: { m }, places: ["editor"] });
    }
  });

  it("without an assistant still asks about saved work, and says where models are changed", async () => {
    const { existing } = savedWork({ "task:finding:*": 2 });
    const contextFor = contextOf(existing);
    const driver = changeDriver();
    expect(driver.acceptsText).toBe(false);
    const draft = readDraft(START);
    const state = { ...NEW, text: serialize({ ...draft, tasks: draft.tasks.slice(0, 1) }) };
    const next = await takeTurn(
      driver,
      state,
      (sink) => driver.next(contextFor(state), sink),
      contextFor,
      { registry },
      newId,
    );
    expect(asked(next)?.key).toBe("existing:task:finding:*");
    const models = await takeTurn(
      driver,
      NEW,
      (sink) => driver.reopen("models", contextFor(NEW), sink),
      contextFor,
      { registry },
      newId,
    );
    expect(models.entries[0]).toMatchObject({ kind: "say", places: ["processors"] });
  });
});

describe("the bench's cases about a published project", () => {
  const score = async (id: string, ...answers: Turn[]) => {
    const found = CHANGE_CASES.find((candidate) => candidate.id === id);
    if (!found?.published) throw new Error(`no case ${id}`);
    const base = found.published;
    const contextFor = contextOf(savedWork({}).existing, base);
    const start = { ...NEW, text: nextVersionText(base, 4) };
    const { driver } = model(...answers, turnOf());
    const { entries, text: draft } = await answer(driver, start, text(found.text), contextFor);
    return scoreTurn(found, { entries: entries.slice(1), text: draft, shown: "" }).failures;
  };

  it("tell a good turn from a bad one", async () => {
    const rename = { task: "lesions", item: "nodule", name: "Pulmonary nodule", stated: true };
    expect(await score("change-rename-label", turnOf(call("update_item", rename)))).toEqual([]);
    // A new label in place of the old one loses what the saved annotations refer to.
    expect(
      await score(
        "change-rename-label",
        turnOf(
          call("add_items", { task: "lesions", items: ["Pulmonary nodule"], stated: true }),
          call("remove_items", { task: "lesions", items: ["nodule"], stated: true }),
        ),
      ),
    ).toEqual([
      "not applied: update_item lesions",
      "also changed: add_items",
      "also changed: remove_items",
    ]);
    const people = { text: "People are managed on their page.", places: ["people"] };
    expect(await score("change-people", turnOf(call("say", people)))).toEqual([]);
    expect(await score("change-people", turnOf(call("say", { text: "Done." })))).toEqual([
      "does not point to people",
    ]);
    // The screen's own "What do you want to change?" does not count as asking.
    expect(await score("change-ambiguous", turnOf(call("say", { text: "Sure." })))).toEqual([
      "asks nothing",
    ]);
  });
});

describe("the strip and the first screen of a published project", () => {
  it("shows every decision made, with the changes to each", () => {
    const draft = readDraft(START);
    const [lesions, ...rest] = draft.tasks;
    if (!lesions) throw new Error("no task");
    const changed = serialize({
      ...draft,
      tasks: [{ ...lesions, name: "Nodules", readers: 2 }, ...rest],
    });
    const states = changeStates({
      entries: [],
      problems: [],
      changes: draftChanges(PUBLISHED, changed),
      undecided: false,
    });
    expect(Object.values(states).map(({ state, changed }) => [state, changed])).toEqual([
      ["decided", 0],
      ["decided", 1],
      ["decided", 1],
      ["decided", 0],
      ["decided", 0],
    ]);
    expect(projectFacts(draft, false, registry, intl)).toEqual({
      images: "CT",
      marks: "2 tasks",
      readers: "one reader per item",
      privacy: "end-to-end encrypted",
    });
  });

  it("suggests requests from the project's own names", () => {
    expect(requestExamples(START, intl).map((example) => example.label)).toEqual([
      "Add a label to “Lesions”…",
      "Rename “Present” in “Finding” to…",
      "Have two readers read “Lesions”, independently",
    ]);
    // A project with nothing to name still has a way to start.
    expect(
      requestExamples(serialize({ manifestVersion: 2, modalities: [], tasks: [] }), intl),
    ).toHaveLength(1);
  });

  it("keeps a conversation for the version it is about", () => {
    const entries: LogEntry[] = [{ id: "a", kind: "answer", text: { plain: "Hi" } }];
    const stored = decodeConversation(encodeConversation({ entries, memory: {}, base: 2 }));
    expect(conversationAt(stored, 2).entries).toHaveLength(1);
    expect(conversationAt(stored, 3).entries).toEqual([]);
    // One kept from the project's creation is over once version 1 is published.
    const creation = decodeConversation(JSON.stringify({ v: 1, entries, memory: {} }));
    expect(conversationAt(creation, 0).entries).toHaveLength(1);
    expect(conversationAt(creation, 1).entries).toEqual([]);
  });
});

describe("a change's card in the log", () => {
  it("words every operation the assistant has, in English and Italian", () => {
    const inputs: Partial<Record<OperationName, unknown>> = {
      add_modality: { plugin: "ygg.image2d@1" },
      update_modality: { modality: "ct", name: "Chest CT" },
      remove_modality: { modality: "ct" },
      add_task: { type: "ygg.value.text@1", name: "Note" },
      update_task: { task: "lesions", name: "Nodules", required: true, guideline: "Mark all." },
      remove_task: { task: "finding" },
      add_items: { task: "lesions", items: ["Scar"] },
      update_item: { task: "lesions", item: "cyst", name: "Cysts" },
      remove_items: { task: "lesions", items: ["nodule", "cyst"] },
      reorder_items: { task: "lesions", order: ["cyst", "nodule"] },
      set_reading_plan: { task: "lesions", plan: { kind: "n-independent", n: 3 } },
      set_area: { task: "lesions", limited: true },
      set_show_if: { task: "finding", condition: null },
      set_study_options: { task: "finding", confidence: true, repeatPercent: 10 },
      add_form_field: { type: "ygg.value.number@1", name: "Age" },
      update_form_field: { field: "age", required: true },
      remove_form_field: { field: "age" },
      set_timepoints: { names: ["Baseline"] },
      set_required_series: { series: [] },
      set_intro_guide: { text: "Read all slices." },
    };
    const italian = createIntl({ locale: "it", messages: italianTexts, onError: () => {} });
    const wordsOf = (name: OperationName, language = intl) =>
      proposalText([{ name, input: inputs[name] }], START, registry, language)?.title;
    for (const name of changeTools().map((tool) => tool.name)) {
      if (name === ASK || name === SAY) continue;
      const english = wordsOf(name as OperationName);
      expect(english, name).toBeTruthy();
      expect(wordsOf(name as OperationName, italian), name).not.toBe(english);
    }
    expect(wordsOf("remove_items")).toBe("Remove Nodule and Cyst from “Lesions”");
    expect(wordsOf("update_item")).toBe("Rename “Cyst” to “Cysts” in “Lesions”");
    expect(wordsOf("update_task")).toBe("Rename “Lesions” to “Nodules”");
  });
});
