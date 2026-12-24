/**
 * The upload page of a project (spec §7): what it needs before an upload (the published manifest,
 * the sites, the index) and why a project takes none; the upload itself is `upload/Uploader.tsx`.
 */
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import type { Manifest } from "@yggdrasil/specs";
import { buttonClasses, EmptyState, PageHeader } from "@yggdrasil/ui";
import { Lock, Settings2 } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError } from "../api/client.ts";
import { KEYED } from "../crypto/keys.ts";
import { projectIndexQuery } from "../data/sync.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { uploadTour } from "../guides/generate.ts";
import { useTourOptions } from "../guides/hooks.ts";
import { type Project, projectQuery, sitesQuery } from "../projects/data.ts";
import { hasData } from "../projects/home.ts";
import { statusMessages } from "../projects/ProjectBadges.tsx";
import { ProjectForgotten } from "../projects/ProjectForgotten.tsx";
import { pipelineQuery, withPipeline } from "../projects/published.ts";
import { loadKeptUpload } from "../upload/resume.ts";
import { Uploader } from "../upload/Uploader.tsx";
import { manifestQuery } from "../wizard/setup.ts";
import { openedManifestQuery } from "../wizard/text.ts";

const route = getRouteApi("/app/keys/projects/$projectId/upload");

const messages = defineMessages({
  title: { id: "upload.title", defaultMessage: "Upload data" },
  dataLink: { id: "upload.dataLink", defaultMessage: "Patients and series" },
  loading: { id: "upload.loading", defaultMessage: "Loading the project…" },
  notFound: {
    id: "upload.notFound",
    defaultMessage: "Project not found or no access.",
  },
  notAllowed: {
    id: "upload.notAllowed",
    defaultMessage: "Your role cannot upload.",
  },
  notAllowedHelp: {
    id: "upload.notAllowedHelp",
    defaultMessage: "A project admin can give you upload rights on the People page.",
  },
  notSetUp: {
    id: "upload.notSetUp",
    defaultMessage: "Not set up yet: no version is published.",
  },
  notSetUpAdmin: {
    id: "upload.notSetUpAdmin",
    defaultMessage: "Publish the first version, then upload.",
  },
  notSetUpMember: {
    id: "upload.notSetUpMember",
    defaultMessage: "A project admin publishes it; then you can upload.",
  },
  finishSetup: { id: "upload.finishSetup", defaultMessage: "Finish setting up" },
  openProject: { id: "upload.openProject", defaultMessage: "Open the project" },
  intro: {
    id: "upload.intro",
    defaultMessage:
      "Names in file metadata are removed; text and faces in the pictures are not: cover them before a release.",
  },
  introDemo: {
    id: "upload.introDemo",
    defaultMessage:
      "Names in file metadata are removed; text and faces in the pictures are not: cover them first, visitors of this demo see the pictures at once.",
  },
  noSites: {
    id: "upload.noSites",
    defaultMessage: "No sites yet. Ask an admin to add one.",
  },
  noSitesAdmin: {
    id: "upload.noSitesAdmin",
    defaultMessage: "No sites yet. Add one in Settings › Basics.",
  },
  addSite: { id: "upload.addSite", defaultMessage: "Add a site in Basics" },
});

const notActiveMessage = defineMessage<{ status: string }>({
  id: "upload.notActive",
  defaultMessage: "This project is {status}: uploads are closed.",
});

export function UploadPage() {
  const intl = useIntl();
  const { projectId } = route.useParams();
  const project = useQuery(projectQuery(projectId));
  if (project.error instanceof ApiError && project.error.status === 404) {
    return (
      <div className="mx-auto flex max-w-4xl flex-col gap-2">
        <p role="alert" className="mx-auto max-w-3xl text-sm">
          <FormattedMessage {...messages.notFound} />
        </p>
        <ProjectForgotten projectId={projectId} />
      </div>
    );
  }
  if (project.isError) {
    return (
      <p role="alert" className="mx-auto max-w-3xl text-sm text-error-fg">
        {errorMessage(intl, project.error)}
      </p>
    );
  }
  if (!project.data) {
    return (
      <p role="status" className="mx-auto max-w-3xl text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  return <ProjectUpload project={project.data} />;
}

function ProjectUpload({ project }: { project: Project }) {
  const intl = useIntl();
  const version = project.manifestVersion ?? 0;
  const allowed =
    project.status === "active" &&
    version > 0 &&
    !!project.membership?.permissions.includes("data.upload");
  const published = useQuery({ ...manifestQuery(project.id, version), enabled: allowed });
  const opened = useQuery({
    ...openedManifestQuery(project.id, version, published.data?.manifest ?? ""),
    enabled: allowed && published.data !== undefined,
  });
  const sites = useQuery({ ...sitesQuery(project.id), enabled: allowed });
  const index = useQuery({ ...projectIndexQuery(project.id), enabled: allowed });
  // An upload a reload or a crash stopped, kept in the encrypted draft store.
  const kept = useQuery({
    queryKey: [...KEYED, project.id, "kept-upload"],
    queryFn: async () => (await loadKeptUpload(project.id)) ?? null,
    enabled: allowed,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });
  // Once the project has a pipeline (YGG1 1.14), its steps are the processors an upload starts.
  const pipelineVersion = project.pipelineVersion ?? 0;
  const pipeline = useQuery({
    ...pipelineQuery(project.id, pipelineVersion),
    enabled: allowed && pipelineVersion > 0,
  });
  const manifest = useMemo(
    () =>
      opened.data && (pipelineVersion === 0 || pipeline.data)
        ? withPipeline(JSON.parse(opened.data.text) as Manifest, pipeline.data)
        : undefined,
    [opened.data, pipeline.data, pipelineVersion],
  );
  // The upload guide names this project's modalities, formats, form fields and series.
  const tourOptions = useTourOptions();
  const tour = useMemo(
    () => (manifest ? uploadTour({ ...tourOptions, manifest }) : null),
    [manifest, tourOptions],
  );
  usePageGuide(tour, allowed ? "upload" : undefined);

  const header = (
    <PageHeader
      title={<FormattedMessage {...messages.title} />}
      subtitle={<FormattedMessage {...(project.demo ? messages.introDemo : messages.intro)} />}
      // The project's data page (no longer in the rail): what was uploaded, patient by patient,
      // with each series' thumbnail, made here for series that have none yet.
      actions={
        hasData(project) && (
          <Link
            to="/projects/$projectId/data"
            params={{ projectId: project.id }}
            className={`${buttonClasses("secondary")} focus-visible:focus-ring`}
            data-guide="upload-data-link"
          >
            <FormattedMessage {...messages.dataLink} />
          </Link>
        )
      }
    />
  );

  const failure = published.error ?? opened.error ?? sites.error ?? index.error;
  let body: ReactNode;
  if (!allowed) {
    body = <UploadClosed project={project} />;
  } else if (failure) {
    body = (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, failure)}
      </p>
    );
  } else if (!manifest || !sites.data || !index.data || kept.isPending) {
    body = (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  } else if (sites.data.length === 0) {
    // Every upload names its site: without one there is nothing to pick.
    const canSetUp = !!project.membership?.permissions.includes("manifest.edit");
    body = (
      <div className="flex flex-col items-start gap-2" data-guide="upload-no-sites">
        <p role="status" className="text-sm">
          <FormattedMessage {...(canSetUp ? messages.noSitesAdmin : messages.noSites)} />
        </p>
        {canSetUp && (
          <Link
            to="/projects/$projectId/setup"
            params={{ projectId: project.id }}
            search={{ step: "basics" }}
            className="rounded-control text-sm underline outline-none focus-visible:focus-ring"
          >
            <FormattedMessage {...messages.addSite} />
          </Link>
        )}
      </div>
    );
  } else {
    body = (
      <Uploader
        project={project}
        manifest={manifest}
        sites={sites.data}
        index={index.data}
        kept={kept.data ?? undefined}
      />
    );
  }
  return (
    <div
      className="flex w-full frame:h-full flex-col gap-4 min-h-[calc(100dvh-6rem)] frame:min-h-0"
      data-guide="upload"
    >
      {header}
      {body}
    </div>
  );
}

/**
 * Why this project takes no upload now, and what to do: the project is not active, its setup is
 * not published (an admin finishes it), or the member's role has no upload permission.
 */
function UploadClosed({ project }: { project: Project }) {
  const intl = useIntl();
  const canSetUp = !!project.membership?.permissions.includes("manifest.edit");
  const linkClass = `${buttonClasses("secondary")} focus-visible:focus-ring`;
  if (project.status !== "active" && project.status !== "keyed" && project.status !== "shell") {
    return (
      <EmptyState
        icon={Lock}
        title={intl.formatMessage(notActiveMessage, {
          status: intl.formatMessage(statusMessages[project.status]).toLowerCase(),
        })}
        action={
          <Link to="/projects/$projectId" params={{ projectId: project.id }} className={linkClass}>
            <FormattedMessage {...messages.openProject} />
          </Link>
        }
        data-guide="upload-closed"
      />
    );
  }
  if (project.status !== "active" || (project.manifestVersion ?? 0) === 0) {
    return (
      <EmptyState
        icon={Settings2}
        title={intl.formatMessage(messages.notSetUp)}
        description={intl.formatMessage(
          canSetUp ? messages.notSetUpAdmin : messages.notSetUpMember,
        )}
        action={
          canSetUp ? (
            <Link
              to="/projects/$projectId/setup"
              params={{ projectId: project.id }}
              className={`${buttonClasses("primary")} focus-visible:focus-ring`}
            >
              <FormattedMessage {...messages.finishSetup} />
            </Link>
          ) : undefined
        }
        data-guide="upload-closed"
      />
    );
  }
  return (
    <EmptyState
      icon={Lock}
      title={intl.formatMessage(messages.notAllowed)}
      description={intl.formatMessage(messages.notAllowedHelp)}
      action={
        <Link to="/projects/$projectId" params={{ projectId: project.id }} className={linkClass}>
          <FormattedMessage {...messages.openProject} />
        </Link>
      }
      data-guide="upload-closed"
    />
  );
}
