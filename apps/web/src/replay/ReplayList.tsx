/**
 * The side bar's Replay panel: the agent runs recorded on the open series, one row each, to be
 * scanned and compared: the model, its host and effort, how long the run took, its steps, and what
 * it committed (each object in its colour). A row plays its run; the run playing is marked and
 * stops from its row.
 */
import { useQueries } from "@tanstack/react-query";
import { activeCellClasses, activeRowClasses, cn } from "@yggdrasil/ui";
import { Play, Square } from "lucide-react";
import { useMemo } from "react";
import { Button as RACButton } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { runOutcome } from "./describe.ts";
import type { ReplayDocument } from "./document.ts";
import { objectColor } from "./layers.ts";
import { type ReplayFile, replayQuery } from "./load.ts";
import { committedCount } from "./ReplayPlayer.tsx";
import { agentDetails, runFacts } from "./ReplayRun.tsx";

const messages = defineMessages({
  loading: { id: "replay.list.loading", defaultMessage: "Decrypting…" },
  note: {
    id: "replay.list.note",
    defaultMessage:
      "AI agents' runs on this series: what each looked at, said and committed. Read-only.",
  },
  playing: { id: "replay.list.playing", defaultMessage: "Playing" },
  nothing: { id: "replay.end.nothing", defaultMessage: "Nothing committed" },
});

const playLabel = defineMessage<{ model: string }>({
  id: "replay.list.play",
  defaultMessage: "Play the run of {model}",
});
const stopLabel = defineMessage<{ model: string }>({
  id: "replay.list.stop",
  defaultMessage: "Stop the run of {model}",
});

function Row({
  doc,
  shown,
  onPress,
}: {
  doc: ReplayDocument;
  shown: boolean;
  onPress: () => void;
}) {
  const intl = useIntl();
  const outcome = useMemo(() => runOutcome(doc), [doc]);
  const Icon = shown ? Square : Play;
  return (
    <RACButton
      onPress={onPress}
      aria-label={intl.formatMessage(shown ? stopLabel : playLabel, { model: doc.agent.model })}
      aria-current={shown || undefined}
      className={cn(
        "grid w-full grid-cols-[minmax(0,1fr)_1.75rem] gap-x-2 px-3 py-2.5 text-start outline-none data-focus-visible:focus-ring data-focus-visible:-outline-offset-2 data-hovered:bg-subtle",
        shown && activeRowClasses,
      )}
    >
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <span aria-hidden className="size-2 shrink-0 bg-model" />
          <span className="min-w-0 wrap-anywhere">{doc.agent.model}</span>
        </span>
        <span className="ps-4 text-xs text-fg-muted wrap-anywhere">
          {agentDetails(intl, doc.agent)}
        </span>
        <span className="ps-4 text-xs text-fg-muted tabular-nums">{runFacts(intl, doc)}</span>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 ps-4 text-xs text-fg-muted">
          <span className={cn(outcome.committed.length === 0 && "text-fg")}>
            {outcome.committed.length === 0
              ? intl.formatMessage(messages.nothing)
              : intl.formatMessage(committedCount, {
                  committed: outcome.committed.length,
                  objects: outcome.objects,
                })}
          </span>
          {outcome.committed.length > 0 && (
            <span aria-hidden className="flex gap-px">
              {outcome.committed.map((object) => (
                <span
                  key={object.instance}
                  className="size-2"
                  style={{ backgroundColor: objectColor(object.instance) }}
                />
              ))}
            </span>
          )}
        </span>
        {shown && (
          <span className="ps-4 text-xs font-medium text-model-fg">
            {intl.formatMessage(messages.playing)}
          </span>
        )}
      </span>
      <span
        aria-hidden
        className={cn(
          "grid size-7 place-items-center self-center border",
          shown ? activeCellClasses : "border-line-strong text-fg",
        )}
      >
        <Icon className="size-3.5" />
      </span>
    </RACButton>
  );
}

export function ReplayList({
  projectId,
  files,
  open,
  onOpen,
}: {
  projectId: string;
  files: readonly ReplayFile[];
  /** The asset of the replay shown, if any. */
  open: string | null;
  onOpen: (file: ReplayFile | null) => void;
}) {
  const intl = useIntl();
  const loaded = useQueries({ queries: files.map(({ file }) => replayQuery(projectId, file)) });
  return (
    <div className="flex flex-col" data-guide="replay-list">
      <p className="px-3 pt-3 pb-2 text-xs text-fg-muted">
        <FormattedMessage {...messages.note} />
      </p>
      <ul className="flex flex-col border-t border-line">
        {files.map((entry, n) => {
          const query = loaded[n];
          const doc = query?.data;
          const shown = open === entry.file.asset;
          return (
            <li key={entry.file.asset} className="border-b border-line" data-guide="replay-entry">
              {doc ? (
                <Row doc={doc} shown={shown} onPress={() => onOpen(shown ? null : entry)} />
              ) : query?.isError ? (
                <p role="alert" className="wrap-anywhere px-3 py-2.5 text-xs text-error-fg">
                  {entry.file.name}: {errorMessage(intl, query.error)}
                </p>
              ) : (
                <p role="status" className="px-3 py-2.5 text-xs text-fg-muted">
                  <FormattedMessage {...messages.loading} />
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
