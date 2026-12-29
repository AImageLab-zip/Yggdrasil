/**
 * The pipeline editor's parts (owner decision of 29 November 2026): adding a processor the
 * installation offers, the selected step's few settings (when it runs, where it writes, how its
 * labels map, its settings) and the bar that applies or discards the draft. Little text on
 * screen: what a processor does is its name, its modalities and its labels; the technical parts
 * (access, descriptor, tokens) are superadmins'.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  COVERS_TASK,
  type Manifest,
  type PipelineStep,
  type ProcessorDescriptor,
} from "@yggdrasil/specs";
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  Modal,
  Select,
  SelectItem,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
} from "@yggdrasil/ui";
import { ArrowRight, ListPlus, Plus, Puzzle, Settings2, Trash2 } from "lucide-react";
import { useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { registry } from "../plugins.ts";
import { modalityName, typeName } from "../pluginText.ts";
import type { Project } from "../projects/data.ts";
import { draftQuery } from "../wizard/draft.ts";
import { mayCover } from "./fitting.ts";
import {
  addNeededTasks,
  type Need,
  NeedRefused,
  needOf,
  plannedLabels,
  remoteDraft,
} from "./neededTasks.ts";
import { parameterForm } from "./parameters.ts";
import {
  guessMapping,
  inputLabels,
  type LabelRef,
  type Offer,
  offers as offersFor,
  outputLabels,
  taskLabels,
  writableTasks,
} from "./pipelineDraft.ts";
import { coverMessages, modalityLabel, type Naming, taskLabel, taskLine } from "./pipelineText.ts";

const messages = defineMessages({
  add: { id: "pipelineEditor.add", defaultMessage: "Add processor" },
  addTitle: { id: "pipelineEditor.addTitle", defaultMessage: "Add a processor" },
  search: { id: "pipelineEditor.search", defaultMessage: "Search" },
  all: { id: "pipelineEditor.all", defaultMessage: "All" },
  modality: { id: "pipelineEditor.modality", defaultMessage: "Modality" },
  none: { id: "pipelineEditor.none", defaultMessage: "Nothing fits this project's data yet." },
  fit: { id: "pipelineEditor.fit", defaultMessage: "Fit this project's tasks" },
  apart: {
    id: "pipelineEditor.apart",
    defaultMessage: "Read these images, but need something more",
  },
  inSettings: { id: "pipelineEditor.inSettings", defaultMessage: "Add it in Settings" },
  back: { id: "pipelineEditor.back", defaultMessage: "Back" },
  confirmNeed: {
    id: "pipelineEditor.confirmNeed",
    defaultMessage: "Add task and processor",
  },
  fromDraft: { id: "pipelineEditor.fromDraft", defaultMessage: "From the settings draft" },
  draftKept: {
    id: "pipelineEditor.draftKept",
    defaultMessage: "The settings draft keeps its other changes and gets this too.",
  },
  addThis: { id: "pipelineEditor.addThis", defaultMessage: "Add" },
  when: { id: "pipelineEditor.when", defaultMessage: "When" },
  onUpload: { id: "pipelineEditor.onUpload", defaultMessage: "On upload" },
  manual: { id: "pipelineEditor.manual", defaultMessage: "Manually" },
  interactive: { id: "pipelineEditor.interactive", defaultMessage: "In the workspace" },
  writesInto: { id: "pipelineEditor.writesInto", defaultMessage: "Writes into" },
  reads: { id: "pipelineEditor.reads", defaultMessage: "Reads" },
  labels: { id: "pipelineEditor.labels", defaultMessage: "Labels" },
  ignore: { id: "pipelineEditor.ignore", defaultMessage: "Ignore" },
  settings: { id: "pipelineEditor.settings", defaultMessage: "Settings" },
  remove: { id: "pipelineEditor.remove", defaultMessage: "Remove" },
  apply: { id: "pipelineEditor.apply", defaultMessage: "Apply changes" },
  discard: { id: "pipelineEditor.discard", defaultMessage: "Discard" },
  unsaved: { id: "pipelineEditor.unsaved", defaultMessage: "Unsaved changes" },
});

const needActionMessage = defineMessage<{ count: number }>({
  id: "pipelineEditor.needAction",
  defaultMessage:
    "{count, plural, =0 {Add what it needs} one {Add the task it needs} other {Add the # tasks it needs}}",
});

const needLineMessage = defineMessage<{ tasks: string }>({
  id: "pipelineEditor.needLine",
  defaultMessage: "Needs {tasks}",
});

const needModalityMessage = defineMessage<{ modality: string }>({
  id: "pipelineEditor.needModality",
  defaultMessage: "Needs a {modality} modality",
});

const needTypeMessage = defineMessage<{ type: string }>({
  id: "pipelineEditor.needType",
  defaultMessage: "Needs a task of type {type}",
});

const needSequencesMessage = defineMessage<{ names: string }>({
  id: "pipelineEditor.needSequences",
  defaultMessage: "Needs the sequences {names}",
});

const needTitleMessage = defineMessage<{ name: string }>({
  id: "pipelineEditor.needTitle",
  defaultMessage: "Add {name}",
});

const needIntroMessage = defineMessage<{ count: number; version: number }>({
  id: "pipelineEditor.needIntro",
  defaultMessage:
    "{count, plural, =0 {This publishes settings version {version} with what it needs, then adds the processor.} one {It needs a task this project does not have. This publishes settings version {version} with it, then adds the processor.} other {It needs # tasks this project does not have. This publishes settings version {version} with them, then adds the processor.}}",
});

const needEntryMessage = defineMessage<{ modality: string }>({
  id: "pipelineEditor.needEntry",
  defaultMessage: "Also publishes the modality {modality} from the settings draft.",
});

const needRoleMessage = defineMessage<{ role: string; binding: string }>({
  id: "pipelineEditor.needRole",
  defaultMessage:
    "{role, select, output {Writes its results ({binding}) here} other {Reads it ({binding})}}",
});

const outputsMessage = defineMessage<{ count: number }>({
  id: "pipelineEditor.outputLabels",
  defaultMessage: "{count, plural, one {# label} other {# labels}}",
});

/**
 * The dialog that lists what the installation offers, by modality, to add one. A processor
 * that needs a task the project lacks (or that only the settings draft has) offers to add it:
 * the dialog then says what it adds and, once confirmed, publishes it and adds the processor.
 */
export function AddProcessorDialog({
  project,
  offers,
  steps,
  manifest,
  naming,
  onAdd,
  onClose,
}: {
  project: Project;
  offers: readonly Offer[];
  /** The draft's steps, which a processor's new step ID must not reuse. */
  steps: readonly PipelineStep[];
  manifest: Manifest | undefined;
  naming: Naming;
  onAdd: (offer: Offer) => void;
  onClose: () => void;
}) {
  const intl = useIntl();
  const [query, setQuery] = useState("");
  const [modality, setModality] = useState<string>("all");
  const [confirming, setConfirming] = useState<{
    item: Offer;
    need: Extract<Need, { kind: "tasks" }>;
  } | null>(null);
  const settings = useQuery(draftQuery(project.id, remoteDraft(project)));
  const draftText = settings.data?.manifest;
  const modalities = manifest?.modalities ?? [];
  const shown = offers.filter(({ offer }) => {
    const descriptor = offer.parsed.descriptor;
    const plugin = modalities.find((m) => m.id === modality)?.plugin;
    if (plugin && !descriptor.inputs.modalities.includes(plugin)) return false;
    const text = `${descriptor.name} ${descriptor.description ?? ""}`.toLowerCase();
    return text.includes(query.trim().toLowerCase());
  });
  if (confirming && manifest) {
    return (
      <Modal isOpen isDismissable onOpenChange={(open) => !open && onClose()}>
        <Dialog
          title={intl.formatMessage(needTitleMessage, {
            name: confirming.item.offer.parsed.descriptor.name,
          })}
          className="max-w-2xl"
        >
          <NeedConfirm
            project={project}
            item={confirming.item}
            need={confirming.need}
            manifest={manifest}
            steps={steps}
            naming={naming}
            hasDraft={!!settings.data}
            onBack={() => setConfirming(null)}
            onAdd={onAdd}
          />
        </Dialog>
      </Modal>
    );
  }
  return (
    <Modal isOpen isDismissable onOpenChange={(open) => !open && onClose()}>
      <Dialog title={intl.formatMessage(messages.addTitle)} className="max-w-2xl">
        <div className="flex flex-col gap-3" data-guide="pipeline-add-dialog">
          <div className="flex flex-wrap items-end gap-2">
            <TextField
              label={intl.formatMessage(messages.search)}
              hideLabel
              placeholder={intl.formatMessage(messages.search)}
              value={query}
              onChange={setQuery}
              className="min-w-40 flex-1"
              data-guide="pipeline-add-search"
            />
            {modalities.length > 1 && (
              <ToggleButtonGroup
                label={intl.formatMessage(messages.modality)}
                selectionMode="single"
                disallowEmptySelection
                selectedKeys={[modality]}
                onSelectionChange={(keys) => {
                  const [key] = [...keys];
                  if (typeof key === "string") setModality(key);
                }}
                data-guide="pipeline-add-modalities"
              >
                <ToggleButton id="all">{intl.formatMessage(messages.all)}</ToggleButton>
                {modalities.map((m) => (
                  <ToggleButton key={m.id} id={m.id}>
                    {modalityLabel(naming, m.id)}
                  </ToggleButton>
                ))}
              </ToggleButtonGroup>
            )}
          </div>
          {shown.length === 0 ? (
            <EmptyState icon={Puzzle} title={intl.formatMessage(messages.none)} />
          ) : (
            <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
              {/* `offers` lists those that fit first; the others say what they would need. */}
              {[shown.filter(({ fits }) => fits), shown.filter(({ fits }) => !fits)].map(
                (items, index) =>
                  items.length > 0 && (
                    <section key={items[0]?.offer.id} className="flex flex-col gap-1.5">
                      <h3 className="text-xs font-semibold text-fg-muted">
                        {intl.formatMessage(index === 0 ? messages.fit : messages.apart)}
                      </h3>
                      <ul className="flex flex-col gap-2">
                        {items.map((item) => (
                          <OfferCard
                            key={item.offer.id}
                            project={project}
                            item={item}
                            manifest={manifest}
                            need={
                              settings.isPending
                                ? undefined
                                : needOf(item.offer.parsed.descriptor, manifest, draftText)
                            }
                            naming={naming}
                            onAdd={() => onAdd(item)}
                            onAddNeed={(need) => setConfirming({ item, need })}
                          />
                        ))}
                      </ul>
                    </section>
                  ),
              )}
            </div>
          )}
        </div>
      </Dialog>
    </Modal>
  );
}

/** A planned task's modality entry, named: the published one's, else the draft's. */
function entryLabel(
  naming: Naming,
  need: Extract<Need, { kind: "tasks" }>,
  id: string | undefined,
): string | undefined {
  if (id === undefined) return undefined;
  const drafted = need.modalities.find((m) => m.id === id);
  if (drafted) return typeof drafted.name === "string" ? drafted.name : id;
  return modalityLabel(naming, id);
}

/** What adding a processor's tasks publishes, for the admin to confirm. */
function NeedConfirm({
  project,
  item,
  need,
  manifest,
  steps,
  naming,
  hasDraft,
  onBack,
  onAdd,
}: {
  project: Project;
  item: Offer;
  need: Extract<Need, { kind: "tasks" }>;
  manifest: Manifest;
  steps: readonly PipelineStep[];
  naming: Naming;
  hasDraft: boolean;
  onBack: () => void;
  onAdd: (offer: Offer) => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const add = useMutation({
    mutationFn: async () => {
      const next = await addNeededTasks(queryClient, project, manifest, need);
      const [offer] = offersFor([item.offer], next, steps);
      if (!offer) throw new Error("The processor no longer fits the project.");
      return offer;
    },
    onSuccess: onAdd,
  });
  const version = (project.manifestVersion ?? 0) + 1;
  return (
    <div className="flex flex-col gap-3" data-guide="pipeline-need">
      <p className="text-sm">
        {intl.formatMessage(needIntroMessage, { count: need.tasks.length, version })}
      </p>
      <ul className="flex max-h-[50vh] flex-col gap-2 overflow-y-auto">
        {need.tasks.map(({ task, role, binding, fromDraft }) => {
          const labels = plannedLabels(task);
          const entry = entryLabel(naming, need, task.modality);
          return (
            <li
              key={task.id}
              className="flex flex-col gap-1.5 rounded-panel border border-line bg-surface px-3 py-2"
              data-guide="pipeline-need-task"
            >
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-medium">
                  {typeof task.name === "string" ? task.name : task.id}
                </span>
                {fromDraft && <Badge tone="info">{intl.formatMessage(messages.fromDraft)}</Badge>}
              </span>
              <span className="text-xs text-fg-muted" data-guide="pipeline-need-line">
                {[taskLine(intl, task.type, task.level), entry].filter(Boolean).join(" · ")}
              </span>
              <span className="text-xs text-fg-muted">
                {intl.formatMessage(needRoleMessage, {
                  role,
                  binding: binding || task.type,
                })}
              </span>
              {labels.length > 0 && (
                <ul
                  className="flex max-h-32 flex-wrap gap-1 overflow-y-auto"
                  aria-label={intl.formatMessage(messages.labels)}
                  data-guide="pipeline-need-labels"
                >
                  {labels.map((label, i) => {
                    const color = (task.config as { labels?: { color?: string }[] } | undefined)
                      ?.labels?.[i]?.color;
                    return (
                      <li
                        key={label.id}
                        className="flex items-center gap-1 rounded-control border border-line px-1.5 py-0.5 text-xs"
                      >
                        <span
                          aria-hidden
                          className="size-2.5 shrink-0"
                          style={color ? { backgroundColor: color } : undefined}
                        />
                        {label.name}
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      {need.modalities.map((entry) => (
        <p key={entry.id} className="text-sm">
          {intl.formatMessage(needEntryMessage, {
            modality: typeof entry.name === "string" ? entry.name : entry.id,
          })}
        </p>
      ))}
      {hasDraft && (
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.draftKept} />
        </p>
      )}
      {add.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {add.error instanceof NeedRefused
            ? add.error.details.join("; ")
            : errorMessage(intl, add.error)}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onPress={onBack} isDisabled={add.isPending}>
          <FormattedMessage {...messages.back} />
        </Button>
        <Button
          variant="primary"
          onPress={() => add.mutate()}
          isPending={add.isPending}
          data-guide="pipeline-need-confirm"
        >
          <FormattedMessage {...messages.confirmNeed} />
        </Button>
      </div>
    </div>
  );
}

/** The link to a step of Settings, where what the page cannot add is added. */
function SettingsLink({ project, step }: { project: Project; step: "modalities" | "tasks" }) {
  return (
    <Link
      to="/projects/$projectId/setup"
      params={{ projectId: project.id }}
      search={{ step }}
      className="inline-flex items-center gap-1 rounded-control text-xs underline underline-offset-2 outline-none focus-visible:focus-ring"
      data-guide="pipeline-offer-settings"
    >
      <Settings2 aria-hidden className="size-3.5" />
      <FormattedMessage {...messages.inSettings} />
    </Link>
  );
}

function OfferCard({
  project,
  item,
  manifest,
  need,
  naming,
  onAdd,
  onAddNeed,
}: {
  project: Project;
  item: Offer;
  manifest: Manifest | undefined;
  /** What it lacks (null: nothing; undefined: not known yet). */
  need: Need | null | undefined;
  naming: Naming;
  onAdd: () => void;
  onAddNeed: (need: Extract<Need, { kind: "tasks" }>) => void;
}) {
  const intl = useIntl();
  const descriptor = item.offer.parsed.descriptor;
  const reads = (manifest?.modalities ?? [])
    .filter((m) => descriptor.inputs.modalities.includes(m.plugin))
    .map((m) => modalityLabel(naming, m.id));
  const writes = descriptor.outputs.map((output) =>
    "labels" in output && output.labels
      ? intl.formatMessage(outputsMessage, { count: output.labels.length })
      : output.kind === "series"
        ? output.modality
        : (output.type ?? output.id),
  );
  const pluginName = (ref: string) => {
    const plugin = registry.modality(ref);
    return plugin ? modalityName(intl, plugin) : ref;
  };
  const typeLabel = (ref: string) => {
    const type = registry.annotationType(ref);
    return type ? typeName(intl, type) : ref;
  };
  return (
    <li
      className="flex flex-wrap items-center gap-3 rounded-panel border border-line bg-surface px-3 py-2"
      data-guide="pipeline-offer"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="font-medium">
          {descriptor.name}{" "}
          <span className="text-xs font-normal text-fg-muted">{descriptor.version}</span>
        </span>
        <span className="flex flex-wrap items-center gap-1 text-xs">
          {reads.map((name) => (
            <Badge key={name}>{name}</Badge>
          ))}
          <ArrowRight aria-hidden className="size-3 text-fg-muted rtl:-scale-x-100" />
          {writes.map((text) => (
            <Badge key={text}>{text}</Badge>
          ))}
        </span>
        {item.lacking.sequences.length > 0 && (
          <span className="text-xs text-fg-muted" data-guide="pipeline-offer-sequences">
            {intl.formatMessage(needSequencesMessage, {
              names: intl.formatList(item.lacking.sequences, { type: "conjunction" }),
            })}
          </span>
        )}
        {need?.kind === "tasks" && need.tasks.length > 0 && (
          <span className="text-xs text-fg-muted" data-guide="pipeline-offer-need">
            {intl.formatMessage(needLineMessage, {
              tasks: intl.formatList(
                need.tasks.map(({ task }) => taskLine(intl, task.type, task.level)),
                { type: "conjunction" },
              ),
            })}
          </span>
        )}
      </div>
      {need === undefined ? null : need === null ? (
        <Button variant="secondary" onPress={onAdd} data-guide="pipeline-offer-add">
          <Plus aria-hidden />
          <FormattedMessage {...messages.addThis} />
        </Button>
      ) : need.kind === "tasks" ? (
        <Button
          variant="secondary"
          onPress={() => onAddNeed(need)}
          data-guide="pipeline-offer-add-need"
        >
          <ListPlus aria-hidden />
          {intl.formatMessage(needActionMessage, { count: need.tasks.length })}
        </Button>
      ) : (
        <span className="flex flex-col items-end gap-1 text-end" data-guide="pipeline-offer-need">
          <span className="text-xs text-fg-muted">
            {need.kind === "modality"
              ? intl.formatMessage(needModalityMessage, {
                  modality: intl.formatList(need.plugins.map(pluginName), { type: "disjunction" }),
                })
              : intl.formatMessage(needTypeMessage, { type: typeLabel(need.type) })}
          </span>
          <SettingsLink
            project={project}
            step={need.kind === "modality" ? "modalities" : "tasks"}
          />
        </span>
      )}
    </li>
  );
}

/** The add button the pipeline's toolbar and empty state show to admins. */
export function AddProcessorButton({ onPress }: { onPress: () => void }) {
  return (
    <Button variant="primary" onPress={onPress} data-guide="pipeline-add">
      <Plus aria-hidden />
      <FormattedMessage {...messages.add} />
    </Button>
  );
}

/** The bar that applies or discards a draft. */
export function DraftBar({
  pending,
  error,
  onApply,
  onDiscard,
}: {
  pending: boolean;
  error: string | null;
  onApply: () => void;
  onDiscard: () => void;
}) {
  const intl = useIntl();
  return (
    <section
      className="flex flex-wrap items-center gap-2 rounded-panel border border-signal-600 bg-surface px-3 py-2"
      aria-live="polite"
      aria-label={intl.formatMessage(messages.unsaved)}
      data-guide="pipeline-draft"
    >
      <span className="min-w-0 flex-1 text-sm font-medium">
        <FormattedMessage {...messages.unsaved} />
      </span>
      {error && (
        <span role="alert" className="text-xs text-error-fg">
          {error}
        </span>
      )}
      <Button variant="ghost" onPress={onDiscard} isDisabled={pending}>
        <FormattedMessage {...messages.discard} />
      </Button>
      <Button variant="primary" onPress={onApply} isPending={pending} data-guide="pipeline-apply">
        <FormattedMessage {...messages.apply} />
      </Button>
    </section>
  );
}

/** One label mapping: each label on the left → a label on the right, or ignored. */
function LabelMapping({
  from,
  to,
  mapping,
  onChange,
  guide,
}: {
  from: readonly LabelRef[];
  to: readonly LabelRef[];
  mapping: Readonly<Record<string, string | null>> | undefined;
  onChange: (next: Record<string, string | null> | undefined) => void;
  guide: string;
}) {
  const intl = useIntl();
  const IGNORE = "\u0000ignore";
  const targetOf = (id: string) => {
    if (mapping && id in mapping) return mapping[id] ?? IGNORE;
    return to.some((t) => t.id === id) ? id : IGNORE;
  };
  const set = (id: string, value: string) => {
    const next: Record<string, string | null> = { ...(mapping ?? {}) };
    const target = value === IGNORE ? null : value;
    if (target === id) delete next[id];
    else next[id] = target;
    onChange(Object.keys(next).length === 0 ? undefined : next);
  };
  return (
    <ul className="flex flex-col gap-1" data-guide={guide}>
      {from.map((label) => (
        <li
          key={label.id}
          className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2"
        >
          <span className="wrap-break-word text-sm">{label.name}</span>
          <ArrowRight aria-hidden className="size-3.5 text-fg-muted rtl:-scale-x-100" />
          <Select
            label={label.name}
            hideLabel
            value={targetOf(label.id)}
            onChange={(key) => typeof key === "string" && set(label.id, key)}
          >
            {[
              <SelectItem key={IGNORE} id={IGNORE}>
                {intl.formatMessage(messages.ignore)}
              </SelectItem>,
              ...to.map((target) => (
                <SelectItem key={target.id} id={target.id}>
                  {target.name}
                </SelectItem>
              )),
            ]}
          </Select>
        </li>
      ))}
    </ul>
  );
}

/** The selected step's settings, editable by admins: when, where, labels, settings. */
export function StepPanel({
  step,
  descriptor,
  manifest,
  naming,
  editable,
  anonymize,
  onChange,
  onRemove,
}: {
  step: PipelineStep;
  descriptor: ProcessorDescriptor | undefined;
  manifest: Manifest | undefined;
  naming: Naming;
  editable: boolean;
  /** The project covers parts of its pictures: a box may suggest what to cover. */
  anonymize: boolean;
  onChange: (step: PipelineStep) => void;
  onRemove: () => void;
}) {
  const intl = useIntl();
  const triggers = descriptor?.triggers ?? [step.trigger];
  const taskName = (id: string) =>
    id === COVERS_TASK ? intl.formatMessage(coverMessages.target) : taskLabel(naming, id);
  // Each replaces the whole binding: one without `labels` has no mapping any more (merging it
  // into the current binding would keep the old mapping).
  const setOutput = (index: number, binding: NonNullable<PipelineStep["outputs"]>[number]) => {
    const outputs = [...(step.outputs ?? [])];
    if (!outputs[index]) return;
    outputs[index] = binding;
    onChange({ ...step, outputs: outputs as NonNullable<PipelineStep["outputs"]> });
  };
  const setInput = (index: number, binding: NonNullable<PipelineStep["inputs"]>[number]) => {
    const inputs = [...(step.inputs ?? [])];
    if (!inputs[index]) return;
    inputs[index] = binding;
    onChange({ ...step, inputs: inputs as NonNullable<PipelineStep["inputs"]> });
  };
  const form = descriptor ? parameterForm(descriptor.parameters) : undefined;
  const defaults = form?.kind === "form" ? form.fields.filter((f) => f.default !== undefined) : [];
  return (
    <div className="flex flex-col gap-3" data-guide="pipeline-step">
      <Select
        label={intl.formatMessage(messages.when)}
        value={step.trigger}
        isDisabled={!editable || triggers.length < 2}
        onChange={(key) =>
          (key === "on-upload" || key === "manual" || key === "interactive") &&
          onChange({ ...step, trigger: key })
        }
        data-guide="pipeline-step-when"
      >
        {triggers.map((trigger) => (
          <SelectItem key={trigger} id={trigger}>
            {intl.formatMessage(
              trigger === "on-upload"
                ? messages.onUpload
                : trigger === "manual"
                  ? messages.manual
                  : messages.interactive,
            )}
          </SelectItem>
        ))}
      </Select>
      {(step.inputs ?? []).map((binding, index) => {
        const from = taskLabels(manifest, binding.task);
        const to = descriptor ? inputLabels(descriptor, binding.input) : [];
        return (
          <div key={binding.input} className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-fg-muted uppercase">
              <FormattedMessage {...messages.reads} />
            </span>
            <span className="text-sm">{taskName(binding.task)}</span>
            {editable && to.length > 0 && (
              <LabelMapping
                from={from}
                to={to}
                mapping={binding.labels as Record<string, string> | undefined}
                guide="pipeline-step-input-labels"
                onChange={(labels) => {
                  const { labels: _, ...rest } = binding;
                  setInput(
                    index,
                    labels ? { ...rest, labels: labels as Record<string, string> } : rest,
                  );
                }}
              />
            )}
          </div>
        );
      })}
      {(step.outputs ?? []).map((binding, index) => {
        if (binding.task === undefined) {
          return (
            <div key={`${index}:${binding.output}`} className="flex flex-col gap-1">
              <span className="text-xs font-semibold text-fg-muted uppercase">
                <FormattedMessage {...messages.writesInto} />
              </span>
              <span className="text-sm">{modalityLabel(naming, binding.modality ?? "")}</span>
            </div>
          );
        }
        const output = descriptor?.outputs.find(({ id }) => id === binding.output);
        const covers =
          binding.task === COVERS_TASK ||
          (anonymize && descriptor && output && mayCover(output, descriptor, manifest));
        const tasks: { readonly id: string }[] = [
          ...(descriptor ? writableTasks(descriptor, binding.output, manifest) : []),
          ...(covers ? [{ id: COVERS_TASK }] : []),
        ];
        // What a cover is called means nothing: it has no labels to map.
        const from =
          descriptor && binding.task !== COVERS_TASK
            ? outputLabels(descriptor, binding.output)
            : [];
        const to = taskLabels(manifest, binding.task);
        return (
          // One output may write several tasks (a dictated text).
          <div key={`${index}:${binding.output}`} className="flex flex-col gap-1.5">
            <Select
              label={intl.formatMessage(messages.writesInto)}
              value={binding.task}
              isDisabled={!editable || tasks.length < 2}
              onChange={(key) => {
                if (typeof key !== "string" || key === binding.task) return;
                const labels =
                  key === COVERS_TASK || !descriptor
                    ? undefined
                    : guessMapping(
                        outputLabels(descriptor, binding.output),
                        taskLabels(manifest, key),
                      );
                const { labels: _, ...rest } = binding;
                setOutput(
                  index,
                  (labels ? { ...rest, task: key, labels } : { ...rest, task: key }) as never,
                );
              }}
              data-guide="pipeline-step-writes"
            >
              {(tasks.length > 0 ? tasks : [{ id: binding.task }]).map((task) => (
                <SelectItem key={task.id} id={task.id}>
                  {taskName(task.id)}
                </SelectItem>
              ))}
            </Select>
            {from.length > 0 && (
              <details open={!!binding.labels} className="flex flex-col gap-1.5">
                <summary className="text-xs font-semibold text-fg-muted uppercase">
                  <FormattedMessage {...messages.labels} />
                </summary>
                <LabelMapping
                  from={from}
                  to={to}
                  mapping={binding.labels as Record<string, string | null> | undefined}
                  guide="pipeline-step-labels"
                  onChange={(labels) => {
                    if (!editable) return;
                    const { labels: _, ...rest } = binding;
                    setOutput(index, (labels ? { ...rest, labels } : rest) as never);
                  }}
                />
              </details>
            )}
          </div>
        );
      })}
      {defaults.length > 0 && (
        <details className="flex flex-col gap-1">
          <summary className="text-xs font-semibold text-fg-muted uppercase">
            <FormattedMessage {...messages.settings} />
          </summary>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-sm">
            {defaults.map((field) => (
              <div key={field.key} className="contents">
                <dt className="text-fg-muted">{field.label}</dt>
                <dd className="wrap-break-word">{String(field.default)}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {editable && (
        <div>
          <Button variant="ghost" onPress={onRemove} data-guide="pipeline-step-remove">
            <Trash2 aria-hidden />
            <FormattedMessage {...messages.remove} />
          </Button>
        </div>
      )}
    </div>
  );
}

export { messages as editorMessages };
