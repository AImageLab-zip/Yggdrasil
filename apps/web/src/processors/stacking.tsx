/**
 * Stacked processors (contracts 1.34.0, spec §10): a processor that reads the annotations of a
 * task another processor writes, for example a classifier reading a submitted tooth
 * segmentation. Shared words for the pages that show it: what an automatic processor waits for,
 * and its place in the chain, from the data it reads to the tasks it writes, with the processors
 * that write its inputs.
 */
import type { Manifest, ProcessorDescriptor } from "@yggdrasil/specs";
import { ArrowRight } from "lucide-react";
import { defineMessage, defineMessages, type IntlShape, useIntl } from "react-intl";
import { nameOf } from "../upload/StudyAssignment.tsx";
import type { Processor } from "./api.ts";
import { annotationInputs, inputTasks, seriesTaken } from "./descriptor.ts";
import { registeredName } from "./names.tsx";
import type { Waiting } from "./trigger.ts";

const statusWords = defineMessages({
  draft: { id: "processors.inputStatus.draft", defaultMessage: "draft" },
  submitted: { id: "processors.inputStatus.submitted", defaultMessage: "submitted" },
  proposal: { id: "processors.inputStatus.proposal", defaultMessage: "proposed" },
});

const inputMessage = defineMessage<{ statuses: string; task: string }>({
  id: "processors.input",
  defaultMessage: "{statuses} annotations of {task}",
});
const anyTaskMessage = defineMessage<{ type: string }>({
  id: "processors.input.anyTask",
  defaultMessage: "any {type} task",
});
const writtenByMessage = defineMessage<{ task: string; writers: string }>({
  id: "processors.chain.writtenBy",
  defaultMessage: "{task} ({writers})",
});
const chainLabel = defineMessage({
  id: "processors.chain.label",
  defaultMessage: "What it reads and writes",
});

/** A task's display name in `manifest`, or its ID. */
export function taskName(manifest: Pick<Manifest, "tasks"> | undefined, id: string): string {
  const task = manifest?.tasks?.find((t) => t.id === id);
  return task ? nameOf(task.name, id) : id;
}

/** "submitted or proposed": the statuses an input counts, in words. */
export function statusesText(intl: IntlShape, statuses: readonly string[]): string {
  const words = statuses.map((status) =>
    status in statusWords
      ? intl.formatMessage(statusWords[status as keyof typeof statusWords])
      : status,
  );
  return intl.formatList(words, { type: "disjunction" });
}

/** "submitted annotations of Tooth segmentation", for one waited-for input. */
export function inputText(
  intl: IntlShape,
  manifest: Pick<Manifest, "tasks"> | undefined,
  { type, task, statuses }: Waiting,
): string {
  return intl.formatMessage(inputMessage, {
    statuses: statusesText(intl, statuses),
    task:
      task === undefined ? intl.formatMessage(anyTaskMessage, { type }) : taskName(manifest, task),
  });
}

/** Every waited-for input, as one list. */
export function waitingText(
  intl: IntlShape,
  manifest: Pick<Manifest, "tasks"> | undefined,
  waits: readonly Waiting[],
): string {
  return intl.formatList(
    waits.map((wait) => inputText(intl, manifest, wait)),
    { type: "conjunction" },
  );
}

/**
 * One line per processor: the data it reads, the tasks of its inputs with the processors that
 * write them, then what it writes, named after it: "CBCT → Tooth segmentation (Tooth segmenter)
 * → Caries (Caries classifier)".
 */
export function ProcessorChain({
  manifest,
  processor,
  descriptor,
  processors,
  verified,
}: {
  manifest: Manifest;
  processor: Processor;
  descriptor: ProcessorDescriptor;
  processors: readonly Processor[];
  verified: ReadonlyMap<string, ProcessorDescriptor>;
}) {
  const intl = useIntl();
  const entry = manifest.processors?.find((e) => e.id === processor.processor);
  const own = descriptor.name;
  /** Names of the processors whose entries write `task`. */
  const writersOf = (task: string): string[] =>
    (manifest.processors ?? [])
      .filter((e) => e.outputs?.some((o) => o.task === task))
      .map((e) => {
        const registered = processors.find((p) => p.processor === e.id && p.status === "active");
        return registered
          ? registeredName(intl, verified, registered)
          : e.name !== undefined
            ? nameOf(e.name, e.id)
            : e.id;
      });
  const named = (task: string, writers: readonly string[]) =>
    writers.length === 0
      ? taskName(manifest, task)
      : intl.formatMessage(writtenByMessage, {
          task: taskName(manifest, task),
          writers: intl.formatList(writers, { type: "conjunction" }),
        });

  const takes = seriesTaken(descriptor, entry, manifest);
  const sources = manifest.modalities
    .filter((m) => takes({ plugin: m.plugin, modality: m.id }))
    .map((m) => nameOf(m.name, m.id));
  const bound = inputTasks(descriptor, entry);
  const inputs = annotationInputs(descriptor).map((input, i) => {
    const task = bound[i];
    return task === undefined
      ? intl.formatMessage(anyTaskMessage, { type: input.type })
      : named(task, writersOf(task));
  });
  const outputs = (entry?.outputs ?? []).map((binding) => {
    if (binding.task !== undefined) return named(binding.task, [own]);
    const modality = manifest.modalities.find((m) => m.id === binding.modality);
    return intl.formatMessage(writtenByMessage, {
      task: modality ? nameOf(modality.name, modality.id) : (binding.modality ?? "?"),
      writers: own,
    });
  });
  const steps = [sources, inputs, outputs]
    .map((names) => intl.formatList(names, { type: "conjunction" }))
    .filter((step) => step !== "");
  if (steps.length < 2) return null;
  return (
    <ol
      className="flex basis-full flex-wrap items-center gap-x-1.5 text-sm text-fg-muted"
      aria-label={intl.formatMessage(chainLabel)}
      data-guide="processor-chain"
    >
      {steps.map((step, i) => (
        <li key={step} className="flex items-center gap-x-1.5">
          {i > 0 && <ArrowRight aria-hidden className="size-3.5 shrink-0 rtl:-scale-x-100" />}
          {step}
        </li>
      ))}
    </ol>
  );
}
