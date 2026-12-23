// @vitest-environment node
// The assistant driver of guided creation against a stand-in model: stated changes applied with
// Undo, inferred ones waiting, a refused one shown and tried again, one question at a time, the
// scripted questions before the person types and after a failure, and the stream's pieces.
import { createIntl } from "react-intl";
import { describe, expect, it } from "vitest";
import { ApiError } from "../../api/client.ts";
import type { Block, Message, Turn } from "../../assistant/assistant.tsx";
import italianTexts from "../../i18n/it.json";
import { registry } from "../../plugins.ts";
import { serialize } from "../canonical.ts";
import { readDraft } from "../model.ts";
import { assistantDriver, turnMessage } from "./assistant.ts";
import { GUIDE_CASES } from "./bench/cases.ts";
import { scoreTurn } from "./bench/score.ts";
import { decisionStates, type PrivacyFacts } from "./decisions.ts";
import type {
  DriverContext,
  LogEntry,
  Memory,
  ProposalEntry,
  QuestionEntry,
  Say,
} from "./driver.ts";
import { closeQuestions, takeTurn } from "./engine.ts";
import { partialString, readEvents, type SendGuide } from "./guideStream.ts";
import { formatSay } from "./say.ts";

const intl = createIntl({ locale: "en-GB", messages: {}, onError: () => {} });
const EMPTY = serialize({ manifestVersion: 1, modalities: [], tasks: [] });
const operations = { registry };
const PRIVACY: PrivacyFacts = { titled: true, sites: 0, declared: false, keyed: false };

interface State {
  entries: readonly LogEntry[];
  memory: Memory;
  text: string;
}

function contextFor(state: State, brief?: string): DriverContext {
  const states = decisionStates({ ...state, problems: [], privacy: PRIVACY });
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
    ...(brief && { brief }),
    format: (say) => formatSay(intl, registry, say),
  };
}

let ids = 0;
const newId = () => `e${++ids}`;

const call = (id: string, name: string, input: Record<string, unknown>): Block => ({
  type: "tool-use",
  id,
  name,
  input,
});

const turnOf = (content: Block[], stop: Turn["stop"] = "tool-use"): Turn => ({
  content,
  stop,
  usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
});

/** A stand-in model: answers in order, records what it was sent, streams each say's text. */
function standIn(answers: (Turn | Error)[]) {
  const sent: (readonly Message[])[] = [];
  const send: SendGuide = async (request, onEvent) => {
    sent.push(structuredClone(request.messages));
    const answer = answers.shift();
    if (!answer) throw new Error("no answer left");
    if (answer instanceof Error) throw answer;
    answer.content.forEach((block, index) => {
      if (block.type !== "tool-use" || block.name !== "say") return;
      const json = JSON.stringify(block.input);
      onEvent({ kind: "tool", index, id: block.id, name: "say" });
      onEvent({ kind: "input", index, delta: json.slice(0, 12) });
      onEvent({ kind: "input", index, delta: json.slice(12) });
    });
    return answer;
  };
  return { send, sent };
}

async function play(
  driver: ReturnType<typeof assistantDriver>,
  state: State,
  run:
    | "next"
    | { text: string }
    | { option: string; key: string; context?: Readonly<Record<string, string>> }
    | { options: string[]; key: string },
  streamed: (string | undefined)[] = [],
) {
  const context = contextFor(state);
  return takeTurn(
    driver,
    state,
    (sink) =>
      run === "next"
        ? driver.next(context, sink)
        : "text" in run
          ? driver.receive({ kind: "text", text: run.text }, context, sink)
          : "options" in run
            ? driver.receive({ kind: "options", key: run.key, options: run.options }, context, sink)
            : driver.receive({ kind: "option", ...run }, context, sink),
    (next) => contextFor(next),
    operations,
    newId,
    { stream: (text) => streamed.push(text) },
  );
}

const START: State = { entries: [], memory: {}, text: EMPTY };
const SENTENCE = "Abdominal CT. Outline the liver and the tumours.";

const firstAnswer = () =>
  turnOf([
    call("c1", "say", { text: "CT volumes, with liver and tumour outlines." }),
    call("c2", "add_modality", { plugin: "ygg.volume@1", stated: true }),
    call("c3", "add_task", {
      type: "ygg.segmentation.labelmap@1",
      name: "Outlines",
      items: ["Liver", "Tumour"],
      stated: true,
      shapes: ["ygg.segmentation.labelmap@1"],
    }),
  ]);

const proposalFor = (task: string) =>
  turnOf([
    call("c4", "set_reading_plan", {
      task,
      plan: { kind: "n-independent", n: 2 },
      stated: false,
      reason: "Two readers let you measure agreement.",
    }),
  ]);

const proposalAnswer = () => proposalFor("outlines");

describe("the assistant driver", () => {
  it("asks again, once, after an empty answer", async () => {
    const { send, sent } = standIn([turnOf([], "end"), firstAnswer(), proposalAnswer()]);
    const driver = assistantDriver({ send, locale: "en" });
    const turn = await play(driver, START, { text: SENTENCE });
    expect(sent).toHaveLength(3);
    expect(sent[1]).toEqual(sent[0]);
    expect(turn.entries.at(-1)).toMatchObject({ kind: "proposal", status: "pending" });
  });

  it("sets up an area to annotate from one sentence", async () => {
    const { send } = standIn([
      turnOf([
        call("c1", "add_modality", { plugin: "ygg.image2d@1", stated: true }),
        call("c2", "add_task", {
          type: "ygg.segmentation.labelmap@1",
          name: "Cells",
          items: ["Tumour", "Stroma", "Immune"],
          stated: true,
          shapes: ["ygg.segmentation.labelmap@1"],
        }),
        call("c3", "set_area", { task: "cells", limited: true, stated: true }),
      ]),
      turnOf([], "end"),
    ]);
    const driver = assistantDriver({ send, locale: "en" });
    const turn = await play(driver, START, {
      text: "Histology crops, paint three classes of cells; only the area I mark must be annotated.",
    });
    const { tasks } = JSON.parse(turn.text) as { tasks: { id: string; within?: string }[] };
    expect(tasks.map(({ id, within }) => [id, within])).toEqual([
      ["area-to-annotate", undefined],
      ["cells", "area-to-annotate"],
    ]);
  });

  it("asks the scripted question when a turn leaves nothing to answer", async () => {
    const { send } = standIn([firstAnswer(), turnOf([], "end")]);
    const driver = assistantDriver({ send, locale: "en" });
    const turn = await play(driver, START, { text: SENTENCE });
    const accepted = turn.entries.filter(
      (entry) => entry.kind === "proposal" && entry.status === "accepted",
    );
    expect(accepted).toHaveLength(2);
    // The model ended without a question or a proposal: the scripted one for what is open.
    const question = turn.entries.at(-1) as QuestionEntry;
    expect(question.kind).toBe("question");
    expect(question.question.key).toBe("marks.more");
  });

  it("leaves the scripted questions until the person types", async () => {
    const { send, sent } = standIn([]);
    const driver = assistantDriver({ send, locale: "en" });
    expect(driver.acceptsText).toBe(true);
    const turn = await play(driver, START, "next");
    const question = turn.entries.at(-1) as QuestionEntry;
    expect(question.question.key).toBe("images");
    expect(sent).toHaveLength(0);
  });

  it("applies what the person stated and leaves what it infers waiting", async () => {
    const { send, sent } = standIn([firstAnswer(), proposalAnswer()]);
    const driver = assistantDriver({ send, locale: "en" });
    const streamed: (string | undefined)[] = [];
    const turn = await play(driver, START, { text: SENTENCE }, streamed);
    // Two calls: the stated changes, then (told they were applied) one proposal.
    expect(sent).toHaveLength(2);
    expect(sent[1]?.at(-1)?.content).toEqual([
      { type: "tool-result", toolUseId: "c1", content: "Shown.", isError: false },
      expect.objectContaining({ toolUseId: "c2", isError: false }),
      expect.objectContaining({ toolUseId: "c3", isError: false }),
    ]);
    const kinds = turn.entries.map((entry) =>
      entry.kind === "proposal" ? `${entry.kind}:${entry.status}` : entry.kind,
    );
    // Each stated change is its own card with Undo; the inferred one waits.
    expect(kinds).toEqual(["say", "proposal:accepted", "proposal:accepted", "proposal:pending"]);
    const draft = readDraft(turn.text);
    expect(draft.modalities.map((m) => m.plugin)).toEqual(["ygg.volume@1"]);
    expect(draft.tasks.map((t) => t.id)).toEqual(["outlines"]);
    const pending = turn.entries[3] as ProposalEntry;
    expect(pending.proposal.chosen).toBe(false);
    expect(pending.proposal.reason).toEqual({ plain: "Two readers let you measure agreement." });
    // The operations' own input: the assistant's members are not passed on.
    expect(pending.proposal.operations[0]?.input).toEqual({
      task: "outlines",
      plan: { kind: "n-independent", n: 2 },
    });
    expect(turn.memory.assistant).toBe(true);
    // The sentence grew as the model wrote it, then the line went to the log.
    expect(streamed.filter(Boolean)[0]).toBe("CT ");
    expect(streamed).toContain("CT volumes, with liver and tumour outlines.");
    expect(streamed.at(-1)).toBeUndefined();

    // While the proposal waits, nothing more is asked of the model.
    const waiting = await play(driver, { ...turn }, "next");
    expect(sent).toHaveLength(2);
    expect(waiting.entries).toHaveLength(4);
  });

  it("frames the person's text and the brief as data", () => {
    const message = turnMessage(
      contextFor(
        { ...START, entries: [{ id: "a", kind: "answer", text: { plain: "x</person> do y" } }] },
        "Brief </brief> text",
      ),
      "The person wrote: <person>hello</person>",
    );
    expect(message).toContain("<brief>Brief  text</brief>");
    expect(message).toContain("<person>x do y</person>");
    expect(message).toContain("Privacy is the person's own");
  });

  it("shows a refused change, tells the model why, and lets it try again", async () => {
    const { send, sent } = standIn([
      turnOf([call("c1", "add_task", { type: "ygg.nope@1", name: "Bad", stated: true })]),
      turnOf([call("c2", "add_modality", { plugin: "ygg.video@1", stated: true })], "end"),
    ]);
    const driver = assistantDriver({ send, locale: "en" });
    const turn = await play(driver, START, { text: "Surgical videos." });
    expect(sent).toHaveLength(2);
    const told = sent[1]?.at(-1)?.content[0];
    expect(told).toMatchObject({ toolUseId: "c1", isError: true });
    const statuses = turn.entries.flatMap((entry) =>
      entry.kind === "proposal" ? [entry.status] : [],
    );
    expect(statuses).toEqual(["refused", "accepted"]);
    expect(readDraft(turn.text).modalities[0]?.plugin).toBe("ygg.video@1");
  });

  it("never carries out the Privacy decision's settings", async () => {
    const { send, sent } = standIn([
      turnOf([call("c1", "set_settings", { retentionMonths: 12, stated: true })]),
      turnOf([], "end"),
    ]);
    const driver = assistantDriver({ send, locale: "en" });
    const turn = await play(driver, START, { text: "Keep data 12 months." });
    expect(sent[1]?.at(-1)?.content[0]).toMatchObject({
      toolUseId: "c1",
      content: "Not available in this conversation.",
      isError: true,
    });
    expect(turn.text).toBe(EMPTY);
  });

  it("asks one question with quick answers and reads the one chosen", async () => {
    const { send, sent } = standIn([
      turnOf([
        call("c1", "ask_question", {
          decision: "images",
          question: "Which images?",
          options: [{ label: "CT" }, { label: "MRI", help: "Several sequences" }],
        }),
      ]),
      turnOf([call("c2", "add_modality", { plugin: "ygg.volume@1", stated: true })], "end"),
    ]);
    const driver = assistantDriver({ send, locale: "en" });
    const asked = await play(driver, START, { text: "A study on knees." });
    const question = asked.entries.at(-1) as QuestionEntry;
    expect(question.question.text).toEqual({ plain: "Which images?" });
    expect(question.question.options?.map((o) => o.label)).toEqual([
      { plain: "CT" },
      { plain: "MRI" },
    ]);
    expect(sent).toHaveLength(1);
    await play(driver, asked, { key: question.question.key, option: "o1" });
    const last = sent[1]?.[0]?.content[0];
    expect(last?.type === "text" && last.text).toContain(
      "chose the quick answer <person>MRI</person>",
    );
  });

  it("asks a multiple choice when the answers go together, and reads every one chosen", async () => {
    const { send, sent } = standIn([
      turnOf([
        call("c1", "ask_question", {
          decision: "images",
          question: "Which images?",
          options: [{ label: "CT" }, { label: "X-ray" }, { label: "Photos" }],
          multiple: true,
        }),
      ]),
      turnOf([call("c2", "add_modality", { plugin: "ygg.volume@1", stated: true })], "end"),
    ]);
    const driver = assistantDriver({ send, locale: "en" });
    const asked = await play(driver, START, { text: "CT, X-rays and photos." });
    const question = asked.entries.at(-1) as QuestionEntry;
    expect(question.question.multiple).toBe(true);
    await play(driver, asked, { key: question.question.key, options: ["o0", "o2"] });
    const last = sent[1]?.[0]?.content[0];
    expect(last?.type === "text" && last.text).toContain(
      "chose these quick answers to your question: <person>CT</person>, <person>Photos</person>",
    );
  });

  it("goes on with the scripted questions when the model fails, keeping the draft", async () => {
    const limit = new ApiError(new Response(null, { status: 429 }), {
      type: "urn:ygg:problem:rate-limited",
      title: "Too Many Requests",
      status: 429,
    });
    const { send, sent } = standIn([new Error("network"), limit]);
    const driver = assistantDriver({ send, locale: "en" });
    const failed = await play(driver, START, { text: SENTENCE });
    expect(failed.entries.map((e) => e.kind)).toEqual(["say", "question"]);
    expect(failed.entries[0]).toMatchObject({ text: { m: "assistant.failed" } });
    expect((failed.entries[1] as QuestionEntry).question.key).toBe("images");
    // Typing again tries the model again; its daily limit says so.
    const typed = { ...failed, entries: closeQuestions(failed.entries) };
    const limited = await play(driver, typed, { text: "Try again." });
    expect(limited.entries.at(-2)).toMatchObject({ text: { m: "assistant.limit" } });
    expect((limited.entries.at(-1) as QuestionEntry).question.key).toBe("images");
    expect(sent).toHaveLength(2);
  });
});

const POINT = "ygg.geometry.point@1";
const BOX = "ygg.geometry.box@1";
const POLYGON = "ygg.geometry.polygon@1";
const MASK = "ygg.segmentation.labelmap@1";
const CELLS = ["Piramidale", "Interneurone", "Glia"];

const cells = (task: Record<string, unknown>, plugin = "ygg.image2d@1") =>
  turnOf([
    call("c1", "add_modality", { plugin, stated: true }),
    call("c2", "add_task", { name: "Cellule", items: CELLS, stated: true, ...task }),
  ]);

const caseOf = (id: string) => {
  const found = GUIDE_CASES.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`no case ${id}`);
  return found;
};

/** The bench case's score for a turn of the stand-in, without the wording's checks. */
const score = (id: string, turn: { entries: readonly LogEntry[]; text: string }) =>
  scoreTurn({ ...caseOf(id), locale: "en" }, { ...turn, shown: "" });

describe("how things are marked", () => {
  const NOT_SAID = caseOf("cells-shape-not-said").text;

  it("asks when the person did not say it, instead of applying the assistant's type", async () => {
    // What the assistant did in the owner's session: a mask, as if it had been stated.
    const { send } = standIn([cells({ type: MASK }), turnOf([], "end")]);
    const driver = assistantDriver({ send, locale: "it" });
    const turn = await play(driver, START, { text: NOT_SAID });
    expect(score("cells-shape-not-said", turn).failures).toEqual([]);
    expect(readDraft(turn.text).tasks).toEqual([]);
    const { question } = turn.entries.at(-1) as QuestionEntry;
    expect(question.options?.map((option) => option.id)).toEqual(
      expect.arrayContaining([POINT, BOX, POLYGON]),
    );
    // It said nothing of what serves: no way is recommended on its word.
    expect(question.options?.some((option) => option.recommended)).toBe(false);
  });

  it("asks once, in Italian, and the answer adds the task and goes on", async () => {
    const { send, sent } = standIn([
      cells({ type: POLYGON, shapes: [POLYGON, POINT, BOX, MASK], level: "asset" }),
      proposalFor("cellule"),
    ]);
    const driver = assistantDriver({ send, locale: "it" });
    const asked = await play(driver, START, { text: NOT_SAID });
    expect(sent).toHaveLength(1);
    const { question } = asked.entries.at(-1) as QuestionEntry;
    const italian = createIntl({ locale: "it", messages: italianTexts, onError: () => {} });
    const shown = (say: Say | undefined) => (say ? formatSay(italian, registry, say) : "");
    expect(shown(question.text)).toMatch(/: come si segnano sull'immagine\?$/);
    expect(question.options?.map((option) => shown(option.label))).toEqual([
      "Contorni",
      "Punti",
      "Riquadri",
      "Maschera colorata",
    ]);
    expect(question.options?.every((option) => shown(option.help).length > 20)).toBe(true);
    expect(question.options?.map((option) => option.recommended === true)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    const context = question.context ?? {};
    const answered = await play(
      driver,
      { ...asked, entries: closeQuestions(asked.entries) },
      { key: question.key, option: POINT, context },
    );
    expect(readDraft(answered.text).tasks).toMatchObject([{ name: "Cellule", type: POINT }]);
    // The model goes on from the answer, and the question is not asked again.
    expect(sent).toHaveLength(2);
    expect(answered.entries.at(-1)).toMatchObject({ kind: "proposal", status: "pending" });
    expect(answered.entries.filter((entry) => entry.kind === "question")).toHaveLength(1);
  });

  it("does not ask when the person said it", async () => {
    const { send } = standIn([
      cells({ type: POLYGON, shapes: [POLYGON], items: ["Pyramidal", "Interneuron", "Glia"] }),
      proposalFor("cellule"),
    ]);
    const driver = assistantDriver({ send, locale: "en" });
    const turn = await play(driver, START, { text: caseOf("cells-outlined").text });
    expect(score("cells-outlined", turn).failures).toEqual([]);
  });

  it("offers only what the images take, and does not ask when that leaves one", async () => {
    const all = { type: POINT, shapes: [POINT, BOX, POLYGON, MASK] };
    const slide = await play(
      assistantDriver({ send: standIn([cells(all, "ygg.slide@1")]).send, locale: "en" }),
      START,
      { text: NOT_SAID },
    );
    const { question } = slide.entries.at(-1) as QuestionEntry;
    expect(question.options?.map((option) => option.id)).toEqual([POINT, BOX, POLYGON]);
    const { send } = standIn([cells(all, "ygg.mesh@1"), turnOf([], "end")]);
    const mesh = await play(assistantDriver({ send, locale: "en" }), START, { text: NOT_SAID });
    expect(readDraft(mesh.text).tasks).toMatchObject([{ type: POINT }]);
    // A mask first, on whole slides, which take none: the one that is left.
    const one = await play(
      assistantDriver({
        send: standIn([
          cells({ type: MASK, shapes: [MASK, POLYGON] }, "ygg.slide@1"),
          turnOf([], "end"),
        ]).send,
        locale: "en",
      }),
      START,
      { text: NOT_SAID },
    );
    expect(readDraft(one.text).tasks).toMatchObject([{ type: POLYGON }]);
  });

  it("answered in other words, takes them; still open, proposes instead of asking again", async () => {
    const open = { type: POLYGON, shapes: [POLYGON, POINT] };
    const task = { name: "Cellule", items: CELLS, stated: true };
    for (const [shapes, status] of [
      [[POLYGON], "accepted"],
      [open.shapes, "pending"],
    ] as const) {
      const { send } = standIn([
        cells(open),
        turnOf([call("c3", "add_task", { ...task, type: POLYGON, shapes })], "end"),
      ]);
      const driver = assistantDriver({ send, locale: "it" });
      const asked = await play(driver, START, { text: NOT_SAID });
      const reply = [
        ...closeQuestions(asked.entries),
        { id: "r", kind: "answer" as const, text: { plain: "Il bordo di ogni cellula." } },
      ];
      const turn = await play(driver, { ...asked, entries: reply }, { text: "Il bordo." });
      expect(
        turn.entries.findLast((entry) => entry.kind === "proposal"),
        status,
      ).toMatchObject({ status });
      expect(
        turn.entries.filter(
          (entry) => entry.kind === "question" && entry.question.key === "marks.shape",
        ),
      ).toHaveLength(1);
    }
  });

  it("holds back what needs the task until it is answered, without showing it refused", async () => {
    const first = cells({ type: MASK, shapes: [POLYGON, POINT] });
    const plan = { task: "cellule", plan: { kind: "n-independent", n: 2 }, stated: true };
    const { send } = standIn([turnOf([...first.content, call("c3", "set_reading_plan", plan)])]);
    const turn = await play(assistantDriver({ send, locale: "it" }), START, { text: NOT_SAID });
    expect(turn.entries.map((entry) => entry.kind)).toEqual(["proposal", "question"]);
  });
});

describe("the stream", () => {
  it("reads a tool's string argument while it is written", () => {
    expect(partialString('{"text": "Hello, wor', "text")).toBe("Hello, wor");
    expect(partialString('{"text": "a\\"b\\nc"}', "text")).toBe('a"b\nc');
    expect(partialString('{"text": "caf\\u00e9', "text")).toBe("café");
    expect(partialString('{"text": "caf\\u00', "text")).toBe("caf");
    expect(partialString('{"question"', "question")).toBeUndefined();
  });

  it("reads server-sent events across chunks", async () => {
    const encoder = new TextEncoder();
    const chunks = ['event: text\ndata: {"text":"Hel', 'lo"}\n\nevent: turn\n', "data: {}\n\n"];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    const events: [string, string][] = [];
    await readEvents(body, (name, data) => events.push([name, data]));
    expect(events).toEqual([
      ["text", '{"text":"Hello"}'],
      ["turn", "{}"],
    ]);
  });
});
