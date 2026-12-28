/**
 * A project's statistics (spec §6, since 1.68.0): progress and activity the server counts from
 * plaintext metadata, and statistics reports the export worker computes on the annotations'
 * content. This browser decrypts and computes nothing (`stats/StatisticsView.tsx`).
 */
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { PageHeader } from "@yggdrasil/ui";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { meQuery } from "../auth/session.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { projectQuery } from "../projects/data.ts";
import { useEncryption } from "../projects/encryption.ts";
import { usePublishedManifest } from "../projects/manifest.ts";
import { NotFoundInLayout } from "../shell/RouteStates.tsx";
import { StatisticsView } from "../stats/StatisticsView.tsx";

const route = getRouteApi("/app/keys/projects/$projectId/statistics");

const messages = defineMessages({
  title: { id: "statsPage.title", defaultMessage: "Statistics" },
  intro: {
    id: "statsPage.intro",
    defaultMessage: "Progress as the server counts it; reports on the annotations' content.",
  },
  loading: { id: "statsPage.loading", defaultMessage: "Loading the project…" },
});

function Page({ projectId }: { projectId: string }) {
  const { tab = "progress" } = route.useSearch();
  const navigate = route.useNavigate();
  const project = useQuery(projectQuery(projectId));
  const me = useQuery(meQuery);
  const intl = useIntl();
  const manifest = usePublishedManifest(project.data);
  // A project the account cannot read never gets here: the route's gate shows it unavailable.
  if (project.isError) {
    return (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, project.error)}
      </p>
    );
  }
  if (!project.data || !me.data || ((project.data.manifestVersion ?? 0) > 0 && !manifest)) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  if (!manifest || !project.data.membership?.permissions.includes("data.read")) {
    return <NotFoundInLayout />;
  }
  return (
    <>
      <PageHeader
        title={<FormattedMessage {...messages.title} />}
        subtitle={<FormattedMessage {...messages.intro} />}
        data-guide="stats-page"
      />
      <StatisticsView
        project={project.data}
        manifest={manifest}
        tab={tab}
        onTab={(next) =>
          void navigate({
            search: (previous) => ({ ...previous, tab: next === "progress" ? undefined : next }),
            replace: true,
          })
        }
      />
    </>
  );
}

export function StatisticsPage() {
  const { projectId } = route.useParams();
  const project = useQuery(projectQuery(projectId));
  const encryption = useEncryption(project.data ?? { id: projectId, encryption: "e2e" });
  usePageGuide(encryption === "server" ? TOURS["statistics.server"] : TOURS.statistics);
  return (
    <div className="mx-auto flex w-full frame:h-full max-w-[120rem] flex-col gap-3">
      <Page projectId={projectId} />
    </div>
  );
}
