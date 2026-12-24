/**
 * A project's processors (spec §10): the manifest's processor entries and their registrations,
 * with the admins' actions on them. Registering signs a `processor` record; a new token replaces
 * the old one at once; revoking stops a processor and cancels its open jobs; removing signs its
 * removal from the log, which for full-project access rotates the project key.
 *
 * Each registration's served descriptor is checked against the record an admin signed for it:
 * a mismatch is shown as an alert, and such a processor cannot run.
 *
 * Each processor shows its place in the chain in one line: the data it reads, its inputs' tasks
 * with the processors that write them (stacked processors, contracts 1.34.0), and what it
 * writes; an automatic one that reads annotations says what it waits for.
 *
 * Below them, the processors the installation's catalog offers, which admins add to the
 * manifest in the setup wizard's Processors step.
 */

import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Manifest } from "@yggdrasil/specs";
import { Badge, Button, Dialog, EmptyState, Modal, Select, SelectItem } from "@yggdrasil/ui";
import { Plus, ShieldAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import type { Project } from "../projects/data.ts";
import { useEncryption, waitsForPeople } from "../projects/encryption.ts";
import {
  descriptorCheckQuery,
  jobIdParametersQuery,
  offerProposalRun,
  type Processor,
  type ProcessorProposalRuns,
  processorsQuery,
  proposalRunsQuery,
  removeProcessor,
  revoke,
  rotateToken,
  shareKey,
} from "./api.ts";
import { DescriptorDetails, DetailsDisclosure } from "./CatalogDetails.tsx";
import { ContactBadge } from "./Contact.tsx";
import { offeredProcessorsQuery } from "./catalog.ts";
import { entryProblems, requiredInputs } from "./descriptor.ts";
import { registeredName, runName, useRegisteredNames, useVerifiedDescriptors } from "./names.tsx";
import { AccessBadge, TriggerBadge } from "./ProcessorBadges.tsx";
import { shortHash } from "./proposalRuns.ts";
import {
  entryProblemText,
  RegisterDialog,
  TokenNotice,
  useProjectRoot,
} from "./RegisterDialog.tsx";
import { RunAllDialog, runAllLabel } from "./RunAllDialog.tsx";
import type { Runnable } from "./RunDialog.tsx";
import { ProcessorChain, waitingText } from "./stacking.tsx";
import { chainPendingQuery, waitingFor } from "./trigger.ts";

const messages = defineMessages({
  title: { id: "processors.panel.title", defaultMessage: "Processors" },
  intro: {
    id: "processors.panel.intro",
    defaultMessage: "External programs that write proposals.",
  },
  none: { id: "processors.panel.none", defaultMessage: "No processors registered." },
  noneNext: {
    id: "processors.panel.noneNext",
    defaultMessage: "Add an entry in Settings, then register it.",
  },
  noneMember: {
    id: "processors.panel.noneMember",
    defaultMessage: "The project's admins add and register them.",
  },
  register: { id: "processors.panel.register", defaultMessage: "Register a processor" },
  registerEntry: { id: "processors.panel.registerEntry", defaultMessage: "Register" },
  awaiting: { id: "processors.panel.awaiting", defaultMessage: "Not registered" },
  active: { id: "processors.panel.active", defaultMessage: "Active" },
  notInManifest: {
    id: "processors.panel.notInManifest",
    defaultMessage: "No longer in the manifest",
  },
  noKey: {
    id: "processors.panel.noKey",
    defaultMessage: "Lacks the current key: jobs refused.",
  },
  shareKey: { id: "processors.panel.shareKey", defaultMessage: "Share the project key" },
  newToken: { id: "processors.panel.newToken", defaultMessage: "New token" },
  revoke: { id: "processors.panel.revoke", defaultMessage: "Revoke" },
  remove: { id: "processors.panel.remove", defaultMessage: "Remove" },
  cancel: { id: "processors.panel.cancel", defaultMessage: "Cancel" },
  done: { id: "processors.panel.done", defaultMessage: "Done" },
  newTokenText: {
    id: "processors.panel.newTokenText",
    defaultMessage: "The current token stops working now.",
  },
  revokeText: {
    id: "processors.panel.revokeText",
    defaultMessage: "Stops now and cancels open jobs. Final.",
  },
  removeText: {
    id: "processors.panel.removeText",
    defaultMessage: "Removes and revokes it. Proposals stay.",
  },
  removeFullText: {
    id: "processors.panel.removeFullText",
    defaultMessage: "Removes it and rotates the project key. Proposals stay.",
  },
  loading: { id: "processors.panel.loading", defaultMessage: "Loading the processors…" },
  descriptorMismatch: {
    id: "processors.panel.descriptorMismatch",
    defaultMessage: "Descriptor not the one signed. Can't run; tell an admin.",
  },
  catalogTitle: { id: "processors.catalog.title", defaultMessage: "Offered by this installation" },
  catalogText: {
    id: "processors.catalog.text",
    defaultMessage: "Offered by this installation. Add in Settings, then register.",
  },
  catalogWizard: {
    id: "processors.catalog.wizard",
    defaultMessage: "Add in Settings",
  },
  descriptorUnverified: {
    id: "processors.panel.descriptorUnverified",
    defaultMessage: "Unverifiable registration. Can't run; re-register.",
  },
});

const describedMessage = defineMessage<{ name: string; version: string }>({
  id: "processors.panel.described",
  defaultMessage: "{name} {version}",
});
const entryMessage = defineMessage<{ id: string }>({
  id: "processors.panel.entry",
  defaultMessage: "Entry {id}",
});
const titleMessage = defineMessage<{ action: string; name: string }>({
  id: "processors.panel.actionTitle",
  defaultMessage: "{action}: {name}",
});

const runMessages = defineMessages({
  label: { id: "processors.runs.label", defaultMessage: "Proposals offered to readers" },
  help: {
    id: "processors.runs.help",
    defaultMessage:
      "Readers see this run and those they started; admins, statistics and releases see all.",
  },
});
const runMessage = defineMessage<{ parameters: string; proposals: number }>({
  id: "processors.runs.run",
  defaultMessage: "{parameters} ({proposals, plural, one {# proposal} other {# proposals}})",
});
const firstRunMessage = defineMessage<{ parameters: string; proposals: number }>({
  id: "processors.runs.firstRun",
  defaultMessage:
    "{parameters}, first run ({proposals, plural, one {# proposal} other {# proposals}})",
});

type Action = { kind: "token" | "revoke" | "remove"; processor: Processor };

/** The installation's catalog: what it offers, with a way to add it for admins. */
export function CatalogList(_: { project: Project; canManage: boolean }) {
  const intl = useIntl();
  const offered = useQuery(offeredProcessorsQuery);
  const entries = offered.data ?? [];
  if (entries.length === 0) return null;
  return (
    <section
      className="flex flex-col gap-2"
      aria-labelledby="processors-catalog"
      data-guide="processors-catalog"
    >
      <h3 id="processors-catalog" className="text-base font-semibold">
        <FormattedMessage {...messages.catalogTitle} />
      </h3>
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...messages.catalogText} />
      </p>
      <ul className="flex flex-col gap-2">
        {entries.map((entry) => {
          const { descriptor } = entry.parsed;
          return (
            <Row key={entry.id} guide="processors-catalog-entry">
              <span className="min-w-0 flex-1 font-medium">
                {intl.formatMessage(describedMessage, {
                  name: descriptor.name,
                  version: descriptor.version,
                })}
              </span>
              <AccessBadge access={descriptor.access} />
              <DetailsDisclosure>
                <DescriptorDetails
                  descriptor={descriptor}
                  sha256={entry.parsed.sha256}
                  image={entry.image}
                  note={entry.note}
                />
              </DetailsDisclosure>
            </Row>
          );
        })}
      </ul>
    </section>
  );
}

function ActionDialog({
  project,
  action,
  onClose,
}: {
  project: Project;
  action: Action;
  onClose: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { processor, kind } = action;
  const run = useMutation({
    mutationFn: async (): Promise<string | null> => {
      if (kind === "token") return rotateToken(queryClient, project.id, processor.id);
      if (kind === "revoke") await revoke(queryClient, project.id, processor.id);
      else await removeProcessor(queryClient, project.id, processor.id);
      return null;
    },
    onSuccess: (token) => {
      if (token === null) onClose();
    },
  });
  const label = {
    token: messages.newToken,
    revoke: messages.revoke,
    remove: messages.remove,
  }[kind];
  const text = {
    token: messages.newTokenText,
    revoke: messages.revokeText,
    remove: processor.access === "full-project" ? messages.removeFullText : messages.removeText,
  }[kind];
  const name = useRegisteredNames(project.id)(processor);
  const root = useProjectRoot(project.id);
  return (
    <Modal
      isOpen
      onOpenChange={(open) => !open && onClose()}
      data-guide={`processor-${kind}-dialog`}
    >
      <Dialog
        title={intl.formatMessage(titleMessage, { action: intl.formatMessage(label), name })}
        role="alertdialog"
      >
        {typeof run.data === "string" ? (
          <>
            <TokenNotice processorId={processor.id} token={run.data} root={root} />
            <div className="flex justify-end">
              <Button variant="primary" onPress={onClose} data-guide="processor-token-done">
                <FormattedMessage {...messages.done} />
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm">
              <FormattedMessage {...text} />
            </p>
            {run.error && (
              <p role="alert" className="text-sm text-error-fg">
                {errorMessage(intl, run.error)}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onPress={onClose}>
                <FormattedMessage {...messages.cancel} />
              </Button>
              <Button
                variant={kind === "token" ? "primary" : "danger"}
                onPress={() => run.mutate()}
                isPending={run.isPending}
                data-guide={`processor-${kind}-confirm`}
              >
                <FormattedMessage {...label} />
              </Button>
            </div>
          </>
        )}
      </Dialog>
    </Modal>
  );
}

/** The select's key of the untagged run (jobs created without a run tag), whose tag is empty. */
const UNTAGGED = "untagged";
const keyOf = (run: string) => run || UNTAGGED;

/**
 * Which of a processor's runs (the parameters it wrote results with) readers are offered the
 * proposals of, for admins; nothing for fewer than two runs. Each run is named by its parameters,
 * opened from its latest job, that differ from the descriptor's defaults.
 */
export function ProposalRuns({
  project,
  runs,
  schema,
}: {
  project: Project;
  runs: ProcessorProposalRuns;
  schema: Readonly<Record<string, unknown>> | undefined;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const opened = useQueries({
    queries: runs.runs.map((run) => ({
      ...jobIdParametersQuery(project.id, run.job ?? ""),
      enabled: run.job !== null,
    })),
  });
  const offer = useMutation({
    mutationFn: (hash: string | null) =>
      offerProposalRun(queryClient, project.id, runs.entry, hash),
  });
  if (runs.runs.length < 2) return null;
  const current = runs.offered ?? runs.default;
  const items = runs.runs.map((run, i) => {
    const text = opened[i]?.data?.text;
    const name =
      (text === undefined ? undefined : runName(intl, schema, text)) ?? (shortHash(run.run) || "–");
    const values = { parameters: name, proposals: run.proposals };
    return {
      id: keyOf(run.run),
      name: intl.formatMessage(run.run === runs.default ? firstRunMessage : runMessage, values),
    };
  });
  return (
    <div className="flex basis-full flex-col gap-1" data-guide="processor-proposal-runs">
      <Select
        label={intl.formatMessage(runMessages.label)}
        description={intl.formatMessage(runMessages.help)}
        items={items}
        selectedKey={current === null ? null : keyOf(current)}
        onSelectionChange={(key) => {
          if (typeof key !== "string") return;
          const run = key === UNTAGGED ? "" : key;
          if (run === current) return;
          // The default run is offered as the default, so it follows a change of the default.
          offer.mutate(run === runs.default ? null : run);
        }}
        isDisabled={offer.isPending}
        data-guide="processor-proposal-run"
      >
        {(item) => <SelectItem id={item.id}>{item.name}</SelectItem>}
      </Select>
      {offer.error && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, offer.error)}
        </p>
      )}
    </div>
  );
}

function Row({ children, guide }: { children: ReactNode; guide: string }) {
  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-control border border-line p-3"
      data-guide={guide}
    >
      {children}
    </li>
  );
}

/** The alert of a processor whose served descriptor does not check against its signed record. */
export function DescriptorCheck({
  project,
  processor,
}: {
  project: Project;
  processor: Processor;
}) {
  const check = useQuery(descriptorCheckQuery(project.id, processor));
  const status = check.data?.status;
  if (status !== "mismatch" && status !== "unverified") return null;
  return (
    <p
      role="alert"
      className={`flex basis-full items-center gap-2 text-sm ${status === "mismatch" ? "text-error-fg" : "text-warn-fg"}`}
      data-guide="processor-descriptor-alert"
    >
      <ShieldAlert aria-hidden className="size-4 shrink-0" />
      <FormattedMessage
        {...(status === "mismatch" ? messages.descriptorMismatch : messages.descriptorUnverified)}
      />
    </p>
  );
}

/** Giving a processor the project key, which only an end-to-end encrypted project's admin does. */
export function ShareKey({ project, processor }: { project: Project; processor: Processor }) {
  const waits = waitsForPeople(useEncryption(project));
  const intl = useIntl();
  const queryClient = useQueryClient();
  const share = useMutation({ mutationFn: () => shareKey(queryClient, project.id, processor.id) });
  if (!waits) return null;
  return (
    <div className="flex basis-full flex-wrap items-center gap-2 text-sm text-warn-fg">
      <ShieldAlert aria-hidden className="size-4" />
      <FormattedMessage {...messages.noKey} />
      <Button
        onPress={() => share.mutate()}
        isPending={share.isPending}
        data-guide="processor-share-key"
      >
        <FormattedMessage {...messages.shareKey} />
      </Button>
      {share.error && (
        <span role="alert" className="text-error-fg">
          {errorMessage(intl, share.error)}
        </span>
      )}
    </div>
  );
}

const waitsMessage = defineMessage<{ inputs: string }>({
  id: "processors.panel.waits",
  defaultMessage: "Starts once a target has {inputs}.",
});

const chainPendingMessage = defineMessage<{ count: number }>({
  id: "processors.chainPending",
  defaultMessage:
    "{count, plural, one {# derived series waits} other {# derived series wait}} for someone authorized to open the workspace.",
});

export function ProcessorsPanel({
  project,
  manifest,
  catalog = true,
}: {
  project: Project;
  manifest: Manifest | undefined;
  /** Whether to list the installation's catalog (the wizard's step lists it itself). */
  catalog?: boolean;
}) {
  const intl = useIntl();
  const processors = useQuery(processorsQuery(project.id));
  // Derived series whose on-upload processors no member's browser has started yet (§39).
  const chainPending = useQuery(chainPendingQuery(project.id));
  const verifiedDescriptors = useVerifiedDescriptors(project.id);
  const canManage =
    project.status === "active" && !!project.membership?.permissions.includes("processors.manage");
  const proposalRuns = useQuery({ ...proposalRunsQuery(project.id), enabled: canManage });
  const [registering, setRegistering] = useState<{ entryId?: string } | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [runningAll, setRunningAll] = useState<Runnable | null>(null);
  const canRun =
    project.status === "active" && !!project.membership?.permissions.includes("jobs.run");
  const entries = manifest?.processors ?? [];
  const list = processors.data ?? [];
  // Revoked registrations stay in the API for the record; the page lists only the live ones.
  const shown = list.filter((p) => p.status === "active");
  const active = new Set(shown.map((p) => p.processor));
  const awaiting = entries.filter((entry) => !active.has(entry.id));
  const runsOf = (entry: string) =>
    proposalRuns.data?.filter((runs) => runs.entry === entry && runs.runs.length >= 2) ?? [];

  return (
    <section className="flex flex-col gap-3" data-guide="processors-panel">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="flex-1 text-lg font-semibold">
          <FormattedMessage {...messages.title} />
        </h2>
        {canManage && manifest && (
          <Button onPress={() => setRegistering({})} data-guide="processor-register">
            <Plus aria-hidden />
            <FormattedMessage {...messages.register} />
          </Button>
        )}
      </div>
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...messages.intro} />
      </p>
      {(chainPending.data?.length ?? 0) > 0 && (
        <p className="text-sm text-fg-muted" data-guide="processors-chain-pending">
          <FormattedMessage
            {...chainPendingMessage}
            values={{ count: chainPending.data?.length ?? 0 }}
          />
        </p>
      )}
      {processors.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, processors.error)}
        </p>
      )}
      {processors.isPending ? (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {shown.length === 0 && awaiting.length === 0 && (
            <li>
              <EmptyState
                size="compact"
                title={<FormattedMessage {...messages.none} />}
                description={
                  <FormattedMessage {...(canManage ? messages.noneNext : messages.noneMember)} />
                }
                data-guide="processors-empty"
              />
            </li>
          )}
          {shown.map((processor) => {
            const descriptor = verifiedDescriptors.get(processor.id);
            const entry = entries.find((e) => e.id === processor.processor);
            return (
              <Row key={processor.id} guide="processor-row">
                {/* The name keeps room of its own: badges and buttons wrap under it instead of
                    squeezing it to one word a line (longer Italian labels). */}
                <div className="flex min-w-48 flex-1 basis-64 flex-col gap-0.5">
                  <span className="font-medium" data-guide="processor-name">
                    {descriptor
                      ? intl.formatMessage(describedMessage, {
                          name: descriptor.name,
                          version: descriptor.version,
                        })
                      : registeredName(intl, verifiedDescriptors, processor)}
                  </span>
                  <span
                    className="text-xs text-fg-muted"
                    title={canManage ? processor.id : undefined}
                  >
                    {intl.formatMessage(entryMessage, { id: processor.processor })}
                  </span>
                </div>
                <AccessBadge access={processor.access} />
                {entry ? (
                  <TriggerBadge trigger={entry.trigger} />
                ) : (
                  <Badge tone="warn">{intl.formatMessage(messages.notInManifest)}</Badge>
                )}
                <Badge tone="ok" data-guide="processor-status">
                  {intl.formatMessage(messages.active)}
                </Badge>
                <ContactBadge processor={processor} />
                {canRun &&
                  entry &&
                  descriptor?.triggers.includes("manual") &&
                  (processor.access === "per-job" || processor.holdsKey) && (
                    <Button
                      onPress={() => setRunningAll({ processor, descriptor })}
                      data-guide="processor-run-all"
                    >
                      {runAllLabel(intl, descriptor)}
                    </Button>
                  )}
                {canManage && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      onPress={() => setAction({ kind: "token", processor })}
                      data-guide="processor-new-token"
                    >
                      <FormattedMessage {...messages.newToken} />
                    </Button>
                    <Button
                      onPress={() => setAction({ kind: "revoke", processor })}
                      data-guide="processor-revoke"
                    >
                      <FormattedMessage {...messages.revoke} />
                    </Button>
                    <Button
                      onPress={() => setAction({ kind: "remove", processor })}
                      data-guide="processor-remove"
                    >
                      <FormattedMessage {...messages.remove} />
                    </Button>
                  </div>
                )}
                {descriptor && manifest && (
                  <ProcessorChain
                    manifest={manifest}
                    processor={processor}
                    descriptor={descriptor}
                    processors={list}
                    verified={verifiedDescriptors}
                  />
                )}
                {descriptor &&
                  entry?.trigger === "on-upload" &&
                  requiredInputs(descriptor).length > 0 && (
                    <p className="basis-full text-sm text-fg-muted" data-guide="processor-waits">
                      {intl.formatMessage(waitsMessage, {
                        inputs: waitingText(intl, manifest, waitingFor(descriptor, entry)),
                      })}
                    </p>
                  )}
                {descriptor &&
                  manifest &&
                  // A manifest published since the registration can drop labels it writes.
                  entryProblems(descriptor, entry, manifest.tasks)
                    .filter((problem) => problem.code === "missing-labels")
                    .map((problem) => (
                      <p
                        key={problem.output}
                        className="basis-full text-sm text-warn-fg"
                        data-guide="processor-missing-labels"
                      >
                        {entryProblemText(intl, problem)}
                      </p>
                    ))}
                <DescriptorCheck project={project} processor={processor} />
                {runsOf(processor.processor).map((runs) => (
                  <ProposalRuns
                    key={runs.entry}
                    project={project}
                    runs={runs}
                    schema={descriptor?.parameters}
                  />
                ))}
                {canManage && processor.access === "full-project" && !processor.holdsKey && (
                  <ShareKey project={project} processor={processor} />
                )}
              </Row>
            );
          })}
          {awaiting.map((entry) => (
            <Row key={`entry-${entry.id}`} guide="processor-entry">
              <span className="min-w-0 flex-1 font-mono text-sm">
                {intl.formatMessage(entryMessage, { id: entry.id })}
              </span>
              <AccessBadge access={entry.access} />
              <TriggerBadge trigger={entry.trigger} />
              <Badge tone="warn">{intl.formatMessage(messages.awaiting)}</Badge>
              {canManage && manifest && (
                <Button
                  onPress={() => setRegistering({ entryId: entry.id })}
                  data-guide="processor-entry-register"
                >
                  <FormattedMessage {...messages.registerEntry} />
                </Button>
              )}
              {/* The runs of a revoked registration stay choosable until a new one registers. */}
              {runsOf(entry.id).map((runs) => (
                <ProposalRuns key={runs.entry} project={project} runs={runs} schema={undefined} />
              ))}
            </Row>
          ))}
        </ul>
      )}
      {catalog && <CatalogList project={project} canManage={canManage} />}
      {registering && manifest && (
        <RegisterDialog
          projectId={project.id}
          manifest={manifest}
          processors={list}
          entryId={registering.entryId}
          onClose={() => setRegistering(null)}
        />
      )}
      {action && <ActionDialog project={project} action={action} onClose={() => setAction(null)} />}
      {runningAll && (
        <RunAllDialog
          project={project}
          manifest={manifest}
          processor={runningAll.processor}
          descriptor={runningAll.descriptor}
          onClose={() => setRunningAll(null)}
        />
      )}
    </section>
  );
}
