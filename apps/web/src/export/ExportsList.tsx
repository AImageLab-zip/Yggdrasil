/**
 * The project's exports (spec §14): status, progress (objects and bytes), size, parts, expiry,
 * downloads, who started it, where it is stored and which worker decrypts it; polled while one is
 * unfinished. Actions: Copy link (the sealed copy opened in the crypto worker, with the curl
 * command), Replace link (the old one stops), Revoke (the link stops and the files are deleted),
 * Cancel while it runs, Delete for a draft whose creation was interrupted.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Badge,
  type BadgeTone,
  Button,
  Checkbox,
  cn,
  Dialog,
  EmptyState,
  IconButton,
  Menu,
  MenuItem,
  MenuTrigger,
  Modal,
} from "@yggdrasil/ui";
import { Download, Ellipsis, Link2, RotateCcw } from "lucide-react";
import { useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { formatBytes } from "../admin/format.ts";
import { countKinds, kindOfPlugin, unsupportedText } from "../anonymize/supported.ts";
import { projectIndexQuery } from "../data/sync.ts";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import type { Project } from "../projects/data.ts";
import { InternalMark } from "../projects/dataCheck.tsx";
import { useEncryption } from "../projects/encryption.ts";
import { membersQuery, readerNames } from "../projects/members.ts";
import { notesQuery, type SnapshotRow, snapshotsQuery } from "../snapshots/api.ts";
import {
  cancelExport,
  draftInProgress,
  type ExportRow,
  type ExportStatus,
  exportErrorQuery,
  exportsQuery,
  exportWorkersQuery,
  linkQuery,
  releaseDownload,
  revokeExport,
  type SharedLink,
  setLink,
  titleQuery,
  UNFINISHED,
  workerDescriptorOf,
} from "./api.ts";
import { namedIn } from "./failure.ts";
import { LinkFields } from "./LinkFields.tsx";

const messages = defineMessages({
  coversChanged: {
    id: "export.list.coversChanged",
    defaultMessage: "Boxes on its pictures changed after it started. It does not have the changes.",
  },
  title: { id: "export.list.title", defaultMessage: "Releases" },
  help: {
    id: "export.list.help",
    defaultMessage: "Runs on the server; you can close the browser.",
  },
  live: { id: "export.list.live", defaultMessage: "Live data" },
  frozenUnknown: { id: "export.list.frozenUnknown", defaultMessage: "A snapshot" },
  none: { id: "export.list.none", defaultMessage: "No releases yet." },
  noneNext: {
    id: "export.list.noneNext",
    defaultMessage: "Progress and links appear here.",
  },
  loading: { id: "export.list.loading", defaultMessage: "Loading the releases…" },
  copyLink: { id: "export.list.copyLink", defaultMessage: "Link…" },
  download: { id: "export.list.download", defaultMessage: "Download" },
  downloadFailed: { id: "export.list.downloadFailed", defaultMessage: "Download failed." },
  replaceLink: { id: "export.list.replaceLink", defaultMessage: "Replace link" },
  revoke: { id: "export.list.revoke", defaultMessage: "Revoke" },
  cancel: { id: "export.list.cancel", defaultMessage: "Cancel" },
  close: { id: "export.list.close", defaultMessage: "Close" },
  keep: { id: "export.list.keep", defaultMessage: "Keep it" },
  delete: { id: "export.list.delete", defaultMessage: "Delete" },
  operatorVisible: {
    id: "export.list.operatorVisible",
    defaultMessage: "Visible to this server's operator",
  },
  host: { id: "export.list.host", defaultMessage: "On this server" },
  workerStorage: { id: "export.list.workerStorage", defaultMessage: "On the worker's storage" },
  linkTitle: { id: "export.link.title", defaultMessage: "Release link" },
  linkText: {
    id: "export.link.text",
    defaultMessage: "Anyone with the link can download until it expires or is revoked.",
  },
  linkTextProtected: {
    id: "export.link.textProtected",
    defaultMessage: "Anyone with the link and code can download until it expires or is revoked.",
  },
  protectNew: { id: "export.replace.protect", defaultMessage: "Require a code" },
  protectedBadge: { id: "export.list.protected", defaultMessage: "Link with a code" },
  replaceTitle: { id: "export.replace.title", defaultMessage: "Replace the link?" },
  replaceText: {
    id: "export.replace.text",
    defaultMessage: "The current link stops working now.",
  },
  revokeTitle: { id: "export.revoke.title", defaultMessage: "Revoke this release?" },
  revokeText: {
    id: "export.revoke.text",
    defaultMessage: "The link stops and files are deleted. Cannot be undone.",
  },
  cancelTitle: { id: "export.cancel.title", defaultMessage: "Cancel this release?" },
  cancelText: {
    id: "export.cancel.text",
    defaultMessage: "Stops and deletes the parts so far.",
  },
  deleteTitle: { id: "export.delete.title", defaultMessage: "Delete this draft?" },
  deleteText: {
    id: "export.delete.text",
    defaultMessage: "Interrupted before starting. Delete to retry.",
  },
  failed: { id: "export.list.failedDetails", defaultMessage: "Technical details" },
  failedPlain: {
    id: "export.list.failedPlain",
    defaultMessage: "Not packaged: nothing was released.",
  },
  failedNext: {
    id: "export.list.failedNext",
    defaultMessage:
      "Make it again. If it fails again, send the technical details to whoever runs the export worker.",
  },
  failedNextServer: {
    id: "export.list.failedNextServer",
    defaultMessage:
      "Make it again. If it fails again, send the technical details to this server's administrator.",
  },
  again: { id: "export.list.again", defaultMessage: "Make again" },
});

const creatingMessage = defineMessage({
  id: "export.state.creating",
  defaultMessage: "Being created",
});

const statusMessages = defineMessages<ExportStatus>({
  draft: { id: "export.state.draft", defaultMessage: "Interrupted" },
  queued: { id: "export.state.queued", defaultMessage: "Queued" },
  claimed: { id: "export.state.claimed", defaultMessage: "Starting" },
  running: { id: "export.state.running", defaultMessage: "Packaging" },
  uploading: { id: "export.state.uploading", defaultMessage: "Packaging" },
  ready: { id: "export.state.ready", defaultMessage: "Ready" },
  expired: { id: "export.state.expired", defaultMessage: "Expired" },
  revoked: { id: "export.state.revoked", defaultMessage: "Revoked" },
  failed: { id: "export.state.failed", defaultMessage: "Failed" },
  cancelled: { id: "export.state.cancelled", defaultMessage: "Cancelled" },
});

/** Ended releases the list no longer shows: nothing is left to download or do. */
const GONE: ReadonlySet<ExportStatus> = new Set(["expired", "revoked", "cancelled"]);

const TONES: Record<ExportStatus, BadgeTone> = {
  draft: "warn",
  queued: "info",
  claimed: "info",
  running: "info",
  uploading: "info",
  ready: "ok",
  expired: "neutral",
  revoked: "neutral",
  failed: "error",
  cancelled: "neutral",
};

const startedBy = defineMessage<{ when: string; who: string }>({
  id: "export.list.startedBy",
  defaultMessage: "{when}, by {who}",
});
const lookedMessage = defineMessage<{ checked: number; total: number }>({
  id: "export.list.looked",
  defaultMessage: "{checked} of {total} pictures looked at",
});
const unsupportedMessage = defineMessage<{ items: string }>({
  id: "export.list.unsupported",
  defaultMessage: "Not checked in Yggdrasil: {items}",
});
const checkedBy = defineMessage<{ when: string; who: string }>({
  id: "export.list.checkedBy",
  defaultMessage: "Checked by {who}, {when}",
});
const progressMessage = defineMessage<{ done: number; total: number; bytes: string; of: string }>({
  id: "export.list.progress",
  defaultMessage: "{done} of {total} objects · {bytes} of {of}",
});
const sizeMessage = defineMessage<{ size: string; parts: number }>({
  id: "export.list.size",
  defaultMessage: "{size} in {parts, plural, one {# part} other {# parts}}",
});
const expiresMessage = defineMessage<{ date: string }>({
  id: "export.list.expires",
  defaultMessage: "Expires {date}",
});
const downloadsMessage = defineMessage<{ count: number }>({
  id: "export.list.downloads",
  defaultMessage: "{count, plural, =0 {No downloads} one {# download} other {# downloads}}",
});
const affectedMessage = defineMessage<{ names: string }>({
  id: "export.list.failedAffected",
  defaultMessage: "Affected: {names}",
});
const frozenMessage = defineMessage<{ name: string }>({
  id: "export.list.frozen",
  defaultMessage: "Snapshot {name}",
});
const workerMessage = defineMessage<{ name: string }>({
  id: "export.list.worker",
  defaultMessage: "Decrypted by {name}",
});
const moreMessage = defineMessage<{ when: string }>({
  id: "export.list.more",
  defaultMessage: "More actions: release of {when}",
});

type Action = { kind: "link" | "replace" | "revoke" | "cancel" | "delete"; row: ExportRow };

function LinkDialog({
  project,
  row,
  link: given,
  onClose,
}: {
  project: Project;
  row: ExportRow;
  link?: SharedLink;
  onClose: () => void;
}) {
  const intl = useIntl();
  const opened = useQuery({ ...linkQuery(project.id, row), enabled: given === undefined });
  const link = given ?? opened.data;
  const internal = row.purpose === "internal";
  return (
    <Modal isOpen onOpenChange={(open) => !open && onClose()} data-guide="export-link-dialog">
      <Dialog title={intl.formatMessage(messages.linkTitle)} className="max-w-2xl">
        {internal ? (
          <InternalMark />
        ) : (
          <p className="text-sm">
            <FormattedMessage
              {...(link?.code || row.linkProtected
                ? messages.linkTextProtected
                : messages.linkText)}
            />
          </p>
        )}
        {opened.error && (
          <p role="alert" className="text-sm text-error-fg">
            {errorMessage(intl, opened.error)}
          </p>
        )}
        {link && (
          <LinkFields
            link={link.url}
            code={link.code}
            internal={internal}
            parts={row.status === "ready" ? Math.max(row.parts.length, 1) : undefined}
          />
        )}
        <div className="flex justify-end">
          <Button variant="primary" onPress={onClose} data-guide="export-link-close">
            <FormattedMessage {...messages.close} />
          </Button>
        </div>
      </Dialog>
    </Modal>
  );
}

function ConfirmDialog({
  project,
  action,
  onClose,
  onLink,
}: {
  project: Project;
  action: Action;
  onClose: () => void;
  onLink: (row: ExportRow, link: SharedLink) => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { kind, row } = action;
  const [protect, setProtect] = useState(row.linkProtected);
  const run = useMutation({
    mutationFn: async () => {
      if (kind === "replace") return setLink(queryClient, project.id, row.id, { protect });
      if (kind === "revoke") await revokeExport(queryClient, project.id, row.id);
      else await cancelExport(queryClient, project.id, row.id);
      return null;
    },
    onSuccess: (link) => {
      if (link) onLink(row, link);
      else onClose();
    },
  });
  const text: Record<Action["kind"], [MessageDescriptor, MessageDescriptor, MessageDescriptor]> = {
    replace: [messages.replaceTitle, messages.replaceText, messages.replaceLink],
    revoke: [messages.revokeTitle, messages.revokeText, messages.revoke],
    cancel: [messages.cancelTitle, messages.cancelText, messages.cancel],
    delete: [messages.deleteTitle, messages.deleteText, messages.delete],
    link: [messages.linkTitle, messages.linkText, messages.close],
  };
  const [title, body, confirm] = text[kind];
  return (
    <Modal isOpen onOpenChange={(open) => !open && onClose()} data-guide={`export-${kind}-dialog`}>
      <Dialog title={intl.formatMessage(title)} role="alertdialog">
        <p className="text-sm">{intl.formatMessage(body)}</p>
        {kind === "replace" && (
          <Checkbox isSelected={protect} onChange={setProtect} data-guide="export-replace-protect">
            {intl.formatMessage(messages.protectNew)}
          </Checkbox>
        )}
        {run.error && (
          <p role="alert" className="text-sm text-error-fg">
            {errorMessage(intl, run.error)}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onPress={onClose}>
            <FormattedMessage {...messages.keep} />
          </Button>
          <Button
            variant={kind === "replace" ? "primary" : "danger"}
            onPress={() => run.mutate()}
            isPending={run.isPending}
            data-guide={`export-${kind}-confirm`}
          >
            {intl.formatMessage(confirm)}
          </Button>
        </div>
      </Dialog>
    </Modal>
  );
}

/**
 * A failed release in plain words with what to do next; the worker's own text (identifiers and an
 * error code) only under "Technical details".
 */
function FailureDetails({
  project,
  row,
  onAgain,
}: {
  project: Project;
  row: ExportRow;
  onAgain: (() => void) | undefined;
}) {
  const intl = useIntl();
  const encryption = useEncryption(project);
  const details = useQuery(exportErrorQuery(project.id, row));
  const entry = details.data && "entry" in details.data ? details.data.entry : undefined;
  const index = useQuery({ ...projectIndexQuery(project.id), enabled: entry !== undefined });
  const names = entry && index.data ? namedIn(index.data, entry.message) : [];
  return (
    <div
      className="flex max-w-prose flex-col items-start gap-1 text-sm"
      data-guide="export-failure"
    >
      <p className="text-error-fg">
        <FormattedMessage {...messages.failedPlain} />
      </p>
      {names.length > 0 && (
        <p data-guide="export-failure-affected">
          {intl.formatMessage(affectedMessage, { names: intl.formatList(names) })}
        </p>
      )}
      <p className="text-xs text-fg-muted">
        <FormattedMessage
          {...(encryption === "server" ? messages.failedNextServer : messages.failedNext)}
        />
      </p>
      {onAgain && (
        <Button onPress={onAgain} data-guide="export-again">
          <RotateCcw aria-hidden />
          <FormattedMessage {...messages.again} />
        </Button>
      )}
      {entry && (
        <details className="text-xs text-fg-muted" data-guide="export-failure-details">
          <summary className="rounded-control outline-none hover:text-fg focus-visible:focus-ring">
            <FormattedMessage {...messages.failed} />
          </summary>
          <p className="mt-1 font-mono wrap-anywhere" translate="no">
            {entry.message}
          </p>
        </details>
      )}
    </div>
  );
}

/** A snapshot's decrypted name. */
function FrozenName({ project, row }: { project: Project; row: SnapshotRow }) {
  const intl = useIntl();
  const notes = useQuery(notesQuery(project.id, row));
  return <>{intl.formatMessage(frozenMessage, { name: notes.data?.name ?? "…" })}</>;
}

/** What a release was made from: the live data, or a frozen version by its name. */
function SourceName({ project, snapshot }: { project: Project; snapshot: string | null }) {
  const snapshots = useQuery({ ...snapshotsQuery(project.id), enabled: snapshot !== null });
  const row = snapshots.data?.find((r) => r.id === snapshot);
  if (snapshot === null) return <FormattedMessage {...messages.live} />;
  if (!row) return <FormattedMessage {...messages.frozenUnknown} />;
  return <FrozenName project={project} row={row} />;
}

/**
 * The admin's own Download of a ready release, through its link (counted as one of its
 * downloads): the archive itself, or the link's page when it has several parts.
 */
function DownloadButton({ project, row }: { project: Project; row: ExportRow }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const start = useMutation({
    mutationFn: () => releaseDownload(project.id, row),
    onSuccess: ({ url, page }) => {
      if (page) window.open(url, "_blank", "noopener,noreferrer");
      else window.location.assign(url);
      void queryClient.invalidateQueries({ queryKey: ["projects", project.id, "exports"] });
    },
  });
  return (
    <>
      {start.isError && (
        <span role="alert" className="self-center text-xs text-error-fg">
          {intl.formatMessage(messages.downloadFailed)}
        </span>
      )}
      <Button
        variant="primary"
        onPress={() => start.mutate()}
        isPending={start.isPending}
        data-guide="export-download"
      >
        <Download aria-hidden />
        <FormattedMessage {...messages.download} />
      </Button>
    </>
  );
}

/** A release by its title, else by what it was made from. */
function ReleaseName({ project, row }: { project: Project; row: ExportRow }) {
  const title = useQuery({ ...titleQuery(project.id, row), enabled: row.title !== null });
  if (row.title === null) return <SourceName project={project} snapshot={row.snapshot} />;
  return <>{title.data ?? "…"}</>;
}

export function ExportsList({
  project,
  className,
  onAgain,
  readOnly = false,
}: {
  project: Project;
  className?: string;
  /** Opens the New release form again on what `row` was made from (a failed row's shortcut). */
  onAgain?: (row: ExportRow) => void;
  /** Downloads and links only: no revoke, replace, cancel or delete (a phone). */
  readOnly?: boolean;
}) {
  const intl = useIntl();
  const exports = useQuery(exportsQuery(project.id));
  const encryption = useEncryption(project);
  const workers = useQuery(exportWorkersQuery(project.id));
  const members = useQuery({
    ...membersQuery(project.id),
    enabled: !!project.membership?.permissions.includes("members.manage"),
  });
  const [action, setAction] = useState<Action | null>(null);
  const [shown, setShown] = useState<{ row: ExportRow; link?: SharedLink } | null>(null);
  const emails = new Map(members.data?.map((m) => [m.userId, m.email]));
  const people = readerNames(members.data ?? []);
  const names = new Map(workers.data?.map((w) => [w.id, workerDescriptorOf(w).name]));
  // Revoked, expired and cancelled releases stay in the API for the record; the list drops them.
  const rows = (exports.data?.items ?? []).filter((row) => !GONE.has(row.status));
  const when = (value: string | null) => (value ? formatDateTime(intl, value) : "");
  return (
    <section
      className={cn(
        "flex min-h-0 min-w-0 flex-col gap-2 rounded-panel border border-line bg-surface p-4",
        className,
      )}
      data-guide="export-list"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">
          <FormattedMessage {...messages.title} />
        </h2>
        <span className="text-xs text-fg-muted">
          <FormattedMessage {...messages.help} />
        </span>
      </header>
      {exports.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, exports.error)}
        </p>
      )}
      {exports.isPending ? (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      ) : rows.length === 0 ? (
        <EmptyState
          size="compact"
          title={<FormattedMessage {...messages.none} />}
          description={<FormattedMessage {...messages.noneNext} />}
          data-guide="export-list-empty"
        />
      ) : (
        <ul
          className="-mx-4 flex min-h-0 flex-col overflow-y-auto border-t border-line outline-none focus-visible:focus-ring"
          aria-label={intl.formatMessage(messages.title)}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the list scrolls, so it scrolls by keyboard too
          tabIndex={0}
        >
          {rows.map((row) => {
            const unfinished = UNFINISHED.has(row.status);
            // A draft another tab (or this one) is still filling, not an interrupted one.
            const creating = draftInProgress(row);
            const name = names.get(row.worker) ?? row.worker.slice(0, 8);
            const linkable =
              row.status === "ready" && row.destination === "host" && row.link !== null;
            return (
              <li
                key={row.id}
                className="flex flex-wrap items-start gap-x-4 gap-y-2 border-b border-line px-4 py-2 text-sm last:border-0 hover:bg-subtle"
                data-guide="export-row"
                data-export={row.id}
                data-status={row.status}
              >
                <div className="flex min-w-48 flex-1 flex-col gap-0.5">
                  <span className="font-medium" data-guide="export-row-title">
                    <ReleaseName project={project} row={row} />
                  </span>
                  {row.title !== null && (
                    <span className="text-xs text-fg-muted">
                      <SourceName project={project} snapshot={row.snapshot} />
                    </span>
                  )}
                  <span className="text-xs text-fg-muted">
                    {intl.formatMessage(startedBy, {
                      when: when(row.created),
                      who: emails.get(row.createdBy) ?? row.createdBy.slice(0, 8),
                    })}
                  </span>
                  {row.dataCheck !== null && (
                    <span className="text-xs text-fg-muted" data-guide="export-checked">
                      {intl.formatMessage(checkedBy, {
                        when: when(row.created),
                        who: people.get(row.createdBy) ?? row.createdBy.slice(0, 8),
                      })}
                    </span>
                  )}
                  {row.lookedThrough && row.pictures && (
                    <span className="text-xs text-fg-muted" data-guide="export-looked-through">
                      {intl.formatMessage(lookedMessage, row.pictures)}
                    </span>
                  )}
                  {row.unsupported && row.unsupported.length > 0 && (
                    <span className="text-xs text-fg-muted" data-guide="export-not-checked">
                      {intl.formatMessage(unsupportedMessage, {
                        items: unsupportedText(
                          intl,
                          countKinds(
                            row.unsupported.map(
                              ({ plugin, items }) => [kindOfPlugin(plugin), items] as const,
                            ),
                          ),
                        ),
                      })}
                    </span>
                  )}
                  {row.coversChanged && row.revoked === null && row.purged === null && (
                    <span className="text-xs text-warn-fg" data-guide="export-covers-changed">
                      <FormattedMessage {...messages.coversChanged} />
                    </span>
                  )}
                  {row.purpose === "internal" && <InternalMark />}
                  <span className="text-xs text-fg-muted">
                    {encryption === "e2e" && `${intl.formatMessage(workerMessage, { name })} · `}
                    {intl.formatMessage(
                      row.destination === "host" ? messages.host : messages.workerStorage,
                    )}
                  </span>
                  {row.parts.length > 0 ? (
                    <span className="text-xs text-fg-muted" data-guide="export-size">
                      {intl.formatMessage(sizeMessage, {
                        size: formatBytes(intl, row.size),
                        parts: row.parts.length,
                      })}
                    </span>
                  ) : (
                    row.status !== "draft" && (
                      <span className="text-xs text-fg-muted" data-guide="export-progress-counts">
                        {intl.formatMessage(progressMessage, {
                          done: row.progress.objects,
                          total: row.totals.objects,
                          bytes: formatBytes(intl, row.progress.bytes),
                          of: formatBytes(intl, row.totals.bytes),
                        })}
                      </span>
                    )
                  )}
                </div>
                <div className="flex flex-col items-start gap-1">
                  <div className="flex flex-wrap gap-1">
                    <Badge tone={creating ? "info" : TONES[row.status]} data-guide="export-status">
                      {intl.formatMessage(creating ? creatingMessage : statusMessages[row.status])}
                    </Badge>
                    {encryption === "e2e" && row.operatorVisible && (
                      <Badge tone="warn" data-guide="export-operator-visible">
                        {intl.formatMessage(messages.operatorVisible)}
                      </Badge>
                    )}
                    {row.linkProtected && row.destination === "host" && (
                      <Badge data-guide="export-link-protected">
                        {intl.formatMessage(messages.protectedBadge)}
                      </Badge>
                    )}
                  </div>
                  <span className="flex flex-wrap gap-x-2 text-xs text-fg-muted">
                    {row.expires && (
                      <span data-guide="export-expires">
                        {intl.formatMessage(expiresMessage, { date: when(row.expires) })}
                      </span>
                    )}
                    {row.destination === "host" && row.ready && (
                      <span data-guide="export-downloads">
                        {intl.formatMessage(downloadsMessage, { count: row.downloads })}
                      </span>
                    )}
                  </span>
                </div>
                <div className="ms-auto flex flex-wrap justify-end gap-1.5">
                  {linkable && <DownloadButton project={project} row={row} />}
                  {linkable && (
                    <Button
                      variant="secondary"
                      onPress={() => setShown({ row })}
                      data-guide="export-copy-link"
                    >
                      <Link2 aria-hidden />
                      <FormattedMessage {...messages.copyLink} />
                    </Button>
                  )}
                  {row.status === "ready" && !readOnly && (
                    <MenuTrigger>
                      <IconButton
                        icon={Ellipsis}
                        variant="secondary"
                        label={intl.formatMessage(moreMessage, { when: when(row.created) })}
                        data-guide="export-more"
                      />
                      <Menu
                        placement="bottom end"
                        onAction={(key) =>
                          setAction({ kind: key === "replace" ? "replace" : "revoke", row })
                        }
                      >
                        {linkable ? (
                          <MenuItem id="replace" data-guide="export-replace-link">
                            {intl.formatMessage(messages.replaceLink)}
                          </MenuItem>
                        ) : null}
                        <MenuItem id="revoke" danger data-guide="export-revoke">
                          {intl.formatMessage(messages.revoke)}
                        </MenuItem>
                      </Menu>
                    </MenuTrigger>
                  )}
                  {unfinished && !readOnly && (
                    <Button
                      onPress={() => setAction({ kind: "cancel", row })}
                      data-guide="export-cancel"
                    >
                      <FormattedMessage {...messages.cancel} />
                    </Button>
                  )}
                  {row.status === "draft" && !creating && !readOnly && (
                    <Button
                      onPress={() => setAction({ kind: "delete", row })}
                      data-guide="export-delete"
                    >
                      <FormattedMessage {...messages.delete} />
                    </Button>
                  )}
                </div>
                {row.status === "failed" && (
                  <div className="basis-full wrap-anywhere">
                    <FailureDetails
                      project={project}
                      row={row}
                      onAgain={onAgain && (() => onAgain(row))}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {action && (
        <ConfirmDialog
          project={project}
          action={action}
          onClose={() => setAction(null)}
          onLink={(row, link) => {
            setAction(null);
            setShown({ row, link });
          }}
        />
      )}
      {shown && (
        <LinkDialog
          project={project}
          row={shown.row}
          link={shown.link}
          onClose={() => setShown(null)}
        />
      )}
    </section>
  );
}
