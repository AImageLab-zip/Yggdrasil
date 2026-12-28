/**
 * Makes the project's key by itself as soon as its setup opens, on any step: an end-to-end
 * encrypted project's, or a server-encrypted one's from before the server made them. Nothing shows
 * while it works; a failure does, with "Try again", since the project cannot be created without it.
 */
import { useQuery } from "@tanstack/react-query";
import { Button } from "@yggdrasil/ui";
import { RotateCcw } from "lucide-react";
import { defineMessages, FormattedMessage } from "react-intl";
import type { Project } from "../projects/data.ts";
import { Failure } from "./parts.tsx";
import { projectKeyQuery } from "./setup.ts";

const messages = defineMessages({
  failed: {
    id: "wizard.key.failed",
    defaultMessage:
      "The project's encryption could not be set up. The project can't be created until it is.",
  },
  retry: { id: "wizard.key.retry", defaultMessage: "Try again" },
});

export function KeyMaker({ project }: { project: Project }) {
  const key = useQuery({ ...projectKeyQuery(project), enabled: project.status === "shell" });
  if (project.status !== "shell" || !key.error) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-surface px-4 py-2.5 lg:px-6"
      data-guide="project-key-failed"
    >
      <div className="flex min-w-0 flex-[1_1_20rem] flex-col gap-0.5">
        <p className="text-sm font-medium">
          <FormattedMessage {...messages.failed} />
        </p>
        <Failure error={key.error} />
      </div>
      <Button
        isPending={key.isFetching}
        onPress={() => void key.refetch()}
        data-guide="project-key-retry"
      >
        <RotateCcw aria-hidden />
        <FormattedMessage {...messages.retry} />
      </Button>
    </div>
  );
}
