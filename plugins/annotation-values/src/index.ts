import {
  type AnnotationTypePlugin,
  majorityVote,
  mean,
  median,
  type PayloadProblem,
  specsSchema,
  typeHelp,
} from "@yggdrasil/plugin-api";
import type {
  ValueNumberBody,
  ValueNumberConfig,
  ValueTextBody,
  ValueTextConfig,
} from "@yggdrasil/specs";
import { cards } from "./cards.tsx";
import { NumberDisplay, TextDisplay } from "./display.tsx";
import { NumberEditor, TextEditor } from "./editors.tsx";
import { help } from "./help.ts";
import { NumberInput, TextInput } from "./inputs.tsx";

// Values answer about a whole target: any level, no selector geometry.
const levels = ["patient", "study", "series", "asset", "region"] as const;
const selector = { required: false };

/** `ygg.value.number@1`: a number in the task's unit, within its bounds. */
export const numberValue: AnnotationTypePlugin<ValueNumberBody, ValueNumberConfig> = {
  id: "ygg.value.number",
  version: "1.0.0",
  name: "Number",
  ...typeHelp(help.number, help.numberExample),
  card: cards.number,
  body: specsSchema("urn:ygg:schema:types:ygg.value.number:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.value.number:config:1"),
  levels,
  selector,
  validate: ({ value }, config) => {
    const problems: PayloadProblem[] = [];
    if (config.minimum !== undefined && value < config.minimum) {
      problems.push({ pointer: "/value", code: "below-minimum" });
    }
    if (config.maximum !== undefined && value > config.maximum) {
      problems.push({ pointer: "/value", code: "above-maximum" });
    }
    if (config.integer && !Number.isInteger(value)) {
      problems.push({ pointer: "/value", code: "not-integer" });
    }
    return problems;
  },
  conditionValue: (body) => body.value,
  aggregation: "median",
  consensus: (bodies, rule, config) => {
    const values = bodies.map((body) => body.value);
    const value =
      rule === "median"
        ? median(values)
        : rule === "mean"
          ? mean(values)
          : rule === "majority-vote"
            ? majorityVote(values)
            : undefined;
    if (value === undefined) return undefined;
    // An integer task keeps integers: a median of two or a mean rounds half away from zero.
    return { value: config.integer ? Math.sign(value) * Math.round(Math.abs(value)) : value };
  },
  agreement: { scale: "interval", value: (body) => body.value },
  input: NumberInput,
  display: NumberDisplay,
  configEditor: NumberEditor,
};

/**
 * `ygg.value.text@1`: free text, up to the task's length. Readers may also dictate it: the
 * host offers dictation when a transcription processor is bound to the task, and a task whose
 * `voice` is `transcript-and-audio` keeps each kept dictation's recording in `recordings`.
 */
export const textValue: AnnotationTypePlugin<ValueTextBody, ValueTextConfig> = {
  id: "ygg.value.text",
  version: "1.0.0",
  name: "Free text",
  ...typeHelp(help.text, help.textExample),
  card: cards.text,
  body: specsSchema("urn:ygg:schema:types:ygg.value.text:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.value.text:config:1"),
  levels,
  selector,
  // Lengths count code points, as JSON Schema's maxLength does.
  validate: ({ text }, { maxLength }) =>
    maxLength !== undefined && [...text].length > maxLength
      ? [{ pointer: "/text", code: "too-long" }]
      : [],
  conditionValue: (body) => body.text,
  aggregation: "none",
  // Characters as code points, as `maxLength` counts them; free text has no comparison.
  extent: { kind: "characters", of: (body) => [{ value: [...body.text].length, unit: "1" }] },
  // Dictation recordings are derived assets the body references.
  assets: (body) => (body.recordings ?? []).map((recording) => recording.asset),
  input: TextInput,
  display: TextDisplay,
  configEditor: TextEditor,
};

export const valueTypes = [numberValue, textValue] as const;
