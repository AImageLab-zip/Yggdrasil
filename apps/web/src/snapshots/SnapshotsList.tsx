/**
 * The project's snapshots: name (decrypted), when and by whom each was sealed, its
 * manifest version, whether consensus was applied and what it holds; a warning only when its
 * signed statement does not verify over the entries the server lists. Export opens the Export page on it;
 * Delete asks first. A draft (a creation that did not finish) shows as such; the server deletes
 * it within a day.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Badge, Button, buttonClasses, cn, Dialog, EmptyState, Modal } from "@yggdrasil/ui";
import { PackageOpen } from "lucide-react";
import { useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import type { Project } from "../projects/data.ts";
import { deletedAccountMessage, membersQuery } from "../projects/members.ts";
import {
  checkedSnapshotQuery,
  deleteSnapshot,
  notesQuery,
  type SnapshotRow,
  snapshotsQuery,
} from "./api.ts";

const messages = defineMessages({
  title: { id: "snapshots.list.title", defaultMessage: "Snapshots" },
  none: { id: "snapshots.list.none", defaultMessage: "No snapshots yet." },
  noneNext: {
    id: "snapshots.list.noneNext",
    defaultMessage: "Freeze one to export or compare it.",
  },
  loading: { id: "snapshots.list.loading", defaultMessage: "Loading the snapshots…" },
  draft: { id: "snapshots.list.draft", defaultMessage: "Unfinished" },
  consensus: { id: "snapshots.list.consensus", defaultMessage: "Consensus applied" },
  opinions: { id: "snapshots.list.opinions", defaultMessage: "Every reader's answer" },
  export: { id: "snapshots.list.export", defaultMessage: "Export" },
  delete: { id: "snapshots.list.delete", defaultMessage: "Delete" },
  keep: { id: "snapshots.list.keep", defaultMessage: "Keep it" },
  deleteTitle: { id: "snapshots.list.deleteTitle", defaultMessage: "Delete this snapshot?" },
  deleteText: {
    id: "snapshots.list.deleteText",
    defaultMessage: "Releases made from it stay. Cannot be undone.",
  },
  unnamed: { id: "snapshots.list.unnamed", defaultMessage: "Unreadable name" },
});

const sealedMessage = defineMessage<{ when: string; who: string; version: number }>({
  id: "snapshots.list.sealed",
  defaultMessage: "Sealed {when} by {who} · settings version {version}",
});
const startedMessage = defineMessage<{ when: string; who: string }>({
  id: "snapshots.list.started",
  defaultMessage: "Started {when} by {who}; not sealed",
});
const countsMessage = defineMessage<{
  patients: number;
  studies: number;
  series: number;
  images: number;
  annotations: number;
}>({
  id: "snapshots.list.counts",
  defaultMessage:
    "{patients, plural, one {# patient} other {# patients}} · {studies, plural, one {# study} other {# studies}} · {series} series · {images, plural, one {# file} other {# files}} · {annotations, plural, one {# annotation} other {# annotations}}",
});
const unverifiedMessage = defineMessage({
  id: "snapshots.list.unverified",
  defaultMessage: "Altered or damaged: don't use it",
});

/** A snapshot's name, decrypted. */
export function SnapshotName({ project, row }: { project: Project; row: SnapshotRow }) {
  const intl = useIntl();
  const notes = useQuery(notesQuery(project.id, row));
  if (notes.isPending) return <span>…</span>;
  return <span>{notes.data?.name ?? intl.formatMessage(messages.unnamed)}</span>;
}

/**
 * The signature check of a snapshot: nothing on screen while it runs or once it passes (a valid
 * signature is not news; `data-state` says which, for tests), a plain warning when it fails.
 */
function Verification({ project, row }: { project: Project; row: SnapshotRow }) {
  const intl = useIntl();
  const checked = useQuery(checkedSnapshotQuery(project.id, row));
  if (row.sealed === null)
    return <Badge tone="neutral">{intl.formatMessage(messages.draft)}</Badge>;
  if (checked.isPending) return <span hidden data-guide="snapshots-check" data-state="checking" />;
  if (checked.isError) {
    return <Badge tone="error">{errorMessage(intl, checked.error)}</Badge>;
  }
  const { verification } = checked.data;
  if (verification.status === "verified") {
    return <span hidden data-guide="snapshots-check" data-state="verified" />;
  }
  return (
    <Badge tone="error" data-guide="snapshots-unverified">
      <span title={verification.status === "unverified" ? verification.reason : undefined}>
        {intl.formatMessage(unverifiedMessage)}
      </span>
    </Badge>
  );
}

function NotesText({ project, row }: { project: Project; row: SnapshotRow }) {
  const notes = useQuery(notesQuery(project.id, row));
  if (!notes.data?.notes) return null;
  return <p className="basis-full whitespace-pre-wrap text-xs text-fg-muted">{notes.data.notes}</p>;
}

export function SnapshotsList({
  project,
  className,
  readOnly = false,
}: {
  project: Project;
  className?: string;
  /** The list only: no export or delete (a phone). */
  readOnly?: boolean;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const snapshots = useQuery(snapshotsQuery(project.id));
  const members = useQuery({
    ...membersQuery(project.id),
    enabled: !!project.membership?.permissions.includes("members.manage"),
  });
  const [deleting, setDeleting] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (snapshotId: string) => deleteSnapshot(queryClient, project.id, snapshotId),
    onSuccess: () => setDeleting(null),
  });
  const emails = new Map(members.data?.map((m) => [m.userId, m.email]));
  const when = (value: string) => formatDateTime(intl, value);
  const rows = snapshots.data ?? [];
  return (
    <section
      className={cn(
        "flex min-h-0 min-w-0 flex-col gap-2 rounded-panel border border-line bg-surface p-4",
        className,
      )}
      data-guide="snapshots-list"
    >
      <h2 className="text-sm font-semibold">
        <FormattedMessage {...messages.title} />
      </h2>
      {snapshots.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, snapshots.error)}
        </p>
      )}
      {snapshots.isPending ? (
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
          {rows.length === 0 && (
            <li>
              <EmptyState
                size="compact"
                title={<FormattedMessage {...messages.none} />}
                description={<FormattedMessage {...messages.noneNext} />}
              />
            </li>
          )}
          {rows.map((row) => {
            const who =
              emails.get(row.createdBy) ??
              (members.data
                ? intl.formatMessage(deletedAccountMessage)
                : row.createdBy.slice(0, 8));
            return (
              <li
                key={row.id}
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-control border border-line px-3 py-2 text-sm"
                data-guide="snapshots-row"
                data-snapshot={row.id}
              >
                <div className="flex min-w-56 flex-1 flex-col gap-0.5">
                  <span className="font-medium" data-guide="snapshots-name-shown">
                    <SnapshotName project={project} row={row} />
                  </span>
                  <span className="text-xs text-fg-muted">
                    {row.sealed
                      ? intl.formatMessage(sealedMessage, {
                          when: when(row.sealed),
                          who,
                          version: row.manifestVersion,
                        })
                      : intl.formatMessage(startedMessage, { when: when(row.created), who })}
                  </span>
                </div>
                <Verification project={project} row={row} />
                <Badge>
                  {intl.formatMessage(row.consensus ? messages.consensus : messages.opinions)}
                </Badge>
                {row.sealed && (
                  <span className="basis-full text-xs text-fg-muted" data-guide="snapshots-counts">
                    {intl.formatMessage(countsMessage, {
                      patients: row.counts.patient,
                      studies: row.counts.study,
                      series: row.counts.series,
                      images: row.counts.asset,
                      annotations: row.counts.annotation,
                    })}
                  </span>
                )}
                <NotesText project={project} row={row} />
                {readOnly ? null : (
                  <div className="flex basis-full flex-wrap gap-2">
                    {row.sealed && (
                      <Link
                        to="/projects/$projectId/releases"
                        params={{ projectId: project.id }}
                        search={{ snapshot: row.id }}
                        className={`${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`}
                        data-guide="snapshots-export"
                      >
                        <PackageOpen aria-hidden />
                        <FormattedMessage {...messages.export} />
                      </Link>
                    )}
                    <Button onPress={() => setDeleting(row.id)} data-guide="snapshots-delete">
                      <FormattedMessage {...messages.delete} />
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {deleting !== null && (
        <Modal
          isOpen
          onOpenChange={(open) => !open && setDeleting(null)}
          data-guide="snapshots-delete-dialog"
        >
          <Dialog title={intl.formatMessage(messages.deleteTitle)} role="alertdialog">
            <p className="text-sm">
              <FormattedMessage {...messages.deleteText} />
            </p>
            {remove.error && (
              <p role="alert" className="text-sm text-error-fg">
                {errorMessage(intl, remove.error)}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onPress={() => setDeleting(null)}>
                <FormattedMessage {...messages.keep} />
              </Button>
              <Button
                variant="danger"
                onPress={() => remove.mutate(deleting)}
                isPending={remove.isPending}
                data-guide="snapshots-delete-confirm"
              >
                <FormattedMessage {...messages.delete} />
              </Button>
            </div>
          </Dialog>
        </Modal>
      )}
    </section>
  );
}
