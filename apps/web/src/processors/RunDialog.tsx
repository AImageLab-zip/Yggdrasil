/**
 * A manual run (spec §10): a processor on the item open in the workspace, at the processor's
 * input level (the series, its study or its patient), with parameters from the descriptor's
 * schema. The page grants the inputs' keys and seals the parameters in the crypto worker
 * (`runJob`); the processor's proposals appear in the task panel once it finishes.
 *
 * Before the member confirms, the dialog shows what the job will receive (`jobScope`): the
 * inputs counted by kind, each verified in the worker to lie inside the target, and how many
 * listed objects did not verify and are left out.
 *
 * Only processors whose served descriptor checks against the record an admin signed are offered,
 * and their names, triggers, levels, modalities and parameters come from that verified
 * descriptor, never from the server's copy (review finding R1-M4).
 */
import {
  skipToken,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import type { Manifest, ProcessorDescriptor } from "@yggdrasil/specs";
import { Button, Dialog, Modal, Select, SelectItem } from "@yggdrasil/ui";
import { ToolAction } from "@yggdrasil/viewer-shell";
import { Cpu, Play, RotateCcw } from "lucide-react";
import { useMemo, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { KEYED } from "../crypto/keys.ts";
import type { ProjectIndex } from "../data/projectIndex.ts";
import { errorMessage } from "../errors.ts";
import type { Project } from "../projects/data.ts";
import { verifiedManifest } from "../projects/published.ts";
import { toasts } from "../toasts.ts";
import { studyName } from "../workspace/names.ts";
import { type Located, locate } from "../workspace/worklist.ts";
import {
  descriptorCheckQuery,
  jobIdParametersQuery,
  jobScope,
  type Processor,
  processorsQuery,
  runJob,
} from "./api.ts";
import { contactText } from "./Contact.tsx";
import { outputModalities, seriesTaken } from "./descriptor.ts";
import type { JobTarget } from "./inputs.ts";
import { MissingAnnotation } from "./inputs.ts";
import { ParametersForm } from "./ParametersForm.tsx";
import { initialValues, parameterForm, parameterProblems } from "./parameters.ts";
import { isSilent } from "./pipeline.ts";
import { inputText } from "./stacking.tsx";

const messages = defineMessages({
  open: { id: "processors.run.open", defaultMessage: "Run a processor" },
  title: { id: "processors.run.title", defaultMessage: "Run a processor" },
  processor: { id: "processors.run.processor", defaultMessage: "Processor" },
  none: {
    id: "processors.run.none",
    defaultMessage: "No manual processors for this item.",
  },
  run: { id: "processors.run.submit", defaultMessage: "Run" },
  cancel: { id: "processors.run.cancel", defaultMessage: "Cancel" },
  queued: { id: "processors.run.queued", defaultMessage: "Job queued" },
  queuedText: {
    id: "processors.run.queuedText",
    defaultMessage: "Proposals appear in the task panel when done.",
  },
  missing: {
    id: "processors.run.missing",
    defaultMessage: "Fix the parameters first.",
  },
  viewJob: { id: "processors.run.viewJob", defaultMessage: "View job" },
});

const silentMessage = defineMessage<{ contact: string }>({
  id: "processors.run.silent",
  defaultMessage: "Not picking up jobs ({contact}): the job waits until it runs again.",
});
const targetMessage = defineMessage<{ name: string }>({
  id: "processors.run.target",
  defaultMessage: "On {name}",
});
const scopeMessage = defineMessage<{ parts: string }>({
  id: "processors.run.scope",
  defaultMessage: "The job receives {parts}.",
});
const scopeNothing = defineMessage({
  id: "processors.run.scopeNothing",
  defaultMessage: "No inputs.",
});
const scopeParts = {
  patient: defineMessage<{ count: number }>({
    id: "processors.run.scopePatients",
    defaultMessage: "{count, plural, one {# patient} other {# patients}}",
  }),
  study: defineMessage<{ count: number }>({
    id: "processors.run.scopeStudies",
    defaultMessage: "{count, plural, one {# study} other {# studies}}",
  }),
  series: defineMessage<{ count: number }>({
    id: "processors.run.scopeSeries",
    defaultMessage: "{count} series",
  }),
  asset: defineMessage<{ count: number }>({
    id: "processors.run.scopeAssets",
    defaultMessage: "{count, plural, one {# image} other {# images}}",
  }),
  annotation: defineMessage<{ count: number }>({
    id: "processors.run.scopeAnnotations",
    defaultMessage: "{count, plural, one {# annotation} other {# annotations}}",
  }),
};
/** The kinds a scope counts, in the order the sentence names them. */
const SCOPE_KINDS = ["patient", "study", "series", "asset", "annotation"] as const;

const scopeLoading = defineMessage({
  id: "processors.run.scopeLoading",
  defaultMessage: "Checking inputs…",
});
const leftOutMessage = defineMessage<{ count: number }>({
  id: "processors.run.leftOut",
  defaultMessage:
    "{count, plural, one {# object} other {# objects}} failed verification and {count, plural, one {is} other {are}} left out.",
});
const missingAnnotationMessage = defineMessage<{ inputs: string }>({
  id: "processors.run.missingAnnotation",
  defaultMessage: "Needs {inputs} first.",
});
const waitingMessage = defineMessage<{ inputs: string }>({
  id: "processors.run.waiting",
  defaultMessage: "Waiting for: {inputs}. Starts automatically.",
});

/**
 * Why a job cannot run yet: what the processor reads that the target lacks. An automatic
 * processor (stacked, contracts 1.34.0) is waiting, not failing: it starts by itself.
 */
function missingText(
  intl: ReturnType<typeof useIntl>,
  manifest: Manifest | undefined,
  processor: Processor | undefined,
  missing: MissingAnnotation,
): string {
  const inputs = inputText(intl, manifest, {
    type: missing.type,
    task: missing.task,
    statuses: missing.statuses,
  });
  const automatic =
    manifest?.processors?.find((e) => e.id === processor?.processor)?.trigger === "on-upload";
  return intl.formatMessage(automatic ? waitingMessage : missingAnnotationMessage, { inputs });
}

/** The processor's target among the open item and its ancestors, if it can run on them. */
/** What a job receives, naming only the kinds it receives ("1 series and 33 assets"). */
function scopeSentence(
  intl: ReturnType<typeof useIntl>,
  counts: Readonly<Record<(typeof SCOPE_KINDS)[number], number>>,
): string {
  const parts = SCOPE_KINDS.filter((kind) => counts[kind] > 0).map((kind) =>
    intl.formatMessage(scopeParts[kind], { count: counts[kind] }),
  );
  return parts.length === 0
    ? intl.formatMessage(scopeNothing)
    : intl.formatMessage(scopeMessage, { parts: intl.formatList(parts, { type: "conjunction" }) });
}

/**
 * The target a processor takes for the open item, if any: a series its step takes
 * (`seriesTaken`), or the study or patient, which must hold one when the step's results belong to
 * some modality entries.
 */
export function targetOf(
  { processor, descriptor }: Runnable,
  located: Located,
  manifest: Manifest | undefined,
  index: ProjectIndex | undefined,
): JobTarget | undefined {
  const { level } = descriptor.inputs;
  const step = manifest?.processors?.find((entry) => entry.id === processor.processor);
  const takes = seriesTaken(descriptor, step, manifest);
  if (level === "series") {
    const { series } = located;
    return series && takes(series) ? { kind: "series", id: series.id } : undefined;
  }
  const item = level === "study" ? located.study : located.patient;
  if (!item) return undefined;
  if (outputModalities(step, manifest)) {
    const studies = level === "study" ? [item] : (index?.studiesOf(item.id) ?? []);
    if (!studies.some((study) => index?.seriesOf(study.id).some(takes))) return undefined;
  }
  return { kind: level, id: item.id };
}

/** A registered processor with the descriptor its signed record verifies. */
export interface Runnable {
  readonly processor: Processor;
  readonly descriptor: ProcessorDescriptor;
}

/**
 * Processors a member may run by hand: registered, enabled and keyed, with a verified descriptor
 * (`verified`, by registration ID) that supports manual runs.
 */
export function manualProcessors(
  processors: readonly Processor[],
  manifest: Manifest | undefined,
  verified: ReadonlyMap<string, ProcessorDescriptor>,
): Runnable[] {
  const entries = new Set((manifest?.processors ?? []).map((entry) => entry.id));
  return processors.flatMap((processor) => {
    const descriptor = verified.get(processor.id);
    return descriptor &&
      processor.status === "active" &&
      entries.has(processor.processor) &&
      descriptor.triggers.includes("manual") &&
      (processor.access === "per-job" || processor.holdsKey)
      ? [{ processor, descriptor }]
      : [];
  });
}

function RunDialog({
  project,
  manifest,
  located,
  index,
  processors,
  initial,
  onClose,
}: {
  project: Project;
  manifest: Manifest | undefined;
  located: Located;
  index: ProjectIndex | undefined;
  processors: readonly Runnable[];
  /** The first processor's parameters to start from (Run again: the failed job's). */
  initial?: Record<string, unknown> | undefined;
  onClose: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const router = useRouter();
  const [chosen, setChosen] = useState(processors[0]?.processor.id);
  const runnable = processors.find((p) => p.processor.id === chosen);
  const processor = runnable?.processor;
  const descriptor = runnable?.descriptor;
  const form = useMemo(() => parameterForm(descriptor?.parameters), [descriptor]);
  const [values, setValues] = useState<Record<string, unknown>>(
    () => initial ?? initialValues(form),
  );
  const [jsonValid, setJsonValid] = useState(true);
  const [tried, setTried] = useState(false);
  const problems = parameterProblems(form, values);
  const target = runnable && targetOf(runnable, located, manifest, index);
  // The target as a path from its patient: "CT-0004 › Baseline › ct".
  const name = [
    located.patient?.meta.pseudonym,
    target && target.kind !== "patient" && located.study ? studyName(located.study) : undefined,
    target?.kind === "series"
      ? (located.series?.meta.description ?? located.series?.modality)
      : undefined,
  ]
    .filter((part) => part !== undefined && part !== "")
    .join(" › ");

  const scope = useQuery({
    queryKey: [...KEYED, project.id, "jobs", "scope", processor?.id, target?.kind, target?.id],
    queryFn: () => {
      if (!processor || !target) throw new Error("nothing to run");
      return jobScope(queryClient, project.id, processor, [target]);
    },
    enabled: Boolean(processor && target),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });

  const run = useMutation({
    mutationFn: () => {
      if (!processor || !target || !scope.data) throw new Error("nothing to run");
      return runJob(queryClient, project.id, processor, [target], values, scope.data);
    },
    onSuccess: (job) => {
      // The workspace's processor light shows it at once, not at its next poll.
      void queryClient.invalidateQueries({ queryKey: ["projects", project.id, "jobs", "list"] });
      toasts.add(
        {
          title: intl.formatMessage(messages.queued),
          description: intl.formatMessage(messages.queuedText),
          tone: "ok",
          action: {
            label: intl.formatMessage(messages.viewJob),
            onAction: () =>
              void router.navigate({
                to: "/projects/$projectId/processors",
                params: { projectId: project.id },
                search: { view: "jobs", job: job.id },
              }),
          },
        },
        { timeout: 8000 },
      );
      onClose();
    },
  });

  const submit = () => {
    setTried(true);
    if (problems.size > 0 || !jsonValid) return;
    run.mutate();
  };

  return (
    <Modal isOpen onOpenChange={(open) => !open && onClose()} data-guide="run-dialog">
      <Dialog title={intl.formatMessage(messages.title)} className="max-w-lg">
        <div className="flex flex-col gap-4">
          <Select
            label={intl.formatMessage(messages.processor)}
            value={chosen ?? null}
            onChange={(key) => {
              const next = processors.find((p) => p.processor.id === key);
              setChosen(next?.processor.id);
              setValues(initialValues(parameterForm(next?.descriptor.parameters)));
              setTried(false);
            }}
            data-guide="run-processor"
          >
            {processors.map((p) => (
              <SelectItem key={p.processor.id} id={p.processor.id}>
                {p.descriptor.name}
              </SelectItem>
            ))}
          </Select>
          {target ? (
            <p className="text-sm" data-guide="run-target">
              <FormattedMessage {...targetMessage} values={{ name }} />
            </p>
          ) : (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.none} />
            </p>
          )}
          {processor && isSilent(processor) && (
            <p className="text-sm text-warn-fg" data-guide="run-silent">
              {intl.formatMessage(silentMessage, { contact: contactText(intl, processor) })}
            </p>
          )}
          {target && (
            <div className="flex flex-col gap-1 text-sm" data-guide="run-scope">
              {scope.data ? (
                <p>{scopeSentence(intl, scope.data.counts)}</p>
              ) : scope.error ? (
                <p role="alert" className="text-error-fg" data-guide="run-scope-error">
                  {scope.error instanceof MissingAnnotation
                    ? missingText(intl, manifest, processor, scope.error)
                    : errorMessage(intl, scope.error)}
                </p>
              ) : (
                <p className="text-fg-muted">
                  <FormattedMessage {...scopeLoading} />
                </p>
              )}
              {scope.data && scope.data.leftOut.length > 0 && (
                <p role="alert" className="text-error-fg" data-guide="run-scope-left-out">
                  <FormattedMessage
                    {...leftOutMessage}
                    values={{ count: scope.data.leftOut.length }}
                  />
                </p>
              )}
            </div>
          )}
          <ParametersForm
            key={processor?.id}
            form={form}
            values={values}
            onChange={setValues}
            problems={problems}
            showProblems={tried}
            onJsonValid={setJsonValid}
          />
          {tried && (problems.size > 0 || !jsonValid) && (
            <p role="alert" className="text-sm text-error-fg">
              <FormattedMessage {...messages.missing} />
            </p>
          )}
          {run.error && (
            <p role="alert" className="text-sm text-error-fg" data-guide="run-error">
              {run.error instanceof MissingAnnotation
                ? missingText(intl, manifest, processor, run.error)
                : errorMessage(intl, run.error)}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onPress={onClose}>
              <FormattedMessage {...messages.cancel} />
            </Button>
            <Button
              variant="primary"
              isDisabled={!target || !scope.data}
              isPending={run.isPending}
              onPress={submit}
              data-guide="run-submit"
            >
              <Play aria-hidden />
              <FormattedMessage {...messages.run} />
            </Button>
          </div>
        </div>
      </Dialog>
    </Modal>
  );
}

const rerunMessages = defineMessages({
  open: { id: "processors.rerun.open", defaultMessage: "Run again" },
  loading: { id: "processors.rerun.loading", defaultMessage: "Preparing the run…" },
  cannot: {
    id: "processors.rerun.cannot",
    defaultMessage: "This processor can no longer run on this item.",
  },
  close: { id: "processors.rerun.close", defaultMessage: "Close" },
});

/** A job's parameters as values for the run form; none for a job without parameters. */
export function parametersOf(text: string): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The run dialog for a job again: same processor, same target, its parameters filled in, once
 * the processor, its verified descriptor, the manifest and the parameters are read.
 */
function Rerun({
  project,
  processorId,
  jobId,
  targetId,
  index,
  onClose,
}: {
  project: Project;
  processorId: string;
  jobId: string;
  targetId: string;
  index: ProjectIndex;
  onClose: () => void;
}) {
  const intl = useIntl();
  const processors = useQuery(processorsQuery(project.id));
  const processor = processors.data?.find((p) => p.id === processorId);
  const check = useQuery(
    processor
      ? descriptorCheckQuery(project.id, processor)
      : { queryKey: [...KEYED, project.id, "processors", processorId, "none"], queryFn: skipToken },
  );
  const manifest = useQuery({
    queryKey: [...KEYED, project.id, "manifest", "verified"],
    queryFn: ({ client }) => verifiedManifest(client, project.id),
  });
  const parameters = useQuery(jobIdParametersQuery(project.id, jobId));
  const located = locate(index, targetId);
  const verified = new Map<string, ProcessorDescriptor>();
  if (processor && check.data?.status === "verified")
    verified.set(processor.id, check.data.descriptor);
  const loaded =
    processors.data !== undefined &&
    manifest.data !== undefined &&
    (parameters.data !== undefined || parameters.isError) &&
    (processor === undefined || check.data !== undefined || check.isError);
  const runnable =
    loaded && processors.data
      ? manualProcessors(processors.data, manifest.data as Manifest, verified).filter(
          (p) =>
            p.processor.id === processorId &&
            targetOf(p, located, manifest.data as Manifest, index) !== undefined,
        )
      : [];
  if (loaded && runnable.length > 0) {
    return (
      <RunDialog
        project={project}
        manifest={manifest.data as Manifest}
        located={located}
        index={index}
        processors={runnable}
        initial={parameters.data ? parametersOf(parameters.data.text) : undefined}
        onClose={onClose}
      />
    );
  }
  return (
    <Modal isOpen onOpenChange={(open) => !open && onClose()} data-guide="rerun-dialog">
      <Dialog title={intl.formatMessage(messages.title)} className="max-w-lg">
        <div className="flex flex-col gap-4">
          {loaded ? (
            <p role="alert" className="text-sm">
              <FormattedMessage {...rerunMessages.cannot} />
            </p>
          ) : (
            <p role="status" className="text-sm text-fg-muted">
              <FormattedMessage {...rerunMessages.loading} />
            </p>
          )}
          <div className="flex justify-end">
            <Button variant="ghost" onPress={onClose}>
              <FormattedMessage {...rerunMessages.close} />
            </Button>
          </div>
        </div>
      </Dialog>
    </Modal>
  );
}

/**
 * "Run again" for a job that did not succeed, by a member who runs jobs: the run dialog on the
 * job's one target with its processor and parameters. Nothing for a job of several targets.
 */
export function RerunButton({
  project,
  job,
  index,
}: {
  project: Project;
  job: {
    readonly id: string;
    readonly processor: string;
    readonly targets: readonly { id: string }[];
  };
  index: ProjectIndex | undefined;
}) {
  const [open, setOpen] = useState(false);
  const canRun =
    project.status === "active" && !!project.membership?.permissions.includes("jobs.run");
  const [target] = job.targets;
  if (!canRun || !index || !target || job.targets.length !== 1) return null;
  return (
    <>
      <Button variant="ghost" onPress={() => setOpen(true)} data-guide="job-rerun">
        <RotateCcw aria-hidden />
        <FormattedMessage {...rerunMessages.open} />
      </Button>
      {open && (
        <Rerun
          project={project}
          processorId={job.processor}
          jobId={job.id}
          targetId={target.id}
          index={index}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** The workspace's "Run a processor" button, for members who run jobs, when one applies. */
export function RunProcessorButton({
  project,
  manifest,
  located,
  index,
  iconOnly = false,
}: {
  project: Project;
  manifest: Manifest | undefined;
  located: Located;
  index: ProjectIndex | undefined;
  /** An icon, its name in a tooltip (the workspace's top bar). */
  iconOnly?: boolean;
}) {
  const intl = useIntl();
  const canRun =
    project.status === "active" && !!project.membership?.permissions.includes("jobs.run");
  const processors = useQuery({ ...processorsQuery(project.id), enabled: canRun });
  const checks = useQueries({
    queries: (processors.data ?? []).map((processor) => ({
      ...descriptorCheckQuery(project.id, processor),
      enabled: canRun,
    })),
  });
  const verified = new Map<string, ProcessorDescriptor>();
  (processors.data ?? []).forEach((processor, i) => {
    const check = checks[i]?.data;
    if (check?.status === "verified") verified.set(processor.id, check.descriptor);
  });
  const [open, setOpen] = useState(false);
  // Whether each processor picks up jobs is read again on opening: the list may be old.
  const openDialog = () => {
    setOpen(true);
    void processors.refetch();
  };
  const runnable = manualProcessors(processors.data ?? [], manifest, verified).filter(
    (p) => targetOf(p, located, manifest, index) !== undefined,
  );
  if (!canRun || runnable.length === 0) return null;
  return (
    <>
      {iconOnly ? (
        <ToolAction
          icon={Cpu}
          label={intl.formatMessage(messages.open)}
          onPress={openDialog}
          data-guide="run-processor-open"
        />
      ) : (
        <Button
          onPress={openDialog}
          data-guide="run-processor-open"
          aria-label={intl.formatMessage(messages.open)}
        >
          <Cpu aria-hidden />
          <span className="max-md:hidden">
            <FormattedMessage {...messages.open} />
          </span>
        </Button>
      )}
      {open && (
        <RunDialog
          project={project}
          manifest={manifest}
          located={located}
          index={index}
          processors={runnable}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
