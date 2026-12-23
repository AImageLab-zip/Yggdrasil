/**
 * Whose proposal a member sees (spec §10): a processor's annotation is named after the verified
 * descriptor of the registration that signed it (`OpenedAnnotation.signer`), with the version its
 * provenance states, never after the server's copy of the descriptor. Without a verified
 * descriptor the provenance names it: "Processor {entry} {version}". A registration the verified
 * log has removed is marked as such (YGG1 §6.2, review finding R1-L2): its earlier outputs still
 * verify, but whoever kept its key could have written them.
 */
import { useQueries, useQuery } from "@tanstack/react-query";
import type { AnnotationOrigin, ProcessorDescriptor } from "@yggdrasil/specs";
import { createContext, type ReactNode, useContext } from "react";
import { defineMessage, type IntlShape, useIntl } from "react-intl";
import { type OpenedAnnotation, originOf } from "../annotate/api.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { projectKeysQuery } from "../projects/data.ts";
import {
  descriptorCheckQuery,
  jobIdParametersQuery,
  type Processor,
  processorsQuery,
} from "./api.ts";
import { changedParameters, parseParameters, shortHash } from "./proposalRuns.ts";

export const processorLabel = defineMessage<{ id: string; version: string }>({
  id: "review.processor",
  defaultMessage: "Processor {id} {version}",
});

const namedLabel = defineMessage<{ name: string; version: string }>({
  id: "processors.proposalName",
  defaultMessage: "{name} {version}",
});

const datasetLabel = defineMessage<{ dataset: string }>({
  id: "processors.datasetName",
  defaultMessage: "Ground truth: {dataset}",
});

/** Who made an imported annotation, when and where (its payload's `origin`). */
const originLabel = defineMessage<{
  who: "author" | "algorithm" | "script" | "anAlgorithm" | "aScript" | "nobody";
  author: string;
  dated: "yes" | "no";
  date: string;
  system: string;
}>({
  id: "processors.originName",
  defaultMessage:
    "{who, select, author {{author}} algorithm {{author} (algorithm)} script {Loaded by a script of {author}} anAlgorithm {Algorithm} aScript {Loaded by a script} other {Author unknown}}{dated, select, yes {, {date}} other {}}, from {system}",
});

/** "Federico Rizzo, 2 November 2025, from Yggdrasil 3". */
export function originName(intl: IntlShape, origin: AnnotationOrigin): string {
  const named = origin.author !== undefined;
  const who =
    origin.authorKind === "algorithm"
      ? named
        ? "algorithm"
        : "anAlgorithm"
      : origin.authorKind === "import-script"
        ? named
          ? "script"
          : "aScript"
        : named
          ? "author"
          : "nobody";
  return intl.formatMessage(originLabel, {
    who,
    author: origin.author ?? "",
    dated: origin.created === undefined ? "no" : "yes",
    date: origin.created === undefined ? "" : formatDateTime(intl, origin.created, "long"),
    system: origin.system,
  });
}

const removedLabel = defineMessage<{ name: string }>({
  id: "processors.removedProposer",
  defaultMessage: "{name} (removed processor)",
});

const unverifiedName = defineMessage<{ entry: string }>({
  id: "processors.unverifiedName",
  defaultMessage: "Processor {entry} (unverified)",
});

const defaultParameters = defineMessage({
  id: "processors.runs.defaultParameters",
  defaultMessage: "Default parameters",
});

/**
 * A run's name: its parameters that differ from the defaults of `schema` (the descriptor's
 * `parameters`); undefined when `text`, their JSON, does not read.
 */
export function runName(
  intl: IntlShape,
  schema: Readonly<Record<string, unknown>> | undefined,
  text: string,
): string | undefined {
  const parameters = parseParameters(text);
  if (!parameters) return undefined;
  const changed = changedParameters(schema, parameters);
  return changed.length > 0 ? changed.join(" · ") : intl.formatMessage(defaultParameters);
}

/** The verified descriptors of a project's registrations, by registration ID. */
export function useVerifiedDescriptors(
  projectId: string,
  enabled = true,
): ReadonlyMap<string, ProcessorDescriptor> {
  const processors = useQuery({ ...processorsQuery(projectId), enabled });
  const checks = useQueries({
    queries: (enabled ? (processors.data ?? []) : []).map((processor) =>
      descriptorCheckQuery(projectId, processor),
    ),
  });
  const verified = new Map<string, ProcessorDescriptor>();
  (processors.data ?? []).forEach((processor, i) => {
    const check = checks[i]?.data;
    if (check?.status === "verified") verified.set(processor.id, check.descriptor);
  });
  return verified;
}

/**
 * Names registrations in lists, badges and dialogs (threat-model limit 11, closed):
 * the verified descriptor's name, or the manifest entry the server lists with a mark while the
 * descriptor does not check, never the server's copy of the descriptor alone.
 */
export function registeredName(
  intl: IntlShape,
  verified: ReadonlyMap<string, ProcessorDescriptor>,
  processor: Processor,
): string {
  return (
    verified.get(processor.id)?.name ??
    intl.formatMessage(unverifiedName, { entry: processor.processor })
  );
}

/** `registeredName` over the project's verified descriptors; `fallback` names a missing one. */
export function useRegisteredNames(
  projectId: string,
  enabled = true,
): (processor: Processor | undefined, fallback?: string) => string {
  const intl = useIntl();
  const verified = useVerifiedDescriptors(projectId, enabled);
  return (processor, fallback = "?") =>
    processor ? registeredName(intl, verified, processor) : fallback;
}

/** Verified descriptors by registration ID. */
type Verified = ReadonlyMap<string, ProcessorDescriptor>;

const VerifiedDescriptors = createContext<Verified>(new Map());
/** Registrations the verified log removed. */
const RemovedProcessors = createContext<ReadonlySet<string>>(new Set());

/** The verified descriptors of the project's processors, for the proposals below it. */
export function ProcessorNamesProvider({
  projectId,
  children,
}: {
  projectId: string;
  children: ReactNode;
}) {
  const processors = useQuery(processorsQuery(projectId));
  const checks = useQueries({
    queries: (processors.data ?? []).map((processor) => descriptorCheckQuery(projectId, processor)),
  });
  const verified = new Map<string, ProcessorDescriptor>();
  (processors.data ?? []).forEach((processor, i) => {
    const check = checks[i]?.data;
    if (check?.status === "verified") verified.set(processor.id, check.descriptor);
  });
  // Removed according to the log this browser verified, never the server's status column.
  const keys = useQuery(projectKeysQuery(projectId));
  const log = keys.data?.log;
  const removed = new Set<string>(
    log && "processors" in log ? log.processors.filter((p) => !p.active).map((p) => p.id) : [],
  );
  return (
    <VerifiedDescriptors.Provider value={verified}>
      <RemovedProcessors.Provider value={removed}>{children}</RemovedProcessors.Provider>
    </VerifiedDescriptors.Provider>
  );
}

/** The name of a processor annotation's author, from what `verified` holds. */
export function proposerName(
  intl: IntlShape,
  verified: Verified,
  annotation: Pick<OpenedAnnotation, "row" | "signer" | "payload" | "authorship">,
  removed: ReadonlySet<string> = new Set(),
): string {
  const { row, signer } = annotation;
  const actor = row.provenance.actor;
  // An imported annotation is its author's where it was made, or the dataset's; never the
  // importing member's (`ygg annotate`).
  const origin = originOf(annotation);
  if (origin) return originName(intl, origin);
  if (row.dataset) return intl.formatMessage(datasetLabel, { dataset: row.dataset });
  const descriptor = signer === undefined ? undefined : verified.get(signer);
  const name =
    actor.kind === "processor" && descriptor
      ? intl.formatMessage(namedLabel, { name: descriptor.name, version: actor.version })
      : intl.formatMessage(processorLabel, {
          id: actor.id,
          version: actor.kind === "processor" ? actor.version : "",
        });
  return signer !== undefined && removed.has(signer)
    ? intl.formatMessage(removedLabel, { name })
    : name;
}

/** `proposerName` with the descriptors of the nearest `ProcessorNamesProvider`. */
export function useProposerName(): (
  annotation: Pick<OpenedAnnotation, "row" | "signer" | "payload" | "authorship">,
) => string {
  const intl = useIntl();
  const verified = useContext(VerifiedDescriptors);
  const removed = useContext(RemovedProcessors);
  return (annotation) => proposerName(intl, verified, annotation, removed);
}

/**
 * Names the runs of a processor that `proposals` (one task's on one target) holds several of, by
 * the parameters of their jobs (`runName`); a run whose parameters do not open, by the hash its
 * results state. Undefined for a processor with one run here, whose name says enough.
 */
export function useRunNames(
  projectId: string,
  proposals: readonly Pick<OpenedAnnotation, "row" | "signer">[],
): (annotation: Pick<OpenedAnnotation, "row">) => string | undefined {
  const intl = useIntl();
  const verified = useContext(VerifiedDescriptors);
  const byProcessor = new Map<string, Map<string, (typeof proposals)[number]>>();
  for (const item of proposals) {
    const { actor, job } = item.row.provenance;
    if (actor.kind !== "processor" || !job) continue;
    const jobs = byProcessor.get(actor.id) ?? new Map();
    byProcessor.set(actor.id, jobs.set(job, item));
  }
  const several = [...byProcessor.values()].filter((jobs) => jobs.size > 1);
  const runs = several.flatMap((jobs) => [...jobs]);
  const opened = useQueries({
    queries: runs.map(([job]) => ({ ...jobIdParametersQuery(projectId, job), retry: false })),
  });
  const names = new Map<string, string>();
  runs.forEach(([job, { row, signer }], i) => {
    const { data, isPending } = opened[i] ?? { isPending: true };
    if (isPending) return;
    const descriptor = signer === undefined ? undefined : verified.get(signer);
    const hash = shortHash(row.provenance.parametersHash ?? "");
    const name =
      (data && runName(intl, descriptor?.parameters as Record<string, unknown>, data.text)) || hash;
    if (name) names.set(job, name);
  });
  return ({ row }) => (row.provenance.job ? names.get(row.provenance.job) : undefined);
}
