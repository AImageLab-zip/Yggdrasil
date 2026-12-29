/**
 * The project's two switches for anonymizing its pictures (spec §7), in the set-up's Details and in
 * the settings. They are the project's, not its manifest's: each applies as it is ticked.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Checkbox } from "@yggdrasil/ui";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { api, unwrap } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { type Project, projectQuery, projectsQuery } from "../projects/data.ts";
import { Section } from "../wizard/parts.tsx";

const messages = defineMessages({
  title: { id: "anonymize.project.title", defaultMessage: "Pictures" },
  help: {
    id: "anonymize.project.help",
    defaultMessage:
      "Annotators cover names and faces with black boxes. The uploaded files never change: releases black out their own copy.",
  },
  anonymize: { id: "anonymize.project.anonymize", defaultMessage: "Anonymize pictures" },
  first: {
    id: "anonymize.project.first",
    defaultMessage: "Check pictures before readers see them",
  },
  demo: {
    id: "anonymize.project.demo",
    defaultMessage: "Not in a public demo: visitors get the pictures as they are.",
  },
});

export function ProjectSwitches({ project }: { project: Project }) {
  const intl = useIntl();
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: async (body: { anonymize?: boolean; checkFirst?: boolean }) =>
      unwrap(
        await api.PATCH("/v1/projects/{project_id}", {
          params: { path: { project_id: project.id } },
          body,
        }),
      ),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: projectQuery(project.id).queryKey, exact: true });
      await client.invalidateQueries({ queryKey: projectsQuery.queryKey, exact: true });
    },
  });
  const wanted = change.isPending ? change.variables : undefined;
  const on = wanted?.anonymize ?? project.anonymize;
  const blocked = project.demo && !project.anonymize;
  const locked =
    change.isPending || !project.membership?.permissions.includes("manifest.edit") || blocked;
  return (
    <Section
      title={intl.formatMessage(messages.title)}
      guide="project-anonymize"
      help={intl.formatMessage(messages.help)}
    >
      <Checkbox
        isSelected={on}
        isDisabled={locked}
        onChange={(anonymize) => change.mutate({ anonymize })}
        data-guide="project-anonymize-on"
      >
        <FormattedMessage {...messages.anonymize} />
      </Checkbox>
      {on && (
        <div className="ps-6">
          <Checkbox
            isSelected={wanted?.checkFirst ?? project.checkFirst}
            isDisabled={locked}
            onChange={(checkFirst) => change.mutate({ checkFirst })}
            data-guide="project-check-first"
          >
            <FormattedMessage {...messages.first} />
          </Checkbox>
        </div>
      )}
      {blocked && (
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.demo} />
        </p>
      )}
      {change.error && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, change.error)}
        </p>
      )}
    </Section>
  );
}
