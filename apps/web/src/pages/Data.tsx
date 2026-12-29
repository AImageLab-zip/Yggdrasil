/**
 * A project's data (spec §12): every patient the member may see, in the worklist of the workspace
 * (search, site, status and form filters), inside the project's pages; a patient picked shows its
 * studies and series as tiles beside it, and a series opens in the workspace. "Continue" opens
 * the next item of the member's queue, in annotation mode. On a narrow window the list is the
 * page: a series picked opens at once. Members who may upload start from here too.
 *
 * The first tab is the project's folders (`FoldersTab`), once it has some; its admins find the tab
 * there from the start.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import type { ManifestModality } from "@yggdrasil/specs";
import {
  Button,
  buttonClasses,
  EmptyState,
  PageHeader,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Tooltip,
} from "@yggdrasil/ui";
import { useMediaQuery } from "@yggdrasil/viewer-shell";
import { CircleCheck, FolderTree, PanelsTopLeft, Play, Upload, Users } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { nextItem } from "../annotate/api.ts";
import { meQuery } from "../auth/session.ts";
import { projectIndexQuery } from "../data/sync.ts";
import { errorMessage } from "../errors.ts";
import { refreshFolders } from "../folders/data.ts";
import { FoldersTab } from "../folders/FoldersTab.tsx";
import { DATA_VIEWS } from "../folders/search.ts";
import { useFolders, usePageFolders } from "../folders/useFolders.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { isVisitor, type Project, projectQuery, sitesQuery } from "../projects/data.ts";
import { projectPages } from "../projects/home.ts";
import { usePublishedManifest } from "../projects/manifest.ts";
import { PatientOverview } from "../workspace/PatientOverview.tsx";
import { SeriesThumbnail } from "../workspace/SeriesThumbnail.tsx";
import type { StatusFilter } from "../workspace/statusFilter.ts";
import { Worklist, type WorklistView } from "../workspace/Worklist.tsx";
import { matches, reviewOnly, useRowWork, useWorkShowsOthers } from "../workspace/work.ts";
import { firstSeriesOf, locate, studyToOpen } from "../workspace/worklist.ts";

const route = getRouteApi("/app/keys/projects/$projectId/data");

const messages = defineMessages({
  title: { id: "dataPage.title", defaultMessage: "Data" },
  loading: { id: "dataPage.loading", defaultMessage: "Loading the project…" },
  decrypting: { id: "dataPage.decrypting", defaultMessage: "Decrypting the index…" },
  continue: { id: "dataPage.continue", defaultMessage: "Continue" },
  continueTip: {
    id: "dataPage.continueTip",
    defaultMessage: "Opens the next item of your queue in the workspace",
  },
  queueDone: { id: "dataPage.queueDone", defaultMessage: "Nothing left in your queue." },
  upload: { id: "dataPage.upload", defaultMessage: "Upload" },
  empty: { id: "dataPage.empty", defaultMessage: "No patients yet." },
  emptyUpload: {
    id: "dataPage.emptyUpload",
    defaultMessage: "Upload the first images: each patient then shows here.",
  },
  emptyWait: {
    id: "dataPage.emptyWait",
    defaultMessage: "Patients show here once somebody uploads images.",
  },
  openWorkspace: { id: "dataPage.openWorkspace", defaultMessage: "Open the workspace" },
  openPatient: { id: "dataPage.openPatient", defaultMessage: "Open in the workspace" },
  pick: { id: "dataPage.pick", defaultMessage: "Pick a patient to see its studies and series." },
  details: { id: "dataPage.details", defaultMessage: "Patient" },
  views: { id: "dataPage.views", defaultMessage: "Data" },
  viewFolders: { id: "dataPage.viewFolders", defaultMessage: "Folders" },
  viewPatients: { id: "dataPage.viewPatients", defaultMessage: "Patients" },
});
const subtitleMessage = defineMessage<{ patients: number; series: number }>({
  id: "dataPage.subtitle",
  defaultMessage:
    "{patients, plural, one {# patient} other {# patients}} · {series, plural, one {# series} other {# series}}. Pick a series to open it in the workspace.",
});
const studiesMessage = defineMessage<{ count: number }>({
  id: "dataPage.studies",
  defaultMessage: "{count, plural, one {# study} other {# studies}}",
});

/** Below Tailwind's `md`: the list alone, a series opening at once. */
const NARROW_QUERY = "(max-width: 47.99rem)";

function Data({ project }: { project: Project }) {
  const intl = useIntl();
  const { item, view: asked } = route.useSearch();
  const navigate = route.useNavigate();
  const queryClient = useQueryClient();
  const index = useQuery(projectIndexQuery(project.id));
  const sites = useQuery(sitesQuery(project.id));
  const manifest = usePublishedManifest(project);
  const narrow = useMediaQuery(NARROW_QUERY);
  const visitor = isVisitor(project);
  const permissions = project.membership?.permissions ?? [];
  // Members who annotate (and a demo's visitors, in this tab) have a queue; members their marks.
  const annotates =
    project.status === "active" && (permissions.includes("annotations.write") || visitor);
  const tracksWork = annotates && !visitor;
  // Series shown without a thumbnail get one from members who may upload (`data/thumbnails.ts`).
  const makeThumbnails =
    project.status === "active" && !visitor && permissions.includes("data.upload");
  const work = useRowWork(project, tracksWork);
  const showsOthers = useWorkShowsOthers(project, tracksWork);
  const me = useQuery(meQuery);
  const listed = useFolders(project);
  const pageFolders = usePageFolders(project, me.data?.id ?? "", undefined, tracksWork);
  const hasFolders = (listed.data?.items.length ?? 0) > 0;
  const tabs = hasFolders || (listed.data && permissions.includes("manifest.edit"));
  // A patient in the address is the Patients tab's; else the folders come first where there are.
  const tab = tabs ? (asked ?? (item || !hasFolders ? "patients" : "folders")) : "patients";
  usePageGuide(tab === "folders" ? TOURS.folders : TOURS.data, tabs ? "folders" : undefined);
  const [view, setView] = useState<WorklistView | null>(null);
  const [filter, setFilter] = useState<StatusFilter | undefined>();
  const [queue, setQueue] = useState<{ busy: boolean; empty: boolean; error?: string }>({
    busy: false,
    empty: false,
  });
  const entries = useMemo(
    (): ReadonlyMap<string, ManifestModality> =>
      new Map((manifest?.modalities ?? []).map((entry) => [entry.id, entry])),
    [manifest],
  );

  if (!index.data) {
    return (
      <p role={index.isError ? "alert" : "status"} className="text-sm text-fg-muted">
        {index.isError ? (
          errorMessage(intl, index.error)
        ) : (
          <FormattedMessage {...messages.decrypting} />
        )}
      </p>
    );
  }
  const data = index.data;
  /** Opens `id` (a patient, study or series) in the workspace. */
  const open = (id: string, extra: Record<string, unknown> = {}) =>
    void navigate({
      to: "/projects/$projectId/workspace",
      params: { projectId: project.id },
      search: { item: id, ...extra } as never,
    });
  const next = async () => {
    setQueue({ busy: true, empty: false });
    try {
      const found = await nextItem(project.id);
      setQueue({ busy: false, empty: found === null });
      if (!found) return;
      // As the workspace's Next item opens it: a series under a patient's or study's target.
      const id = found.seriesId ?? firstSeriesOf(data, found) ?? found.studyId ?? found.patientId;
      open(id, {
        ...(found.assetId && { asset: found.assetId }),
        ...(found.reading === 2 && {
          repeat: { target: found.target.id, tasks: found.tasks.map((ref) => ref.split("@")[0]) },
        }),
        mode: "annotate",
      });
    } catch (error) {
      setQueue({ busy: false, empty: false, error: errorMessage(intl, error) });
    }
  };
  const located = locate(data, item);
  const patient = located.patient;
  const select = (id: string) => {
    // On a narrow window there is no room beside the list: a series opens at once.
    if (narrow && data.series.has(id)) open(id);
    else void navigate({ search: { ...(asked && { view: asked }), item: id }, replace: true });
  };

  const mayUpload = projectPages(project).includes("upload");
  const empty = data.patients.size === 0;
  const patients = empty ? (
    <EmptyState
      title={<FormattedMessage {...messages.empty} />}
      description={
        <FormattedMessage {...(mayUpload ? messages.emptyUpload : messages.emptyWait)} />
      }
      data-guide="data-empty"
    />
  ) : (
    <div className="flex min-h-[32rem] flex-1 overflow-hidden rounded-panel border border-line bg-surface">
      <div
        className="flex w-full shrink-0 flex-col md:w-[22rem] md:border-e md:border-line"
        data-guide="data-worklist"
      >
        <Worklist
          index={data}
          sites={sites.data ?? []}
          scopedSiteId={project.membership?.siteId ?? null}
          selected={item}
          onSelect={select}
          view={view}
          onViewChange={setView}
          entries={entries}
          {...(pageFolders.worklist && { folders: pageFolders.worklist })}
          syncing={index.isFetching}
          onRefresh={() => void refreshFolders(queryClient, project.id)}
          thumbnail={(id) => (
            <SeriesThumbnail projectId={project.id} seriesId={id} make={makeThumbnails} />
          )}
          {...(tracksWork && {
            status: {
              work: (id) => work.get(id),
              consensus: () => undefined,
              review: reviewOnly(manifest),
              filter,
              filters: showsOthers
                ? (["todo", "draft", "done", "others", "nobody"] as const)
                : (["todo", "draft", "done"] as const),
              onFilterChange: setFilter,
              keep: (id) => filter !== undefined && matches(filter, work.get(id), undefined),
            },
          })}
        />
      </div>
      {!narrow && (
        <section
          aria-label={intl.formatMessage(messages.details)}
          className="flex min-w-0 flex-1 flex-col"
          data-guide="data-patient"
        >
          {patient ? (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-3">
                <h2 className="font-mono text-sm font-semibold">{patient.meta.pseudonym}</h2>
                <span className="text-xs text-fg-muted">
                  {intl.formatMessage(studiesMessage, {
                    count: data.studiesOf(patient.id).length,
                  })}
                </span>
                <span className="flex-1" />
                <Button
                  variant="secondary"
                  // A patient opens on a study, laid out in its grid (the first with work
                  // left for the member): never on the overview the Data page already shows.
                  onPress={() =>
                    open(
                      located.series?.id ??
                        located.study?.id ??
                        studyToOpen(data, patient.id, (id) => work.get(id)) ??
                        patient.id,
                    )
                  }
                  data-guide="data-open-patient"
                >
                  <PanelsTopLeft aria-hidden />
                  <FormattedMessage {...messages.openPatient} />
                </Button>
              </div>
              <div className="min-h-0 flex-1">
                <PatientOverview
                  projectId={project.id}
                  index={data}
                  patientId={patient.id}
                  entries={entries}
                  onOpenItem={(id) => open(id)}
                  makeThumbnails={makeThumbnails}
                />
              </div>
            </>
          ) : (
            <p className="m-auto p-6 text-center text-sm text-fg-muted">
              <FormattedMessage {...messages.pick} />
            </p>
          )}
        </section>
      )}
    </div>
  );

  return (
    <>
      <PageHeader
        title={<FormattedMessage {...messages.title} />}
        {...(!empty && {
          subtitle: intl.formatMessage(subtitleMessage, {
            patients: data.patients.size,
            series: data.series.size,
          }),
        })}
        data-guide="data-page"
        actions={
          <div className="flex flex-wrap items-center justify-end gap-3">
            {queue.empty && (
              <p
                role="status"
                className="flex items-center gap-1.5 text-sm text-ok-fg"
                data-guide="data-queue-empty"
              >
                <CircleCheck aria-hidden className="size-4" />
                <FormattedMessage {...messages.queueDone} />
              </p>
            )}
            {queue.error && (
              <p role="alert" className="text-sm text-error-fg">
                {queue.error}
              </p>
            )}
            {mayUpload && (
              <Link
                to="/projects/$projectId/upload"
                params={{ projectId: project.id }}
                className={`${buttonClasses(empty ? "primary" : "secondary")} focus-visible:focus-ring`}
                data-guide="project-upload"
              >
                <Upload aria-hidden />
                <FormattedMessage {...messages.upload} />
              </Link>
            )}
            {empty ? null : annotates ? (
              <Tooltip content={intl.formatMessage(messages.continueTip)} placement="bottom">
                <Button
                  variant="primary"
                  isPending={queue.busy}
                  onPress={() => void next()}
                  data-guide="data-continue"
                >
                  <Play aria-hidden />
                  <FormattedMessage {...messages.continue} />
                </Button>
              </Tooltip>
            ) : (
              <Button
                variant="secondary"
                onPress={() =>
                  void navigate({
                    to: "/projects/$projectId/workspace",
                    params: { projectId: project.id },
                  })
                }
                data-guide="data-open-workspace"
              >
                <PanelsTopLeft aria-hidden />
                <FormattedMessage {...messages.openWorkspace} />
              </Button>
            )}
          </div>
        }
      />
      {tabs && listed.data ? (
        <Tabs
          selectedKey={tab}
          onSelectionChange={(key) => {
            const next = DATA_VIEWS.find((v) => v === key);
            // A tab is not a page: arrow keys through the tabs must not fill the history.
            if (next)
              void navigate({ search: { ...(item && { item }), view: next }, replace: true });
          }}
          className="min-h-0 flex-1"
        >
          <TabList aria-label={intl.formatMessage(messages.views)} data-guide="data-views">
            <Tab id="folders" data-guide="data-view-folders">
              <FolderTree aria-hidden />
              <FormattedMessage {...messages.viewFolders} />
            </Tab>
            <Tab id="patients" data-guide="data-view-patients">
              <Users aria-hidden />
              <FormattedMessage {...messages.viewPatients} />
            </Tab>
          </TabList>
          <TabPanel id="folders" className="flex min-h-0 flex-1 flex-col pt-3 pb-0">
            <FoldersTab project={project} folders={listed.data} index={data} />
          </TabPanel>
          <TabPanel id="patients" className="flex min-h-0 flex-1 flex-col pt-3 pb-0">
            {patients}
          </TabPanel>
        </Tabs>
      ) : (
        patients
      )}
    </>
  );
}
export function DataPage() {
  const intl = useIntl();
  const { projectId } = route.useParams();
  const project = useQuery(projectQuery(projectId));
  let body: ReactNode;
  if (project.isError) {
    body = (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, project.error)}
      </p>
    );
  } else if (!project.data) {
    body = (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  } else {
    body = <Data project={project.data} />;
  }
  return (
    <div className="mx-auto flex w-full frame:h-full max-w-[120rem] flex-col gap-3">{body}</div>
  );
}
