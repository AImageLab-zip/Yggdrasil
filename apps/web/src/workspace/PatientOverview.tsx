/**
 * A patient's studies and their series as tiles (their thumbnails, names and image counts), each
 * a press away: the workspace's canvas while a patient is selected, and the Data page's detail.
 */
import type { ManifestModality } from "@yggdrasil/specs";
import { Button } from "@yggdrasil/ui";
import { LayoutGrid } from "lucide-react";
import type { ReactNode } from "react";
import { Button as RACButton } from "react-aria-components";
import { defineMessages, FormattedMessage, type IntlShape, useIntl } from "react-intl";
import type { ProjectIndex, SeriesEntry, StudyEntry } from "../data/projectIndex.ts";
import { IncompleteBadge } from "./IncompleteUpload.tsx";
import { modalityName, placedSeriesName, seriesName, studyMessage, studyName } from "./names.ts";
import { inSequenceOrder } from "./order.ts";
import { SeriesTile } from "./SeriesThumbnail.tsx";

const messages = defineMessages({
  layout: { id: "workspace.layout", defaultMessage: "Layout" },
  noStudies: { id: "workspace.noStudies", defaultMessage: "No studies for this patient yet." },
  noImages: {
    id: "workspace.noImages",
    defaultMessage: "No images here. The tasks show in annotation mode.",
  },
});

/** A centred note where the viewer or the tiles would be. */
export function CanvasNote({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  return (
    <div className="flex h-full items-center justify-center p-6 text-center">
      <p role={alert ? "alert" : "status"} className="max-w-sm text-sm text-fg-muted">
        {children}
      </p>
    </div>
  );
}

/** A patient selected: its studies and their series, each a press away. */
export function PatientOverview({
  projectId,
  index,
  patientId,
  entries,
  onOpenItem,
  studyId,
  makeThumbnails = false,
}: {
  projectId: string;
  index: ProjectIndex;
  patientId: string;
  entries: ReadonlyMap<string, ManifestModality>;
  onOpenItem: (id: string) => void;
  /** One study of the patient only (a study whose series no layout shows). */
  studyId?: string;
  /** Series without a thumbnail get one made (`data/thumbnails.ts`): the Data page's tiles. */
  makeThumbnails?: boolean;
}) {
  const intl = useIntl();
  const studies = index
    .studiesOf(patientId)
    .filter((study) => studyId === undefined || study.id === studyId);
  if (studies.length === 0) {
    return (
      <CanvasNote>
        <FormattedMessage {...messages.noStudies} />
      </CanvasNote>
    );
  }
  // A forms-only project (or a visit without images): nothing to pick, the tasks are the work.
  if (studies.every((study) => index.seriesOf(study.id).length === 0)) {
    return (
      <CanvasNote>
        <FormattedMessage {...messages.noImages} />
      </CanvasNote>
    );
  }
  const pseudonym = index.patients.get(patientId)?.meta.pseudonym;
  const order = [...entries.keys()];
  const rank = (modality: string) => {
    const at = order.indexOf(modality);
    return at === -1 ? order.length : at;
  };
  return (
    <div className="h-full overflow-y-auto p-4" data-guide="patient-overview">
      {studies.map((study) => {
        // One row per modality, its series side by side: a set (five intraoral photographs, two
        // arch scans) reads as one; a single study needs no heading of its own.
        const groups = new Map<string, SeriesEntry[]>();
        // Each entry's series in its sequence order (T1, T1c, T2, FLAIR), then the others.
        for (const series of inSequenceOrder(index.seriesOf(study.id), entries)) {
          groups.set(series.modality, [...(groups.get(series.modality) ?? []), series]);
        }
        const rows = [...groups.entries()].sort(([a], [b]) => rank(a) - rank(b));
        return (
          <section key={study.id} className="mb-6" aria-label={studyLabel(intl, study)}>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              {studies.length > 1 && (
                <RACButton
                  className="rounded-control text-start text-sm font-semibold text-fg outline-none hover:underline data-focus-visible:focus-ring"
                  onPress={() => onOpenItem(study.id)}
                >
                  {studyLabel(intl, study)}
                </RACButton>
              )}
              {/* A modality with a hanging protocol: its series together, in their cells. */}
              {rows.some(([modality]) => entries.get(modality)?.hangingProtocol) && (
                <Button
                  variant="secondary"
                  onPress={() => onOpenItem(study.id)}
                  data-guide="patient-overview-layout"
                >
                  <LayoutGrid aria-hidden />
                  <FormattedMessage {...messages.layout} />
                </Button>
              )}
            </div>
            {rows.map(([modality, list]) => (
              <div key={modality} className="mb-4" data-guide="patient-overview-modality">
                <h3 className="mb-2 text-xs font-semibold tracking-wide text-fg-muted uppercase">
                  {modalityName(entries, modality)}
                </h3>
                <ul className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2">
                  {list.map((series, at) => (
                    <li key={series.id}>
                      <RACButton
                        className="flex w-full flex-col gap-1.5 rounded-control border border-line bg-surface p-1.5 text-start outline-none hover:border-line-strong data-focus-visible:focus-ring"
                        onPress={() => onOpenItem(series.id)}
                        data-guide="patient-overview-series"
                      >
                        <SeriesTile
                          projectId={projectId}
                          seriesId={series.id}
                          make={makeThumbnails}
                        />
                        <span className="flex items-center gap-1.5">
                          <span className="min-w-0 flex-1 wrap-break-word text-dense">
                            {placedSeriesName(
                              entries,
                              series,
                              pseudonym,
                              list.length > 1 ? at + 1 : undefined,
                            ) ?? seriesName(entries, series)}
                          </span>
                          <IncompleteBadge series={series} />
                          {series.assetCount > 1 && (
                            <span className="shrink-0 font-mono text-xs text-fg-muted tabular-nums">
                              {intl.formatNumber(series.assetCount)}
                            </span>
                          )}
                        </span>
                      </RACButton>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}

const studyLabel = (intl: IntlShape, study: StudyEntry) =>
  [studyName(study) ?? intl.formatMessage(studyMessage, { number: study.ordinal }), study.meta.date]
    .filter(Boolean)
    .join(" · ");
