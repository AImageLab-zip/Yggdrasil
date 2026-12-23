import { useQueries, useQuery } from "@tanstack/react-query";
import type { Project } from "../projects/data.ts";
import { projectsQuery } from "../projects/data.ts";
import { type Member, membersQuery } from "../projects/members.ts";

/**
 * The projects among `projects` whose only active admin is `userId`, given each project's
 * members (undefined while unknown: such a project is left out). The server applies the same
 * rule when it refuses a start-over (`last-admin`), but for the projects whose log it is an admin
 * of itself (`serverAdmin`); this only warns ahead of it.
 */
export function soleAdminOf(
  userId: string,
  projects: readonly Project[],
  membersOf: (projectId: string) => readonly Member[] | undefined,
): Project[] {
  return projects.filter((project) => {
    if (project.membership?.role !== "admin") return false;
    const members = membersOf(project.id);
    if (!members) return false;
    return !members.some(
      (member) => member.userId !== userId && member.role === "admin" && member.state === "active",
    );
  });
}

/**
 * The projects the signed-in account is the only admin of, read from plaintext metadata (works
 * while the keys are locked). `enabled: false` asks nothing.
 */
export function useSoleAdminOf(userId: string, enabled = true): Project[] {
  const projects = useQuery({ ...projectsQuery, enabled: enabled && !!userId });
  const administered = (projects.data ?? []).filter(
    (project) => project.membership?.role === "admin",
  );
  const members = useQueries({
    queries: administered.map((project) => ({
      ...membersQuery(project.id),
      enabled,
      retry: false,
    })),
  });
  const byProject = new Map(administered.map((project, i) => [project.id, members[i]?.data]));
  return soleAdminOf(userId, administered, (projectId) => byProject.get(projectId));
}
