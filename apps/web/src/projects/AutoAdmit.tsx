import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { defineMessage, useIntl } from "react-intl";
import { toasts } from "../toasts.ts";
import { type Project, type ProjectStatus, projectsQuery } from "./data.ts";
import {
  ADMISSIONS_POLL_MS,
  admissionsQuery,
  autoAdmitQuery,
  type Member,
  serverAdminQuery,
} from "./members.ts";

const sharedMessage = defineMessage<{ emails: string; project: string }>({
  id: "autoAdmit.shared",
  defaultMessage: "{emails} can now open {project}.",
});

/** Statuses in which admins manage members (the server's `members.manage`). */
const MANAGED: readonly ProjectStatus[] = ["shell", "keyed", "active", "read-only"];

function ProjectAutoAdmit({ project, waiting }: { project: Project; waiting: readonly Member[] }) {
  const intl = useIntl();
  const { data } = useQuery({
    ...autoAdmitQuery(project.id, waiting),
    // Only a share that failed (a lost connection) is tried again.
    refetchInterval: (query) => (query.state.status === "error" ? ADMISSIONS_POLL_MS : false),
  });
  useEffect(() => {
    if (!data?.length) return;
    const emails = intl.formatList(data, { type: "conjunction" });
    toasts.add(
      { title: intl.formatMessage(sharedMessage, { emails, project: project.title }), tone: "ok" },
      { timeout: 8000 },
    );
  }, [data, intl, project.title]);
  return null;
}

/** Makes the server an admin of one open project's log; tried again only after a failure. */
function ProjectServerAdmin({ projectId }: { projectId: string }) {
  useQuery({
    ...serverAdminQuery(projectId),
    refetchInterval: (query) => (query.state.status === "error" ? ADMISSIONS_POLL_MS : false),
  });
  return null;
}

/**
 * Whether the server still waits for this admin's app to make it an admin of the project's log
 * (YGG1 1.16), so that nobody waits for a person there again: the server's word, which only
 * decides whether the worker looks at the log. An archived project counts: its members may lose
 * their keys too.
 */
const convertible = (project: Project): boolean =>
  project.open &&
  !project.serverAdmin &&
  project.epoch > 0 &&
  project.status !== "suspended" &&
  project.membership?.role === "admin" &&
  !project.membership.heldBack;

/** Whether the user lets people into the project: it has a key, and they manage its members. */
const manages = (project: Project): boolean =>
  project.epoch > 0 &&
  MANAGED.includes(project.status) &&
  !!project.membership?.permissions.includes("members.manage");

/**
 * Shares project keys with new invitees while an admin's app is open (spec §9): the server
 * says who waits in each project the user manages (`admissionsQuery`), and for those projects
 * only, the worker admits the invitees it may admit without asking. Asks nothing for a user who
 * manages no project. Renders nothing but a toast for each share. In a server-encrypted project
 * it only makes the server an admin of the log, once and silently: the server lets people in.
 */
export function AutoAdmit() {
  const { data: projects } = useQuery(projectsQuery);
  const managed = new Map(
    (projects ?? []).filter(manages).map((project) => [project.id, project] as const),
  );
  const { data: admissions } = useQuery({ ...admissionsQuery, enabled: managed.size > 0 });
  return [
    ...(projects ?? [])
      .filter(convertible)
      .map(({ id }) => <ProjectServerAdmin key={`server-${id}`} projectId={id} />),
    ...(admissions ?? []).flatMap(({ projectId, members }) => {
      const project = managed.get(projectId);
      return project && members.length > 0
        ? [<ProjectAutoAdmit key={projectId} project={project} waiting={members} />]
        : [];
    }),
  ];
}
