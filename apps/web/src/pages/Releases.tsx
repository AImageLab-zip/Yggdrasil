/**
 * A project's releases (spec §14, architecture §18): what leaves the platform, in one place with
 * three views kept in the URL (`view`). Releases: a new release (an export of live data or of a
 * snapshot) beside the releases with their progress and links, and, in an end-to-end encrypted
 * project, the export workers that package them. Snapshots: freeze the dataset as it is now, list the snapshots with their
 * signature checked, compare two. Archive: what manifest edits archived, still readable.
 * Releases and snapshots are for members with `data.export` (the server refuses the others); the
 * archive for every member who reads data. A view the member may not open is the not-found page.
 */
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { buttonClasses, PageHeader, PageState, Tab, TabList, TabPanel, Tabs } from "@yggdrasil/ui";
import { Archive, ArrowLeft, Camera, Lock, PackageOpen } from "lucide-react";
import { useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { ExportsList } from "../export/ExportsList.tsx";
import { NewExport } from "../export/NewExport.tsx";
import { WorkersPanel } from "../export/WorkersPanel.tsx";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { type Project, projectQuery } from "../projects/data.ts";
import { type Encryption, useEncryption } from "../projects/encryption.ts";
import { hasData } from "../projects/home.ts";
import { usePublishedManifest } from "../projects/manifest.ts";
import { ArchiveView } from "../releases/ArchiveView.tsx";
import { RELEASE_VIEWS, type ReleaseView } from "../releases/search.ts";
import { usePhoneReadOnly } from "../shell/phone.tsx";
import { NotFoundInLayout } from "../shell/RouteStates.tsx";
import { CompareSnapshots } from "../snapshots/CompareSnapshots.tsx";
import { NewSnapshot } from "../snapshots/NewSnapshot.tsx";
import { SnapshotsList } from "../snapshots/SnapshotsList.tsx";

const route = getRouteApi("/app/keys/projects/$projectId/releases");

const messages = defineMessages({
  title: { id: "releasesPage.title", defaultMessage: "Releases" },
  archiveTitle: { id: "releasesPage.archiveTitle", defaultMessage: "Archive" },
  help: {
    id: "releasesPage.help",
    defaultMessage: "Download or freeze a citable version.",
  },
  archiveHelp: {
    id: "releasesPage.archiveHelp",
    defaultMessage: "Archived by manifest edits. Read-only.",
  },
  views: { id: "releasesPage.views", defaultMessage: "Release views" },
  releases: { id: "releasesPage.releases", defaultMessage: "Releases" },
  snapshots: { id: "releasesPage.snapshots", defaultMessage: "Snapshots" },
  archive: { id: "releasesPage.archive", defaultMessage: "Archive" },
  loading: { id: "releasesPage.loading", defaultMessage: "Loading the project…" },
  adminsOnly: {
    id: "releasesPage.adminsOnly",
    defaultMessage: "Releases and snapshots are made by the project's admins.",
  },
  openArchive: { id: "releasesPage.openArchive", defaultMessage: "Open the archive" },
  overview: { id: "releasesPage.overview", defaultMessage: "Back to the overview" },
});

/**
 * The views the member may open, in the tabs' order. The archive has a tab once a manifest edit
 * could have archived something (version 2 on), and opens by its address before.
 */
function allowedViews(project: Project, view: ReleaseView): ReleaseView[] {
  const permissions = project.membership?.permissions ?? [];
  const data = hasData(project);
  const manifest = project.manifestVersion ?? 0;
  const exports = data && permissions.includes("data.export");
  const shown: Record<ReleaseView, boolean> = {
    releases: exports,
    snapshots: exports && manifest > 0,
    archive: data && (manifest > 1 || view === "archive") && permissions.includes("data.read"),
  };
  return RELEASE_VIEWS.filter((view) => shown[view]);
}

/** The tour of the view on screen. */
function useViewGuide(view: ReleaseView, encryption: Encryption) {
  usePageGuide(
    view === "archive"
      ? TOURS.archive
      : view === "snapshots"
        ? TOURS.snapshots
        : encryption === "server"
          ? TOURS["export.server"]
          : TOURS.export,
  );
}

/** A view's panel: it fills what is left of the window, its panels scrolling on their own. */
const PANEL = "flex min-h-0 flex-1 flex-col pb-0 max-lg:overflow-y-auto";

/** Releases for a member without `data.export`: who makes them, and the archive if readable. */
function ReleasesRestricted({ project, archive }: { project: Project; archive: boolean }) {
  return (
    <PageState
      icon={Lock}
      title={<FormattedMessage {...messages.title} />}
      description={<FormattedMessage {...messages.adminsOnly} />}
      action={
        archive ? (
          <Link
            to="/projects/$projectId/releases"
            params={{ projectId: project.id }}
            search={{ view: "archive" }}
            className={`${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`}
            data-guide="releases-open-archive"
          >
            <Archive aria-hidden />
            <FormattedMessage {...messages.openArchive} />
          </Link>
        ) : (
          <Link
            to="/projects/$projectId"
            params={{ projectId: project.id }}
            className={`${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`}
          >
            <ArrowLeft aria-hidden />
            <FormattedMessage {...messages.overview} />
          </Link>
        )
      }
      data-guide="releases-restricted"
    />
  );
}

function Page({
  project,
  view,
  snapshot,
  report,
  looked,
}: {
  project: Project;
  view: ReleaseView;
  snapshot: string | undefined;
  report: boolean;
  looked: boolean;
}) {
  const intl = useIntl();
  const navigate = route.useNavigate();
  const manifest = usePublishedManifest(project);
  const views = allowedViews(project, view);
  // On a phone Releases are read-only: the lists, without the forms and the workers.
  const readOnly = usePhoneReadOnly();
  const withWorkers = useEncryption(project) === "e2e" && !readOnly;
  const [again, setAgain] = useState<{ snapshot: string | null; at: number }>();
  if (!views.includes(view)) {
    // Releases and snapshots exist for every project: say who makes them, and offer what this
    // member may open instead of a page that "does not exist".
    if (view !== "archive" && hasData(project)) {
      return <ReleasesRestricted project={project} archive={views.includes("archive")} />;
    }
    return <NotFoundInLayout />;
  }
  const archiveOnly = views.length === 1 && views[0] === "archive";
  return (
    <>
      <PageHeader
        title={<FormattedMessage {...(archiveOnly ? messages.archiveTitle : messages.title)} />}
        subtitle={<FormattedMessage {...(archiveOnly ? messages.archiveHelp : messages.help)} />}
      />
      <Tabs
        selectedKey={view}
        onSelectionChange={(key) => {
          const next = RELEASE_VIEWS.find((v) => v === key);
          if (!next) return;
          void navigate({
            search: (previous) => ({
              ...previous,
              view: next === "releases" ? undefined : next,
            }),
            // A tab is not a page: arrow keys through the tabs must not fill the history.
            replace: true,
          });
        }}
        className="min-h-0 flex-1"
      >
        <TabList
          aria-label={intl.formatMessage(messages.views)}
          className={archiveOnly ? "sr-only" : undefined}
          data-guide="releases-views"
        >
          {views.includes("releases") && (
            <Tab id="releases" data-guide="releases-view-releases">
              <PackageOpen aria-hidden />
              <FormattedMessage {...messages.releases} />
            </Tab>
          )}
          {views.includes("snapshots") && (
            <Tab id="snapshots" data-guide="releases-view-snapshots">
              <Camera aria-hidden />
              <FormattedMessage {...messages.snapshots} />
            </Tab>
          )}
          {views.includes("archive") && (
            <Tab id="archive" data-guide="releases-view-archive">
              <Archive aria-hidden />
              <FormattedMessage {...messages.archive} />
            </Tab>
          )}
        </TabList>
        {views.includes("releases") && (
          <TabPanel id="releases" className={PANEL} data-guide="export-page">
            {/*
              The releases come first in the DOM (and on top below lg): their status and links are
              a few Tab stops from the tabs, not after the whole form. From lg the form takes the
              start column. The workers panel has a fixed height there, so the list does not jump
              when the workers arrive.
            */}
            <div className="grid min-h-0 flex-1 gap-4 max-lg:flex-none lg:grid-cols-[minmax(20rem,26rem)_minmax(0,1fr)]">
              <div className="grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)_auto] gap-4 lg:col-start-2 lg:row-start-1">
                <ExportsList
                  project={project}
                  readOnly={readOnly}
                  onAgain={
                    readOnly
                      ? undefined
                      : (row) => setAgain({ snapshot: row.snapshot, at: Date.now() })
                  }
                />
                {withWorkers && <WorkersPanel project={project} className="max-h-72 lg:h-72" />}
              </div>
              {!readOnly && (
                <div className="grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)] lg:col-start-1 lg:row-start-1">
                  <NewExport
                    project={project}
                    manifest={manifest}
                    snapshot={snapshot}
                    report={report}
                    looked={looked}
                    again={again}
                  />
                </div>
              )}
            </div>
          </TabPanel>
        )}
        {views.includes("snapshots") && (
          <TabPanel id="snapshots" className={PANEL} data-guide="snapshots-page">
            <div className="grid min-h-0 flex-1 gap-4 max-lg:flex-none lg:grid-cols-[minmax(18rem,22rem)_minmax(0,1fr)]">
              {!readOnly && <NewSnapshot project={project} />}
              <div className="grid min-h-0 min-w-0 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
                <SnapshotsList project={project} readOnly={readOnly} />
                {!readOnly && <CompareSnapshots project={project} manifest={manifest} />}
              </div>
            </div>
          </TabPanel>
        )}
        {views.includes("archive") && (
          <TabPanel id="archive" className={PANEL}>
            <ArchiveView project={project} />
          </TabPanel>
        )}
      </Tabs>
    </>
  );
}

function Loaded({ projectId }: { projectId: string }) {
  const intl = useIntl();
  const project = useQuery(projectQuery(projectId));
  const search = route.useSearch();
  const view: ReleaseView = search.view ?? "releases";
  useViewGuide(view, useEncryption(project.data ?? { id: projectId, encryption: "e2e" }));
  // A project the account cannot read never gets here: the route's gate shows it unavailable.
  if (project.isError) {
    return (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, project.error)}
      </p>
    );
  }
  if (!project.data) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  return (
    <Page
      project={project.data}
      view={view}
      snapshot={search.snapshot}
      report={search.report === true}
      looked={search.looked === true}
    />
  );
}

export function ReleasesPage() {
  const { projectId } = route.useParams();
  return (
    <div className="mx-auto flex w-full frame:h-full max-w-[120rem] flex-col gap-3">
      <Loaded projectId={projectId} />
    </div>
  );
}
