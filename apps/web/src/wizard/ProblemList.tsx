/** The problems the client finds in the manifest draft, each with its JSON pointer. */
import { defineMessage, defineMessages, type MessageDescriptor, useIntl } from "react-intl";
import type { DraftProblem, DraftUses } from "./manifest.ts";

const ruleMessages: Readonly<Record<string, MessageDescriptor>> = defineMessages({
  "duplicate-id": { id: "wizard.problem.duplicateId", defaultMessage: "This ID is used twice." },
  "reserved-id": {
    id: "wizard.problem.reservedId",
    defaultMessage: "The platform uses this ID itself. Choose another.",
  },
  "unknown-ref": {
    id: "wizard.problem.unknownRef",
    defaultMessage: "Refers to something the manifest does not define.",
  },
  "show-if-self": {
    id: "wizard.problem.showIfSelf",
    defaultMessage: "A condition cannot refer to its own item.",
  },
  "show-if-cycle": {
    id: "wizard.problem.showIfCycle",
    defaultMessage: "Show-if conditions depend on each other in a cycle.",
  },
  bounds: { id: "wizard.problem.bounds", defaultMessage: "The minimum exceeds the maximum." },
  version: {
    id: "wizard.problem.version",
    defaultMessage: "The manifest version must be one more than the published one.",
  },
  "plugin-id": {
    id: "wizard.problem.pluginId",
    defaultMessage: "The plugin does not offer this ID or annotation type.",
  },
  "unknown-plugin": {
    id: "wizard.problem.unknownPlugin",
    defaultMessage: "No built-in plugin or annotation type has this ID.",
  },
  "encrypted-epoch": {
    id: "wizard.problem.encryptedEpoch",
    defaultMessage: "Encrypted in a way this project can't open.",
  },
  "video-mask-level": {
    id: "wizard.problem.videoMaskLevel",
    defaultMessage: "Masks of videos are painted on single frames: set the level to “Image”.",
  },
  "task-level": {
    id: "wizard.problem.taskLevel",
    defaultMessage:
      "Nobody could annotate this task at this level: choose another. A mask on 2D images needs the level “Image”.",
  },
  "area-unsupported": {
    id: "wizard.problem.areaUnsupported",
    defaultMessage:
      "Only tasks on 2D images (level “Image”) and slides can be limited to an area. Choose “The whole image”.",
  },
  "used-by-pipeline": {
    id: "wizard.problem.usedByPipeline",
    defaultMessage: "A step of the project's pipeline uses this. Change the pipeline first.",
  },
  "processors-moved": {
    id: "wizard.problem.processorsMoved",
    defaultMessage: "Processors are set in the project's pipeline now. Remove them here.",
  },
});

const messages = defineMessages({
  label: { id: "wizard.problem.label", defaultMessage: "What the manifest draft still needs" },
  json: { id: "wizard.problem.json", defaultMessage: "The draft is not valid JSON." },
  document: { id: "wizard.problem.document", defaultMessage: "The whole manifest" },
  invalid: { id: "wizard.problem.invalid", defaultMessage: "This value is not valid here." },
  missing: { id: "wizard.problem.missing", defaultMessage: "Fill in what is missing here." },
  idPattern: {
    id: "wizard.problem.idPattern",
    defaultMessage:
      "Start the ID with a letter or digit; then use letters, digits, dot, underscore or hyphen.",
  },
  color: { id: "wizard.problem.color", defaultMessage: "Choose a colour." },
  type: { id: "wizard.problem.type", defaultMessage: "Choose a type." },
  level: { id: "wizard.problem.level", defaultMessage: "Choose the level the task is about." },
  modality: { id: "wizard.problem.modality", defaultMessage: "Choose a modality." },
  regionOf: {
    id: "wizard.problem.regionOf",
    defaultMessage: "Choose the task whose regions this task describes.",
  },
  within: {
    id: "wizard.problem.within",
    defaultMessage: "Choose an outline or box task on the same images, at the same level.",
  },
  plugin: { id: "wizard.problem.plugin", defaultMessage: "Choose a modality from the catalog." },
  choose: { id: "wizard.problem.choose", defaultMessage: "Choose one of the offered values." },
  unique: { id: "wizard.problem.unique", defaultMessage: "Each value can appear only once." },
  pattern: {
    id: "wizard.problem.pattern",
    defaultMessage: "Use only the characters allowed here.",
  },
  text: { id: "wizard.problem.text", defaultMessage: "Fill in this value." },
  wrongType: { id: "wizard.problem.wrongType", defaultMessage: "This value has the wrong form." },
});

type Kind =
  | "modality"
  | "sequence"
  | "timepoint"
  | "series"
  | "field"
  | "task"
  | "label"
  | "option"
  | "level"
  | "term"
  | "processor"
  | "output"
  | "format"
  | "item";

/** The kind of item a manifest list holds, by the list's member name. */
const KINDS: Readonly<Record<string, Kind>> = {
  modalities: "modality",
  sequences: "sequence",
  timepoints: "timepoint",
  requiredSeries: "series",
  clinicalForm: "field",
  tasks: "task",
  labels: "label",
  options: "option",
  scale: "level",
  terms: "term",
  processors: "processor",
  outputs: "output",
  formats: "format",
};

const nameMessage = defineMessage<{ kind: Kind }>({
  id: "wizard.problem.name",
  defaultMessage:
    "Give this {kind, select, modality {modality} sequence {sequence} timepoint {timepoint} series {required series} field {clinical form field} task {task} label {label} option {option} level {level} term {term} processor {processor} output {output} format {format} other {item}} a name.",
});

const idMessage = defineMessage<{ kind: Kind }>({
  id: "wizard.problem.id",
  defaultMessage:
    "Give this {kind, select, modality {modality} sequence {sequence} timepoint {timepoint} series {required series} field {clinical form field} task {task} label {label} option {option} level {level} term {term} processor {processor} output {output} format {format} other {item}} an ID.",
});

const configMessage = defineMessage<{ kind: Kind }>({
  id: "wizard.problem.config",
  defaultMessage:
    "Finish the settings of this {kind, select, modality {modality} sequence {sequence} timepoint {timepoint} series {required series} field {clinical form field} task {task} label {label} option {option} level {level} term {term} processor {processor} output {output} format {format} other {item}}.",
});

const atLeastOneMessage = defineMessage<{ kind: Kind }>({
  id: "wizard.problem.atLeastOne",
  defaultMessage:
    "Add at least one {kind, select, modality {modality} sequence {sequence} timepoint {timepoint} series {required series} field {clinical form field} task {task} label {label} option {option} level {level} term {term} processor {processor} output {output} format {format} other {item}}.",
});

const atLeastMessage = defineMessage<{ limit: number }>({
  id: "wizard.problem.atLeast",
  defaultMessage: "Use a number of at least {limit, number}.",
});

const atMostMessage = defineMessage<{ limit: number }>({
  id: "wizard.problem.atMost",
  defaultMessage: "Use a number of at most {limit, number}.",
});

const tooLongMessage = defineMessage<{ limit: number }>({
  id: "wizard.problem.tooLong",
  defaultMessage: "Use at most {limit, plural, one {# character} other {# characters}}.",
});

const tooManyMessage = defineMessage<{ limit: number }>({
  id: "wizard.problem.tooMany",
  defaultMessage: "Keep at most {limit, plural, one {# entry} other {# entries}}.",
});

const unknownMemberMessage = defineMessage<{ member: string }>({
  id: "wizard.problem.unknownMember",
  defaultMessage: "The manifest has no setting “{member}” here; remove it.",
});

const configMemberMessage = defineMessage<{ member: string }>({
  id: "wizard.problem.configMember",
  defaultMessage: "This annotation type has no setting “{member}”; remove it.",
});

const duplicateMemberMessage = defineMessage({
  id: "wizard.problem.duplicateMember",
  defaultMessage: "The file names a setting twice. Keep one of them.",
});

const checkMessage = defineMessage<{ detail: string }>({
  id: "wizard.problem.check",
  defaultMessage: "The server's check found: {detail}",
});

const itemMessage = defineMessage<{ kind: Kind; number: number }>({
  id: "wizard.problem.item",
  defaultMessage:
    "{kind, select, modality {Modality} sequence {Sequence} timepoint {Timepoint} series {Required series} field {Clinical form field} task {Task} label {Label} option {Option} level {Level} term {Term} processor {Processor} output {Output} format {Format} other {Item}} {number, number}",
});

const memberMessages: Readonly<Record<string, MessageDescriptor>> = defineMessages({
  settings: { id: "wizard.problem.where.settings", defaultMessage: "Settings" },
  structure: { id: "wizard.problem.where.structure", defaultMessage: "Data structure" },
  modalities: { id: "wizard.problem.where.modalities", defaultMessage: "Modalities" },
  tasks: { id: "wizard.problem.where.tasks", defaultMessage: "Annotation tasks" },
  processors: { id: "wizard.problem.where.processors", defaultMessage: "Processors" },
  guides: { id: "wizard.problem.where.guides", defaultMessage: "Guides" },
  timepoints: { id: "wizard.problem.where.timepoints", defaultMessage: "Timepoints" },
  requiredSeries: { id: "wizard.problem.where.requiredSeries", defaultMessage: "Required series" },
  clinicalForm: { id: "wizard.problem.where.clinicalForm", defaultMessage: "Clinical form" },
  manifestVersion: {
    id: "wizard.problem.where.manifestVersion",
    defaultMessage: "Manifest version",
  },
});

/** The segments of a JSON pointer, unescaped. */
function segments(pointer: string): string[] {
  if (pointer === "") return [];
  return pointer
    .split("/")
    .slice(1)
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
}

const isIndex = (segment: string | undefined) => segment !== undefined && /^[0-9]+$/.test(segment);

/** The kind of the innermost list item `pointer` is in or names. */
function kindOf(parts: readonly string[]): Kind {
  for (let i = parts.length - 1; i > 0; i--) {
    if (isIndex(parts[i])) return KINDS[parts[i - 1] ?? ""] ?? "item";
  }
  return "item";
}

/** Where a problem is, in words: "Task 2 › Label 1", or the part of the manifest. */
export function describeLocation(intl: ReturnType<typeof useIntl>, pointer: string): string {
  const parts = segments(pointer);
  const items: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    const segment = parts[i];
    if (!isIndex(segment)) continue;
    const kind = KINDS[parts[i - 1] ?? ""] ?? "item";
    items.push(intl.formatMessage(itemMessage, { kind, number: Number(segment) + 1 }));
  }
  if (items.length > 0) return items.join(" › ");
  // No item: the deepest member the wizard names.
  for (let i = parts.length - 1; i >= 0; i--) {
    const named = memberMessages[parts[i] ?? ""];
    if (named) return intl.formatMessage(named);
  }
  return intl.formatMessage(messages.document);
}

/** A schema problem in plain words, by the field it concerns and the keyword it broke. */
function describeSchema(intl: ReturnType<typeof useIntl>, problem: DraftProblem): string {
  const parts = segments(problem.pointer);
  const field = parts.at(-1) ?? "";
  const kind = kindOf(isIndex(field) ? parts : parts.slice(0, -1));
  const limit = problem.limit ?? 0;
  if (problem.code === "additionalProperties") {
    // Inside a task's or form field's `config`: the type's own settings (contracts 1.72.0 checks
    // every built-in type's).
    const inConfig = parts.at(-2) === "config";
    return intl.formatMessage(inConfig ? configMemberMessage : unknownMemberMessage, {
      member: problem.member ?? field,
    });
  }
  if (field === "name") return intl.formatMessage(nameMessage, { kind });
  if (field === "id") {
    return problem.code === "required" || problem.code === "minLength"
      ? intl.formatMessage(idMessage, { kind })
      : intl.formatMessage(messages.idPattern);
  }
  if (field === "color") return intl.formatMessage(messages.color);
  if (problem.code === "minItems") {
    // The list's own items: "Add at least one timepoint".
    return intl.formatMessage(atLeastOneMessage, { kind: KINDS[field] ?? "item" });
  }
  if (problem.code === "required") {
    const chosen: Readonly<Record<string, MessageDescriptor>> = {
      type: messages.type,
      level: messages.level,
      modality: messages.modality,
      regionOf: messages.regionOf,
      plugin: messages.plugin,
      trigger: messages.choose,
      access: messages.choose,
      output: messages.choose,
      task: messages.choose,
      profile: messages.choose,
    };
    const message = chosen[field];
    if (message) return intl.formatMessage(message);
    if (field === "config") return intl.formatMessage(configMessage, { kind });
    // A type's list of options, levels, labels or terms: "Add at least one label".
    const listed = KINDS[field];
    if (parts.at(-2) === "config" && listed) {
      return intl.formatMessage(atLeastOneMessage, { kind: listed });
    }
    return intl.formatMessage(messages.missing);
  }
  switch (problem.code) {
    case "minLength":
      return intl.formatMessage(messages.text);
    case "maxLength":
      return intl.formatMessage(tooLongMessage, { limit });
    case "maxItems":
      return intl.formatMessage(tooManyMessage, { limit });
    case "minimum":
    case "exclusiveMinimum":
      return intl.formatMessage(atLeastMessage, { limit });
    case "maximum":
    case "exclusiveMaximum":
      return intl.formatMessage(atMostMessage, { limit });
    case "enum":
    case "const":
      return intl.formatMessage(field === "type" ? messages.type : messages.choose);
    case "uniqueItems":
      return intl.formatMessage(messages.unique);
    case "pattern":
      return intl.formatMessage(messages.pattern);
    case "type":
      return intl.formatMessage(messages.wrongType);
    default:
      return intl.formatMessage(messages.invalid);
  }
}

const serverMessage = defineMessage<{ detail: string }>({
  id: "wizard.problem.server",
  defaultMessage: "Refused by the server: {detail}",
});

const usesMessage = defineMessage<{ count: number; id: string }>({
  id: "wizard.problem.uses",
  defaultMessage:
    "{count, plural, one {# annotation uses} other {# annotations use}} {id}, so it cannot be removed.",
});

const unreadableMessage = defineMessage<{ count: number }>({
  id: "wizard.problem.unreadable",
  defaultMessage:
    "{count, plural, one {# annotation of this task could not be read} other {# annotations of this task could not be read}}, so none of its options, levels or labels can be removed.",
});

const unknownMessage = defineMessage<{ count: number; type: string }>({
  id: "wizard.problem.unknownType",
  defaultMessage:
    "This app cannot read the type {type}, so the configuration cannot change while {count, plural, one {# annotation uses} other {# annotations use}} the task.",
});

const formUsesMessage = defineMessage<{ count: number; id: string }>({
  id: "wizard.problem.formUses",
  defaultMessage:
    "{count, plural, one {# patient answered} other {# patients answered}} {id}, so it cannot be removed.",
});

const formFieldMessage = defineMessage<{ count: number; id: string }>({
  id: "wizard.problem.formField",
  defaultMessage:
    "{count, plural, one {# patient answered} other {# patients answered}} the field {id}, so it cannot be removed or change its type.",
});

const formUnreadableMessage = defineMessage<{ count: number }>({
  id: "wizard.problem.formUnreadable",
  defaultMessage:
    "{count, plural, one {# patient's clinical form could not be read} other {# patients' clinical forms could not be read}}, so no field, option or level of the form can be removed.",
});

const formUnknownMessage = defineMessage<{ count: number; type: string }>({
  id: "wizard.problem.formUnknownType",
  defaultMessage:
    "This app cannot read the type {type}, so the configuration cannot change while {count, plural, one {# patient has} other {# patients have}} answered the field.",
});

/** A removal in use, in words. */
function describeUses(intl: ReturnType<typeof useIntl>, uses: DraftUses): string {
  const { count } = uses;
  const id = uses.id ?? "";
  const type = uses.type ?? "";
  if (uses.holder === "field") {
    if (uses.kind === "items") return intl.formatMessage(formUsesMessage, { count, id });
    if (uses.kind === "whole") return intl.formatMessage(formFieldMessage, { count, id });
    if (uses.kind === "unknown") return intl.formatMessage(formUnknownMessage, { count, type });
    return intl.formatMessage(formUnreadableMessage, { count });
  }
  if (uses.kind === "unknown") return intl.formatMessage(unknownMessage, { count, type });
  if (uses.kind === "unreadable") return intl.formatMessage(unreadableMessage, { count });
  return intl.formatMessage(usesMessage, { count, id });
}

/** A problem in words, for a list or a field's error message. */
export function describeProblem(intl: ReturnType<typeof useIntl>, problem: DraftProblem): string {
  if (problem.source === "json") return intl.formatMessage(messages.json);
  if (problem.source === "uses" && problem.uses) return describeUses(intl, problem.uses);
  if (problem.code === "unknown-ref" && problem.pointer.endsWith("/within")) {
    return intl.formatMessage(messages.within);
  }
  const rule = problem.source === "schema" ? undefined : ruleMessages[problem.code];
  if (rule) return intl.formatMessage(rule);
  if (problem.source === "check" && problem.code === "json") {
    // The text parses in the browser: what the server's stricter parse refuses is a member twice.
    return intl.formatMessage(duplicateMemberMessage);
  }
  if (problem.source === "server")
    return intl.formatMessage(serverMessage, { detail: problem.detail });
  if (problem.source === "check")
    return intl.formatMessage(checkMessage, { detail: problem.detail });
  return describeSchema(intl, problem);
}

/** The problems exactly at `pointer`, in words, for a field's error message. */
export function fieldError(
  intl: ReturnType<typeof useIntl>,
  problems: readonly DraftProblem[],
  pointer: string,
): string | undefined {
  const found = problems.filter((p) => p.pointer === pointer);
  return found.length === 0 ? undefined : found.map((p) => describeProblem(intl, p)).join(" ");
}

/**
 * A list of problems in words. `located` names where each is ("Task 2 › Label 1"); item cards
 * leave it out, being the place themselves.
 */
export function ProblemList({
  problems,
  located = true,
}: {
  problems: readonly DraftProblem[];
  located?: boolean;
}) {
  const intl = useIntl();
  if (problems.length === 0) return null;
  return (
    <ul
      aria-label={intl.formatMessage(messages.label)}
      className="flex flex-col gap-1 rounded-panel border border-error/40 bg-error/10 p-3 text-sm text-error-fg"
      data-guide="manifest-problems"
    >
      {problems.map((problem) => (
        <li
          key={`${problem.pointer} ${problem.code} ${problem.uses?.kind ?? ""} ${problem.uses?.id ?? problem.detail}`}
          className="flex flex-wrap gap-x-2"
        >
          {located && (
            <span className="font-medium">{describeLocation(intl, problem.pointer)}</span>
          )}
          <span>{describeProblem(intl, problem)}</span>
        </li>
      ))}
    </ul>
  );
}
