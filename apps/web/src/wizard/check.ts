/**
 * The client's checks of a manifest draft, given a plugin registry: JSON, the manifest schema
 * (`@yggdrasil/specs` standalone validators, every built-in type's config included since
 * contracts 1.72.0), then the client manifest rules (`manifestRuleProblems`: rules 1, 2, 4, 5 and
 * 7; `pluginRuleProblems` with the registry: rule 3 and `video-mask-level`). Pure: the wizard
 * (`checkManifest` in `manifest.ts`, with the app's plugins) and the draft operations
 * (`operations.ts`) share it. What only the server knows (duplicate JSON members, the pipeline,
 * the first version's site) is its dry run's (`POST …/manifests/check`); annotations in use are
 * rule 6's, surveyed when publishing.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
// The React-free entry: the draft operations run outside the app's UI too.
import { pluginRuleProblems } from "@yggdrasil/plugin-api/manifest-rules";
import {
  type Manifest,
  type ManifestRuleContext,
  manifestRuleProblems,
  validate,
} from "@yggdrasil/specs";
import { parseManifest } from "./canonical.ts";

export interface DraftProblem {
  /** JSON pointer into the manifest; empty for the whole document. */
  readonly pointer: string;
  /** `json`, a JSON Schema keyword, or a manifest rule code. */
  readonly code: string;
  /**
   * `server`: found by the server when publishing (rules 3 and 6 included); `check`: found by the
   * server's dry run of the publication's checks before publishing (`POST …/manifests/check`),
   * which blocks like the client's own; `uses`: removals in use (options, levels, labels, form
   * fields), counted before publishing (rule 6).
   */
  readonly source: "json" | "schema" | "rule" | "server" | "check" | "uses";
  /** English detail from the validator, for logs and tests; the UI words problems itself. */
  readonly detail: string;
  /** For schema problems: the keyword's limit (`minItems`, `maximum`, …) and the member it names. */
  readonly limit?: number;
  readonly member?: string;
  /** For `uses`: what is used, how often, and by what. */
  readonly uses?: DraftUses;
}

/**
 * A removal in use (`orphans.ts`): `holder` says whether annotations of a task or patients'
 * clinical form values use it. `items`: an option, level or label (`id`); `unknown`: a config
 * change to a task or field (`id`) whose `type` this app cannot read; `whole`: a clinical form
 * field (`id`) removed or retyped; `unreadable`: uses that could not be read.
 */
export interface DraftUses {
  readonly holder: "task" | "field";
  readonly kind: "items" | "unknown" | "whole" | "unreadable";
  readonly id?: string;
  readonly type?: string;
  readonly count: number;
}

/** Whether a problem keeps the draft from being published as it is (refusals do not). */
export const blocksPublishing = (problem: DraftProblem): boolean =>
  problem.source !== "server" && problem.source !== "uses";

/**
 * Every problem the client finds in the draft text with `registry`'s plugins. `previous` is the
 * published version's text, if any: its tasks and form fields keep built-in types withdrawn since
 * (rule 3).
 */
export function checkDraft(
  text: string,
  context: ManifestRuleContext,
  registry: PluginRegistry,
  previous?: string,
): DraftProblem[] {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    return [{ pointer: "", code: "json", source: "json", detail: String(error) }];
  }
  const checked = validate("urn:ygg:schema:manifest:1", document);
  if (!checked.ok) {
    // One problem per pointer, with the most telling keyword: an empty name fails `minLength`,
    // the encrypted alternative's `type` and the `anyOf` around them, and only the first says why.
    const best = new Map<string, DraftProblem>();
    for (const error of checked.errors) {
      const params = error.params as {
        missingProperty?: string;
        additionalProperty?: string;
        limit?: number;
      };
      const member = params.missingProperty ?? params.additionalProperty;
      const pointer = member === undefined ? error.instancePath : `${error.instancePath}/${member}`;
      const problem: DraftProblem = {
        pointer,
        code: error.keyword,
        source: "schema",
        detail: error.message ?? error.keyword,
        ...(typeof params.limit === "number" && { limit: params.limit }),
        ...(member !== undefined && { member }),
      };
      const kept = best.get(pointer);
      if (!kept || rank(problem.code) < rank(kept.code)) best.set(pointer, problem);
    }
    // An `if` only says that its `then` failed (a type's config, a level's binding): the
    // failures inside it say what to change.
    const problems = [...best.values()];
    return problems.filter(
      (problem) =>
        problem.code !== "if" ||
        !problems.some(
          (other) =>
            other !== problem &&
            (other.pointer === problem.pointer || other.pointer.startsWith(`${problem.pointer}/`)),
        ),
    );
  }
  const manifest = checked.value as Manifest;
  return [
    ...manifestRuleProblems(manifest, context),
    ...pluginRuleProblems(manifest, registry, publishedManifest(previous)),
  ].map((problem) => ({ ...problem, source: "rule" }));
}

/** The published version's text as a manifest, when it parses as one. */
export function publishedManifest(text: string | undefined): Manifest | undefined {
  if (text === undefined) return undefined;
  const parsed = parseManifest(text);
  return Array.isArray(parsed?.tasks) ? (parsed as unknown as Manifest) : undefined;
}

/** Schema keywords from the most to the least telling; composite ones (`anyOf`, `if`) last. */
const KEYWORDS = [
  "required",
  "additionalProperties",
  "minItems",
  "minLength",
  "pattern",
  "enum",
  "const",
  "maxLength",
  "maxItems",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "uniqueItems",
  "type",
];

function rank(keyword: string): number {
  const index = KEYWORDS.indexOf(keyword);
  return index === -1 ? KEYWORDS.length : index;
}
