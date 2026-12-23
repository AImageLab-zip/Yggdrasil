/**
 * What changing a published project adds to the guided conversation: what the draft changes, in
 * words, and what saved annotations and answers use of what it takes away, counted in this
 * browser (`migration.ts`) and read by the panel, the review and the driver from one query.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { useIntl } from "react-intl";
import { registry } from "../../plugins.ts";
import type { Project } from "../../projects/data.ts";
import { type DraftChange, draftChanges } from "../changes.ts";
import { useText } from "../items.tsx";
import { type Survey, surveyQuery, takenAway } from "../migration.ts";
import type { OperationContext } from "../operations.ts";
import type { PublishedText } from "../usePublished.ts";
import { changeText } from "./changeText.ts";
import type { ChangeContext } from "./driver.ts";

export interface ProjectChange {
  readonly context: ChangeContext;
  readonly changes: readonly DraftChange[];
  /** The survey, once something needs counting and it is done. */
  readonly survey: Survey | undefined;
  readonly counting: {
    readonly needed: boolean;
    readonly error: unknown;
    readonly retry: () => void;
  };
}

/** Undefined while the project is being created. */
export function useChange(
  project: Project,
  { version, base, exact }: PublishedText,
  text: string,
): ProjectChange | undefined {
  const intl = useIntl();
  const read = useText();
  const queryClient = useQueryClient();
  const pipeline = !!project.pipelineVersion;
  const operations = useMemo<OperationContext>(
    () => ({
      registry,
      legacyProcessors: !pipeline,
      ...(exact !== undefined && { previous: exact }),
    }),
    [exact, pipeline],
  );
  const changesOf = useCallback(
    (draft: string) => (base === undefined ? [] : draftChanges(base, draft, { pipeline })),
    [base, pipeline],
  );
  const describe = useCallback(
    (change: DraftChange) => changeText(change, registry, intl, read),
    [intl, read],
  );
  const context = useMemo<ChangeContext | undefined>(
    () =>
      base === undefined
        ? undefined
        : {
            version,
            base,
            operations,
            changes: changesOf,
            describe,
            existing: (draft) =>
              queryClient.fetchQuery(surveyQuery(project.id, version, base, draft, registry)),
          },
    [version, base, operations, changesOf, describe, queryClient, project.id],
  );
  const changes = useMemo(() => changesOf(text), [changesOf, text]);
  const needed = useMemo(
    () => base !== undefined && takenAway(base, text, registry).keys.size > 0,
    [base, text],
  );
  const survey = useQuery({
    ...surveyQuery(project.id, version, base ?? text, text, registry),
    enabled: needed,
  });
  if (!context) return undefined;
  return {
    context,
    changes,
    survey: needed ? survey.data : undefined,
    counting: { needed, error: survey.error, retry: () => void survey.refetch() },
  };
}
