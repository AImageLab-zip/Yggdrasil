import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import type { Tour } from "@yggdrasil/specs";
import { buttonClasses, PageHeader } from "@yggdrasil/ui";
import { ArrowLeft, Settings2 } from "lucide-react";
import type { ComponentType } from "react";
import { defineMessages, FormattedMessage, type MessageDescriptor } from "react-intl";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { ActivationChecklist, firstOpenStep, useSetupItems } from "./ActivationChecklist.tsx";
import { type Project, projectQuery } from "./data.ts";
import { needsSetup } from "./home.ts";
import { ProjectUnavailable, projectUnavailable } from "./ProjectState.tsx";

const messages = defineMessages({
  title: { id: "setupFirst.title", defaultMessage: "Set the project up first" },
  admin: {
    id: "setupFirst.adminText",
    defaultMessage: "This page opens once the project is set up. What is left:",
  },
  member: {
    id: "setupFirst.member",
    defaultMessage: "Not ready yet. Admins are setting it up.",
  },
  setUp: { id: "setupFirst.setUp", defaultMessage: "Set up the project" },
  home: { id: "setupFirst.home", defaultMessage: "Project home" },
  loading: { id: "setupFirst.loading", defaultMessage: "Loading the project…" },
});

/** Each gated page's title while it waits for the setup. */
const pageTitles = defineMessages({
  data: {
    id: "setupFirst.page.data",
    defaultMessage: "The data opens once the project is set up",
  },
  workspace: {
    id: "setupFirst.page.workspace",
    defaultMessage: "The workspace opens once the project is set up",
  },
  upload: {
    id: "setupFirst.page.upload",
    defaultMessage: "Upload opens once the project is set up",
  },
  statistics: {
    id: "setupFirst.page.statistics",
    defaultMessage: "Statistics open once the project is set up",
  },
  processors: {
    id: "setupFirst.page.processors",
    defaultMessage: "Processors open once the project is set up",
  },
  releases: {
    id: "setupFirst.page.releases",
    defaultMessage: "Releases open once the project is set up",
  },
});

/** A page `setupGated` wraps, for its title. */
export type GatedPage = keyof typeof pageTitles;

/**
 * Whether the project still waits for its setup (spec §8): `shell` or `keyed`, or active with no
 * published manifest (the key can activate it before the wizard's last step).
 */
export function settingUp(project: Pick<Project, "status" | "manifestVersion">): boolean {
  return needsSetup(project);
}

/** The state a project page shows, reached by URL, while the project still needs its setup. */
export function SetupFirst({ project, page }: { project: Project; page?: GatedPage }) {
  usePageGuide(TOURS["setup-first"] as Tour);
  const canSetUp = !!project.membership?.permissions.includes("manifest.edit");
  const { items } = useSetupItems(project);
  const next = firstOpenStep(items);
  const title: MessageDescriptor = page ? pageTitles[page] : messages.title;
  return (
    <div className="flex w-full max-w-4xl flex-col gap-3" data-guide="setup-first">
      <PageHeader
        title={<FormattedMessage {...title} />}
        subtitle={<FormattedMessage {...(canSetUp ? messages.admin : messages.member)} />}
      />
      {needsSetup(project) && <ActivationChecklist project={project} />}
      <div className="flex flex-wrap gap-2" data-guide="setup-first-links">
        {canSetUp && (
          <Link
            to="/projects/$projectId/setup"
            params={{ projectId: project.id }}
            search={next ? { step: next } : {}}
            className={`${buttonClasses("primary")} hover:bg-signal-700 focus-visible:focus-ring`}
          >
            <Settings2 aria-hidden />
            <FormattedMessage {...messages.setUp} />
          </Link>
        )}
        <Link
          to="/projects/$projectId"
          params={{ projectId: project.id }}
          className={`${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`}
        >
          <ArrowLeft aria-hidden />
          <FormattedMessage {...messages.home} />
        </Link>
      </div>
    </div>
  );
}

/**
 * Wraps a project page that needs an active, set-up project's data and keys: while `waits` says
 * so (by default {@link settingUp}), the page shows `SetupFirst` instead of failing on a log that
 * has no genesis record yet, on the API's `project-status` refusals or on a missing manifest.
 * A project the account cannot read (404, or no project ID: 422) shows `ProjectUnavailable` and
 * the page never mounts; other errors go to the page, which handles them.
 *
 * The gate waits only for the first answer: the page's own `useQuery` fetches a failed query
 * again when it mounts, and a query without data is `pending` while it fetches, so a gate that
 * waited again would unmount the page and mount it again for ever (one request per round).
 */
export function setupGated<P extends object>(
  Page: ComponentType<P>,
  page?: GatedPage,
  waits: (project: Project) => boolean = settingUp,
): ComponentType<P> {
  function Gated(props: P) {
    const { projectId } = useParams({ strict: false }) as { projectId?: string };
    const project = useQuery({ ...projectQuery(projectId ?? ""), enabled: !!projectId });
    if (projectId && project.isPending && !project.isFetched) {
      return (
        <p role="status" className="mx-auto max-w-3xl text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      );
    }
    if (projectId && !project.data && projectUnavailable(project.error)) {
      return <ProjectUnavailable projectId={projectId} error={project.error} />;
    }
    if (project.data && waits(project.data)) {
      return <SetupFirst project={project.data} page={page} />;
    }
    return <Page {...props} />;
  }
  Gated.displayName = `SetupGated(${Page.displayName ?? Page.name})`;
  return Gated;
}
