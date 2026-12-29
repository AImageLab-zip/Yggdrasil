/**
 * The folders a project's set-up planned (`FolderPlan`), made empty with it: names go on
 * them as people join, patients as they are uploaded (spec §6).
 */
import type { QueryClient } from "@tanstack/react-query";
import { defineMessage, defineMessages, type IntlShape } from "react-intl";
import { createFolder, foldersQuery, refreshFolders } from "../../folders/data.ts";
import type { FolderPlan } from "./driver.ts";
import { formatValues } from "./say.ts";

const messages = defineMessages({
  twice: { id: "folders.divide.readByTwo", defaultMessage: "Read by two" },
});
const readerName = defineMessage<{ n: number }>({
  id: "guided.folders.reader",
  defaultMessage: "Reader {n, number}",
});
const batchName = defineMessage<{ n: number }>({
  id: "folders.divide.batch",
  defaultMessage: "Batch {n, number}",
});

/** The names of the folders a plan makes, in order. */
export function plannedFolders(plan: FolderPlan | undefined, intl: IntlShape): string[] {
  if (!plan) return [];
  const word = plan.divide === "readers" ? readerName : batchName;
  const numbered =
    plan.divide === "none"
      ? []
      : Array.from({ length: plan.count }, (_, i) => formatValues(intl, word, { n: i + 1 }));
  return [...numbered, ...(plan.twice ? [intl.formatMessage(messages.twice)] : [])];
}

/**
 * Makes the planned folders, just before the first version is published: a failure leaves the
 * review as it is, to press again, which makes only those still missing.
 */
export async function makeFolders(
  queryClient: QueryClient,
  projectId: string,
  names: readonly string[],
): Promise<void> {
  if (names.length === 0) return;
  // Reading them opens the project's key, which seals the new ones' names.
  const { items } = await queryClient.fetchQuery({ ...foldersQuery(projectId), staleTime: 0 });
  const made = new Set(items.map(({ name }) => name));
  try {
    for (const name of names) if (!made.has(name)) await createFolder(projectId, name);
  } finally {
    await refreshFolders(queryClient, projectId).catch(() => undefined);
  }
}
