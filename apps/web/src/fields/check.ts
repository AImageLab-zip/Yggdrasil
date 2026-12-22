import {
  type AnnotationTypePlugin,
  type AnswerLookup,
  type PluginRegistry,
  ShowIf,
  type ShowIfItem,
  type TargetPath,
} from "@yggdrasil/plugin-api";
import type { Name } from "@yggdrasil/specs";

/**
 * A task or a clinical form field: both use the annotation-type vocabulary (`specs/manifest`),
 * so one renderer serves task panels, clinical forms and the wizard preview.
 */
export interface Field extends ShowIfItem {
  readonly name: Name;
  /** Annotation-type ref, `id@major`. */
  readonly type: string;
  readonly config?: object;
}

/** Show-if over more than the rendered fields, as a task panel needs (spec §11, show-if). */
export interface FieldContext {
  /** Every item conditions may refer to, such as all the manifest's tasks. */
  readonly items: readonly ShowIfItem[];
  /** The target the fields are answered on, with its ancestors. */
  readonly path: TargetPath;
  /** The reader's answers to items other than the rendered fields. */
  readonly answer: AnswerLookup;
}

/**
 * Why a field cannot be submitted. `required`: required, shown and unanswered. `config`: the
 * field's type is unknown or its config is invalid (a draft in the wizard). Other codes are the
 * type's (`schema` for a body its schema rejects, then `PayloadProblem` codes such as `too-few`).
 */
export interface FieldProblem {
  readonly code: string;
}

/** Whether a problem is an answer to fix, rather than one missing or a type not usable here. */
export const isInvalid = (problem: FieldProblem | undefined): boolean =>
  problem !== undefined && problem.code !== "required" && problem.code !== "config";

/** A field resolved against the registry: its type and checked config, if both are usable. */
export interface ResolvedField {
  readonly field: Field;
  readonly type?: AnnotationTypePlugin;
  readonly config?: unknown;
  readonly visible: boolean;
  readonly required: boolean;
  readonly problem?: FieldProblem;
}

// Without a context, a path through every level, so each field's own level resolves.
const EVERY_LEVEL: TargetPath = {
  patient: "patient",
  study: "study",
  series: "series",
  asset: "asset",
  annotation: "annotation",
};

/**
 * Resolves `fields` in order: which are shown and required (show-if), and what is wrong with each
 * shown field's value. Hidden fields keep their values but are neither required nor checked.
 */
export function resolveFields(
  fields: readonly Field[],
  values: Readonly<Record<string, unknown>>,
  registry: PluginRegistry,
  context?: FieldContext,
): ResolvedField[] {
  const resolved = new Map(fields.map((field) => [field.id, resolveType(field, registry)]));
  const own: AnswerLookup = (id) => {
    const entry = resolved.get(id);
    const value = values[id];
    if (!entry?.type?.conditionValue || value === undefined) return undefined;
    // An answer its schema rejects counts as unanswered.
    const body = entry.type.body.validate(value);
    return body.ok ? entry.type.conditionValue(body.value) : undefined;
  };
  const showIf = new ShowIf(context?.items ?? fields, (id, target) =>
    resolved.has(id) ? own(id, target) : context?.answer(id, target),
  );
  const path = context?.path ?? EVERY_LEVEL;

  return fields.map((field) => {
    const { type, config } = resolved.get(field.id) ?? {};
    const visible = showIf.visible(field.id, path);
    const required = showIf.required(field.id, path);
    const base = { field, type, config, visible, required };
    if (!visible) return base;
    if (!type || config === undefined) return { ...base, problem: { code: "config" } };
    const problem = valueProblem(type, config, values[field.id], required);
    return problem ? { ...base, problem } : base;
  });
}

function resolveType(
  field: Field,
  registry: PluginRegistry,
): { type?: AnnotationTypePlugin; config?: unknown } {
  const type = registry.annotationType(field.type);
  if (!type) return {};
  const config = type.config.validate(field.config ?? {});
  return config.ok ? { type, config: config.value } : { type };
}

function valueProblem(
  type: AnnotationTypePlugin,
  config: unknown,
  value: unknown,
  required: boolean,
): FieldProblem | undefined {
  if (value === undefined) return required ? { code: "required" } : undefined;
  const body = type.body.validate(value);
  if (!body.ok) return { code: "schema" };
  const [first] = type.validate?.(body.value, config) ?? [];
  return first && { code: first.code };
}
