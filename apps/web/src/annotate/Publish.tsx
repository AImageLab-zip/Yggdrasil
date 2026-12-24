/**
 * Publishing to a demo project's visitors (spec §9): an open project's admins mark an annotation,
 * a known answer or a reference reading, as shown to visitors (`PUT …/annotations/{id}/published`),
 * or withdraw it. Visitors see it unless it is a draft. Publishing needs the statement that it
 * identifies nobody (`projects/dataCheck.tsx`).
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ToggleButton } from "@yggdrasil/ui";
import { Globe } from "lucide-react";
import { useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { api, unwrap } from "../api/client.ts";
import { KEYED } from "../crypto/keys.ts";
import { errorMessage } from "../errors.ts";
import { DATA_CHECK, ShowToVisitors } from "../projects/dataCheck.tsx";
import type { OpenedAnnotation } from "./api.ts";

const messages = defineMessages({
  publish: { id: "publish.toggle", defaultMessage: "Shown to visitors" },
  help: {
    id: "publish.help",
    defaultMessage: "Demo visitors see it, without author name.",
  },
});

/** The toggle of `item`'s publication to the project's visitors. */
export function PublishToggle({ projectId, item }: { projectId: string; item: OpenedAnnotation }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [asked, setAsked] = useState(false);
  const change = useMutation({
    mutationFn: async (published: boolean) =>
      unwrap(
        await api.PUT("/v1/projects/{project_id}/annotations/{annotation_id}/published", {
          params: { path: { project_id: projectId, annotation_id: item.row.id } },
          body: { published, ...(published && { dataCheck: DATA_CHECK }) },
        }),
      ),
    onSuccess: () => {
      setAsked(false);
      return queryClient.invalidateQueries({ queryKey: [...KEYED, projectId, "annotations"] });
    },
  });
  const published = change.isPending ? change.variables : item.row.published === true;
  return (
    <>
      <ToggleButton
        isSelected={published || asked}
        isDisabled={change.isPending}
        onChange={(next) => {
          if (published) change.mutate(false);
          else setAsked(next);
        }}
        className="px-2 text-xs"
        data-guide="annotation-publish"
      >
        <Globe aria-hidden />
        <span title={intl.formatMessage(messages.help)}>
          <FormattedMessage {...messages.publish} />
        </span>
      </ToggleButton>
      {asked && (
        <ShowToVisitors
          onShow={() => change.mutate(true)}
          onCancel={() => setAsked(false)}
          isPending={change.isPending}
        />
      )}
      {change.error && (
        <p role="alert" className="basis-full text-sm text-error-fg">
          {errorMessage(intl, change.error)}
        </p>
      )}
    </>
  );
}
