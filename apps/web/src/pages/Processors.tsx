/**
 * A project's processors and jobs (spec §10), in views kept in the URL (`view`): the pipeline
 * (what starts each processor, what it writes, what reads that; the default), which admins edit
 * here, the jobs with their decrypted logs for every member, and, for superadmins only, the
 * connections: registrations, pairing, tokens, revoking and removing.
 */
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { cn, PageHeader, Tab, TabList, TabPanel, Tabs } from "@yggdrasil/ui";
import { ListChecks, Plug, Workflow } from "lucide-react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { meQuery } from "../auth/session.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { JobsPanel } from "../processors/JobsPanel.tsx";
import { PipelineView } from "../processors/PipelineView.tsx";
import { FullAccessBadges } from "../processors/ProcessorBadges.tsx";
import { ProcessorsPanel } from "../processors/ProcessorsPanel.tsx";
import { PROCESSOR_VIEWS, type ProcessorView } from "../processors/search.ts";
import { projectQuery } from "../projects/data.ts";
import { usePublishedManifest } from "../projects/manifest.ts";
import { UnconnectedModels } from "../wizard/guided/Unconnected.tsx";

const route = getRouteApi("/app/keys/projects/$projectId/processors");

const messages = defineMessages({
  loading: { id: "processorsPage.loading", defaultMessage: "Loading the project…" },
  title: { id: "processorsPage.title", defaultMessage: "Processors" },
  views: { id: "processorsPage.views", defaultMessage: "Processor views" },
  pipeline: { id: "processorsPage.pipeline", defaultMessage: "Pipeline" },
  jobs: { id: "processorsPage.jobs", defaultMessage: "Jobs" },
  connections: { id: "processorsPage.connections", defaultMessage: "Connections" },
});

function Page({ projectId }: { projectId: string }) {
  const project = useQuery(projectQuery(projectId));
  const me = useQuery(meQuery);
  const intl = useIntl();
  const manifest = usePublishedManifest(project.data);
  const search = route.useSearch();
  const navigate = route.useNavigate();
  // Connections (registrations, pairing, tokens) are superadmins' (owner decision of 29
  // November 2026): project admins edit the pipeline and add what the installation offers.
  const technical = !!me.data?.isSuperadmin;
  const asked: ProcessorView = search.view ?? "pipeline";
  const view: ProcessorView = asked === "connections" && !technical ? "pipeline" : asked;
  /** Another view; `replace` for the tabs themselves, so arrow keys do not fill the history. */
  const show = (
    next: ProcessorView,
    filters: { processor?: string; status?: string } = {},
    replace = false,
  ) =>
    void navigate({
      search: (previous) => ({
        ...previous,
        ...filters,
        view: next === "pipeline" ? undefined : next,
      }),
      replace,
    });
  // A project the account cannot read never gets here: the route's gate shows it unavailable.
  if (project.isError) {
    return (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, project.error)}
      </p>
    );
  }
  if (!project.data || !me.data) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  return (
    <>
      <PageHeader
        title={<FormattedMessage {...messages.title} />}
        // Processors that decrypt everything stay named here, where they are granted (spec §8).
        status={<FullAccessBadges project={project.data} />}
      />
      <Tabs
        // The pipeline fills the window (`frame:`): its canvas and card panel, no page scroll.
        className="frame:min-h-0 frame:flex-1"
        selectedKey={view}
        onSelectionChange={(key) => {
          const next = PROCESSOR_VIEWS.find((v) => v === key);
          if (next) show(next, {}, true);
        }}
      >
        <TabList aria-label={intl.formatMessage(messages.views)} data-guide="processors-views">
          <Tab id="pipeline" data-guide="processors-view-pipeline">
            <Workflow aria-hidden />
            <FormattedMessage {...messages.pipeline} />
          </Tab>
          <Tab id="jobs" data-guide="processors-view-jobs">
            <ListChecks aria-hidden />
            <FormattedMessage {...messages.jobs} />
          </Tab>
          {technical && (
            <Tab id="connections" data-guide="processors-view-connections">
              <Plug aria-hidden />
              <FormattedMessage {...messages.connections} />
            </Tab>
          )}
        </TabList>
        <TabPanel
          id="pipeline"
          className="flex flex-col pt-4 frame:min-h-0 frame:flex-1 frame:pb-0"
        >
          <UnconnectedModels project={project.data} />
          <PipelineView
            project={project.data}
            manifest={manifest}
            onShowJobs={(processor) => show("jobs", { processor })}
            onShowConnections={() => show("connections")}
          />
        </TabPanel>
        <TabPanel id="jobs" className="pt-4">
          <JobsPanel project={project.data} userId={me.data.id} />
        </TabPanel>
        {technical && (
          <TabPanel id="connections" className="pt-4">
            <ProcessorsPanel project={project.data} manifest={manifest} />
          </TabPanel>
        )}
      </Tabs>
    </>
  );
}

export function ProcessorsPage() {
  usePageGuide(TOURS.processors);
  const { projectId } = route.useParams();
  const pipeline = (route.useSearch().view ?? "pipeline") === "pipeline";
  return (
    <div
      className={cn(
        "mx-auto flex w-full max-w-[110rem] flex-col gap-4",
        pipeline && "frame:h-full",
      )}
    >
      <Page projectId={projectId} />
    </div>
  );
}
