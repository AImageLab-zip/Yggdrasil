// @vitest-environment node
// The guided assistant's server files are generated from their one source here (`make gen`):
// the tool definitions from the typed operations, the knowledge pack from the specification and
// the built-in plugins. A stale file fails: the server never offers a tool the browser applies
// differently, and the model's knowledge never falls behind the manifest.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { registry } from "../../plugins.ts";
import { checkInput, OPERATIONS, type OperationName } from "../operations.ts";
import {
  ASK,
  CONNECT,
  CREATING_ONLY,
  changeTools,
  changeToolsFile,
  DIVIDE,
  GUIDE_EXCLUDED,
  guideTools,
  guideToolsFile,
  SAY,
} from "./guideTools.ts";
import { knowledgePack } from "./knowledge.ts";

const llm = new URL("../../../../api/src/ygg_api/llm/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, llm), "utf8");
const STALE = "stale: run `make gen` (or `pnpm --filter @yggdrasil/web guide`)";

describe("the guide's generated files", () => {
  it("are current", () => {
    expect(read("guide_tools.json"), STALE).toBe(guideToolsFile());
    expect(read("guide_change_tools.json"), STALE).toBe(changeToolsFile());
    expect(read("guide_knowledge.md"), STALE).toBe(knowledgePack(registry));
  });

  it("offer every operation but the Details stage's, the folders, the models and the two acts", () => {
    const names = guideTools().map((tool) => tool.name);
    const operations = Object.keys(OPERATIONS) as OperationName[];
    expect(names).toEqual([
      ...operations.filter((name) => !GUIDE_EXCLUDED.includes(name)),
      DIVIDE,
      CONNECT,
      ASK,
      SAY,
    ]);
    expect(names).not.toContain("set_settings");
  });

  it("changing a published project has the same tools but folders and models, and `say` can point elsewhere", () => {
    const tools = changeTools();
    expect(tools.map((tool) => tool.name)).toEqual(
      guideTools()
        .map((tool) => tool.name)
        .filter((name) => !CREATING_ONLY.includes(name)),
    );
    const say = tools.find((tool) => tool.name === SAY);
    if (!say) throw new Error("no say");
    expect(
      checkInput(say.input_schema, { text: "On People.", row: null, places: ["people"] }),
    ).toEqual([]);
    expect(
      checkInput(say.input_schema, { text: "x", row: null, places: ["nowhere"] }),
    ).toHaveLength(1);
  });

  it("check an operation's input as the operation does, plus `stated` and `reason`", () => {
    const addTask = guideTools().find((tool) => tool.name === "add_task");
    if (!addTask) throw new Error("no add_task");
    const input = { type: "ygg.segmentation.labelmap@1", name: "Organs", items: ["Liver"] };
    const shapes = [input.type];
    expect(checkInput(addTask.input_schema, { ...input, stated: true, shapes })).toEqual([]);
    expect(checkInput(addTask.input_schema, input)[0]?.pointer).toBe("/input/stated");
    expect(checkInput(OPERATIONS.add_task.input, input)).toEqual([]);
  });

  it("put the manifest, the encodings and the built-in types in the knowledge", () => {
    const pack = knowledgePack(registry);
    for (const part of [
      "## What the platform does",
      "`ygg.volume@1`",
      "`ygg.temporal.phases@1`",
      "Reading plans",
      "set_study_options",
    ]) {
      expect(pack).toContain(part);
    }
  });
});
