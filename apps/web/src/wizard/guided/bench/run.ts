/**
 * The guided assistant's benchmark: each case's sentence (`cases.ts`) as the first thing typed on
 * an empty draft, or about a published project, through the real driver (`../assistant.ts`, the typed operations, the
 * checks) and the server's own `guide` prompt and tools (`ygg_api.llm.bench`, one provider call
 * each, no retries), scored by `score.ts`; it prints a table. The provider is the `YGG_LLM_*`
 * settings': a paid one, or the development stand-in (`scripts/dev/claude-standin.ts`). Never in
 * CI. `scripts/guide-bench.ts` starts it:
 *
 *   YGG_LLM_PROVIDER=openai YGG_LLM_BASE_URL=http://127.0.0.1:8790/v1 YGG_LLM_MODEL=haiku \
 *     node scripts/guide-bench.ts [--mode creating|changing] [--cases a,b] [--out results.json]
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createIntl } from "react-intl";
import type { Message, Turn } from "../../../assistant/assistant.tsx";
import { registry } from "../../../plugins.ts";
import { serialize } from "../../canonical.ts";
import { draftChanges, nextVersionText } from "../../changes.ts";
import { assistantDriver } from "../assistant.ts";
import { changeText } from "../changeText.ts";
import { decisionStates } from "../decisions.ts";
import type { ChangeContext, DriverContext, LogEntry, Memory } from "../driver.ts";
import { takeTurn } from "../engine.ts";
import type { SendGuide } from "../guideStream.ts";
import { modelOffers } from "../models.ts";
import { formatSay } from "../say.ts";
import { allRows } from "../stages.ts";
import { CHANGE_CASES, GUIDE_CASES, type GuideCase } from "./cases.ts";
import { type CaseScore, scoreTurn, type TurnSummary } from "./score.ts";

const EMPTY = serialize({ manifestVersion: 1, modalities: [], tasks: [] });

export interface CaseResult {
  readonly id: string;
  readonly score: CaseScore;
  readonly calls: number;
  readonly seconds: number;
  readonly shown: string;
  readonly draft: string;
}

/** One model call through the server's prompt and adapter, as `ygg_api.llm.bench` makes it. */
function pythonTurn(root: string, locale: "en" | "it", count: () => void): SendGuide {
  return (request) =>
    new Promise<Turn>((resolve, reject) => {
      count();
      const child = spawn("uv", ["run", "--quiet", "python", "-m", "ygg_api.llm.bench"], {
        cwd: root,
        env: { ...process.env },
        stdio: ["pipe", "pipe", "inherit"],
      });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        const line = output.trim().split("\n").at(-1) ?? "";
        try {
          const answer = JSON.parse(line) as { turn?: Turn; problem?: { type: string } };
          if (code === 0 && answer.turn) resolve(answer.turn);
          else reject(new Error(answer.problem?.type ?? `exit-${code}`));
        } catch {
          reject(new Error(`exit-${code}`));
        }
      });
      child.stdin.end(
        JSON.stringify({
          messages: request.messages as Message[],
          locale,
          purpose: "guide",
          mode: request.changing ? "changing" : "creating",
        }),
      );
    });
}

function contextOf(
  entries: readonly LogEntry[],
  memory: Memory,
  text: string,
  guideCase: GuideCase,
): DriverContext {
  const intl = createIntl({
    locale: guideCase.locale === "it" ? "it" : "en-GB",
    messages: {},
    onError: () => {},
  });
  const { published, offered = [] } = guideCase;
  const change: ChangeContext | undefined =
    published === undefined
      ? undefined
      : {
          version: 3,
          base: published,
          operations: { registry, previous: published },
          changes: (draft) => draftChanges(published, draft),
          describe: (changed) => changeText(changed, registry, intl, (name) => String(name)),
          // Nothing saved: the bench is about the assistant's turn, not the screen's questions.
          existing: async () => ({ groups: [], unreadablePatients: 0 }),
        };
  const privacy = { titled: true, sites: 0 };
  const states = decisionStates({ entries, memory, text, problems: [], privacy });
  return {
    text,
    registry,
    decisions: {
      images: states.images.state,
      marks: states.marks.state,
      readers: states.readers.state,
      models: states.models.state,
      privacy: states.privacy.state,
    },
    entries,
    memory,
    models: modelOffers({ offered, text, memory, registry, intl }),
    rows: (other) =>
      allRows({
        text: other ?? text,
        registry,
        memory,
        offered,
        intl,
        ...(change && { changing: true }),
      }),
    ...(guideCase.brief && { brief: guideCase.brief }),
    ...(change && { change }),
    format: (say) => formatSay(intl, registry, say),
  };
}

/** What the person saw of the turn, as one text. */
function shownText(context: DriverContext, entries: readonly LogEntry[]): string {
  return entries
    .flatMap((entry) => {
      switch (entry.kind) {
        case "say":
          return [context.format(entry.text)];
        case "question":
          return [
            context.format(entry.question.text),
            ...(entry.question.options ?? []).map((o) => `[${context.format(o.label)}]`),
          ];
        case "proposal":
          return [
            ...(entry.proposal.plan
              ? [`{${entry.status}: ${JSON.stringify(entry.proposal.plan)}}`]
              : []),
            `{${entry.status}: ${entry.proposal.operations.map((op) => `${op.name} ${JSON.stringify(op.input)}`).join("; ")}${
              entry.proposal.reason ? ` (${context.format(entry.proposal.reason)})` : ""
            }}`,
          ];
        default:
          return [];
      }
    })
    .join("\n");
}

export async function runCase(root: string, guideCase: GuideCase): Promise<CaseResult> {
  let calls = 0;
  const locale = guideCase.locale ?? "en";
  const driver = assistantDriver({
    send: pythonTurn(root, locale, () => {
      calls += 1;
    }),
    locale,
  });
  const started = Date.now();
  const entries: LogEntry[] = [{ id: "a0", kind: "answer", text: { plain: guideCase.text } }];
  const { published } = guideCase;
  // On the way to the models: the project is drafted, and the assistant has a word to say.
  const { draft } = guideCase;
  const memory: Memory =
    draft === undefined
      ? {}
      : { assistant: true, passed: ["images", "marks", "readers"], led: "models" };
  const text = published === undefined ? (draft ?? EMPTY) : nextVersionText(published, 4);
  const context = contextOf(entries, memory, text, guideCase);
  let id = 0;
  // As the screen takes a turn: the person's text, then the driver's next step if nothing waits.
  const turn = await takeTurn(
    driver,
    { entries, memory, text },
    (sink) =>
      draft === undefined
        ? driver.receive({ kind: "text", text: guideCase.text }, context, sink)
        : (driver.comment?.(context, sink) ?? Promise.resolve()),
    (state) => contextOf(state.entries, state.memory, state.text, guideCase),
    { registry },
    () => `e${++id}`,
  );
  const after = turn.entries.slice(1);
  const failed = after.find(
    (entry) => entry.kind === "say" && "m" in entry.text && entry.text.m.startsWith("assistant."),
  );
  const shown = shownText(context, after);
  const summary: TurnSummary = {
    entries: after,
    text: turn.text,
    shown,
    ...(failed && { failed: "the model call failed" }),
  };
  return {
    id: guideCase.id,
    score: scoreTurn(guideCase, summary),
    calls,
    seconds: (Date.now() - started) / 1000,
    shown,
    draft: turn.text,
  };
}

const short = (operations: CaseScore["applied"]) =>
  operations
    .map((op) => {
      const input = op.input as Record<string, unknown>;
      const what = input.plugin ?? input.type ?? (input.plan as { kind?: string })?.kind ?? "";
      return `${op.name.replace(/^add_|^set_/, "")}${
        what
          ? `(${String(what)
              .replace(/^ygg\./, "")
              .replace(/@1$/, "")})`
          : ""
      }`;
    })
    .join(", ");

export function table(results: readonly CaseResult[]): string {
  const rows = results.map((r) => {
    const ends = [
      r.score.questions > 0 ? (r.score.scripted > 0 ? "asks (scripted)" : "asks") : "",
      r.score.proposed.length > 0 ? `proposes ${short(r.score.proposed)}` : "",
    ]
      .filter(Boolean)
      .join(", ");
    return `| ${r.id} | ${r.score.pass ? "pass" : "FAIL"} | ${short(r.score.applied) || "–"} | ${ends || "–"} | ${r.score.failures.join("; ") || "–"} | ${r.calls} | ${r.seconds.toFixed(0)} |`;
  });
  const passed = results.filter((r) => r.score.pass).length;
  return [
    "| Case | Result | Applied (stated) | Then | Failures | Calls | s |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    `${passed} of ${results.length} passed.`,
  ].join("\n");
}

export async function main(argv: readonly string[], root: string): Promise<CaseResult[]> {
  const { values } = parseArgs({
    args: [...argv],
    options: { mode: { type: "string" }, cases: { type: "string" }, out: { type: "string" } },
  });
  const wanted = values.cases?.split(",");
  const all = [
    ...(values.mode === "changing" ? [] : GUIDE_CASES),
    ...(values.mode === "creating" ? [] : CHANGE_CASES),
  ];
  const cases = all.filter((c) => !wanted || wanted.includes(c.id));
  if (wanted && cases.length !== wanted.length) throw new Error("an unknown case");
  const results: CaseResult[] = [];
  for (const guideCase of cases) {
    const result = await runCase(root, guideCase);
    results.push(result);
    console.log(
      `${guideCase.id}: ${result.score.pass ? "pass" : `FAIL ${result.score.failures.join("; ")}`}`,
    );
  }
  console.log(`\n${table(results)}`);
  if (values.out) writeFileSync(values.out, `${JSON.stringify(results, null, 2)}\n`);
  return results;
}
