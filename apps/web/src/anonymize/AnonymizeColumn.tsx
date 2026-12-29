/** The Anonymize panel with the project's pictures: where the reader is, and what comes next. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";
import { defineMessage, useIntl } from "react-intl";
import type { Folders } from "../folders/model.ts";
import { processorsQuery } from "../processors/api.ts";
import { useRegisteredNames } from "../processors/names.tsx";
import type { Project } from "../projects/data.ts";
import { AnonymizePanel } from "./AnonymizePanel.tsx";
import {
  checkPicture,
  picturesQuery,
  refreshCovers,
  setDismissed,
  uncheckPicture,
} from "./data.ts";
import { checkedOf, type Here, nextToCheck, patientBeside, within } from "./order.ts";
import { coverStore } from "./stores.ts";
import type { Anonymize } from "./useAnonymize.ts";

/** "Checked by you": inside a sentence, unlike the "You" of a list. */
const you = defineMessage({ id: "anonymize.byYou", defaultMessage: "you" });

export function AnonymizeColumn({
  project,
  userId,
  anonymize,
  seriesId,
  patient,
  folders,
  look,
  onOpen,
}: {
  project: Project;
  userId: string;
  anonymize: Anonymize;
  seriesId: string | undefined;
  patient: Here | undefined;
  folders: Folders | undefined;
  /** The release's pictures being looked through; null for the project's, undefined while read. */
  look: ReadonlySet<string> | null | undefined;
  onOpen: (seriesId: string) => void;
}) {
  const intl = useIntl();
  const client = useQueryClient();
  const navigate = useNavigate();
  const all = useQuery(picturesQuery(project.id)).data;
  const processors = useQuery(processorsQuery(project.id)).data;
  const named = useRegisteredNames(project.id);
  const pictures = useMemo(
    () => (all && look !== undefined ? within(all, look) : undefined),
    [all, look],
  );
  const picture = pictures?.find((row) => row.seriesId === seriesId);
  const folderId = picture ? picture.folderId : patient?.folderId;
  const folder = folders?.items.find(({ id }) => id === folderId);
  // In a release its pictures; else the folder the picture is in; else every picture.
  const counted = useMemo(
    () => (look || !folderId ? pictures : pictures?.filter((row) => row.folderId === folderId)),
    [pictures, look, folderId],
  );
  const next = pictures && nextToCheck(pictures, seriesId, patient);
  const open = (row: { seriesId: string } | undefined) =>
    row && row.seriesId !== seriesId ? () => onOpen(row.seriesId) : undefined;
  return (
    <AnonymizePanel
      // The state of a press or a failure is one picture's.
      key={seriesId ?? "none"}
      anonymize={anonymize}
      picture={picture}
      open={seriesId !== undefined}
      scope={
        counted
          ? {
              name: folder?.name ?? null,
              checked: checkedOf(counted),
              total: counted.length,
              release: look !== null && look !== undefined,
            }
          : null
      }
      nameOf={(id) => (id === userId ? intl.formatMessage(you) : folders?.people.get(id))}
      processorName={(entry) => {
        const found = processors?.find(({ processor }) => processor === entry);
        return found ? named(found) : entry;
      }}
      onDone={async () => {
        if (!seriesId) return;
        const files = anonymize.shown;
        if (!files) return;
        await coverStore(client, project.id).settled(seriesId);
        // "Nothing else to hide" answers what is left suggested.
        for (const { id } of anonymize.suggestions) await setDismissed(project.id, id, true);
        await checkPicture(project.id, seriesId, files);
        const following = next;
        await refreshCovers(client, project.id);
        if (following) onOpen(following.seriesId);
      }}
      onUncheck={async () => {
        if (!seriesId) return;
        await uncheckPicture(project.id, seriesId);
        await refreshCovers(client, project.id);
      }}
      onNext={open(next)}
      onPatient={{
        previous: open(pictures && patientBeside(pictures, patient?.id, -1)),
        next: open(pictures && patientBeside(pictures, patient?.id, 1)),
      }}
      {...(look && {
        onRelease: () =>
          void navigate({
            to: "/projects/$projectId/releases",
            params: { projectId: project.id },
            search: { looked: true },
          }),
      })}
    />
  );
}
