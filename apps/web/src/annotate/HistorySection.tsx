/**
 * The item's history in the task panel (view mode; spec §12): the annotation sessions that
 * changed its annotations, newest first, with who, when, how long and what. Any session's final
 * state can be previewed: its masks and shapes in the viewer, its other answers here, as text; a
 * member restores one of their own sessions, or deletes one that has ended (its work reverted on
 * every item it touched, what it deleted brought back, its masks deleted).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import type { Task } from "@yggdrasil/specs";
import { Badge, Button, cn, Dialog, Modal } from "@yggdrasil/ui";
import { ToolAction, useShell } from "@yggdrasil/viewer-shell";
import { Eye, EyeOff, RotateCcw, Trash2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { FieldRenderer } from "../fields/FieldRenderer.tsx";
import { membersQuery } from "../projects/members.ts";
import type { OpenedAnnotation } from "./api.ts";
import {
  apiHistoryIo,
  deletable,
  deleteSession,
  type HistoryItem,
  idle,
  previewOf,
  refreshHistory,
  restorable,
  restoreSession,
  type SessionHistory,
  sessionHistoryQuery,
  sessionState,
} from "./history.ts";
import type { AnnotationSession } from "./session.ts";

const messages = defineMessages({
  title: { id: "history.title", defaultMessage: "History" },
  loading: { id: "history.loading", defaultMessage: "Loading the history…" },
  empty: { id: "history.empty", defaultMessage: "No sessions yet" },
  you: { id: "history.you", defaultMessage: "You" },
  someone: { id: "history.someone", defaultMessage: "Someone else" },
  open: { id: "history.open", defaultMessage: "In progress" },
  idle: { id: "history.idle", defaultMessage: "Idle" },
  idleHint: {
    id: "history.idleHint",
    defaultMessage:
      "No activity for a while: its tab was closed, or left. It ends after 30 minutes.",
  },
  discarded: { id: "history.discarded", defaultMessage: "Deleted" },
  preview: { id: "history.preview", defaultMessage: "Preview" },
  hidePreview: { id: "history.hidePreview", defaultMessage: "Hide preview" },
  previewNote: {
    id: "history.previewNote",
    defaultMessage: "Shows this session's final state.",
  },
  answers: { id: "history.answers", defaultMessage: "Final answers" },
  restore: { id: "history.restore", defaultMessage: "Restore" },
  delete: { id: "history.delete", defaultMessage: "Delete this session" },
  deleteTitle: { id: "history.deleteTitle", defaultMessage: "Delete this session?" },
  deleteText: {
    id: "history.deleteText",
    defaultMessage: "Reverts every change this session made, on all items.",
  },
  keep: { id: "history.keep", defaultMessage: "Keep it" },
  superseded: {
    id: "history.superseded",
    defaultMessage: "Changed since: delete later sessions first.",
  },
});
/** A row's own small icon button. */
const ROW_ACTION = "size-6.5 [&_svg]:size-3.5";

const activeTime = defineMessage<{ minutes: number }>({
  id: "history.active",
  defaultMessage: "{minutes, plural, one {# minute} other {# minutes}} active",
});
const activeShort = defineMessage<{ minutes: number }>({
  id: "history.activeShort",
  defaultMessage: "{minutes} min",
});
const changed = defineMessage<{ count: number; tasks: string }>({
  id: "history.changed",
  defaultMessage: "{count, plural, one {# annotation} other {# annotations}}: {tasks}",
});

export interface HistorySectionProps {
  readonly projectId: string;
  readonly userId: string;
  readonly item: HistoryItem;
  readonly session: AnnotationSession;
  /** Whether the member may change annotations here (restore, delete their sessions). */
  readonly canWrite: boolean;
  /** Whether the member sees members' emails (`usage.read`). */
  readonly canSeeMembers: boolean;
  readonly taskName: (taskId: string) => string;
  /** The task of an answer the panel shows as text (not a shape or a mask), if `taskId` is one. */
  readonly answerTask: (taskId: string) => Task | undefined;
  readonly registry: PluginRegistry;
  /** The session previewed, if one is. */
  readonly previewing: string | null;
  /** Shows a session's final state in the viewer (null: none). */
  readonly onPreview: (id: string | null, states: readonly OpenedAnnotation[]) => void;
}

export function HistorySection({
  projectId,
  userId,
  item,
  session,
  canWrite,
  canSeeMembers,
  taskName,
  answerTask,
  registry,
  previewing,
  onPreview,
}: HistorySectionProps) {
  const intl = useIntl();
  const { compact } = useShell();
  const queryClient = useQueryClient();
  const history = useQuery(sessionHistoryQuery(projectId, item, userId));
  const members = useQuery({ ...membersQuery(projectId), enabled: canSeeMembers });
  const [deleting, setDeleting] = useState<SessionHistory | null>(null);
  const io = apiHistoryIo(queryClient, projectId);
  const done = async (ids: readonly string[]) => {
    session.forget(ids);
    onPreview(null, []);
    await refreshHistory(queryClient, projectId, item);
  };
  const preview = useMutation({
    mutationFn: async (entry: SessionHistory) => (await sessionState(io, entry)).map(previewOf),
    onSuccess: (states, entry) => onPreview(entry.id, states),
  });
  const restore = useMutation({
    mutationFn: (entry: SessionHistory) => restoreSession(io, entry),
    onSettled: (ids) => done(ids ?? []),
  });
  const remove = useMutation({
    mutationFn: (entry: SessionHistory) => deleteSession(io, entry.id),
    onSuccess: async (ids) => {
      setDeleting(null);
      await done(ids);
    },
    // Partly done: what was written shows; deleting again finishes it.
    onError: () => void refreshHistory(queryClient, projectId, item),
  });

  const who = (entry: SessionHistory) => {
    if (entry.userId === userId) return intl.formatMessage(messages.you);
    return (
      members.data?.find((member) => member.userId === entry.userId)?.email ??
      intl.formatMessage(messages.someone)
    );
  };
  const failure = preview.error ?? restore.error;

  let list: ReactNode;
  if (history.isError) {
    list = (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, history.error)}
      </p>
    );
  } else if (!history.data) {
    list = (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  } else if (history.data.length === 0) {
    list = (
      <p className="text-sm text-fg-muted" data-guide="history-empty">
        <FormattedMessage {...messages.empty} />
      </p>
    );
  } else {
    list = (
      <ul className="flex flex-col" data-guide="history-sessions">
        {history.data.map((entry) => {
          const own = entry.userId === userId;
          const tasks = [...new Set(entry.changes.map((change) => taskName(change.task)))];
          const shown = previewing === entry.id;
          const busy = restore.isPending || remove.isPending || preview.isPending;
          const superseded =
            own &&
            entry.endedAt !== null &&
            entry.discardedAt === null &&
            entry.changes.some((change) => change.standing === "superseded");
          return (
            <li
              key={entry.id}
              className={cn(
                "flex flex-col border-b border-line py-1.5 ps-3 pe-1.5",
                shown && "bg-signal-600/10",
              )}
              data-guide="history-session"
            >
              <div className="flex min-h-6 min-w-0 items-center gap-2 text-[0.8125rem]">
                <span className="min-w-0 wrap-break-word font-medium" title={who(entry)}>
                  {who(entry)}
                </span>
                <span className="shrink-0 font-mono text-[0.6875rem] text-fg-muted tabular-nums">
                  {intl.formatDate(entry.startedAt, { dateStyle: "short", timeStyle: "short" })}
                </span>
                <span
                  className="ms-auto shrink-0 font-mono text-[0.6875rem] text-fg-muted tabular-nums"
                  title={intl.formatMessage(activeTime, {
                    minutes: Math.max(1, Math.round(entry.activeSeconds / 60)),
                  })}
                >
                  {intl.formatMessage(activeShort, {
                    minutes: Math.max(1, Math.round(entry.activeSeconds / 60)),
                  })}
                </span>
                {entry.endedAt === null &&
                  (idle(entry) ? (
                    <Badge tone="signal" data-guide="history-idle">
                      <span title={intl.formatMessage(messages.idleHint)}>
                        <FormattedMessage {...messages.idle} />
                      </span>
                    </Badge>
                  ) : (
                    <Badge tone="info">
                      <FormattedMessage {...messages.open} />
                    </Badge>
                  ))}
                {entry.discardedAt !== null && (
                  <Badge tone="signal" data-guide="history-discarded">
                    <FormattedMessage {...messages.discarded} />
                  </Badge>
                )}
              </div>
              <div className="flex min-h-7 min-w-0 items-center gap-0.5 text-xs text-fg-muted">
                <span
                  className="min-w-0 flex-1 wrap-break-word"
                  title={intl.formatMessage(changed, {
                    count: entry.changes.length,
                    tasks: intl.formatList(tasks),
                  })}
                >
                  {intl.formatMessage(changed, {
                    count: entry.changes.length,
                    tasks: intl.formatList(tasks),
                  })}
                </span>
                {entry.discardedAt === null && (
                  <>
                    <ToolAction
                      icon={shown ? EyeOff : Eye}
                      label={intl.formatMessage(shown ? messages.hidePreview : messages.preview)}
                      placement="start"
                      className={cn(ROW_ACTION, shown && "text-signal-600")}
                      isDisabled={busy}
                      onPress={() => (shown ? onPreview(null, []) : preview.mutate(entry))}
                      data-guide="history-preview"
                    />
                    {own && canWrite && restorable(entry) && (
                      <ToolAction
                        icon={RotateCcw}
                        label={intl.formatMessage(messages.restore)}
                        placement="start"
                        className={ROW_ACTION}
                        isDisabled={busy}
                        onPress={() => restore.mutate(entry)}
                        data-guide="history-restore"
                      />
                    )}
                    {own && canWrite && deletable(entry) && (
                      <ToolAction
                        icon={Trash2}
                        label={intl.formatMessage(messages.delete)}
                        placement="start"
                        className={cn(ROW_ACTION, "data-hovered:text-error-fg")}
                        isDisabled={busy}
                        onPress={() => {
                          remove.reset();
                          setDeleting(entry);
                        }}
                        data-guide="history-delete"
                      />
                    )}
                  </>
                )}
              </div>
              {superseded && (
                <p
                  className="wrap-break-word text-xs text-fg-muted"
                  title={intl.formatMessage(messages.superseded)}
                >
                  <FormattedMessage {...messages.superseded} />
                </p>
              )}
              {shown && (
                <p
                  className="wrap-break-word text-xs text-fg-muted"
                  title={intl.formatMessage(messages.previewNote)}
                >
                  <FormattedMessage {...messages.previewNote} />
                </p>
              )}
              {shown && preview.variables?.id === entry.id && preview.data && (
                <PreviewAnswers states={preview.data} answerTask={answerTask} registry={registry} />
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section
      className={cn("flex flex-col [&>p]:px-3 [&>p]:py-2", compact && "border-t border-line pt-3")}
      data-guide="history"
    >
      {/* On a desktop the side bar's panel names it. */}
      {compact && (
        <h3 className="text-sm font-semibold">
          <FormattedMessage {...messages.title} />
        </h3>
      )}
      {failure && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, failure)}
        </p>
      )}
      {list}
      {deleting && (
        <Modal isOpen onOpenChange={(open) => !open && setDeleting(null)}>
          <Dialog title={intl.formatMessage(messages.deleteTitle)} role="alertdialog">
            <p className="text-sm">{intl.formatMessage(messages.deleteText)}</p>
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
                data-guide="history-delete-confirm"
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

/** A task without its condition: a previewed answer shows whatever the other answers were. */
function unconditional(task: Task): Task {
  const { showIf: _condition, ...rest } = task;
  return rest;
}

/** The answers (not shapes or masks) of a previewed session's final state, as text. */
function PreviewAnswers({
  states,
  answerTask,
  registry,
}: {
  readonly states: readonly OpenedAnnotation[];
  readonly answerTask: (taskId: string) => Task | undefined;
  readonly registry: PluginRegistry;
}) {
  const answers = states.flatMap((state) => {
    const task = answerTask(state.row.task.split("@")[0] ?? "");
    return task ? [{ id: state.row.id, task: unconditional(task), body: state.body }] : [];
  });
  if (answers.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 border-t border-line pt-2" data-guide="history-answers">
      <h4 className="text-xs font-semibold">
        <FormattedMessage {...messages.answers} />
      </h4>
      {answers.map(({ id, task, body }) => (
        <FieldRenderer
          key={id}
          fields={[task]}
          values={{ [task.id]: body }}
          onChange={() => {}}
          registry={registry}
          asText
          density="compact"
        />
      ))}
    </div>
  );
}
