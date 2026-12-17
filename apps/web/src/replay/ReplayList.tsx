/**
 * The side bar's Replay panel: the agent replays attached to the open series, each with the
 * agent's harness and model, the run's length and its objects, and the button that replays it in
 * the viewer.
 */
import { useQueries } from "@tanstack/react-query";
import { Button } from "@yggdrasil/ui";
import { Play, Square } from "lucide-react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { type ReplayFile, replayQuery } from "./load.ts";
import { durationText } from "./ReplayPlayer.tsx";

const messages = defineMessages({
  loading: { id: "replay.list.loading", defaultMessage: "Decrypting…" },
  replay: { id: "replay.list.replay", defaultMessage: "Replay" },
  stop: { id: "replay.list.stop", defaultMessage: "Stop replay" },
  note: {
    id: "replay.list.note",
    defaultMessage:
      "An AI agent's run on this series: what it said and looked at, its prompts, masks and commits. Read-only.",
  },
});

const summary = defineMessage<{ duration: string; objects: number; committed: number }>({
  id: "replay.list.summary",
  defaultMessage:
    "{duration} · {objects, plural, one {# object} other {# objects}} · {committed} committed",
});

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
    <div className="flex flex-col gap-2 p-3" data-guide="replay-list">
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.note} />
      </p>
      <ul className="flex flex-col gap-2">
        {files.map((entry, n) => {
          const query = loaded[n];
          const doc = query?.data;
          const shown = open === entry.file.asset;
          const committed = doc?.steps.filter(({ kind }) => kind === "commit").length ?? 0;
          return (
            <li
              key={entry.file.asset}
              className="flex flex-col gap-1.5 rounded-control border border-line p-2"
              data-guide="replay-entry"
            >
              {doc ? (
                <>
                  <span className="wrap-anywhere text-sm font-medium">
                    {[doc.agent.harness, doc.agent.model, doc.agent.effort]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  <span className="text-xs text-fg-muted tabular-nums">
                    {intl.formatMessage(summary, {
                      duration: durationText(intl, doc.duration),
                      objects: doc.objects.length,
                      committed,
                    })}
                  </span>
                </>
              ) : query?.isError ? (
                <span role="alert" className="wrap-anywhere text-xs text-error-fg">
                  {entry.file.name}: {errorMessage(intl, query.error)}
                </span>
              ) : (
                <span role="status" className="text-xs text-fg-muted">
                  <FormattedMessage {...messages.loading} />
                </span>
              )}
              <Button
                variant={shown ? "primary" : "secondary"}
                className="self-start"
                isDisabled={!doc}
                onPress={() => onOpen(shown ? null : entry)}
              >
                {shown ? (
                  <Square aria-hidden className="size-4" />
                ) : (
                  <Play aria-hidden className="size-4" />
                )}
                {intl.formatMessage(shown ? messages.stop : messages.replay)}
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
