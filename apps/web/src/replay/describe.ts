/**
 * A replay's steps in words, for people watching it: what the agent does at each step in a few
 * words (the player's "now" line, the run's steps in the work column, what a screen reader is
 * told), and what a whole run came to (its outcome in the list, its summary at the end). Only
 * what the document holds: nothing is estimated or made up.
 */
import type { VolumeGeometry } from "@yggdrasil/specs";
import { sliceNumber } from "@yggdrasil/viewer-shell";
import { defineMessage, type IntlShape } from "react-intl";
import type { ReplayDocument, ReplayStep } from "./document.ts";

const messages = {
  say: defineMessage({ id: "replay.do.say", defaultMessage: "Comments" }),
  viewSlice: defineMessage<{ slice: number }>({
    id: "replay.do.viewSlice",
    defaultMessage: "Looks at slice {slice}",
  }),
  viewFrame: defineMessage<{ frame: number }>({
    id: "replay.do.viewFrame",
    defaultMessage: "Looks at frame {frame}",
  }),
  viewPlanes: defineMessage<{ slice: number }>({
    id: "replay.do.viewPlanes",
    defaultMessage: "Looks around slice {slice}",
  }),
  look: defineMessage<{ tool: string }>({ id: "replay.do.look", defaultMessage: "Uses {tool}" }),
  preview: defineMessage<{ tool: string }>({
    id: "replay.do.preview",
    defaultMessage: "Previews a {tool}",
  }),
  newObject: defineMessage<{ name: string }>({
    id: "replay.do.newObject",
    defaultMessage: "Starts {name}",
  }),
  promptAdd: defineMessage<{ name: string; tool: string }>({
    id: "replay.do.promptAdd",
    defaultMessage: "Adds to {name} with a {tool}",
  }),
  promptRemove: defineMessage<{ name: string; tool: string }>({
    id: "replay.do.promptRemove",
    defaultMessage: "Takes from {name} with a {tool}",
  }),
  undo: defineMessage<{ name: string }>({
    id: "replay.do.undo",
    defaultMessage: "Undoes a prompt on {name}",
  }),
  discard: defineMessage<{ name: string }>({
    id: "replay.do.discard",
    defaultMessage: "Discards {name}",
  }),
  commit: defineMessage<{ name: string }>({
    id: "replay.do.commit",
    defaultMessage: "Commits {name}",
  }),
  edit: defineMessage<{ name: string }>({ id: "replay.do.edit", defaultMessage: "Reopens {name}" }),
  delete: defineMessage<{ name: string }>({
    id: "replay.do.delete",
    defaultMessage: "Deletes {name}",
  }),
  error: defineMessage<{ tool: string }>({
    id: "replay.do.error",
    defaultMessage: "{tool} failed",
  }),
};

/** The name of the object a step acts on. */
function objectName(doc: ReplayDocument, step: ReplayStep): string {
  return "object" in step ? (doc.objects[step.object]?.name ?? "") : "";
}

/** A tool's name as the agent's tool server has it, words apart (`load_image`: `load image`). */
export function toolWords(tool: string): string {
  return tool.replace(/[_-]+/g, " ").trim();
}

/**
 * What step `step` does, in a few words ("Adds to liver with a scribble", "Looks at slice 45"),
 * without what the agent said or the tool answered: those are the step's text (`stepText`). A
 * slice has the number the viewer gives it on `geometry`, once the volume is laid out.
 */
export function stepAction(
  intl: IntlShape,
  doc: ReplayDocument,
  step: ReplayStep,
  geometry?: VolumeGeometry,
): string {
  const name = objectName(doc, step);
  switch (step.kind) {
    case "say":
      return intl.formatMessage(messages.say);
    case "view": {
      // The agent's a0 is a volume's slice (k) or a video's frame, from 0.
      const a0 = Math.round(step.center[0]);
      if (doc.grid.kind === "video") {
        return intl.formatMessage(messages.viewFrame, { frame: a0 + 1 });
      }
      const at = geometry ? sliceNumber(geometry, 2, a0) : a0 + 1;
      return step.axes !== null && step.axes.length === 1 && step.axes[0] === 0
        ? intl.formatMessage(messages.viewSlice, { slice: at })
        : intl.formatMessage(messages.viewPlanes, { slice: at });
    }
    case "look":
      return (step.args as { preview?: unknown }).preview === true
        ? intl.formatMessage(messages.preview, { tool: toolWords(step.tool) })
        : intl.formatMessage(messages.look, { tool: toolWords(step.tool) });
    case "new-object":
      return intl.formatMessage(messages.newObject, { name });
    case "prompt":
      return intl.formatMessage(step.positive ? messages.promptAdd : messages.promptRemove, {
        name,
        tool: toolWords(step.tool),
      });
    case "undo":
      return intl.formatMessage(messages.undo, { name });
    case "discard":
      return intl.formatMessage(messages.discard, { name });
    case "commit":
      return intl.formatMessage(messages.commit, { name });
    case "edit":
      return intl.formatMessage(messages.edit, { name });
    case "delete":
      return intl.formatMessage(messages.delete, { name });
    case "error":
      return intl.formatMessage(messages.error, { tool: toolWords(step.tool) });
  }
}

/** The step's own text, if any: the agent's words, a tool's answer, a commit's notes. */
export function stepText(step: ReplayStep): string | null {
  switch (step.kind) {
    case "say":
    case "look":
    case "error":
      return step.text.trim() || null;
    case "commit":
      return step.notes?.trim() || null;
    default:
      return null;
  }
}

/** The kinds of step worth reading when a run is skimmed: words, objects and what became of them. */
export const KEY_KINDS: ReadonlySet<ReplayStep["kind"]> = new Set([
  "say",
  "new-object",
  "commit",
  "discard",
  "edit",
  "delete",
  "error",
]);

/** An object the run ended with, committed: its latest commit. */
export interface CommittedObject {
  /** Its index in the document's `objects` (its colour). */
  readonly instance: number;
  readonly name: string;
  /** The agent's confidence at its latest commit, 1 to 5, if it gave one. */
  readonly confidence: number | null;
  /** The step of its latest commit. */
  readonly step: number;
}

/** What a run came to: its counts and the objects it ended with committed, in commit order. */
export interface RunOutcome {
  readonly steps: number;
  readonly prompts: number;
  /** Prompts undone and objects discarded. */
  readonly takenBack: number;
  readonly objects: number;
  readonly committed: readonly CommittedObject[];
}

export function runOutcome(doc: ReplayDocument): RunOutcome {
  const latest = new Map<number, CommittedObject>();
  let prompts = 0;
  let takenBack = 0;
  for (const [n, step] of doc.steps.entries()) {
    if (step.kind === "prompt") prompts++;
    if (step.kind === "undo" || step.kind === "discard") takenBack++;
    if (step.kind === "commit") {
      latest.delete(step.object);
      latest.set(step.object, {
        instance: step.object,
        name: doc.objects[step.object]?.name ?? "",
        confidence: step.confidence,
        step: n,
      });
    }
    // Deleted, it is no longer the run's; reopened, it counts again once committed again.
    if (step.kind === "delete") latest.delete(step.object);
  }
  return {
    steps: doc.steps.length,
    prompts,
    takenBack,
    objects: doc.objects.length,
    committed: [...latest.values()].sort((a, b) => a.step - b.step),
  };
}
