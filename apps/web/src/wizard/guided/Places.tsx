/** Links to the screens where what a conversation about a project does not change is changed. */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { defineMessages, useIntl } from "react-intl";
import { meQuery } from "../../auth/session.ts";
import { stepMessages } from "../parts.tsx";
import type { Place } from "./driver.ts";

const messages = defineMessages({
  folders: { id: "guided.place.folders", defaultMessage: "Folders" },
  quota: { id: "guided.place.quota", defaultMessage: "Quotas in the console" },
  quotaAsk: {
    id: "guided.place.quotaAsk",
    defaultMessage: "Ask the installation’s administrators, with Feedback in the menu.",
  },
  editor: { id: "guided.place.editor", defaultMessage: "Open the full editor" },
});

const linkClasses =
  "inline-flex items-center gap-1 rounded-control text-selected-fg underline outline-none focus-visible:focus-ring [&_svg]:size-3.5";

export function PlaceLinks({
  places,
  projectId,
  onEditor,
}: {
  places: readonly Place[];
  projectId: string;
  /** Opens the full editor on the same draft. */
  onEditor: () => void;
}) {
  const intl = useIntl();
  const me = useQuery(meQuery);
  const params = { projectId };
  const arrow = <ArrowRight aria-hidden className="rtl:rotate-180" />;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm" data-guide="guided-places">
      {places.map((place) => {
        const step = place === "details" ? "basics" : undefined;
        return (
          <li key={place}>
            {place === "people" && (
              <Link to="/projects/$projectId/people" params={params} className={linkClasses}>
                {intl.formatMessage(stepMessages.members)}
                {arrow}
              </Link>
            )}
            {place === "folders" && (
              <Link
                to="/projects/$projectId/data"
                params={params}
                search={{ view: "folders" }}
                className={linkClasses}
              >
                {intl.formatMessage(messages.folders)}
                {arrow}
              </Link>
            )}
            {place === "processors" && (
              <Link to="/projects/$projectId/processors" params={params} className={linkClasses}>
                {intl.formatMessage(stepMessages.processors)}
                {arrow}
              </Link>
            )}
            {step && (
              <Link
                to="/projects/$projectId/setup"
                params={params}
                search={{ step }}
                className={linkClasses}
              >
                {intl.formatMessage(stepMessages[step])}
                {arrow}
              </Link>
            )}
            {place === "quota" &&
              (me.data?.isSuperadmin ? (
                <Link to="/admin/projects/$projectId" params={params} className={linkClasses}>
                  {intl.formatMessage(messages.quota)}
                  {arrow}
                </Link>
              ) : (
                <span className="text-fg-muted">{intl.formatMessage(messages.quotaAsk)}</span>
              ))}
            {place === "editor" && (
              <button type="button" className={linkClasses} onClick={onEditor}>
                {intl.formatMessage(messages.editor)}
                {arrow}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
