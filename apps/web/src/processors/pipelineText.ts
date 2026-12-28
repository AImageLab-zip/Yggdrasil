/**
 * What the pipeline's cards say (`PipelineView`, `PipelineInspector`): a card's kind, name and
 * one line, from the manifest and the verified descriptors only.
 */
import { COVERS_TASK, type Manifest, type ProcessorDescriptor } from "@yggdrasil/specs";
import { defineMessage, defineMessages, type IntlShape } from "react-intl";
import { registry } from "../plugins.ts";
import { typeName } from "../pluginText.ts";
import { nameOf } from "../upload/StudyAssignment.tsx";
import type { PipelineNode, ProcessorState } from "./pipeline.ts";
import { taskName } from "./stacking.tsx";

const triggerMessages = defineMessages({
  manual: { id: "processors.pipeline.trigger.manual", defaultMessage: "Run by hand" },
  "on-upload": { id: "processors.pipeline.trigger.onUpload", defaultMessage: "Runs on upload" },
  interactive: {
    id: "processors.pipeline.trigger.interactive",
    defaultMessage: "Tool in tasks",
  },
});

export const kindMessages = defineMessages({
  upload: { id: "processors.pipeline.kind.upload", defaultMessage: "On upload" },
  manual: { id: "processors.pipeline.kind.manual", defaultMessage: "By hand" },
  interactive: { id: "processors.pipeline.kind.interactive", defaultMessage: "In a task" },
  task: { id: "processors.pipeline.kind.task", defaultMessage: "Task" },
  sourceTask: { id: "processors.pipeline.kind.sourceTask", defaultMessage: "Task, annotated" },
  covers: { id: "processors.pipeline.kind.covers", defaultMessage: "Anonymize" },
  series: { id: "processors.pipeline.kind.series", defaultMessage: "New series" },
  processor: { id: "processors.pipeline.kind.processor", defaultMessage: "Processor" },
});

/** Where a processor's boxes go that suggest what to cover in the pictures (spec §7). */
export const coverMessages = defineMessages({
  target: { id: "processors.pipeline.covers", defaultMessage: "Suggest what to cover" },
  line: {
    id: "processors.pipeline.coversLine",
    defaultMessage: "Boxes that wait for a person in Anonymize",
  },
});

export const stateMessages = defineMessages<ProcessorState>({
  ready: { id: "processors.pipeline.state.ready", defaultMessage: "Ready" },
  checking: { id: "processors.pipeline.state.checking", defaultMessage: "Checking its descriptor" },
  unregistered: { id: "processors.pipeline.state.unregistered", defaultMessage: "Not registered" },
  untrusted: {
    id: "processors.pipeline.state.untrusted",
    defaultMessage: "Descriptor unverified",
  },
  "needs-key": {
    id: "processors.pipeline.state.needsKey",
    defaultMessage: "Needs the project key",
  },
  silent: { id: "processors.pipeline.state.silent", defaultMessage: "Not picking up jobs" },
});

const cardMessages = defineMessages({
  uploadAny: { id: "processors.pipeline.card.uploadAny", defaultMessage: "New series" },
  uploadLine: {
    id: "processors.pipeline.card.uploadLine",
    defaultMessage: "Each upload starts it",
  },
  manualName: { id: "processors.pipeline.card.manualName", defaultMessage: "Someone runs it" },
  manualLine: {
    id: "processors.pipeline.card.manualLine",
    defaultMessage: "On one item, or on all",
  },
  interactiveName: {
    id: "processors.pipeline.card.interactiveName",
    defaultMessage: "Smart tool",
  },
  interactiveLine: {
    id: "processors.pipeline.card.interactiveLine",
    defaultMessage: "Readers call it while annotating",
  },
  seriesLine: {
    id: "processors.pipeline.card.seriesLine",
    defaultMessage: "Derived series",
  },
  fullAccess: { id: "processors.pipeline.card.fullAccess", defaultMessage: "Full project access" },
});

const uploadName = defineMessage<{ modality: string }>({
  id: "processors.pipeline.card.uploadName",
  defaultMessage: "New {modality} series",
});
const versionMessage = defineMessage<{ kind: string; version: string }>({
  id: "processors.pipeline.card.version",
  defaultMessage: "{kind} · {version}",
});
const taskLineMessage = defineMessage<{ type: string; level: string }>({
  id: "processors.pipeline.card.taskLine",
  defaultMessage:
    "{type}, {level, select, patient {per patient} study {per study} series {per series} asset {per file} region {per region} other {}}",
});

/** What a card says: its kind, name and one line. */
export interface CardText {
  readonly kind: string;
  readonly name: string;
  readonly line: string;
}

export interface Naming {
  readonly manifest: Pick<Manifest, "modalities" | "tasks" | "processors"> | undefined;
  readonly verified: ReadonlyMap<string, ProcessorDescriptor>;
  /**
   * Whether the registrations are known: a demo project's visitor sees none (spec §9), so their
   * cards say what the manifest says and nothing of their state.
   */
  readonly states: boolean;
}

/** A processor entry's name: its verified descriptor's, else the manifest entry's, else its ID. */
export function entryName(naming: Naming, node: Extract<PipelineNode, { kind: "processor" }>) {
  const descriptor = node.registration && naming.verified.get(node.registration);
  if (descriptor) return descriptor.name;
  const entry = naming.manifest?.processors?.find((e) => e.id === node.entry);
  return nameOf(entry?.name, node.entry);
}

export function taskLabel(naming: Naming, id: string): string {
  const task = naming.manifest?.tasks?.find((t) => t.id === id);
  return task ? nameOf(task.name, id) : id;
}

export function modalityLabel(naming: Naming, id: string): string {
  const modality = naming.manifest?.modalities.find((m) => m.id === id);
  return modality ? nameOf(modality.name, id) : id;
}

/** A task's type and level in words: "Segmentation mask, per file". */
export function taskLine(intl: IntlShape, type: string, level: string): string {
  const plugin = registry.annotationType(type);
  return intl.formatMessage(taskLineMessage, {
    type: plugin ? typeName(intl, plugin) : type,
    level,
  });
}

export function cardText(intl: IntlShape, naming: Naming, node: PipelineNode): CardText {
  const f = intl.formatMessage;
  switch (node.kind) {
    case "upload":
      return {
        kind: f(kindMessages.upload),
        name:
          node.modality === undefined
            ? f(cardMessages.uploadAny)
            : f(uploadName, { modality: modalityLabel(naming, node.modality) }),
        line: f(cardMessages.uploadLine),
      };
    case "manual":
      return {
        kind: f(kindMessages.manual),
        name: f(cardMessages.manualName),
        line: f(cardMessages.manualLine),
      };
    case "interactive":
      return {
        kind: f(kindMessages.interactive),
        name: f(cardMessages.interactiveName),
        line: f(cardMessages.interactiveLine),
      };
    case "task": {
      if (node.task === COVERS_TASK) {
        return {
          kind: f(kindMessages.covers),
          name: f(coverMessages.target),
          line: f(coverMessages.line),
        };
      }
      const task = naming.manifest?.tasks.find((t) => t.id === node.task);
      return {
        kind: f(node.source ? kindMessages.sourceTask : kindMessages.task),
        name: taskName(naming.manifest, node.task),
        line: task ? taskLine(intl, task.type, task.level) : node.task,
      };
    }
    case "series":
      return {
        kind: f(kindMessages.series),
        name: modalityLabel(naming, node.modality),
        line: f(cardMessages.seriesLine),
      };
    case "processor": {
      const descriptor = node.registration && naming.verified.get(node.registration);
      const state = naming.states ? f(stateMessages[node.state]) : f(triggerMessages[node.trigger]);
      return {
        kind: descriptor
          ? f(versionMessage, { kind: f(kindMessages.processor), version: descriptor.version })
          : f(kindMessages.processor),
        name: entryName(naming, node),
        line:
          node.access === "full-project"
            ? intl.formatList([state, f(cardMessages.fullAccess)], { type: "unit" })
            : state,
      };
    }
  }
}
