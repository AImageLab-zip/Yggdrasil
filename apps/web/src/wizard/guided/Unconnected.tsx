/**
 * The models a set-up chose, being connected to the project it made. Creating the project
 * publishes it first; this then connects them, says so while it does, and stays, naming what is
 * left, until they are or the admin leaves them out. What is left is kept on this device with the
 * conversation, so a closed tab or a failure only waits for the next visit: pressing again goes on
 * from where it stopped.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@yggdrasil/ui";
import { useEffect } from "react";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { errorMessage } from "../../errors.ts";
import { connectSteps } from "../../processors/connect.ts";
import type { Project } from "../../projects/data.ts";
import { formatValues } from "./say.ts";
import { conversationQuery, keepUnconnected } from "./store.ts";

const messages = defineMessages({
  again: { id: "guided.connect.again", defaultMessage: "Try again" },
  leave: { id: "guided.connect.leave", defaultMessage: "Leave them out" },
  kept: {
    id: "guided.connect.kept",
    defaultMessage: "The project is created and works without them.",
  },
});
const connecting = defineMessage<{ names: string }>({
  id: "guided.connect.connecting",
  defaultMessage: "Connecting {names} to the project…",
});
const failed = defineMessage<{ names: string }>({
  id: "guided.connect.failed",
  defaultMessage: "Not connected yet: {names}.",
});

/** Projects whose models this page already tried to connect by itself. */
const tried = new Set<string>();

export function UnconnectedModels({ project }: { project: Project }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const admin = !!project.membership?.permissions.includes("processors.manage");
  const enabled = admin && !!project.manifestVersion;
  const conversation = useQuery({ ...conversationQuery(project.id), enabled });
  const steps = (enabled && conversation.data?.unconnected) || [];
  const connect = useMutation({
    mutationFn: () => connectSteps(queryClient, project.id, steps),
    onSuccess: (left) => keepUnconnected(queryClient, project.id, left),
  });
  const { mutate } = connect;
  const waiting = steps.length > 0;
  useEffect(() => {
    if (!waiting || tried.has(project.id)) return;
    tried.add(project.id);
    mutate();
  }, [waiting, project.id, mutate]);
  if (!waiting) return null;
  const names = intl.formatList(
    steps.map((step) => (typeof step.name === "string" ? step.name : step.id)),
    { type: "conjunction" },
  );
  return (
    <section
      role={connect.isPending ? "status" : "alert"}
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border border-line bg-surface px-3 py-2 text-sm"
      data-guide="models-unconnected"
    >
      {connect.isPending ? (
        <p>{formatValues(intl, connecting, { names })}</p>
      ) : (
        <>
          <div className="min-w-0 flex-1 basis-72">
            <p>{formatValues(intl, failed, { names })}</p>
            <p className="text-xs text-fg-muted">
              {connect.error ? `${errorMessage(intl, connect.error)} ` : ""}
              {intl.formatMessage(messages.kept)}
            </p>
          </div>
          <Button onPress={() => connect.mutate()} data-guide="models-connect-again">
            {intl.formatMessage(messages.again)}
          </Button>
          <Button variant="ghost" onPress={() => void keepUnconnected(queryClient, project.id, [])}>
            {intl.formatMessage(messages.leave)}
          </Button>
        </>
      )}
    </section>
  );
}
