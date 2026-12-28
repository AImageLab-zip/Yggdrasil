/**
 * Tasks that are for others, seen from one member (spec §6): those only assigned people annotate
 * (manifest `assignment: "assigned"`), and every other task on a patient of a folder that names
 * other people. They offer no tools, since the server refuses what anyone else draws or answers.
 */
import { useQuery } from "@tanstack/react-query";
import type { Manifest, Task } from "@yggdrasil/specs";
import { useMemo } from "react";
import { isVisitor, type Project } from "../projects/data.ts";
import { assignmentsQuery } from "./Assignments.tsx";
import { areaTasks } from "./area.ts";

/** Who a task that is not the member's is for. */
export type AssignedTo = "people" | "nobody" | "folder";

/** The folder of the patient on screen, when it has names. */
export interface FolderHere {
  /** The member is one of them. */
  readonly own: boolean;
  /**
   * The tasks the member has work of on the item on screen all the same: an answer of theirs from
   * before the patient moved, or the names' readings to correct.
   */
  readonly mine: ReadonlySet<string>;
}

type Assignments = readonly { readonly task: string; readonly userIds: readonly string[] }[];

/**
 * The tasks of `manifest` that `member` does not annotate, given the project's assignments. While
 * nobody is assigned to the task that draws an area to annotate, the project's admins draw it.
 * An admin's annotation of a task with known answers is one, assigned or not. Until the assignments
 * are known (offline), only areas are held back: the server decides on the rest. A visitor
 * of a demo project tries every other task, in memory. In a `folder` of other people the tasks
 * without assigned people are theirs; an admin still gives known answers there.
 */
export function othersTasks(
  manifest: Pick<Manifest, "tasks"> | undefined,
  assignments: Assignments | undefined,
  member: { readonly id: string; readonly admin: boolean; readonly visitor?: boolean },
  folder?: FolderHere,
): ReadonlyMap<string, AssignedTo> {
  const areas = areaTasks(manifest);
  const others = new Map<string, AssignedTo>();
  for (const task of (manifest?.tasks ?? []) as Task[]) {
    if (task.assignment !== "assigned") {
      if (folder && !folder.own && !folder.mine.has(task.id)) {
        if (!(member.admin && task.knownAnswers === true)) others.set(task.id, "folder");
      }
      continue;
    }
    const area = areas.has(task.id);
    if (!area && (assignments === undefined || member.visitor)) continue;
    const people = assignments?.find((entry) => entry.task === task.id)?.userIds ?? [];
    if (people.includes(member.id)) continue;
    if (member.admin && (task.knownAnswers === true || (area && people.length === 0))) continue;
    others.set(task.id, people.length > 0 ? "people" : "nobody");
  }
  return others;
}

/** `othersTasks` of the project's current assignments; undefined while they load. */
export function useOthersTasks(
  project: Project,
  manifest: Manifest | undefined,
  userId: string,
  folder: FolderHere | undefined,
  /** The folder is not known yet. */
  folderWaiting: boolean,
): ReadonlyMap<string, AssignedTo> | undefined {
  const enabled = (manifest?.tasks ?? []).some((task) => task.assignment === "assigned");
  const assignments = useQuery({ ...assignmentsQuery(project.id), enabled });
  const waiting =
    folderWaiting || (enabled && assignments.isPending && assignments.fetchStatus !== "paused");
  const admin = project.membership?.role === "admin";
  const visitor = isVisitor(project);
  return useMemo(
    () =>
      waiting
        ? undefined
        : othersTasks(manifest, assignments.data, { id: userId, admin, visitor }, folder),
    [waiting, manifest, assignments.data, userId, admin, visitor, folder],
  );
}
