/** The project's folders for the pages that show patients: the worklist's, and the open one's. */
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { PatientEntry } from "../data/projectIndex.ts";
import { isVisitor, type Project } from "../projects/data.ts";
import type { WorklistFolders } from "../workspace/Worklist.tsx";
import { workQuery } from "../workspace/work.ts";
import { foldersQuery } from "./data.ts";
import type { Folders } from "./model.ts";
import { type PatientFolder, patientFolder } from "./patientFolder.ts";

/** The project's folders, for the members who read its data; a demo's visitors have none. */
export function useFolders(project: Project) {
  return useQuery({
    ...foldersQuery(project.id),
    enabled: !isVisitor(project) && !!project.membership?.permissions.includes("data.read"),
  });
}

export interface PageFolders {
  readonly folders: Folders | undefined;
  /** The list is on its way: whose folder a patient is in is not known yet. */
  readonly waiting: boolean;
  /** The folder of `patient`, when it has names. */
  readonly here: PatientFolder | undefined;
  /** The names that read a patient; undefined where any reader may. */
  readonly namesOf: (patient: PatientEntry | undefined) => readonly string[] | undefined;
  /** What the worklist shows of them; undefined until they are known. */
  readonly worklist: WorklistFolders | undefined;
}

/** `tracksWork`: the member annotates, so the server tells them who has read each patient. */
export function usePageFolders(
  project: Project,
  userId: string,
  patient: PatientEntry | undefined,
  tracksWork: boolean,
): PageFolders {
  const query = useFolders(project);
  const work = useQuery({ ...workQuery(project.id), enabled: tracksWork }).data;
  const folders = query.data;
  const waiting = query.isLoading;
  const here = useMemo(
    () => patientFolder(folders, patient?.folderId, patient?.id, userId, work),
    [folders, patient, userId, work],
  );
  const lists = useMemo(() => {
    const read = new Map(
      (work?.patients ?? []).map((entry) => [
        entry.patientId,
        entry.readers.filter((r) => r.done && r.userId !== userId).map((r) => r.userId),
      ]),
    );
    return {
      namesOf: (entry: PatientEntry | undefined) =>
        patientFolder(folders, entry?.folderId, entry?.id, userId, work)?.readers,
      worklist: folders && { all: folders, userId, readBy: (id: string) => read.get(id) ?? [] },
    };
  }, [folders, userId, work]);
  return { folders, waiting, here, ...lists };
}
