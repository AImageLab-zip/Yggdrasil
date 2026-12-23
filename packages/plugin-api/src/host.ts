/**
 * The contract between the web app and a third-party plugin loaded from the installation's plugin
 * catalog (`docs/architecture.md` §36). Built-in plugins import their libraries; a
 * catalog plugin is one ES module, built on its own, whose default export is a `PluginFactory`.
 * The app calls it once with a `PluginHost`: the app's own React, React Intl, design system and
 * plugin API runtime, so a plugin's components share the app's React (hooks, contexts) and look
 * like the app. A plugin bundles nothing it can take from the host, and imports types only.
 *
 * `PluginHost` and `PluginFactory` live in `./author.ts` (`@yggdrasil/plugin-api/author`): they
 * name the design system's types, which this entry point's other users (the command line, checked
 * by Deno) must not compile.
 */

import type { AnnotationTypePlugin, PayloadProblem, SchemaCheck } from "./annotation-type.ts";
import type { ModalityPlugin } from "./modality.ts";

/**
 * The plugin API's version (semantic versioning). A minor release adds to the contract; a major
 * one breaks it. A plugin's package manifest names the version it was built against
 * (`apiVersion`), and the app loads it when the major is the same and the minor not newer.
 */
export const PLUGIN_API_VERSION = "1.18.0";

/** What a plugin registers: its modality plugins and annotation types. */
export interface PluginContribution {
  readonly modalities?: readonly ModalityPlugin[];
  // Each type narrows Body and Config; the registry hands them back as unknown.
  // biome-ignore lint/suspicious/noExplicitAny: plugin generics are invariant in Body and Config.
  readonly annotationTypes?: readonly AnnotationTypePlugin<any, any>[];
}

/**
 * Whether a plugin built against `required` runs on a host whose plugin API is `host`: the same
 * major, and the host's minor at least the plugin's (pre-release and build parts are ignored).
 */
export function apiCompatible(required: string, host: string = PLUGIN_API_VERSION): boolean {
  const parse = (version: string) => {
    const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\./.exec(version);
    return match ? [Number(match[1]), Number(match[2])] : undefined;
  };
  const wanted = parse(required);
  const have = parse(host);
  if (!wanted || !have) return false;
  return wanted[0] === have[0] && (wanted[1] ?? 0) <= (have[1] ?? 0);
}

/**
 * A `SchemaCheck` from a hand-written check, for plugins whose schemas are not in
 * `@yggdrasil/specs` (no schema compiles at runtime: the CSP forbids `eval`). `problems` returns
 * what is wrong with `data` (none for a valid value, which is then taken as a `T`).
 */
export function schemaCheck<T>(
  schema: string,
  problems: (data: unknown) => readonly PayloadProblem[],
): SchemaCheck<T> {
  return {
    schema,
    validate: (data) => {
      const found = problems(data);
      if (found.length === 0) return { ok: true, value: data as T };
      return {
        ok: false,
        errors: found.map((problem) => ({
          instancePath: problem.pointer,
          schemaPath: "#",
          keyword: problem.code,
          params: {},
          message: problem.detail ?? problem.code,
        })),
      };
    },
  };
}

/** The refs a package manifest says a plugin provides (`urn:ygg:schema:plugin:package:1`). */
export interface ProvidedRefs {
  readonly modalities?: readonly string[];
  readonly annotationTypes?: readonly string[];
}

/**
 * How a plugin's contribution differs from what its package manifest declares (rule of
 * `plugin/package-v1`: exactly the listed refs, each the package's ID or under it). Empty when
 * they agree.
 */
export function contributionProblems(
  packageId: string,
  provides: ProvidedRefs,
  contribution: PluginContribution,
): string[] {
  const problems: string[] = [];
  const ref = (plugin: { id: string; version: string }) =>
    `${plugin.id}@${plugin.version.split(".")[0]}`;
  const compare = (what: string, declared: readonly string[], given: readonly string[]) => {
    for (const id of given) {
      if (!declared.includes(id)) problems.push(`${what} ${id} is not in provides`);
      const plugin = id.split("@")[0] ?? "";
      if (plugin !== packageId && !plugin.startsWith(`${packageId}.`)) {
        problems.push(`${what} ${id} is outside the package's namespace ${packageId}`);
      }
    }
    for (const id of declared) {
      if (!given.includes(id)) problems.push(`${what} ${id} is declared but not provided`);
    }
  };
  compare(
    "modality",
    provides.modalities ?? [],
    (contribution.modalities ?? []).map((plugin) => ref(plugin.descriptor)),
  );
  compare(
    "annotation type",
    provides.annotationTypes ?? [],
    (contribution.annotationTypes ?? []).map(ref),
  );
  return problems;
}
