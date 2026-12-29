import {
  type AnnotationTypePlugin,
  itemGuidelines,
  majoritySubset,
  majorityVote,
  type PayloadProblem,
  renamed,
  renamedSet,
  specsSchema,
  typeHelp,
} from "@yggdrasil/plugin-api";
import type {
  ClassificationBooleanBody,
  ClassificationBooleanConfig,
  ClassificationMultiBody,
  ClassificationMultiConfig,
  ClassificationOrdinalBody,
  ClassificationOrdinalConfig,
  ClassificationSingleBody,
  ClassificationSingleConfig,
  Name,
} from "@yggdrasil/specs";
import { cards } from "./cards.tsx";
import {
  MultipleChoiceDisplay,
  OrdinalScaleDisplay,
  SingleChoiceDisplay,
  YesNoDisplay,
} from "./display.tsx";
import { MultipleChoiceEditor, OrdinalScaleEditor, SingleChoiceEditor } from "./editors.tsx";
import { help } from "./help.ts";
import {
  MultipleChoiceInput,
  messages,
  OrdinalScaleInput,
  SingleChoiceInput,
  YesNoInput,
} from "./inputs.tsx";
import { booleanKeys, multiKeys, ordinalKeys, singleKeys } from "./keys.ts";

// Classifications answer about a whole target: any level, no selector geometry.
const levels = ["patient", "study", "series", "asset", "region"] as const;
const selector = { required: false };

const ids = (items: readonly { id: string }[]) => items.map((item) => item.id);

/** A config's options or levels as agreement categories. */
const categories = (items: readonly { id: string; name: Name }[]) =>
  items.map(({ id, name }) => ({ id, name }));

const unknown = (ids: readonly { id: string }[], id: string, pointer: string, code: string) =>
  ids.some((option) => option.id === id) ? [] : [{ pointer, code }];

/** `ygg.classification.single@1`: exactly one option. */
export const singleChoice: AnnotationTypePlugin<
  ClassificationSingleBody,
  ClassificationSingleConfig
> = {
  id: "ygg.classification.single",
  version: "1.0.0",
  name: "Single choice",
  ...typeHelp(help.single, help.singleExample),
  card: cards.single,
  body: specsSchema("urn:ygg:schema:types:ygg.classification.single:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.classification.single:config:1"),
  levels,
  selector,
  validate: (body, config) => unknown(config.options, body.choice, "/choice", "unknown-option"),
  conditionValue: (body) => body.choice,
  references: {
    defined: (config) => ids(config.options),
    used: (body) => [body.choice],
    rename: (body, map) => ({ ...body, choice: renamed(body.choice, map) }),
  },
  guidelines: itemGuidelines("options"),
  aggregation: "majority-vote",
  consensus: (bodies, rule) => {
    if (rule !== "majority-vote") return undefined;
    const choice = majorityVote(bodies.map((body) => body.choice));
    return choice === undefined ? undefined : { choice };
  },
  agreement: {
    scale: "nominal",
    value: (body) => body.choice,
    categories: (config) => categories(config.options),
  },
  numberKeys: singleKeys,
  input: SingleChoiceInput,
  display: SingleChoiceDisplay,
  configEditor: SingleChoiceEditor,
};

/** `ygg.classification.multi@1`: any subset of the options, within the config's bounds. */
export const multipleChoice: AnnotationTypePlugin<
  ClassificationMultiBody,
  ClassificationMultiConfig
> = {
  id: "ygg.classification.multi",
  version: "1.0.0",
  name: "Multiple choice",
  ...typeHelp(help.multi, help.multiExample),
  card: cards.multi,
  body: specsSchema("urn:ygg:schema:types:ygg.classification.multi:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.classification.multi:config:1"),
  levels,
  selector,
  validate: (body, config) => {
    const problems: PayloadProblem[] = body.choices.flatMap((choice, index) =>
      unknown(config.options, choice, `/choices/${index}`, "unknown-option"),
    );
    const count = body.choices.length;
    if (count < (config.minSelected ?? 0)) problems.push({ pointer: "/choices", code: "too-few" });
    if (count > (config.maxSelected ?? config.options.length)) {
      problems.push({ pointer: "/choices", code: "too-many" });
    }
    return problems;
  },
  conditionValue: (body) => body.choices,
  references: {
    defined: (config) => ids(config.options),
    used: (body) => body.choices,
    rename: (body, map) => ({ ...body, choices: renamedSet(body.choices, map) }),
  },
  guidelines: itemGuidelines("options"),
  aggregation: "majority-vote",
  // Each option chosen by more than half of the readers.
  consensus: (bodies, rule) =>
    rule === "majority-vote" && bodies.length > 0
      ? { choices: majoritySubset(bodies.map((body) => body.choices)) }
      : undefined,
  agreement: {
    scale: "set",
    value: (body) => body.choices,
    categories: (config) => categories(config.options),
  },
  // How many options a reader chose.
  extent: { kind: "count", of: (body) => [{ value: body.choices.length, unit: "1" }] },
  numberKeys: multiKeys,
  input: MultipleChoiceInput,
  display: MultipleChoiceDisplay,
  configEditor: MultipleChoiceEditor,
};

/** `ygg.classification.boolean@1`: yes or no. It has nothing to configure, so no config editor. */
export const yesNo: AnnotationTypePlugin<ClassificationBooleanBody, ClassificationBooleanConfig> = {
  id: "ygg.classification.boolean",
  version: "1.0.0",
  name: "Yes or no",
  ...typeHelp(help.boolean, help.booleanExample),
  card: cards.boolean,
  body: specsSchema("urn:ygg:schema:types:ygg.classification.boolean:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.classification.boolean:config:1"),
  levels,
  selector,
  conditionValue: (body) => body.value,
  aggregation: "majority-vote",
  consensus: (bodies, rule) => {
    if (rule !== "majority-vote") return undefined;
    const value = majorityVote(bodies.map((body) => body.value));
    return value === undefined ? undefined : { value };
  },
  agreement: {
    scale: "nominal",
    value: (body) => (body.value ? "yes" : "no"),
    categories: () => [
      { id: "yes", message: messages.yes },
      { id: "no", message: messages.no },
    ],
  },
  numberKeys: booleanKeys,
  input: YesNoInput,
  display: YesNoDisplay,
};

/** `ygg.classification.ordinal@1`: one level of an ordered scale (Likert, BI-RADS, PI-RADS). */
export const ordinalScale: AnnotationTypePlugin<
  ClassificationOrdinalBody,
  ClassificationOrdinalConfig
> = {
  id: "ygg.classification.ordinal",
  version: "1.0.0",
  name: "Ordinal scale",
  ...typeHelp(help.ordinal, help.ordinalExample),
  card: cards.ordinal,
  body: specsSchema("urn:ygg:schema:types:ygg.classification.ordinal:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.classification.ordinal:config:1"),
  levels,
  selector,
  validate: (body, config) => unknown(config.scale, body.level, "/level", "unknown-level"),
  conditionValue: (body) => body.level,
  references: {
    defined: (config) => ids(config.scale),
    used: (body) => [body.level],
    rename: (body, map) => ({ ...body, level: renamed(body.level, map) }),
  },
  guidelines: itemGuidelines("scale"),
  aggregation: "median",
  // The median level by rank; an even count whose middle levels differ has none.
  consensus: (bodies, rule, config) => {
    if (rule === "majority-vote") {
      const level = majorityVote(bodies.map((body) => body.level));
      return level === undefined ? undefined : { level };
    }
    if (rule !== "median") return undefined;
    const ranks = bodies
      .map((body) => config.scale.findIndex((option) => option.id === body.level))
      .filter((rank) => rank >= 0)
      .sort((a, b) => a - b);
    if (ranks.length === 0) return undefined;
    const middle = Math.floor(ranks.length / 2);
    const rank = ranks[middle] as number;
    if (ranks.length % 2 === 0 && ranks[middle - 1] !== rank) return undefined;
    const level = config.scale[rank]?.id;
    return level === undefined ? undefined : { level };
  },
  agreement: {
    scale: "ordinal",
    value: (body) => body.level,
    categories: (config) => categories(config.scale),
  },
  numberKeys: ordinalKeys,
  input: OrdinalScaleInput,
  display: OrdinalScaleDisplay,
  configEditor: OrdinalScaleEditor,
};

export const classificationTypes = [singleChoice, multipleChoice, yesNo, ordinalScale] as const;
export { OptionsEditor, type OptionsEditorProps } from "./OptionsEditor.tsx";
