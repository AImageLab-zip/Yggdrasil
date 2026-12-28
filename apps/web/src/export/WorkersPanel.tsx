/**
 * An end-to-end encrypted project's export workers (spec §14, architecture §18): the hosting server's worker, which
 * an admin registers in one action after reading what it means (the operator can see the data
 * while it is packaged), or a worker an institution runs, registered from its descriptor file and
 * public keys. Both sign a `processor` record in the crypto worker after showing what is signed.
 * New tokens (institution-run only: the hosting server's worker uses its instance token),
 * revocation and removal work as for processors. A server-encrypted project has no such panel: its
 * releases use the hosting server's worker, registered by itself (`ownWorkerQuery`).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge, Button, cn, Dialog, EmptyState, Modal, TextArea } from "@yggdrasil/ui";
import { FileUp, KeyRound, Plus, ServerCog, ShieldAlert } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { FileTrigger } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { removeProcessor } from "../processors/api.ts";
import { isProblem, parsePublicKeys } from "../processors/descriptor.ts";
import {
  completePairing,
  type Entered,
  foundMessage,
  PairingCode,
  PairingConnected,
  PairingModeSwitch,
} from "../processors/pairing.tsx";
import { keysProblemText, useProjectRoot } from "../processors/RegisterDialog.tsx";
import type { Project } from "../projects/data.ts";
import {
  type BundledWorker,
  bundledRegistration,
  bundledWorkerQuery,
  type DescriptorProblem,
  type ExportWorker,
  exportWorkersQuery,
  isDescriptorProblem,
  operatorRuns,
  type ParsedWorkerDescriptor,
  parseWorkerDescriptor,
  recordPreview,
  refreshExports,
  registerWorker,
  revokeWorker,
  rotateWorkerToken,
  type WorkerRegistration,
  workerCheckQuery,
  workerDescriptorOf,
} from "./api.ts";

const messages = defineMessages({
  title: { id: "export.workers.title", defaultMessage: "Export workers" },
  intro: {
    id: "export.workers.intro",
    defaultMessage: "Workers get only the keys you choose.",
  },
  none: { id: "export.workers.none", defaultMessage: "No workers yet" },
  noneNext: {
    id: "export.workers.noneNext",
    defaultMessage: "Register this server's worker or your institution's.",
  },
  registerBundled: {
    id: "export.workers.registerBundled",
    defaultMessage: "Use this server's worker",
  },
  registerExternal: {
    id: "export.workers.registerExternal",
    defaultMessage: "Add institution worker",
  },
  bundled: { id: "export.workers.bundled", defaultMessage: "This server's worker" },
  external: { id: "export.workers.external", defaultMessage: "Run by an institution" },
  active: { id: "export.workers.active", defaultMessage: "Active" },
  stale: {
    id: "export.workers.stale",
    defaultMessage: "Worker changed: register it again.",
  },
  registerAgain: { id: "export.workers.registerAgain", defaultMessage: "Register again" },
  mismatch: {
    id: "export.workers.mismatch",
    defaultMessage: "Descriptor not the one signed. Unusable.",
  },
  newToken: { id: "export.workers.newToken", defaultMessage: "New token" },
  revoke: { id: "export.workers.revoke", defaultMessage: "Revoke" },
  remove: { id: "export.workers.remove", defaultMessage: "Remove" },
  cancel: { id: "export.workers.cancel", defaultMessage: "Cancel" },
  done: { id: "export.workers.done", defaultMessage: "Done" },
  newTokenText: {
    id: "export.workers.newTokenText",
    defaultMessage: "The current token stops working now.",
  },
  revokeText: {
    id: "export.workers.revokeText",
    defaultMessage: "Stops now and cancels unfinished releases. Final.",
  },
  removeText: {
    id: "export.workers.removeText",
    defaultMessage: "Removes and revokes it. Finished releases stay.",
  },
  loading: { id: "export.workers.loading", defaultMessage: "Loading…" },
  bundledTitle: {
    id: "export.register.bundledTitle",
    defaultMessage: "Register server worker",
  },
  bundledDisclosure: {
    id: "export.register.bundledDisclosure",
    defaultMessage:
      "Run by the server operator, who can see exported data while packaging. Archives stay unencrypted on this server until they expire.",
  },
  bundledAlternative: {
    id: "export.register.bundledAlternative",
    defaultMessage: "To keep data from the operator, use your institution's worker.",
  },
  externalTitle: {
    id: "export.register.externalTitle",
    defaultMessage: "Register institution worker",
  },
  externalText: {
    id: "export.register.externalText",
    defaultMessage: "Run by your institution, with its own keys. This server never holds them.",
  },
  chooseFile: { id: "export.register.chooseFile", defaultMessage: "Choose descriptor" },
  descriptor: { id: "export.register.descriptor", defaultMessage: "Descriptor (JSON)" },
  descriptorHelp: {
    id: "export.register.descriptorHelp",
    defaultMessage: "Output of `ygg-export-worker descriptor`.",
  },
  keys: { id: "export.register.keys", defaultMessage: "Public keys" },
  keysHelp: {
    id: "export.register.keysHelp",
    defaultMessage: "Output of `ygg-processor public-keys`.",
  },
  signed: { id: "export.register.signed", defaultMessage: "What you sign" },
  signedText: {
    id: "export.register.signedText",
    defaultMessage: "Gets only the keys an export grants, never the project key.",
  },
  recordEntry: { id: "export.register.recordEntry", defaultMessage: "Entry" },
  recordAccess: { id: "export.register.recordAccess", defaultMessage: "Access" },
  perJob: { id: "export.register.perJob", defaultMessage: "Per release" },
  recordDescriptor: {
    id: "export.register.recordDescriptor",
    defaultMessage: "Descriptor SHA-256",
  },
  recordX25519: { id: "export.register.recordX25519", defaultMessage: "Encryption key (X25519)" },
  recordEd25519: { id: "export.register.recordEd25519", defaultMessage: "Signing key (Ed25519)" },
  submit: { id: "export.register.submit", defaultMessage: "Sign and register" },
  add: { id: "export.register.add", defaultMessage: "Add" },
  notJson: { id: "export.register.notJson", defaultMessage: "Not JSON text." },
  notBundled: {
    id: "export.register.notBundled",
    defaultMessage: "Not this server's worker. Nothing signed.",
  },
  registered: {
    id: "export.register.registered",
    defaultMessage: "Registered.",
  },
  tokenTitle: { id: "export.token.title", defaultMessage: "Export worker settings" },
  tokenOnce: {
    id: "export.token.once",
    defaultMessage: "Shown once. Give it to the worker's operator securely.",
  },
  settings: { id: "export.token.settings", defaultMessage: "Settings" },
  copy: { id: "export.token.copy", defaultMessage: "Copy the settings" },
  copied: { id: "export.token.copied", defaultMessage: "Copied." },
});

const invalidMessage = defineMessage<{ pointer: string; detail: string }>({
  id: "export.register.invalid",
  defaultMessage: "Invalid descriptor: {pointer} {detail}",
});
const describedMessage = defineMessage<{ name: string; version: string }>({
  id: "export.workers.described",
  defaultMessage: "{name} {version}",
});
const titleMessage = defineMessage<{ action: string; name: string }>({
  id: "export.workers.actionTitle",
  defaultMessage: "{action}: {name}",
});

function descriptorProblemText(
  intl: ReturnType<typeof useIntl>,
  problem: DescriptorProblem,
): string {
  if (problem.code === "not-json") return intl.formatMessage(messages.notJson);
  if (problem.code === "not-bundled") return intl.formatMessage(messages.notBundled);
  return intl.formatMessage(invalidMessage, { pointer: problem.pointer, detail: problem.detail });
}

/** The settings an institution-run worker needs, shown once after registering or a new token. */
function TokenNotice({
  projectId,
  workerId,
  token,
}: {
  projectId: string;
  workerId: string;
  token: string;
}) {
  const intl = useIntl();
  const root = useProjectRoot(projectId);
  const [copied, setCopied] = useState(false);
  const settings =
    `YGG_EXPORT_WORKER_ID=${workerId}\nYGG_EXPORT_WORKER_TOKEN=${token}\n` +
    (root ? `YGG_EXPORT_WORKER_ROOT=${root}\n` : "");
  return (
    <div className="flex flex-col gap-3" data-guide="export-worker-token">
      <p className="text-sm">
        <FormattedMessage {...messages.tokenOnce} />
      </p>
      <TextArea
        label={intl.formatMessage(messages.settings)}
        value={settings}
        isReadOnly
        rows={3}
        className="font-mono"
        data-guide="export-worker-settings"
      />
      <div className="flex items-center gap-2">
        <Button
          onPress={() =>
            void navigator.clipboard?.writeText(settings).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          <FormattedMessage {...messages.copy} />
        </Button>
        {copied && (
          <span role="status" className="text-sm text-ok-fg">
            <FormattedMessage {...messages.copied} />
          </span>
        )}
      </div>
    </div>
  );
}

/** What the record says, before it is signed. */
function RecordPreview({ registration }: { registration: WorkerRegistration }) {
  const intl = useIntl();
  const preview = recordPreview(registration);
  const rows: [string, string][] = [
    [intl.formatMessage(messages.recordEntry), preview.entryId],
    [intl.formatMessage(messages.recordAccess), intl.formatMessage(messages.perJob)],
    [intl.formatMessage(messages.recordDescriptor), preview.descriptorSha256],
    [intl.formatMessage(messages.recordX25519), preview.x25519],
    [intl.formatMessage(messages.recordEd25519), preview.ed25519],
  ];
  return (
    <section className="flex flex-col gap-1.5" data-guide="export-register-record">
      <h3 className="text-sm font-semibold">
        <FormattedMessage {...messages.signed} />
      </h3>
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...messages.signedText} />
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        {rows.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-fg-muted">{term}</dt>
            <dd className="break-all font-mono">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function BundledDialog({
  project,
  bundled,
  onClose,
}: {
  project: Project;
  bundled: BundledWorker;
  onClose: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [registration, setRegistration] = useState<WorkerRegistration | DescriptorProblem | null>(
    null,
  );
  useEffect(() => {
    let live = true;
    void bundledRegistration(bundled).then((r) => live && setRegistration(r));
    return () => {
      live = false;
    };
  }, [bundled]);
  const submit = useMutation({
    mutationFn: () => {
      if (!registration || isDescriptorProblem(registration)) throw new Error("not ready");
      return registerWorker(queryClient, project.id, registration);
    },
  });
  return (
    <Modal isOpen onOpenChange={(open) => !open && onClose()} data-guide="export-register-bundled">
      <Dialog title={intl.formatMessage(messages.bundledTitle)} className="max-w-2xl">
        {submit.data ? (
          <>
            <p role="status" className="text-sm text-ok-fg">
              <FormattedMessage {...messages.registered} />
            </p>
            <div className="flex justify-end">
              <Button variant="primary" onPress={onClose} data-guide="export-register-done">
                <FormattedMessage {...messages.done} />
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-col gap-4">
            <div
              className="flex gap-2 rounded-control border border-warn bg-subtle p-3 text-sm"
              data-guide="export-bundled-disclosure"
            >
              <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warn-fg" />
              <div className="flex flex-col gap-1">
                <p>
                  <FormattedMessage {...messages.bundledDisclosure} />
                </p>
                <p className="text-fg-muted">
                  <FormattedMessage {...messages.bundledAlternative} />
                </p>
              </div>
            </div>
            {registration && isDescriptorProblem(registration) && (
              <p role="alert" className="text-sm text-error-fg">
                {descriptorProblemText(intl, registration)}
              </p>
            )}
            {registration && !isDescriptorProblem(registration) && (
              <RecordPreview registration={registration} />
            )}
            {submit.error && (
              <p role="alert" className="text-sm text-error-fg">
                {errorMessage(intl, submit.error)}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onPress={onClose}>
                <FormattedMessage {...messages.cancel} />
              </Button>
              <Button
                variant="primary"
                isDisabled={!registration || isDescriptorProblem(registration)}
                isPending={submit.isPending}
                onPress={() => submit.mutate()}
                data-guide="export-register-submit"
              >
                <KeyRound aria-hidden />
                <FormattedMessage {...messages.submit} />
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </Modal>
  );
}

function ExternalDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [bytes, setBytes] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [parsed, setParsed] = useState<ParsedWorkerDescriptor | DescriptorProblem | null>(null);
  const [keysText, setKeysText] = useState("");
  const [pairing, setPairing] = useState(true);
  const [paired, setPaired] = useState<Entered | null>(null);
  const root = useProjectRoot(project.id);
  const onEntered = useCallback((entered: Entered) => {
    setPaired(entered);
    setBytes(entered.bytes);
    setText(new TextDecoder().decode(entered.bytes));
    setKeysText(JSON.stringify(entered.keys));
  }, []);
  useEffect(() => {
    const source = bytes ?? (text.trim() ? new TextEncoder().encode(text) : null);
    if (!source) {
      setParsed(null);
      return;
    }
    let live = true;
    void parseWorkerDescriptor(source).then((result) => live && setParsed(result));
    return () => {
      live = false;
    };
  }, [bytes, text]);
  const descriptor = parsed && !isDescriptorProblem(parsed) ? parsed : null;
  const keys: ReturnType<typeof parsePublicKeys> | null = keysText.trim()
    ? parsePublicKeys(keysText)
    : null;
  const registration: WorkerRegistration | null =
    descriptor && keys && !isProblem(keys) ? { descriptor, keys } : null;
  const submit = useMutation({
    mutationFn: async () => {
      if (!registration) throw new Error("not ready");
      const registered = await registerWorker(queryClient, project.id, registration);
      if (paired && root) {
        // The worker collects its token and the root itself.
        await completePairing(project.id, paired.pairing.id, registered.worker.id, root);
        return { ...registered, paired: true };
      }
      return { ...registered, paired: false };
    },
  });
  const pick = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    const read = new Uint8Array(await file.arrayBuffer());
    setBytes(read);
    setText(new TextDecoder().decode(read));
  };
  return (
    <Modal isOpen onOpenChange={(open) => !open && onClose()} data-guide="export-register-external">
      <Dialog
        title={intl.formatMessage(
          submit.data && !submit.data.paired ? messages.tokenTitle : messages.externalTitle,
        )}
        className="max-w-2xl"
      >
        {submit.data ? (
          <>
            {submit.data.paired ? (
              <PairingConnected />
            ) : (
              <TokenNotice
                projectId={project.id}
                workerId={submit.data.worker.id}
                token={submit.data.token}
              />
            )}
            <div className="flex justify-end">
              <Button variant="primary" onPress={onClose} data-guide="export-register-done">
                <FormattedMessage {...messages.done} />
              </Button>
            </div>
          </>
        ) : pairing && !paired ? (
          <div className="flex flex-col gap-4">
            <PairingCode
              projectId={project.id}
              kind="export-worker"
              program="ygg-export-worker"
              onEntered={onEntered}
            />
            <div className="flex justify-between gap-2">
              <PairingModeSwitch pairing onChange={setPairing} />
              <Button variant="ghost" onPress={onClose}>
                <FormattedMessage {...messages.cancel} />
              </Button>
            </div>
          </div>
        ) : paired ? (
          <div className="flex flex-col gap-4">
            {descriptor && (
              <p className="text-sm" data-guide="export-register-paired">
                <FormattedMessage
                  {...foundMessage}
                  values={{
                    name: descriptor.descriptor.name,
                    version: descriptor.descriptor.version,
                  }}
                />
              </p>
            )}
            {parsed && isDescriptorProblem(parsed) && (
              <p role="alert" className="text-sm text-error-fg">
                {descriptorProblemText(intl, parsed)}
              </p>
            )}
            {submit.error && (
              <p role="alert" className="text-sm text-error-fg">
                {errorMessage(intl, submit.error)}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onPress={onClose}>
                <FormattedMessage {...messages.cancel} />
              </Button>
              <Button
                variant="primary"
                isDisabled={!registration || !root}
                isPending={submit.isPending}
                onPress={() => submit.mutate()}
                data-guide="export-register-submit"
              >
                <KeyRound aria-hidden />
                <FormattedMessage {...messages.add} />
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <p className="text-sm">
              <FormattedMessage {...messages.externalText} />
            </p>
            <FileTrigger
              acceptedFileTypes={["application/json", ".json"]}
              onSelect={(files) => void pick(files)}
            >
              <Button className="self-start" data-guide="export-register-file">
                <FileUp aria-hidden />
                <FormattedMessage {...messages.chooseFile} />
              </Button>
            </FileTrigger>
            <TextArea
              label={intl.formatMessage(messages.descriptor)}
              description={intl.formatMessage(messages.descriptorHelp)}
              value={text}
              onChange={(next) => {
                setBytes(null);
                setText(next);
              }}
              rows={5}
              isInvalid={parsed !== null && isDescriptorProblem(parsed)}
              errorMessage={
                parsed && isDescriptorProblem(parsed)
                  ? descriptorProblemText(intl, parsed)
                  : undefined
              }
              data-guide="export-register-descriptor"
            />
            <TextArea
              label={intl.formatMessage(messages.keys)}
              description={intl.formatMessage(messages.keysHelp)}
              value={keysText}
              onChange={setKeysText}
              rows={3}
              isInvalid={keys !== null && isProblem(keys)}
              errorMessage={keys && isProblem(keys) ? keysProblemText(intl, keys) : undefined}
              data-guide="export-register-keys"
            />
            {registration && <RecordPreview registration={registration} />}
            {submit.error && (
              <p role="alert" className="text-sm text-error-fg">
                {errorMessage(intl, submit.error)}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <PairingModeSwitch pairing={false} onChange={setPairing} />
              <span className="flex-1" />
              <Button variant="ghost" onPress={onClose}>
                <FormattedMessage {...messages.cancel} />
              </Button>
              <Button
                variant="primary"
                isDisabled={!registration}
                isPending={submit.isPending}
                onPress={() => submit.mutate()}
                data-guide="export-register-submit"
              >
                <KeyRound aria-hidden />
                <FormattedMessage {...messages.submit} />
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </Modal>
  );
}

type Action = { kind: "token" | "revoke" | "remove"; worker: ExportWorker };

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
  const { worker, kind } = action;
  const run = useMutation({
    mutationFn: async (): Promise<string | null> => {
      if (kind === "token") return rotateWorkerToken(queryClient, project.id, worker.id);
      if (kind === "revoke") await revokeWorker(queryClient, project.id, worker.id);
      else {
        await removeProcessor(queryClient, project.id, worker.id);
        await refreshExports(queryClient, project.id);
      }
      return null;
    },
    onSuccess: (token) => {
      if (token === null) onClose();
    },
  });
  const label = { token: messages.newToken, revoke: messages.revoke, remove: messages.remove }[
    kind
  ];
  const text = {
    token: messages.newTokenText,
    revoke: messages.revokeText,
    remove: messages.removeText,
  }[kind];
  return (
    <Modal
      isOpen
      onOpenChange={(open) => !open && onClose()}
      data-guide={`export-worker-${kind}-dialog`}
    >
      <Dialog
        title={intl.formatMessage(titleMessage, {
          action: intl.formatMessage(label),
          name: workerDescriptorOf(worker).name,
        })}
        role="alertdialog"
      >
        {typeof run.data === "string" ? (
          <>
            <TokenNotice projectId={project.id} workerId={worker.id} token={run.data} />
            <div className="flex justify-end">
              <Button variant="primary" onPress={onClose}>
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
                data-guide={`export-worker-${kind}-confirm`}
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

/**
 * Who runs the worker, as the export confirmation says it (`operatorRuns`): the server's label,
 * or a signed descriptor that is the hosting server's worker's, whatever the label (R1-L1).
 */
const unverifiedWorker = defineMessage({
  id: "export.workers.unverifiedName",
  defaultMessage: "Export worker (unverified)",
});

/** A worker's name from its verified descriptor, never the server's copy alone. */
function WorkerName({ project, worker }: { project: Project; worker: ExportWorker }) {
  const intl = useIntl();
  const check = useQuery(workerCheckQuery(project.id, worker));
  const verified = check.data?.status === "verified" ? check.data.descriptor : undefined;
  return (
    <span className="font-medium" data-guide="export-worker-name">
      {verified
        ? intl.formatMessage(describedMessage, {
            name: verified.name,
            version: verified.version,
          })
        : intl.formatMessage(unverifiedWorker)}
    </span>
  );
}

function DeploymentBadge({ project, worker }: { project: Project; worker: ExportWorker }) {
  const intl = useIntl();
  const check = useQuery({
    ...workerCheckQuery(project.id, worker),
    enabled: worker.status === "active",
  });
  const operator = operatorRuns(worker, check.data);
  const bundled = useQuery({ ...bundledWorkerQuery, enabled: operator });
  return (
    <>
      <Badge tone={operator ? "warn" : "neutral"} data-guide="export-worker-deployment">
        {intl.formatMessage(operator ? messages.bundled : messages.external)}
      </Badge>
      {operator && bundled.data && !bundled.data.live && (
        // The server has not seen it ask for work lately: exports would wait.
        <Badge tone="error" data-guide="export-worker-not-seen">
          {bundled.data.seen
            ? intl.formatMessage(notSeenSince, {
                when: formatDateTime(intl, bundled.data.seen),
              })
            : intl.formatMessage(neverSeen)}
        </Badge>
      )}
    </>
  );
}

const notSeenSince = defineMessage<{ when: string }>({
  id: "export.workers.notSeenSince",
  defaultMessage: "Last seen {when}",
});

const neverSeen = defineMessage({
  id: "export.workers.neverSeen",
  defaultMessage: "Never seen",
});

function WorkerCheck({ project, worker }: { project: Project; worker: ExportWorker }) {
  const check = useQuery(workerCheckQuery(project.id, worker));
  if (check.data === undefined || check.data.status === "verified") return null;
  return (
    <p
      role="alert"
      className="flex basis-full items-center gap-2 text-sm text-error-fg"
      data-guide="export-worker-alert"
    >
      <ShieldAlert aria-hidden className="size-4 shrink-0" />
      <FormattedMessage {...messages.mismatch} />
    </p>
  );
}

function Row({ children }: { children: ReactNode }) {
  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-control border border-line px-3 py-2 text-sm"
      data-guide="export-worker-row"
    >
      {children}
    </li>
  );
}

export function WorkersPanel({ project, className }: { project: Project; className?: string }) {
  const intl = useIntl();
  const workers = useQuery(exportWorkersQuery(project.id));
  const bundled = useQuery(bundledWorkerQuery);
  const [registering, setRegistering] = useState<"bundled" | "external" | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const permissions = project.membership?.permissions ?? [];
  const canManage = permissions.includes("processors.manage");
  const canRemove = project.status === "active" && permissions.includes("members.manage");
  const list = workers.data ?? [];
  const bundledKeys = bundled.data?.publicKeys.x25519;
  const hasBundled = list.some(
    (w) => w.status === "active" && w.deployment === "bundled" && !w.stale,
  );
  // Revoked registrations stay in the API for the record; the panel lists only the live ones.
  const active = list.filter((w) => w.status === "active");
  const renderWorker = (worker: ExportWorker) => {
    return (
      <Row key={worker.id}>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5" title={worker.id}>
          <WorkerName project={project} worker={worker} />
        </div>
        <DeploymentBadge project={project} worker={worker} />
        <Badge tone="ok" data-guide="export-worker-status">
          {intl.formatMessage(messages.active)}
        </Badge>
        {canManage && (
          <div className="flex flex-wrap gap-2">
            {worker.deployment === "external" && (
              <Button
                onPress={() => setAction({ kind: "token", worker })}
                data-guide="export-worker-new-token"
              >
                <FormattedMessage {...messages.newToken} />
              </Button>
            )}
            <Button
              onPress={() => setAction({ kind: "revoke", worker })}
              data-guide="export-worker-revoke"
            >
              <FormattedMessage {...messages.revoke} />
            </Button>
            {canRemove && (
              <Button
                onPress={() => setAction({ kind: "remove", worker })}
                data-guide="export-worker-remove"
              >
                <FormattedMessage {...messages.remove} />
              </Button>
            )}
          </div>
        )}
        {worker.stale && (
          <div
            role="alert"
            className="flex basis-full flex-wrap items-center gap-2 text-sm text-warn-fg"
            data-guide="export-worker-stale"
          >
            <ShieldAlert aria-hidden className="size-4 shrink-0" />
            <FormattedMessage {...messages.stale} />
            {canManage && bundled.data && bundledKeys && !hasBundled && (
              <Button onPress={() => setRegistering("bundled")}>
                <FormattedMessage {...messages.registerAgain} />
              </Button>
            )}
          </div>
        )}
        <WorkerCheck project={project} worker={worker} />
      </Row>
    );
  };
  return (
    <section
      className={cn(
        "flex min-h-0 min-w-0 flex-col gap-2 rounded-panel border border-line bg-surface p-4",
        className,
      )}
      data-guide="export-workers"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="me-auto text-sm font-semibold">
          <FormattedMessage {...messages.title} />
        </h2>
        {canManage && bundled.data && !hasBundled && (
          <Button
            onPress={() => setRegistering("bundled")}
            data-guide="export-register-bundled-open"
          >
            <ServerCog aria-hidden />
            <FormattedMessage {...messages.registerBundled} />
          </Button>
        )}
        {canManage && (
          <Button
            variant="ghost"
            onPress={() => setRegistering("external")}
            data-guide="export-register-external-open"
          >
            <Plus aria-hidden />
            <FormattedMessage {...messages.registerExternal} />
          </Button>
        )}
      </div>
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.intro} />
      </p>
      {workers.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, workers.error)}
        </p>
      )}
      {workers.isPending ? (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      ) : (
        <ul
          className="-me-2 flex min-h-0 flex-col gap-2 overflow-y-auto pe-2 outline-none focus-visible:focus-ring"
          aria-label={intl.formatMessage(messages.title)}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the list scrolls, so it scrolls by keyboard too
          tabIndex={0}
        >
          {active.length === 0 && (
            <li>
              <EmptyState
                size="compact"
                title={<FormattedMessage {...messages.none} />}
                description={<FormattedMessage {...messages.noneNext} />}
                data-guide="export-workers-empty"
              />
            </li>
          )}
          {active.map(renderWorker)}
        </ul>
      )}
      {registering === "bundled" && bundled.data && (
        <BundledDialog
          project={project}
          bundled={bundled.data}
          onClose={() => setRegistering(null)}
        />
      )}
      {registering === "external" && (
        <ExternalDialog project={project} onClose={() => setRegistering(null)} />
      )}
      {action && <ActionDialog project={project} action={action} onClose={() => setAction(null)} />}
    </section>
  );
}
