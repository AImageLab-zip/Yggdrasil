/**
 * The pipeline's inspector: the selected card in words. For a processor: what starts it, what it
 * reads and writes, its settings (the descriptor's parameters, chosen at each run), which run's
 * proposals readers see, its recent jobs, what stops it, and its actions; for a trigger, a task
 * or a derived series: what it connects. Every connection is a button that selects that card.
 *
 * Changing a trigger or a binding changes the manifest, which the setup wizard edits and
 * publishes; the inspector links there instead of editing in place.
 */
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { COVERS_TASK, type Manifest, type PipelineStep } from "@yggdrasil/specs";
import { Badge, type BadgeTone, Button, cn } from "@yggdrasil/ui";
import { ArrowRight, ChevronRight, Play, Plug } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { projectIndexQuery } from "../data/sync.ts";
import { DateTime } from "../i18n/DateTime.tsx";
import type { Project } from "../projects/data.ts";
import { jobsQuery, processorsQuery, proposalRunsQuery } from "./api.ts";
import type { OfferedProcessor } from "./catalog.ts";
import { entryProblems, isSeriesOutput, seriesTaken } from "./descriptor.ts";
import { JobStatusBadge, JobTargets } from "./JobsPanel.tsx";
import { StepPanel } from "./PipelineEditor.tsx";
import { AccessBadge, TriggerBadge } from "./ProcessorBadges.tsx";
import { DescriptorCheck, ProposalRuns, ShareKey } from "./ProcessorsPanel.tsx";
import { parameterForm } from "./parameters.ts";
import type { CheckStatus, Pipeline, PipelineNode, ProcessorState } from "./pipeline.ts";
import { stepsOf } from "./pipelineDraft.ts";
import { cardText, modalityLabel, type Naming, stateMessages } from "./pipelineText.ts";
import { entryProblemText, RegisterDialog } from "./RegisterDialog.tsx";
import { RunAllDialog, runAllLabel } from "./RunAllDialog.tsx";
import { inputText, statusesText } from "./stacking.tsx";
import { chainPendingQuery, waitingFor } from "./trigger.ts";

const messages = defineMessages({
  runs: { id: "processors.inspector.runs", defaultMessage: "Runs" },
  details: { id: "processors.inspector.details", defaultMessage: "Details" },
  readsWrites: { id: "processors.inspector.readsWrites", defaultMessage: "Reads and writes" },
  settings: { id: "processors.inspector.settings", defaultMessage: "Settings" },
  readersSee: { id: "processors.inspector.readersSee", defaultMessage: "Readers see" },
  recentJobs: { id: "processors.inspector.recentJobs", defaultMessage: "Recent jobs" },
  allJobs: { id: "processors.inspector.allJobs", defaultMessage: "All its jobs" },
  noJobs: { id: "processors.inspector.noJobs", defaultMessage: "No jobs yet." },
  connected: { id: "processors.inspector.connected", defaultMessage: "Connected" },
  data: { id: "processors.inspector.data", defaultMessage: "Data" },
  annotations: { id: "processors.inspector.annotations", defaultMessage: "Annotations" },
  writes: { id: "processors.inspector.writes", defaultMessage: "Writes" },
  sees: { id: "processors.inspector.sees", defaultMessage: "Can read" },
  seesPerJob: {
    id: "processors.inspector.seesPerJob",
    defaultMessage: "Each job's inputs only",
  },
  seesFull: {
    id: "processors.inspector.seesFull",
    defaultMessage: "Whole project (project key)",
  },
  unknown: {
    id: "processors.inspector.unknown",
    defaultMessage: "Unknown until verified.",
  },
  nothing: { id: "processors.inspector.nothing", defaultMessage: "Nothing" },
  noSettings: { id: "processors.inspector.noSettings", defaultMessage: "It takes no settings." },
  jsonSettings: {
    id: "processors.inspector.jsonSettings",
    defaultMessage: "Settings sent as JSON.",
  },
  settingsHelp: {
    id: "processors.inspector.settingsHelp",
    defaultMessage: "Defaults; chosen at each run.",
  },
  noDefault: { id: "processors.inspector.noDefault", defaultMessage: "no default" },
  noProposals: {
    id: "processors.inspector.noProposals",
    defaultMessage: "No proposals yet.",
  },
  changeInSetup: {
    id: "processors.inspector.changeInSetup",
    defaultMessage: "Edit in Settings",
  },
  editTask: { id: "processors.inspector.editTask", defaultMessage: "Edit tasks in Settings" },
  connection: { id: "processors.inspector.connection", defaultMessage: "Connection and token" },
  register: { id: "processors.inspector.register", defaultMessage: "Register" },
  runOne: {
    id: "processors.inspector.runOne",
    defaultMessage: "Run on one item from the workspace.",
  },
  starts: { id: "processors.inspector.starts", defaultMessage: "Starts" },
  proposalsFrom: { id: "processors.inspector.proposalsFrom", defaultMessage: "Proposals from" },
  tools: { id: "processors.inspector.tools", defaultMessage: "Tools" },
  readBy: { id: "processors.inspector.readBy", defaultMessage: "Read by" },
  madeBy: { id: "processors.inspector.madeBy", defaultMessage: "Made by" },
  uploadText: {
    id: "processors.inspector.uploadText",
    defaultMessage: "Start when matching series are uploaded.",
  },
  manualText: {
    id: "processors.inspector.manualText",
    defaultMessage: "Started manually, per item or for all.",
  },
  interactiveText: {
    id: "processors.inspector.interactiveText",
    defaultMessage: "Called by readers while annotating.",
  },
  taskSourceText: {
    id: "processors.inspector.taskSourceText",
    defaultMessage: "Annotated by people; read by processors below.",
  },
  taskText: {
    id: "processors.inspector.taskText",
    defaultMessage: "Processors propose; readers correct.",
  },
  seriesText: {
    id: "processors.inspector.seriesText",
    defaultMessage: "Derived series added to studies.",
  },
  triggerOnUpload: {
    id: "processors.inspector.trigger.onUpload",
    defaultMessage: "Starts on upload.",
  },
  triggerManual: {
    id: "processors.inspector.trigger.manual",
    defaultMessage: "Started manually.",
  },
  triggerInteractive: {
    id: "processors.inspector.trigger.interactive",
    defaultMessage: "Called by readers as a tool.",
  },
});

const waitsMessage = defineMessage<{ inputs: string }>({
  id: "processors.inspector.trigger.waits",
  defaultMessage: "Starts once an item has {inputs}.",
});
const dataMessage = defineMessage<{ level: string; modalities: string }>({
  id: "processors.inspector.dataLevel",
  defaultMessage:
    "{level, select, patient {A patient} study {A study} other {One series}} of {modalities}",
});
const labelsMessage = defineMessage<{ task: string; labels: string }>({
  id: "processors.inspector.labels",
  defaultMessage: "{task} ({labels})",
});
const seriesWriteMessage = defineMessage<{ modality: string }>({
  id: "processors.inspector.seriesWrite",
  defaultMessage: "New series of {modality}",
});
const unboundMessage = defineMessage<{ output: string }>({
  id: "processors.inspector.unbound",
  defaultMessage: "Output {output} is not used by any task: dropped",
});
const fieldMessage = defineMessage<{ label: string; value: string }>({
  id: "processors.inspector.field",
  defaultMessage: "{label}: {value}",
});
const oneRunMessage = defineMessage<{ proposals: number }>({
  id: "processors.inspector.oneRun",
  defaultMessage: "Proposals from one run ({proposals, plural, one {#} other {#}})",
});
const chainPendingMessage = defineMessage<{ count: number }>({
  id: "processors.inspector.chainPending",
  defaultMessage:
    "{count, plural, one {# derived series waits} other {# derived series wait}} for someone authorized to open the workspace.",
});
const readMessage = defineMessage<{ name: string; statuses: string }>({
  id: "processors.inspector.read",
  defaultMessage: "{name}, {statuses}",
});

const STATE_TONES: Record<ProcessorState, BadgeTone> = {
  ready: "ok",
  checking: "neutral",
  unregistered: "warn",
  untrusted: "error",
  "needs-key": "warn",
  silent: "warn",
};

/**
 * A part of the panel that folds, so the panel fits beside the canvas without scrolling: one part
 * is open at a time (the details' shared `name`), what the card reads and writes at first.
 */
function Section({
  title,
  aside,
  children,
  guide,
  closed = false,
}: {
  title: MessageDescriptor;
  aside?: ReactNode;
  children: ReactNode;
  guide?: string;
  closed?: boolean;
}) {
  return (
    <details
      name="pipeline-inspector"
      open={!closed}
      className="group border-t border-line pt-2"
      data-guide={guide}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-control outline-none select-none focus-visible:focus-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden
          className="size-3.5 shrink-0 text-fg-muted transition-transform group-open:rotate-90 motion-reduce:transition-none rtl:-scale-x-100"
        />
        <h4 className="flex-1 text-xs font-semibold tracking-wide text-fg-muted uppercase">
          <FormattedMessage {...title} />
        </h4>
      </summary>
      <div className="mt-1.5 flex flex-col gap-1.5">
        {aside && <div className="flex justify-end">{aside}</div>}
        {children}
      </div>
    </details>
  );
}

/** One "key: values" row, each value its own line. */
function Row({ label, children }: { label: MessageDescriptor; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-2 py-0.5 text-sm">
      <dt className="text-fg-muted">
        <FormattedMessage {...label} />
      </dt>
      <dd className="flex min-w-0 flex-col items-start gap-0.5">{children}</dd>
    </div>
  );
}

/** A connected card: a link-styled button that selects it. */
function NodeLink({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Button
      variant="ghost"
      onPress={onPress}
      className="h-auto min-h-0 max-w-full justify-start px-0 py-0 text-start font-normal whitespace-normal underline decoration-line-strong underline-offset-2"
      data-guide="pipeline-inspector-link"
    >
      {label}
    </Button>
  );
}

function SetupLink({
  project,
  step,
  children,
}: {
  project: Project;
  step: "tasks";
  children: ReactNode;
}) {
  return (
    <Link
      to="/projects/$projectId/setup"
      params={{ projectId: project.id }}
      search={{ step }}
      className="inline-flex items-center gap-1 self-start rounded-control text-sm underline underline-offset-2 outline-none focus-visible:focus-ring"
      data-guide={`pipeline-setup-${step}`}
    >
      {children}
      <ArrowRight aria-hidden className="size-3.5 rtl:-scale-x-100" />
    </Link>
  );
}

export interface PipelineInspectorProps {
  project: Project;
  manifest: Manifest | undefined;
  pipeline: Pipeline;
  node: PipelineNode;
  naming: Naming;
  checks: ReadonlyMap<string, CheckStatus>;
  onSelect: (id: string) => void;
  onShowJobs: (registration: string) => void;
  onShowConnections: () => void;
  /** For admins: the editor's draft of the steps (owner decision of 29 November 2026). */
  editing?: PipelineEditing | undefined;
}

/** What the inspector edits a step with. */
export interface PipelineEditing {
  readonly superadmin: boolean;
  readonly steps: readonly PipelineStep[];
  readonly offers: readonly OfferedProcessor[];
  change(step: PipelineStep): void;
  remove(id: string): void;
}

export function PipelineInspector(props: PipelineInspectorProps) {
  const intl = useIntl();
  const { node, naming } = props;
  const text = cardText(intl, naming, node);
  return (
    <aside
      className="flex min-w-0 flex-col gap-2.5 self-start rounded-panel border border-line bg-surface p-3 frame:max-h-full frame:overflow-y-auto"
      aria-labelledby="pipeline-inspector-title"
      data-guide="pipeline-inspector"
    >
      <header className="flex flex-col gap-0.5">
        <span className="text-xs font-semibold tracking-wide text-fg-muted uppercase">
          {text.kind}
        </span>
        <h3 id="pipeline-inspector-title" className="text-base leading-6 font-semibold break-words">
          {text.name}
        </h3>
      </header>
      {node.kind === "processor" ? (
        <StepDetails {...props} node={node} />
      ) : (
        <OtherDetails {...props} />
      )}
    </aside>
  );
}

/** Names of the cards an edge set reaches, as select buttons. */
function useLinks(props: PipelineInspectorProps) {
  const intl = useIntl();
  const byId = new Map(props.pipeline.nodes.map((placed) => [placed.node.id, placed.node]));
  return (ids: readonly string[], label?: (id: string, name: string) => string) =>
    ids.length === 0 ? (
      <span className="text-sm text-fg-muted">{intl.formatMessage(messages.nothing)}</span>
    ) : (
      ids.map((id) => {
        const node = byId.get(id);
        const name = node ? cardText(intl, props.naming, node).name : id;
        return (
          <NodeLink
            key={id}
            label={label ? label(id, name) : name}
            onPress={() => props.onSelect(id)}
          />
        );
      })
    );
}

function OtherDetails(props: PipelineInspectorProps) {
  const intl = useIntl();
  const { project, pipeline, node } = props;
  const links = useLinks(props);
  const chainPending = useQuery({
    ...chainPendingQuery(project.id),
    enabled: node.kind === "upload",
  });
  const canManage =
    project.status === "active" && !!project.membership?.permissions.includes("processors.manage");
  const out = pipeline.edges.filter((e) => e.from === node.id);
  const into = pipeline.edges.filter((e) => e.to === node.id);
  const pending = chainPending.data?.length ?? 0;
  const statusOf = (id: string) => out.find((e) => e.to === id)?.statuses ?? [];
  const readLabel = (id: string, name: string) => {
    const statuses = statusOf(id);
    return statuses.length === 0
      ? name
      : intl.formatMessage(readMessage, { name, statuses: statusesText(intl, statuses) });
  };
  return (
    <>
      <p className="text-sm text-fg-muted">
        <FormattedMessage
          {...(node.kind === "upload"
            ? messages.uploadText
            : node.kind === "manual"
              ? messages.manualText
              : node.kind === "interactive"
                ? messages.interactiveText
                : node.kind === "series"
                  ? messages.seriesText
                  : node.kind === "task" && node.source
                    ? messages.taskSourceText
                    : messages.taskText)}
        />
      </p>
      {node.kind === "upload" && pending > 0 && (
        <p className="text-sm text-warn-fg" data-guide="pipeline-chain-pending">
          {intl.formatMessage(chainPendingMessage, { count: pending })}
        </p>
      )}
      <Section title={messages.connected}>
        <dl className="flex flex-col">
          {(node.kind === "upload" || node.kind === "manual" || node.kind === "interactive") && (
            <Row label={messages.starts}>{links(out.map((e) => e.to))}</Row>
          )}
          {node.kind === "task" && (
            <>
              {!node.source && (
                <Row label={messages.proposalsFrom}>
                  {links(into.filter((e) => e.kind === "writes").map((e) => e.from))}
                </Row>
              )}
              {into.some((e) => e.kind === "tool") && (
                <Row label={messages.tools}>
                  {links(into.filter((e) => e.kind === "tool").map((e) => e.from))}
                </Row>
              )}
              <Row label={messages.readBy}>
                {links(
                  out.map((e) => e.to),
                  readLabel,
                )}
              </Row>
            </>
          )}
          {node.kind === "series" && (
            <Row label={messages.madeBy}>{links(into.map((e) => e.from))}</Row>
          )}
        </dl>
      </Section>
      {node.kind === "task" && node.task !== COVERS_TASK && canManage && (
        <SetupLink project={project} step="tasks">
          <FormattedMessage {...messages.editTask} />
        </SetupLink>
      )}
    </>
  );
}

/**
 * A processor step: its few settings (when, where it writes, its labels, its settings), which
 * admins edit in the draft, what needs attention when something does, and running it on every
 * item. The technical details (access, descriptor check, connection, recent jobs) are
 * superadmins'.
 */
function StepDetails(
  props: PipelineInspectorProps & { node: Extract<PipelineNode, { kind: "processor" }> },
) {
  const intl = useIntl();
  const { project, manifest, node, naming, editing } = props;
  const processors = useQuery(processorsQuery(project.id));
  const [runningAll, setRunningAll] = useState(false);
  const registration = processors.data?.find((p) => p.id === node.registration);
  const step = (editing?.steps ?? stepsOf(manifest)).find((s) => s.id === node.entry);
  const offered = step?.catalogEntry
    ? editing?.offers.find((o) => o.id === step.catalogEntry)?.parsed.descriptor
    : undefined;
  const descriptor =
    (node.registration ? naming.verified.get(node.registration) : undefined) ?? offered;
  const canRun =
    project.status === "active" && !!project.membership?.permissions.includes("jobs.run");
  const runnable =
    canRun &&
    registration?.status === "active" &&
    descriptor?.triggers.includes("manual") &&
    step !== undefined &&
    (registration.access === "per-job" || registration.holdsKey);
  const attention = naming.states ? attentionStates[node.state] : undefined;
  const superadmin = !!editing?.superadmin;
  // A chained processor: what it waits for, in one line (contracts 1.34.0).
  const waits =
    node.trigger === "on-upload" &&
    descriptor &&
    props.pipeline.edges.some((e) => e.to === node.id && e.kind === "ready")
      ? intl.formatMessage(waitsMessage, {
          inputs: waitingFor(descriptor, step)
            .map((wait) => inputText(intl, manifest, wait))
            .join(", "),
        })
      : undefined;
  return (
    <>
      {attention && (
        <Badge tone={STATE_TONES[node.state]} data-guide="pipeline-processor-state">
          <FormattedMessage {...stateMessages[node.state]} />
        </Badge>
      )}
      {waits && (
        <p className="text-sm text-fg-muted" data-guide="pipeline-step-waits">
          {waits}
        </p>
      )}
      {step && (
        <StepPanel
          step={step}
          descriptor={descriptor}
          manifest={manifest}
          naming={naming}
          editable={!!editing}
          anonymize={project.anonymize}
          onChange={(next) => editing?.change(next)}
          onRemove={() => editing?.remove(step.id)}
        />
      )}
      {runnable && descriptor && registration && (
        <div>
          <Button
            variant="secondary"
            onPress={() => setRunningAll(true)}
            data-guide="pipeline-run-all"
          >
            <Play aria-hidden />
            {runAllLabel(intl, descriptor)}
          </Button>
        </div>
      )}
      {runningAll && descriptor && registration && (
        <RunAllDialog
          project={project}
          manifest={manifest}
          processor={registration}
          descriptor={descriptor}
          onClose={() => setRunningAll(false)}
        />
      )}
      {superadmin && (
        <details className="flex flex-col gap-2.5" data-guide="pipeline-step-details">
          <summary className="text-xs font-semibold text-fg-muted uppercase">
            <FormattedMessage {...messages.details} />
          </summary>
          <ProcessorDetails {...props} node={node} />
        </details>
      )}
    </>
  );
}

/** The states worth showing a project admin: the ones that need something done. */
const attentionStates: Partial<Record<ProcessorState, true>> = {
  unregistered: true,
  untrusted: true,
  "needs-key": true,
  silent: true,
};

function ProcessorDetails(
  props: PipelineInspectorProps & { node: Extract<PipelineNode, { kind: "processor" }> },
) {
  const intl = useIntl();
  const { project, manifest, pipeline, node, naming } = props;
  const links = useLinks(props);
  const processors = useQuery(processorsQuery(project.id));
  const canManage =
    project.status === "active" && !!project.membership?.permissions.includes("processors.manage");
  const canRun =
    project.status === "active" && !!project.membership?.permissions.includes("jobs.run");
  const proposalRuns = useQuery({ ...proposalRunsQuery(project.id), enabled: canManage });
  const [runningAll, setRunningAll] = useState(false);
  const [registering, setRegistering] = useState(false);

  const registration = processors.data?.find((p) => p.id === node.registration);
  const descriptor = node.registration ? naming.verified.get(node.registration) : undefined;
  const entry = manifest?.processors?.find((e) => e.id === node.entry);
  const isActive = registration?.status === "active";

  const into = pipeline.edges.filter((e) => e.to === node.id);
  const out = pipeline.edges.filter((e) => e.from === node.id);
  const waits = into.some((e) => e.kind === "ready");

  // Runs: what starts it, in words.
  const runsText =
    node.trigger === "on-upload"
      ? waits && descriptor
        ? intl.formatMessage(waitsMessage, {
            inputs: waitingFor(descriptor, entry)
              .map((wait) => inputText(intl, manifest, wait))
              .join(", "),
          })
        : intl.formatMessage(messages.triggerOnUpload)
      : intl.formatMessage(
          node.trigger === "manual" ? messages.triggerManual : messages.triggerInteractive,
        );

  // Reads and writes, from the verified descriptor and the entry's bindings.
  const takes = descriptor && seriesTaken(descriptor, entry, manifest);
  const modalities = takes
    ? (manifest?.modalities ?? [])
        .filter((m) => takes({ plugin: m.plugin, modality: m.id }))
        .map((m) => modalityLabel(naming, m.id))
    : [];
  const unbound = descriptor
    ? descriptor.outputs.filter((o) => !entry?.outputs?.some((b) => b.output === o.id))
    : [];
  const writeLabel = (id: string, name: string) => {
    const target = pipeline.nodes.find((n) => n.node.id === id)?.node;
    if (target?.kind === "series")
      return intl.formatMessage(seriesWriteMessage, { modality: name });
    if (target?.kind !== "task" || !descriptor) return name;
    const outputs = (entry?.outputs ?? [])
      .filter((b) => b.task === target.task)
      .flatMap((b) => descriptor.outputs.find((o) => o.id === b.output) ?? []);
    const labels = outputs.flatMap((o) => (!isSeriesOutput(o) && o.labels) || []);
    return labels.length === 0
      ? name
      : intl.formatMessage(labelsMessage, {
          task: name,
          labels: intl.formatList(labels, { type: "conjunction" }),
        });
  };
  const readLabel = (id: string, name: string) => {
    const statuses = into.find((e) => e.from === id)?.statuses ?? [];
    return statuses.length === 0
      ? name
      : intl.formatMessage(readMessage, { name, statuses: statusesText(intl, statuses) });
  };

  const form = descriptor ? parameterForm(descriptor.parameters) : undefined;
  const runs = proposalRuns.data?.find((r) => r.entry === node.entry);
  const problems =
    isActive && descriptor && manifest
      ? entryProblems(descriptor, entry, manifest.tasks).filter((p) => p.code === "missing-labels")
      : [];
  const runnable =
    canRun &&
    isActive &&
    registration &&
    descriptor?.triggers.includes("manual") &&
    entry !== undefined &&
    (registration.access === "per-job" || registration.holdsKey);

  return (
    <>
      <div className="flex flex-wrap gap-1.5">
        <TriggerBadge trigger={node.trigger} />
        <AccessBadge access={node.access} />
        {naming.states && (
          <Badge tone={STATE_TONES[node.state]} data-guide="pipeline-processor-state">
            <FormattedMessage {...stateMessages[node.state]} />
          </Badge>
        )}
      </div>
      {descriptor?.description && <p className="text-sm text-fg-muted">{descriptor.description}</p>}
      {registration && isActive && <DescriptorCheck project={project} processor={registration} />}
      {canManage && registration && node.state === "needs-key" && (
        <ShareKey project={project} processor={registration} />
      )}
      {problems.map((problem) =>
        problem.code === "missing-labels" ? (
          <p key={problem.output} className="text-sm text-warn-fg">
            {entryProblemText(intl, problem)}
          </p>
        ) : null,
      )}

      <Section title={messages.runs} guide="pipeline-inspector-trigger" closed>
        <p className="text-sm">{runsText}</p>
        {node.trigger === "manual" && (
          <p className="text-sm text-fg-muted">{intl.formatMessage(messages.runOne)}</p>
        )}
      </Section>

      <Section title={messages.readsWrites} guide="pipeline-inspector-bindings">
        <dl className="flex flex-col">
          <Row label={messages.data}>
            <span className="text-sm">
              {descriptor
                ? intl.formatMessage(dataMessage, {
                    level: descriptor.inputs.level,
                    modalities: intl.formatList(
                      modalities.length > 0 ? modalities : descriptor.inputs.modalities,
                      { type: "disjunction" },
                    ),
                  })
                : intl.formatMessage(messages.unknown)}
            </span>
          </Row>
          {into.some((e) => e.kind === "ready" || e.kind === "reads") && (
            <Row label={messages.annotations}>
              {links(
                into.filter((e) => e.kind === "ready" || e.kind === "reads").map((e) => e.from),
                readLabel,
              )}
            </Row>
          )}
          <Row label={messages.writes}>
            {links(
              out.map((e) => e.to),
              writeLabel,
            )}
            {unbound.map((output) => (
              <span key={output.id} className="text-sm text-warn-fg">
                {intl.formatMessage(unboundMessage, { output: output.id })}
              </span>
            ))}
          </Row>
          <Row label={messages.sees}>
            <span className="text-sm">
              <FormattedMessage
                {...(node.access === "full-project" ? messages.seesFull : messages.seesPerJob)}
              />
            </span>
          </Row>
        </dl>
      </Section>

      {descriptor && form && (
        <Section title={messages.settings} guide="pipeline-inspector-settings" closed>
          {form.kind === "json" ? (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.jsonSettings} />
            </p>
          ) : form.fields.length === 0 ? (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.noSettings} />
            </p>
          ) : (
            <>
              <p className="text-xs text-fg-muted">
                <FormattedMessage {...messages.settingsHelp} />
              </p>
              <ul className="flex flex-col text-sm">
                {form.fields.map((field) => (
                  <li key={field.key} className="break-words">
                    {intl.formatMessage(fieldMessage, {
                      label: field.label,
                      value:
                        field.default === undefined
                          ? intl.formatMessage(messages.noDefault)
                          : Array.isArray(field.default)
                            ? field.default.join(", ")
                            : String(field.default),
                    })}
                  </li>
                ))}
              </ul>
            </>
          )}
        </Section>
      )}

      {canManage && registration && (
        <Section title={messages.readersSee} guide="pipeline-inspector-readers" closed>
          {runs && runs.runs.length >= 2 ? (
            <ProposalRuns project={project} runs={runs} schema={descriptor?.parameters} />
          ) : runs?.runs.length === 1 ? (
            <p className="text-sm">
              {intl.formatMessage(oneRunMessage, { proposals: runs.runs[0]?.proposals ?? 0 })}
            </p>
          ) : (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.noProposals} />
            </p>
          )}
        </Section>
      )}

      {registration && (
        <RecentJobs
          project={project}
          registration={registration.id}
          onShowJobs={props.onShowJobs}
        />
      )}

      <div className="flex flex-wrap gap-2 border-t border-line pt-3">
        {runnable && descriptor && (
          <Button
            variant="primary"
            onPress={() => setRunningAll(true)}
            data-guide="pipeline-run-all"
          >
            <Play aria-hidden />
            {runAllLabel(intl, descriptor)}
          </Button>
        )}
        {canManage && manifest && entry && !isActive && (
          <Button
            variant="primary"
            onPress={() => setRegistering(true)}
            data-guide="pipeline-register-entry"
          >
            <FormattedMessage {...messages.register} />
          </Button>
        )}
        {registration && canManage && (
          <Button onPress={props.onShowConnections} data-guide="pipeline-connection">
            <Plug aria-hidden />
            <FormattedMessage {...messages.connection} />
          </Button>
        )}
      </div>

      {runningAll && registration && descriptor && (
        <RunAllDialog
          project={project}
          manifest={manifest}
          processor={registration}
          descriptor={descriptor}
          onClose={() => setRunningAll(false)}
        />
      )}
      {registering && manifest && (
        <RegisterDialog
          projectId={project.id}
          manifest={manifest}
          processors={processors.data ?? []}
          entryId={node.entry}
          onClose={() => setRegistering(false)}
        />
      )}
    </>
  );
}

function RecentJobs({
  project,
  registration,
  onShowJobs,
}: {
  project: Project;
  registration: string;
  onShowJobs: (registration: string) => void;
}) {
  const jobs = useInfiniteQuery(jobsQuery(project.id, { processor: registration }, 5));
  const index = useQuery(projectIndexQuery(project.id));
  const items = jobs.data?.pages[0]?.items ?? [];
  return (
    <Section
      title={messages.recentJobs}
      guide="pipeline-inspector-jobs"
      closed
      aside={
        items.length > 0 && (
          <Button
            variant="ghost"
            className="h-6 px-1.5 text-xs"
            onPress={() => onShowJobs(registration)}
            data-guide="pipeline-all-jobs"
          >
            <FormattedMessage {...messages.allJobs} />
          </Button>
        )
      }
    >
      {items.length === 0 ? (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.noJobs} />
        </p>
      ) : (
        <ul className="flex flex-col">
          {items.map((job) => (
            <li
              key={job.id}
              className={cn(
                "flex min-w-0 items-center gap-2 border-b border-line py-1 text-sm last:border-b-0",
              )}
            >
              <JobStatusBadge status={job.status} />
              <span className="min-w-0 flex-1 wrap-break-word">
                <JobTargets job={job} index={index.data} />
              </span>
              <span className="shrink-0 text-xs text-fg-muted">
                <DateTime value={job.created} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
