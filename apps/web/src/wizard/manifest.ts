/**
 * The wizard's manifest draft: exact JSON text, checked per step.
 *
 * The draft is text, not an object, so that an imported manifest is published, and exported
 * again, byte for byte. Steps edit it through `editManifest`, which writes the canonical form
 * (two-space indent, members in schema order, a final newline).
 *
 * Checks (`check.ts`): JSON, the manifest schema (`@yggdrasil/specs` standalone validators), then
 * the client manifest rules (`manifestRuleProblems`: rules 1, 2, 4, 5 and 7; `pluginRuleProblems`
 * with the built-in plugins: rule 3). The server checks them again, with rule 6 (orphans), when
 * the manifest is published, and its dry run (`POST …/manifests/check`) checks beforehand what
 * only it knows. A text from outside the hand editor enters through `enterDraft` (`normalize.ts`).
 * A task or form field the published version already had keeps a built-in type withdrawn since
 * (`withdrawnTask`); a new one of that type is refused.
 */
import { keepsWithdrawnType } from "@yggdrasil/plugin-api";
import type { ManifestRuleContext } from "@yggdrasil/specs";
import { registry } from "../plugins.ts";
import { parseManifest, serialize } from "./canonical.ts";
import { checkDraft, type DraftProblem, publishedManifest } from "./check.ts";
import type { StepId } from "./steps.ts";

export {
  blocksPublishing,
  type DraftProblem,
  type DraftUses,
} from "./check.ts";
export { parseManifest, serialize };

/** A manifest with only what the wizard knows before any step fills it in. */
export function emptyManifest(version: number): string {
  return serialize({ manifestVersion: version, modalities: [], tasks: [] });
}

/** The draft after `edit`, in canonical form. A draft that is not an object starts empty. */
export function editManifest(
  text: string,
  edit: (manifest: Record<string, unknown>) => void,
): string {
  const manifest = parseManifest(text) ?? {};
  edit(manifest);
  return serialize(manifest);
}

/**
 * Every problem the client finds in the draft text, with the app's plugins (`check.ts`).
 * `previous` is the published version's text, if any: its tasks and form fields keep built-in
 * types withdrawn since (rule 3).
 */
export function checkManifest(
  text: string,
  context: ManifestRuleContext,
  previous?: string,
): DraftProblem[] {
  return checkDraft(text, context, registry, previous);
}

/**
 * Whether `task` keeps a built-in type that was withdrawn (relation links, contracts 1.31.0):
 * the type is in the reserved namespace, this app has no plugin for it, and the published
 * version (`base`) had the task with that type. Such a task is grandfathered: the server accepts
 * it unchanged in type, its annotations stay as stored, and the wizard shows it read-only.
 */
export function withdrawnTask(
  task: { readonly id: string; readonly type: string },
  base: string | undefined,
): boolean {
  return (
    task.type.startsWith("ygg.") &&
    registry.annotationType(task.type) === undefined &&
    keepsWithdrawnType("tasks", task, publishedManifest(base))
  );
}

const STEP_OF_MEMBER: Readonly<Record<string, StepId>> = {
  settings: "basics",
  structure: "structure",
  modalities: "modalities",
  tasks: "tasks",
  guides: "guides",
};

/** The step that edits what `pointer` points at; the review step for the rest. */
export function stepOf(pointer: string): StepId {
  const member = pointer.split("/")[1] ?? "";
  return STEP_OF_MEMBER[member.replaceAll("~1", "/").replaceAll("~0", "~")] ?? "review";
}

/** The problems at `pointer` or inside what it points at. */
export function problemsAt(problems: readonly DraftProblem[], pointer: string): DraftProblem[] {
  return problems.filter((p) => p.pointer === pointer || p.pointer.startsWith(`${pointer}/`));
}
