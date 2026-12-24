import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { buttonClasses, PageState } from "@yggdrasil/ui";
import { ArrowLeft, Hourglass, Lock } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError } from "../api/client.ts";
import { meQuery } from "../auth/session.ts";
import { OperatorContact } from "../shell/OperatorContact.tsx";
import { isVisitor, type Project, projectQuery, projectsQuery } from "./data.ts";
import { JoinRequestButton } from "./demo.tsx";
import {
  type Invitation,
  InvitationCodes,
  InvitationEncryption,
  InvitationPrivacy,
} from "./InvitationCodes.tsx";
import { ProjectForgotten } from "./ProjectForgotten.tsx";
import { StatusText } from "./StatusNotice.tsx";
import { standingQuery } from "./standing.ts";

const messages = defineMessages({
  missingTitle: { id: "projectState.missingTitle", defaultMessage: "No access to this project" },
  missing: {
    id: "projectState.missing",
    defaultMessage:
      "It does not exist, or you are not in it. Ask a project admin for an invitation.",
  },
  waiting: {
    id: "projectState.waiting",
    defaultMessage:
      "You are invited. An admin has to let you in: their app does it by itself while they have Yggdrasil open. This page then opens the project.",
  },
  settingUp: {
    id: "projectState.settingUp",
    defaultMessage:
      "You are invited. Your access is being set up: this page opens the project when it is ready.",
  },
  backIn: {
    id: "projectState.backIn",
    defaultMessage:
      "You started over, and you are an admin here: another admin of the project or this server's operator has to let you back in. This page then opens the project.",
  },
  checking: { id: "projectState.checking", defaultMessage: "Loading project…" },
  restricted: {
    id: "projectState.restricted",
    defaultMessage: "Ask a project admin if you need it.",
  },
  visitorRestricted: {
    id: "projectState.visitorRestricted",
    defaultMessage: "Members only. Ask to join to see more of this demo.",
  },
  suspendedTitle: { id: "projectState.suspendedTitle", defaultMessage: "Project suspended" },
  projects: { id: "projectState.projects", defaultMessage: "Back to projects" },
  overview: { id: "projectState.overview", defaultMessage: "Back to the overview" },
});

const waitingTitle = defineMessage<{ project: string }>({
  id: "projectState.waitingTitle",
  defaultMessage: "Waiting for access to {project}",
});

const whoMessage = defineMessage<{ admins: string }>({
  id: "projectState.waitingAdmins",
  defaultMessage: "Admins who can let you in: {admins}",
});

const accountMessage = defineMessage<{ email: string }>({
  id: "projectState.account",
  defaultMessage:
    "You are signed in as {email}. If the invitation went to another address, sign in with that one.",
});

/** Whether a project read was refused because the project is suspended (nothing opens). */
export function projectSuspended(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && error.slug === "project-status";
}

/**
 * Whether a project query's error means the project cannot be shown at all: it does not exist,
 * the account is not (or no longer) a member, the address holds no project ID, or the project
 * is suspended.
 */
export function projectUnavailable(error: unknown): boolean {
  return (
    (error instanceof ApiError && (error.status === 404 || error.status === 422)) ||
    projectSuspended(error)
  );
}

/** A suspended project's state: since when and why, from the projects list. */
function ProjectSuspended({ projectId }: { projectId: string }) {
  const projects = useQuery(projectsQuery);
  const project = projects.data?.find((each) => each.id === projectId);
  return (
    <PageState
      icon={Lock}
      title={project?.title ?? <FormattedMessage {...messages.suspendedTitle} />}
      description={
        <StatusText
          project={{ status: "suspended", statusChange: project?.statusChange ?? null }}
        />
      }
      action={backToProjects}
      data-guide="project-suspended"
    />
  );
}

const back = `${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`;

const backToProjects = (
  <Link to="/" className={back}>
    <ArrowLeft aria-hidden />
    <FormattedMessage {...messages.projects} />
  </Link>
);

/**
 * An invited account's state until it is let in. In an end-to-end encrypted project: what it waits
 * for, and for whom. Where the server holds the key (`open`) that is nothing to know about, but
 * for an admin who started over (`needsConfirmation`), who reads who can let them back in.
 */
function ProjectWaiting({ invitation }: { invitation: Invitation }) {
  const intl = useIntl();
  const admins = invitation.admins.map((admin) => admin.email);
  return (
    <PageState
      icon={Hourglass}
      title={<FormattedMessage {...waitingTitle} values={{ project: invitation.title }} />}
      description={
        <FormattedMessage
          {...(invitation.needsConfirmation
            ? messages.backIn
            : invitation.open
              ? messages.settingUp
              : messages.waiting)}
        />
      }
      action={backToProjects}
      details={
        <div className="flex flex-col gap-3">
          {/* An admin who started over was in the project already: one line is all they need. */}
          {invitation.needsConfirmation ? (
            <OperatorContact />
          ) : (
            <>
              <InvitationPrivacy />
              <InvitationEncryption invitation={invitation} />
            </>
          )}
          {!invitation.open && admins.length > 0 && (
            <div className="flex flex-col gap-2 border-t border-line pt-3">
              <p className="wrap-anywhere text-sm">
                <FormattedMessage
                  {...whoMessage}
                  values={{ admins: intl.formatList(admins, { type: "unit" }) }}
                />
              </p>
              <InvitationCodes invitation={invitation} />
            </div>
          )}
        </div>
      }
      data-guide="project-waiting"
    />
  );
}

/** A project that does not exist, or that the account is neither in nor invited to: the server
 * does not say which. `forget`: the browser also forgets what it kept for it, and says so. */
function ProjectMissing({ projectId, forget }: { projectId: string; forget: boolean }) {
  const { data: me } = useQuery(meQuery);
  return (
    <PageState
      icon={Lock}
      title={<FormattedMessage {...messages.missingTitle} />}
      description={<FormattedMessage {...messages.missing} />}
      action={backToProjects}
      details={
        <div className="flex flex-col gap-2 text-center text-sm text-fg-muted">
          {me && (
            <p className="wrap-anywhere" data-guide="project-account">
              <FormattedMessage {...accountMessage} values={{ email: me.email }} />
            </p>
          )}
          {forget && <ProjectForgotten projectId={projectId} />}
        </div>
      }
      data-guide="project-not-found"
    />
  );
}

/**
 * After a 404: whether the account is invited (then it waits here, and the project opens by
 * itself), was let in meanwhile, or has nothing to do with the project.
 */
function ProjectNotFound({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const standing = useQuery(standingQuery(projectId));
  const project = standing.data?.kind === "member" ? standing.data.project : null;
  useEffect(() => {
    if (!project) return;
    // The page above reads this query: it opens with it.
    queryClient.setQueryData(projectQuery(projectId).queryKey, project);
    void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey, exact: true });
  }, [project, projectId, queryClient]);
  if (standing.isPending || project) {
    return (
      <p role="status" className="mx-auto max-w-3xl text-sm text-fg-muted">
        <FormattedMessage {...messages.checking} />
      </p>
    );
  }
  if (standing.data?.kind === "invited") {
    return <ProjectWaiting invitation={standing.data.invitation} />;
  }
  // Without an answer (`standing` failed) nothing is forgotten: the account may be invited.
  return <ProjectMissing projectId={projectId} forget={standing.isSuccess} />;
}

/**
 * Every project route's "you cannot see this project" state: the page's heading, why, who can
 * help, and the way back to the projects.
 */
export function ProjectUnavailable({ projectId, error }: { projectId: string; error?: unknown }) {
  if (projectSuspended(error)) return <ProjectSuspended projectId={projectId} />;
  if (error instanceof ApiError && error.status === 404) {
    return <ProjectNotFound projectId={projectId} />;
  }
  return <ProjectMissing projectId={projectId} forget={false} />;
}

/**
 * A project page the member's role may not open: what it is for (`title`, the page's heading),
 * who can help, and the way back to the project's overview. A demo project's visitor (`project`)
 * is told the page is for members, with the request to join.
 */
export function ProjectRestricted({
  projectId,
  title,
  project,
}: {
  projectId: string;
  title: ReactNode;
  project?: Project | undefined;
}) {
  const visitor = !!project && isVisitor(project);
  return (
    <PageState
      icon={Lock}
      title={title}
      description={
        <FormattedMessage {...(visitor ? messages.visitorRestricted : messages.restricted)} />
      }
      action={
        <div className="flex flex-wrap justify-center gap-2">
          {visitor && <JoinRequestButton project={project} />}
          <Link to="/projects/$projectId" params={{ projectId }} className={back}>
            <ArrowLeft aria-hidden />
            <FormattedMessage {...messages.overview} />
          </Link>
        </div>
      }
      data-guide="project-restricted"
    />
  );
}
