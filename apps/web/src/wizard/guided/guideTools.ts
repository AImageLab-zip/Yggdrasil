/**
 * The tools of the guided setup's assistant (the gateway's `guide` purpose): the typed draft
 * operations (`operations.ts`), each with two more members that say whether the person stated
 * the change or the assistant infers it (`add_task` also which ways to mark would serve); how the
 * work is divided into folders and which models help, which no manifest holds (`divide_work`,
 * `connect_model`); and the two conversation
 * acts, asking a question with quick answers and saying something, which may name the row of the
 * screen's lists it is about.
 *
 * Changing a published project (`changeTools`) uses the same tools but those two (its
 * folders and models have their own pages), and `say` can also name the screens where what the conversation does not
 * change is changed (`places`).
 *
 * This is the one source of those definitions. `scripts/guide-gen.ts` (`make gen`) writes them to
 * `apps/api/src/ygg_api/llm/guide_tools.json` (and the tools changing a project replaces to
 * `guide_change_tools.json`), which the server sends to the provider; a test
 * fails when those files and this module disagree, so the server never offers a tool the browser
 * does not apply in the same way.
 */

import { type InputSchema, MARK_TYPES, type OperationName, operationTools } from "../operations.ts";
import { DECISIONS, type DecisionId, PLACES } from "./driver.ts";

/**
 * Operations the assistant is never given: the project settings (retention, ethics reference,
 * pseudonyms, process log, submission) belong to the Details decision, which the person clicks
 * through themselves, as the sites (not operations at all). The server refuses a conversation in
 * which one of them was carried out.
 */
export const GUIDE_EXCLUDED: readonly OperationName[] = ["set_settings"];

/** The conversation acts. */
export const ASK = "ask_question";
export const SAY = "say";
/** How the patients are divided into folders: the conversation's own choice (`FolderPlan`). */
export const DIVIDE = "divide_work";
/** Connecting a model of the installation: the conversation's own choice, too (`ModelChoice`). */
export const CONNECT = "connect_model";
/** The tools a published project's conversation does not have. */
export const CREATING_ONLY: readonly string[] = [DIVIDE, CONNECT];

/** The decision each operation belongs to, for the strip and the proposal card. */
export const OPERATION_DECISION: Readonly<Record<OperationName, DecisionId>> = {
  add_modality: "images",
  update_modality: "images",
  remove_modality: "images",
  set_timepoints: "images",
  set_required_series: "images",
  add_task: "marks",
  update_task: "marks",
  remove_task: "marks",
  add_items: "marks",
  update_item: "marks",
  remove_items: "marks",
  reorder_items: "marks",
  set_area: "marks",
  set_show_if: "marks",
  add_form_field: "marks",
  update_form_field: "marks",
  remove_form_field: "marks",
  set_intro_guide: "marks",
  set_reading_plan: "readers",
  set_study_options: "readers",
  set_settings: "privacy",
};

/** The decisions a question may be about: Details is not the assistant's. */
export const ASKABLE: readonly DecisionId[] = DECISIONS.filter((d) => d !== "privacy");

export const MAX_OPTIONS = 5;

export interface GuideTool {
  readonly name: string;
  readonly description: string;
  readonly input_schema: InputSchema;
}

const STATED =
  " Set `stated` to true only for what the person said outright (applied at once, with Undo); false for what you infer (it waits for the person to accept, with your `reason`).";

/**
 * `add_task`'s third member: the ways to mark that would serve, so that a type the person did not
 * choose is asked, not applied (`assistant.ts`).
 */
const SHAPES =
  " `shapes`: for a task that marks things on the image with a point, box, outline or mask, the types that would serve. Exactly one when the person said how (outline, segment, box, click, count) or only one fits the goal; otherwise every one that fits, the one you recommend first: the screen then asks the person which, and adds the task with their answer. [] for any other task.";

/** The guide's tools: the operations it may use, then the two acts. */
export function guideTools(): GuideTool[] {
  const operations = operationTools()
    .filter((tool) => !GUIDE_EXCLUDED.includes(tool.name))
    .map((tool): GuideTool => {
      const input = tool.input as Extract<InputSchema, { type: "object" }>;
      const drawn = tool.name === "add_task";
      return {
        name: tool.name,
        description: tool.description + STATED + (drawn ? SHAPES : ""),
        input_schema: {
          type: "object",
          properties: {
            ...input.properties,
            stated: { type: "boolean" },
            reason: { type: "string", minLength: 1, maxLength: 200 },
            ...(drawn && { shapes: { type: "array", items: { enum: MARK_TYPES }, maxItems: 4 } }),
          },
          required: [...(input.required ?? []), "stated", ...(drawn ? ["shapes"] : [])],
        },
      };
    });
  return [
    ...operations,
    {
      name: DIVIDE,
      description: `How the patients are divided among the readers, in folders made empty with the project: \`readers\`, one folder for each reader (\`folders\`: how many readers); \`batches\`, that many folders, open to every reader; \`none\`, one open list. \`readByTwo\`: one more small folder that two people read, to measure their agreement.${STATED}`,
      input_schema: {
        type: "object",
        properties: {
          divide: { enum: ["none", "readers", "batches"] },
          folders: { type: "integer", minimum: 1, maximum: 50 },
          readByTwo: { type: "boolean" },
          stated: { type: "boolean" },
          reason: { type: "string", minLength: 1, maxLength: 200 },
        },
        required: ["divide", "stated"],
      },
    },
    {
      name: CONNECT,
      description: `Connect one of the models the state lists to the project. \`model\`: its ID there (\`m1\`). \`tasks\`: IDs of the tasks it is for, among those listed with it; leave it out for the ones it fits best.${STATED}`,
      input_schema: {
        type: "object",
        properties: {
          model: { type: "string", minLength: 1, maxLength: 64 },
          tasks: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 64 },
            maxItems: 50,
          },
          stated: { type: "boolean" },
          reason: { type: "string", minLength: 1, maxLength: 200 },
        },
        required: ["model", "stated"],
      },
    },
    {
      name: ASK,
      description: `Ask the person one question about one decision, with up to ${MAX_OPTIONS} short quick answers when the choices are clear (none: they answer in their own words). Set \`multiple\` to true when the answers can go together (several image types, several things to mark, several models), false only when they exclude each other (one reading plan for every task). Ends your turn.`,
      input_schema: {
        type: "object",
        properties: {
          decision: { enum: ASKABLE },
          question: { type: "string", minLength: 1, maxLength: 240 },
          options: {
            type: "array",
            maxItems: MAX_OPTIONS,
            items: {
              type: "object",
              properties: {
                label: { type: "string", minLength: 1, maxLength: 60 },
                help: { type: "string", minLength: 1, maxLength: 140 },
              },
              required: ["label"],
            },
          },
          multiple: { type: "boolean" },
        },
        required: ["decision", "question"],
      },
    },
    {
      name: SAY,
      description:
        "Say one or two short sentences to the person, never a question (`ask_question` asks). Plain text, no Markdown. `row`: the ID of the listed row your sentence explains or suggests, whose “How it works” card then opens under it; null when it is about none.",
      input_schema: {
        type: "object",
        properties: {
          text: { type: "string", minLength: 1, maxLength: 600 },
          row: { anyOf: [{ type: "string", maxLength: 120 }, { type: "null" }] },
        },
        required: ["text", "row"],
      },
    },
  ];
}

/** The places the assistant may send someone to: the full editor is the screen's own link. */
export const SAID_PLACES = PLACES.filter((place) => place !== "editor");

/** The tools that differ when a published project is changed. */
function changedTools(): GuideTool[] {
  return guideTools()
    .filter((tool) => tool.name === SAY)
    .map((tool) => {
      const input = tool.input_schema as Extract<InputSchema, { type: "object" }>;
      return {
        ...tool,
        description: `${tool.description} \`places\`: when what the person asks for is not changed in this conversation, the screens where it is, shown as links under your sentence; [] otherwise.`,
        input_schema: {
          ...input,
          properties: {
            ...input.properties,
            places: { type: "array", items: { enum: SAID_PLACES }, maxItems: 3 },
          },
          required: [...(input.required ?? []), "places"],
        },
      };
    });
}

/** The tools for changing a published project: the guide's, with those that differ. */
export function changeTools(): GuideTool[] {
  const changed = new Map(changedTools().map((tool) => [tool.name, tool]));
  return guideTools()
    .filter((tool) => !CREATING_ONLY.includes(tool.name))
    .map((tool) => changed.get(tool.name) ?? tool);
}

/**
 * An input schema as the JSON Schema a provider reads: objects allow no other member unless they
 * say so, as `checkInput` reads them.
 */
function jsonSchema(schema: InputSchema): Record<string, unknown> {
  if ("anyOf" in schema) return { anyOf: schema.anyOf.map(jsonSchema) };
  if ("enum" in schema) return { enum: schema.enum };
  if (schema.type === "array") return { ...schema, items: jsonSchema(schema.items) };
  if (schema.type === "object") {
    return {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(schema.properties ?? {}).map(([key, value]) => [key, jsonSchema(value)]),
      ),
      ...(schema.required?.length && { required: schema.required }),
      additionalProperties: schema.additionalProperties ?? false,
    };
  }
  return { ...schema };
}

const file = (tools: readonly GuideTool[]) =>
  `${JSON.stringify(
    tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: jsonSchema(tool.input_schema),
    })),
    null,
    2,
  )}\n`;

/** The files the server reads: the tools as JSON, with one trailing newline. */
export const guideToolsFile = () => file(guideTools());
/** Only the tools that replace the guide's when a published project is changed. */
export const changeToolsFile = () => file(changedTools());
