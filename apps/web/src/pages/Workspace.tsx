/**
 * The annotation workspace (spec §12) of one project: the viewer shell with the worklist over the
 * decrypted index, the selected item's viewer from its modality plugin, and the task panel. The
 * selected item is in the URL (`?item=`, with `&asset=` for an image of a series), and so is
 * annotation mode (`&mode=annotate`): outside it the workspace only shows, and the server is written
 * only in it. The annotation session lives here, not in the panel, so saves go on while a phone's
 * task sheet is closed.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import {
  type ModalityPlugin,
  shapeKind,
  type ViewerData,
  type ViewerView,
} from "@yggdrasil/plugin-api";
import type { Manifest, ManifestModality, VolumeGeometry } from "@yggdrasil/specs";
import { buttonClasses, cn, EmptyState, LoadProgressContext, Tooltip } from "@yggdrasil/ui";
import {
  AssistLayerContext,
  COMPACT_QUERY,
  CROWDED_QUERY,
  closePopOut,
  type HangingPlace,
  type HangingSeries,
  HangingView,
  LabelmapLayerContext,
  ModeSwitch,
  type RailItem,
  RailPanel,
  type SequenceName,
  ShapeLayerContext,
  SignalLayerContext,
  TimelineLayerContext,
  UndoStack,
  useMediaQuery,
  useShell,
  type VideoLayer,
  VideoLayerContext,
  ViewerSlot,
  ViewerSpinner,
  WorkspaceShell,
} from "@yggdrasil/viewer-shell";
import {
  ArrowLeft,
  BookOpen,
  ChevronRight,
  Clapperboard,
  FolderOpen,
  History,
  Info,
  ListChecks,
  MessagesSquare,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Focusable } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { formatBytes } from "../admin/format.ts";
import { AnnotationPrimer } from "../annotate/AnnotationPrimer.tsx";
import {
  type NextItem,
  nextItem,
  type OpenedAnnotation,
  patientAnnotationsQuery,
  taskIdOf,
} from "../annotate/api.ts";
import { areaTasks, useWorkspaceArea } from "../annotate/area.ts";
import { type FolderHere, useOthersTasks } from "../annotate/assigned.ts";
import { useAiAssist } from "../annotate/assist.ts";
import { apiBackend, syncIo } from "../annotate/backend.ts";
import { calibrationOf, storeCalibration } from "../annotate/calibration.ts";
import { DictationContext, useDictationHost } from "../annotate/dictation.ts";
import { useDismissedProposals } from "../annotate/dismissed.ts";
import { MAGNETIC_KEY, NEXT_KEY } from "../annotate/keys.ts";
import { useLabelColours } from "../annotate/labelColours.ts";
import { type LabelmapIo, labelmapSelector, useWorkspaceLabelmaps } from "../annotate/labelmaps.ts";
import { LeaveHooks } from "../annotate/leave.ts";
import { useAutosaveLifecycle } from "../annotate/lifecycle.ts";
import { NextItemButton, NextItemPlace } from "../annotate/NextItemButton.tsx";
import { OverlaysControl } from "../annotate/Overlays.tsx";
import { derivesAny } from "../annotate/Proposals.tsx";
import { useWorkspacePhases } from "../annotate/phases.ts";
import { annotationFrameRate, PlayerPosition, timeAxisServices } from "../annotate/player.ts";
import {
  memoryBackend,
  memoryLabelmapIo,
  memoryRecorderIo,
  memorySyncIo,
} from "../annotate/practice.ts";
import { logFrame, logProcess, useProcessLog, word } from "../annotate/processLog.ts";
import { placed, placeOf, type QueuePlaces, screenKey } from "../annotate/queue.ts";
import { apiRecorderIo, SessionRecorder, useSessionRecorder } from "../annotate/recorder.ts";
import { inReading, withRatings } from "../annotate/research.ts";
import { AssistProvider, useSmartSegmentLeave } from "../annotate/SmartSegmentLeave.tsx";
import { SyncIndicator, SyncLine, UnsavedBoard } from "../annotate/SyncIndicator.tsx";
import { AnnotationSession } from "../annotate/session.ts";
import {
  closedShapeTask,
  labelsOnShapesByDefault,
  setReaderLabelsOnShapes,
  useReaderLabelsOnShapes,
} from "../annotate/shapeLabels.ts";
import { useWorkspaceShapes } from "../annotate/shapes.ts";
import { useWorkspaceSignals } from "../annotate/signals.ts";
import { DraftSync } from "../annotate/sync.ts";
import { hasGuidelines } from "../annotate/TaskGuidelines.tsx";
import { type PanelMode, seesOpinions, TaskPanel } from "../annotate/TaskPanel.tsx";
import {
  hasAssetTasks,
  type OpenItem,
  pathOf,
  type RepeatReading,
  sectionsOf,
} from "../annotate/tasks.ts";
import { storeTransform, transformOf } from "../annotate/transform.ts";
import { AnonymizeColumn } from "../anonymize/AnonymizeColumn.tsx";
import { CoversUnread, drawsCovers } from "../anonymize/CoversUnread.tsx";
import { useLookThrough } from "../anonymize/lookThrough.ts";
import { useAnonymize } from "../anonymize/useAnonymize.ts";
import { useSeriesCovers } from "../anonymize/useSeriesCovers.ts";
import { meQuery } from "../auth/session.ts";
import { onLock } from "../crypto/keys.ts";
import { assetLoader, plaintextSize, seriesAssetsQuery } from "../data/assets.ts";
import type { ProjectIndex, StudyEntry } from "../data/projectIndex.ts";
import { projectIndexQuery } from "../data/sync.ts";
import { errorMessage } from "../errors.ts";
import { useFeedbackEntry } from "../feedback/FeedbackDialog.tsx";
import { FieldRenderer } from "../fields/FieldRenderer.tsx";
import { foldersQuery, refreshFolders } from "../folders/data.ts";
import { FolderNotice } from "../folders/FolderNotice.tsx";
import { manifestIn } from "../folders/patientFolder.ts";
import { usePageFolders } from "../folders/useFolders.ts";
import {
  useGuideBusy,
  useGuideUntaken,
  usePageGuide,
  useStartGuide,
} from "../guides/GuideContext.tsx";
import { keyText, workspaceTour } from "../guides/generate.ts";
import { useTourOptions } from "../guides/hooks.ts";
import { TOURS } from "../guides/tours.ts";
import { registry } from "../plugins.ts";
import { ItemJobs } from "../processors/ItemJobs.tsx";
import { FullAccessBadges } from "../processors/ProcessorBadges.tsx";
import { RunProcessorButton } from "../processors/RunDialog.tsx";
import { useChaining } from "../processors/useChaining.ts";
import { isVisitor, type Project, projectQuery, sitesQuery } from "../projects/data.ts";
import { DemoBanner } from "../projects/demo.tsx";
import { usePublishedManifest } from "../projects/manifest.ts";
import { StatusNotice } from "../projects/StatusNotice.tsx";
import { type ReplayFile, replayFiles, replayQuery } from "../replay/load.ts";
import { ReplayList } from "../replay/ReplayList.tsx";
import { ReplayKeys, ReplayStage } from "../replay/ReplayPlayer.tsx";
import { ReplayRun } from "../replay/ReplayRun.tsx";
import { useReplay } from "../replay/useReplay.ts";
import { useAccountEntries } from "../shell/AccountMenu.tsx";
import { usePhone } from "../shell/phone.tsx";
import { toasts } from "../toasts.ts";
import { AdjudicateButton } from "../workspace/AdjudicateButton.tsx";
import { DerivedFrom, useDerivedNames } from "../workspace/DerivedFrom.tsx";
import { firstOwnItem, firstToSee } from "../workspace/entry.ts";
import { fieldTypes, formFilterControls, type UrlFormFilters } from "../workspace/formFilters.ts";
import { useIncompleteText } from "../workspace/IncompleteUpload.tsx";
import { loadCounter } from "../workspace/loadProgress.ts";
import {
  modalityName,
  placedSeriesName,
  seriesName,
  studyMessage,
  studyName,
} from "../workspace/names.ts";
import { opensNextItem } from "../workspace/openNext.ts";
import { inSequenceOrder } from "../workspace/order.ts";
import { CanvasNote, PatientOverview } from "../workspace/PatientOverview.tsx";
import { SeriesThumbnail } from "../workspace/SeriesThumbnail.tsx";
import {
  addressView,
  type CellView,
  viewerView,
  withCell,
  withoutView,
} from "../workspace/viewAddress.ts";
import { Worklist, type WorklistView } from "../workspace/Worklist.tsx";
import {
  matches,
  reviewOnly,
  type StatusFilter,
  useConsensusItems,
  useRowWork,
  useWorkShowsOthers,
  workQuery,
} from "../workspace/work.ts";
import { firstSeriesOf, itemsInOrder, type Located, locate } from "../workspace/worklist.ts";

const route = getRouteApi("/app/keys/projects/$projectId/workspace");

const messages = defineMessages({
  loading: { id: "workspace.loading", defaultMessage: "Loading the project…" },
  back: { id: "workspace.back", defaultMessage: "Projects" },
  breadcrumb: { id: "workspace.breadcrumb", defaultMessage: "Open item" },
  decrypting: { id: "workspace.decrypting", defaultMessage: "Decrypting index…" },
  notInProject: {
    id: "workspace.notInProject",
    defaultMessage: "This item is not in the project (removed, or outside your sites).",
  },
  noData: {
    id: "workspace.noData",
    defaultMessage: "No data yet. The admins have not uploaded anything.",
  },
  noDataUpload: {
    id: "workspace.noDataUpload",
    defaultMessage: "No data yet. Upload the first patients to start.",
  },
  noDataDemo: { id: "workspace.noDataDemo", defaultMessage: "This demo has no images yet." },
  uploadData: { id: "workspace.uploadData", defaultMessage: "Upload data" },
  noViewer: {
    id: "workspace.noViewer",
    defaultMessage: "No viewer for this series.",
  },
  decryptingSeries: {
    id: "workspace.openingSeries",
    defaultMessage: "Decrypting series…",
  },
  item: { id: "workspace.item", defaultMessage: "Open item" },
  patient: { id: "workspace.patient", defaultMessage: "Patient" },
  study: { id: "workspace.study", defaultMessage: "Study" },
  series: { id: "workspace.series", defaultMessage: "Series" },
  modality: { id: "workspace.modality", defaultMessage: "Modality" },
  images: { id: "workspace.imageCount", defaultMessage: "Images" },
  matrix: { id: "workspace.matrix", defaultMessage: "Matrix" },
  spacing: { id: "workspace.spacing", defaultMessage: "Spacing" },
  thickness: { id: "workspace.sliceThickness", defaultMessage: "Slice thickness" },
  scanner: { id: "workspace.scanner", defaultMessage: "Scanner" },
  site: { id: "workspace.site", defaultMessage: "Site" },
  derivedFrom: { id: "workspace.derivedFrom", defaultMessage: "Made from" },
  noItem: { id: "workspace.noItem", defaultMessage: "Nothing open." },
  noItemNext: {
    id: "workspace.noItemNext",
    defaultMessage: "Pick an item in the worklist.",
  },
  openingNext: { id: "workspace.openingNext", defaultMessage: "Opening your next item…" },
  openingFirst: { id: "workspace.openingFirst", defaultMessage: "Opening the first patient…" },
  viewOnly: { id: "workspace.viewOnly", defaultMessage: "View only" },
  closedReadOnly: {
    id: "workspace.closedReadOnly",
    defaultMessage: "This project is read-only: annotation is closed.",
  },
  closedArchived: {
    id: "workspace.closedArchived",
    defaultMessage: "This project is archived: annotation is closed.",
  },
  viewOnlyHint: {
    id: "workspace.viewOnlyHint",
    defaultMessage: "Your role views this project; it does not annotate.",
  },
});

/** The side bar's items (spec §12). */
const railMessages = defineMessages({
  info: { id: "workspace.rail.info", defaultMessage: "Item details" },
  answers: { id: "workspace.rail.answers", defaultMessage: "Answers" },
  opinions: { id: "workspace.rail.opinions", defaultMessage: "Opinions" },
  guidelines: { id: "workspace.rail.guidelines", defaultMessage: "Guidelines" },
  history: { id: "workspace.rail.history", defaultMessage: "History" },
  replay: { id: "workspace.rail.replay", defaultMessage: "Replay" },
});
const millimetres = defineMessage<{ value: string }>({
  id: "workspace.millimetres",
  defaultMessage: "{value} mm",
});
const unreadableAssets = defineMessage<{ count: number }>({
  id: "workspace.unreadableAssets",
  defaultMessage: "{count, plural, one {# image} other {# images}} could not be decrypted.",
});
const bytesRead = defineMessage<{ loaded: string; total: string }>({
  id: "workspace.bytesRead",
  defaultMessage: "{loaded} of {total}",
});
const unknownPlugin = defineMessage<{ plugin: string }>({
  id: "workspace.unknownPlugin",
  defaultMessage: "Missing modality plugin {plugin}.",
});

/**
 * The reader's annotation session of the project and its background sync of device drafts,
 * alive as long as the workspace (a Lock unmounts it: the next one starts from the device drafts),
 * and the recorder of the server's annotation sessions, which the revisions name.
 */
function useAnnotationSession(
  projectId: string,
  userId: string,
  visitor: boolean,
): {
  session: AnnotationSession;
  sync: DraftSync;
  recorder: SessionRecorder;
  masks: LabelmapIo | undefined;
} {
  const queryClient = useQueryClient();
  const [state] = useState(() => {
    if (visitor) {
      // A visitor of a demo project annotates in this tab's memory only (spec §9).
      const backend = memoryBackend();
      const session = new AnnotationSession(backend);
      return {
        session,
        sync: new DraftSync(session, memorySyncIo(backend)),
        recorder: new SessionRecorder(memoryRecorderIo()),
        masks: memoryLabelmapIo(),
      };
    }
    const recorder = new SessionRecorder(apiRecorderIo(projectId));
    const backend = apiBackend(queryClient, projectId, userId, () => recorder.current());
    const session = new AnnotationSession(backend);
    return {
      session,
      sync: new DraftSync(session, syncIo(queryClient, backend, projectId)),
      recorder,
      masks: undefined,
    };
  });
  // Leaving the workspace: save what is pending now rather than on a timer. The tab going away
  // and the keys locking are `useAutosaveLifecycle`'s.
  useEffect(() => () => void state.session.flush(), [state]);
  return state;
}

/** How long the player's frame stays before the address takes it. */
const FRAME_ADDRESS_MS = 400;

/** A message centred on the viewer canvas. */
function ViewerArea({
  project,
  index,
  item,
  onOpenItem,
  located,
  entries,
  volume,
  onVolume,
  view,
  onView,
  layout,
  onLayout,
  hanging,
  studyEntry,
  canUpload,
  visitor,
  opening,
  annotates,
}: {
  project: Project;
  /** What to open first is being looked up: the canvas says so meanwhile. */
  opening: boolean;
  /** It is the reader's next item; else the first patient. */
  annotates: boolean;
  /** A study's hanging protocol and its cells' views, as the address keeps them. */
  hanging: HangingAddress;
  /** The modality entry a study is laid out by (`?entry=`); absent, its first with series. */
  studyEntry: string | undefined;
  /** The member may upload now: the empty project offers Upload. */
  canUpload: boolean;
  /** A visitor of a demo project: the empty project is a demo with nothing in it yet. */
  visitor: boolean;
  /** The open series' view as the address keeps it (`slice`, `w`, `l`), and its changes. */
  view: ViewerView | undefined;
  onView: (view: ViewerView) => void;
  /** The viewer layout the reader chose (`?layout=`), and its change. */
  layout: string | undefined;
  onLayout: (layout: string) => void;
  index: ProjectIndex | undefined;
  /** The address' item, found or not. */
  item: string | undefined;
  onOpenItem: (id: string) => void;
  located: Located;
  entries: ReadonlyMap<string, ManifestModality>;
  /** The volume shown of the open series (`?volume=`), for series that hold several. */
  volume: number | undefined;
  onVolume: (volume: number) => void;
}) {
  const projectId = project.id;
  const { patient, series, study } = located;
  if (!patient && item !== undefined && index) {
    return (
      <CanvasNote>
        <FormattedMessage {...messages.notInProject} />
      </CanvasNote>
    );
  }
  if (!study && patient && index) {
    return (
      <PatientOverview
        projectId={projectId}
        index={index}
        patientId={patient.id}
        entries={entries}
        onOpenItem={onOpenItem}
      />
    );
  }
  if (!series && study && index) {
    return (
      <StudyViewer
        key={study.id}
        project={project}
        index={index}
        study={study}
        entries={entries}
        entryId={studyEntry}
        onOpenItem={onOpenItem}
        hanging={hanging}
      />
    );
  }
  if (!series && index && index.patients.size === 0) {
    // Nothing uploaded yet: say so, and where to upload for those who may.
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
        data-guide="workspace-empty"
      >
        <p role="status" className="max-w-sm text-sm text-fg-muted">
          <FormattedMessage
            {...(visitor
              ? messages.noDataDemo
              : canUpload
                ? messages.noDataUpload
                : messages.noData)}
          />
        </p>
        {canUpload && (
          <Link
            to="/projects/$projectId/upload"
            params={{ projectId }}
            className={`${buttonClasses("primary")} hover:bg-ink-700 focus-visible:focus-ring`}
          >
            <FormattedMessage {...messages.uploadData} />
          </Link>
        )}
      </div>
    );
  }
  if (!series) {
    return (
      <CanvasNote>
        <FormattedMessage
          {...(opening
            ? annotates
              ? messages.openingNext
              : messages.openingFirst
            : messages.noItemNext)}
        />
      </CanvasNote>
    );
  }
  const plugin = registry.modality(series.plugin);
  if (!plugin) {
    return (
      <CanvasNote alert>
        <FormattedMessage {...unknownPlugin} values={{ plugin: series.plugin }} />
      </CanvasNote>
    );
  }
  return (
    <SeriesViewer
      key={series.id}
      project={project}
      geometry={series.meta.geometry}
      seriesId={series.id}
      plugin={plugin}
      layout={entries.get(series.modality)?.layout}
      volume={volume}
      onVolume={onVolume}
      view={view}
      onView={onView}
      chosenLayout={layout}
      onLayout={onLayout}
    />
  );
}

/**
 * A study laid out by the hanging protocol of a modality entry (spec §5): the one the worklist's
 * modality row named (`entryId`), else its first entry (in manifest order) that has series in it;
 * its series of that entry, assigned to cells by sequence. An entry whose plugin has no protocol
 * lays several series out in the automatic grid; each cell opens its series alone.
 */
function StudyViewer({
  project,
  index,
  study,
  entries,
  entryId,
  onOpenItem,
  hanging,
}: {
  project: Project;
  index: ProjectIndex;
  study: StudyEntry;
  entries: ReadonlyMap<string, ManifestModality>;
  entryId: string | undefined;
  onOpenItem: (id: string) => void;
  hanging: HangingAddress;
}) {
  const projectId = project.id;
  const all = useMemo(() => index.seriesOf(study.id), [index, study.id]);
  const withSeries = [...entries.values()].filter(({ id }) => all.some((s) => s.modality === id));
  const entry = withSeries.find(({ id }) => id === entryId) ?? withSeries[0];
  const plugin = entry && registry.modality(entry.plugin);
  // A name this member could not decrypt shows as its ID.
  const sequences = useMemo(
    (): SequenceName[] =>
      (entry?.sequences ?? []).map(({ id, name }) => ({
        id,
        name: typeof name === "string" ? name : id,
      })),
    [entry],
  );
  const pseudonym = index.patients.get(study.patientId)?.meta.pseudonym;
  const series = useMemo((): HangingSeries[] => {
    // Each cell's label: its sequence's name, else its short name ("Right" for `IOP_Right_994`).
    const list = inSequenceOrder(
      all.filter((s) => s.modality === entry?.id),
      entries,
    );
    return list.map((item, at) => ({
      id: item.id,
      sequence: item.meta.sequence,
      label:
        sequences.find(({ id: sequence }) => sequence === item.meta.sequence)?.name ??
        placedSeriesName(entries, item, pseudonym, list.length > 1 ? at + 1 : undefined) ??
        seriesName(entries, item),
    }));
  }, [all, entry, entries, sequences, pseudonym]);
  // No layout shows the study: its series, each a press away (or, without any, the note).
  const select = (
    <PatientOverview
      projectId={projectId}
      index={index}
      patientId={study.patientId}
      studyId={study.id}
      entries={entries}
      onOpenItem={onOpenItem}
    />
  );
  if (!entry || !plugin) return select;
  return (
    <HangingView
      plugin={plugin}
      protocol={entry.hangingProtocol}
      series={series}
      sequences={sequences}
      chosen={hanging.protocol}
      onChoose={hanging.onProtocol}
      onOpenSeries={(item) => onOpenItem(item.id)}
      renderSeries={(item, layout, volume, place) => {
        // The address' cells are the protocol's it names (or, naming none, the opening one's).
        const kept =
          hanging.protocol === undefined || hanging.protocol === place.protocol
            ? hanging.cells?.[place.cell]
            : undefined;
        return (
          <SeriesViewer
            project={project}
            geometry={index.series.get(item.id)?.meta.geometry}
            seriesId={item.id}
            plugin={plugin}
            layout={layout ?? entry.layout}
            volume={kept?.volume ?? volume}
            onVolume={(next) => hanging.onCellVolume(place, next)}
            view={viewerView(kept)}
            onView={(next) => hanging.onCellView(place, next)}
          />
        );
      }}
      fallback={select}
    />
  );
}

/** A study's hanging protocol and its cells' views in the address, and their changes. */
interface HangingAddress {
  readonly protocol: string | undefined;
  readonly cells: readonly (CellView | null)[] | undefined;
  readonly onProtocol: (protocol: string) => void;
  readonly onCellView: (place: HangingPlace, view: ViewerView) => void;
  readonly onCellVolume: (place: HangingPlace, volume: number) => void;
}

/** A series' viewer, once its assets are listed and their metadata decrypted. */
function SeriesViewer({
  project,
  geometry,
  seriesId,
  plugin,
  layout,
  volume,
  onVolume,
  view,
  onView,
  chosenLayout,
  onLayout,
}: {
  project: Project;
  /** The series' volume geometry, where it has one: boxes that cover its parts lie on it. */
  geometry: VolumeGeometry | undefined;
  seriesId: string;
  plugin: ModalityPlugin;
  layout: string | undefined;
  /** The volume shown of a series that holds several (volume-v1.md §7). */
  volume?: number | undefined;
  /** Keeps the reader's choice (in the URL, a hanging protocol cell's in its `cells` entry). */
  onVolume?: (volume: number) => void;
  /** The view to open on and its changes, kept in the URL (a cell's in its `cells` entry). */
  view?: ViewerView | undefined;
  onView?: (view: ViewerView) => void;
  /** The layout the reader chose, kept in the URL. */
  chosenLayout?: string | undefined;
  onLayout?: (layout: string) => void;
}) {
  const intl = useIntl();
  const intlRef = useRef(intl);
  intlRef.current = intl;
  const projectId = project.id;
  const query = useQuery(seriesAssetsQuery(projectId, seriesId));
  const loading = useMemo(() => {
    if (!query.data) return undefined;
    const rows = new Map(query.data.assets.map(({ row }) => [row.id, row]));
    const loader = assetLoader(projectId);
    // Every image of the series is read: their URLs come in one call rather than one per slot.
    loader.presign(query.data.assets.map(({ row }) => row.id));
    const assets = query.data.assets.map(({ row, meta }) => ({
      id: row.id,
      meta,
      ...plaintextSize(row),
    }));
    // The viewer's loading tree shows the bytes read of the whole series.
    const total = assets.reduce((sum, asset) => sum + (asset.size ?? 0), 0);
    const counter = loadCounter(total, ({ loaded, total }) =>
      intlRef.current.formatMessage(bytesRead, {
        loaded: formatBytes(intlRef.current, loaded),
        total: formatBytes(intlRef.current, total),
      }),
    );
    const data: ViewerData = {
      assets,
      read: async (assetId, start, end) => {
        const row = rows.get(assetId);
        if (!row) throw new Error(`asset ${assetId} is not in this series`);
        const bytes = await loader.read(row, start, end);
        counter.add(bytes.length);
        return bytes;
      },
    };
    return { data, counter };
  }, [projectId, query.data]);
  const covers = useSeriesCovers(project, seriesId, loading?.data.assets, geometry);
  if (query.isError) {
    return <CanvasNote alert>{errorMessage(intl, query.error)}</CanvasNote>;
  }
  if (covers.status === "unreadable") return <CoversUnread onRetry={covers.retry} />;
  // A viewer from the catalogue draws its own pixels: it cannot be trusted with a covered picture.
  if (covers.status === "ready" && covers.boxes > 0 && !drawsCovers(plugin)) {
    return <CoversUnread />;
  }
  if (!loading || covers.status === "loading") {
    return (
      <ViewerSpinner label={intl.formatMessage(messages.decryptingSeries)} className="h-full p-6" />
    );
  }
  const { data, counter } = loading;
  const unreadable = query.data?.unreadable.length ?? 0;
  return (
    <LoadProgressContext.Provider value={counter}>
      {unreadable > 0 && (
        <p
          role="alert"
          className="absolute inset-x-0 top-0 z-10 bg-surface px-3 py-1 text-sm text-warn-fg"
          data-guide="viewer-unreadable"
        >
          <FormattedMessage {...unreadableAssets} values={{ count: unreadable }} />
        </p>
      )}
      <ViewerSlot
        plugin={plugin}
        target={{ kind: "series", id: seriesId }}
        data={data}
        layout={layout}
        {...(volume === undefined ? {} : { volume })}
        {...(onVolume ? { onVolume } : {})}
        {...(view ? { view } : {})}
        {...(onView ? { onView } : {})}
        {...(chosenLayout === undefined ? {} : { chosenLayout })}
        {...(onLayout ? { onLayout } : {})}
        fallback={
          <CanvasNote>
            <FormattedMessage {...messages.noViewer} />
          </CanvasNote>
        }
      />
    </LoadProgressContext.Provider>
  );
}

/** What is open, above the tasks: one row per fact, each on one line. */
function ItemSummary({
  projectId,
  located,
  entries,
  index,
  manifest,
  siteName,
}: {
  projectId: string;
  located: Located;
  entries: ReadonlyMap<string, ManifestModality>;
  index: ProjectIndex | undefined;
  manifest: Manifest | undefined;
  /** A site's name by ID, when the member may list sites. */
  siteName: (id: string) => string | undefined;
}) {
  const intl = useIntl();
  const incompleteText = useIncompleteText();
  // On a desktop the side bar's panel names it.
  const { compact } = useShell();
  const { patient, study, series } = located;
  if (!patient) {
    return (
      <EmptyState
        size="compact"
        title={<FormattedMessage {...messages.noItem} />}
        description={<FormattedMessage {...messages.noItemNext} />}
        data-guide="no-item"
      />
    );
  }
  const rows: [string, string, boolean][] = [
    [intl.formatMessage(messages.patient), patient.meta.pseudonym, true],
  ];
  const site = siteName(patient.siteId);
  if (site) rows.push([intl.formatMessage(messages.site), site, false]);
  if (study) {
    const name = studyName(study) ?? intl.formatMessage(studyMessage, { number: study.ordinal });
    rows.push([
      intl.formatMessage(messages.study),
      [name, study.meta.date].filter(Boolean).join(" · "),
      false,
    ]);
  }
  if (series) {
    rows.push([intl.formatMessage(messages.series), seriesName(entries, series), false]);
    rows.push([
      intl.formatMessage(messages.modality),
      modalityName(entries, series.modality),
      false,
    ]);
    rows.push([
      intl.formatMessage(messages.images),
      incompleteText(series) ?? intl.formatNumber(series.assetCount),
      true,
    ]);
    // What the decrypted metadata says of the images: the volume's matrix and voxel size, and
    // the header values de-identification kept.
    const { geometry, header } = series.meta;
    const number = (value: number) => intl.formatNumber(value, { maximumFractionDigits: 2 });
    if (geometry) {
      rows.push([
        intl.formatMessage(messages.matrix),
        geometry.dimensions.map((n) => intl.formatNumber(n)).join(" × "),
        true,
      ]);
      rows.push([
        intl.formatMessage(messages.spacing),
        intl.formatMessage(millimetres, { value: geometry.spacing.map(number).join(" × ") }),
        true,
      ]);
    }
    const thickness = Number(header?.SliceThickness);
    if (Number.isFinite(thickness) && thickness > 0) {
      rows.push([
        intl.formatMessage(messages.thickness),
        intl.formatMessage(millimetres, { value: number(thickness) }),
        true,
      ]);
    }
    const scanner = [header?.Manufacturer, header?.ManufacturerModelName]
      .filter((part) => typeof part === "string" && part !== "")
      .join(" ");
    if (scanner) rows.push([intl.formatMessage(messages.scanner), scanner, false]);
  }
  // The series it was made from (a processor's output), and the patient's clinical form.
  const source = series?.meta.derivedFrom && index?.series.get(series.meta.derivedFrom.series);
  const form = manifest?.structure?.clinicalForm ?? [];
  const answers = patient.meta.form ?? {};
  const answered = form.filter((field) => answers[field.id] !== undefined);
  return (
    <section className="flex flex-col" data-guide="item-summary">
      {compact && (
        <h2 className="px-3 pb-1 text-sm font-semibold">
          <FormattedMessage {...messages.item} />
        </h2>
      )}
      <dl className="flex flex-col">
        {rows.map(([term, value, mono]) => (
          <div
            key={term}
            className="flex h-7.5 items-center gap-2 border-b border-line px-3 text-dense"
          >
            <dt className="w-21 shrink-0 wrap-break-word text-fg-muted">{term}</dt>
            <dd
              className={cn(
                "min-w-0 flex-1 wrap-anywhere",
                mono && "font-mono text-xs tabular-nums",
              )}
              title={value}
            >
              {value}
            </dd>
          </div>
        ))}
        {source && (
          <div className="flex h-7.5 items-center gap-2 border-b border-line px-3 text-dense">
            <dt className="w-21 shrink-0 wrap-break-word text-fg-muted">
              <FormattedMessage {...messages.derivedFrom} />
            </dt>
            <dd className="min-w-0 flex-1 wrap-break-word">
              <Link
                to="/projects/$projectId/workspace"
                params={{ projectId }}
                search={{ item: source.id }}
                className="rounded-control underline outline-none focus-visible:focus-ring"
                data-guide="item-derived-from"
              >
                {seriesName(entries, source)}
              </Link>
            </dd>
          </div>
        )}
      </dl>
      {answered.length > 0 && (
        <div className="border-b border-line px-3 py-2" data-guide="item-form">
          <FieldRenderer
            fields={answered.map((field) => ({ ...field, showIf: undefined, required: false }))}
            values={answers}
            onChange={() => {}}
            registry={registry}
            asText
            density="compact"
          />
        </div>
      )}
    </section>
  );
}

/**
 * The top bar's content, between the shell's worklist toggle and its More menu: what is open (the
 * project, the pseudonym, the study and series, where a derived series came from), then, at the
 * end, the sync state, the processors, View | Annotate and "Next item". The words of what is open
 * yield their room before any control does.
 */
function TopBar({
  project,
  manifest,
  index,
  located,
  assetId,
  next,
  sync,
  viewOnly = false,
}: {
  project: Project;
  manifest: Manifest | undefined;
  index: ProjectIndex | undefined;
  located: Located;
  /** The image or video on screen, when one is. */
  assetId: string | undefined;
  /** "Next item", for readers who annotate (view mode; its place is kept in annotation mode). */
  next: ReactNode;
  /** The sync cloud: where the reader's work stands. */
  sync: ReactNode;
  /** The member may not annotate: the bar says so where the mode switch would be. */
  viewOnly?: boolean;
}) {
  const intl = useIntl();
  // Below 1440px the provenance of a derived series yields its words first (to a popover), so the
  // project, the pseudonym and every control keep their room.
  const crowded = useMediaQuery(CROWDED_QUERY);
  const { patient, study, series } = located;
  // What is open under the patient, in words: the study, then the series.
  const entries = new Map((manifest?.modalities ?? []).map((entry) => [entry.id, entry]));
  const context = [
    study &&
      [
        studyName(study) ?? intl.formatMessage(studyMessage, { number: study.ordinal }),
        study.meta.date,
      ]
        .filter(Boolean)
        .join(" "),
    series && seriesName(entries, series),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <>
      <nav
        aria-label={intl.formatMessage(messages.breadcrumb)}
        // The project is an icon (its name in the tooltip); the pseudonym keeps its width, and the
        // study and series wrap, then are cut by the bar, rather than pushing a control out.
        className="flex h-full min-w-0 items-center gap-1.5 overflow-hidden max-md:shrink-0"
      >
        {/* The app's tooltip, not a native title: keyboard users see the name too. */}
        <Tooltip content={project.title} placement="bottom" delay={300}>
          <Focusable>
            {/* Back to the project's data, on the patient open here. */}
            <Link
              to="/projects/$projectId/data"
              params={{ projectId: project.id }}
              search={{
                ...((series ?? study ?? patient) && { item: (series ?? study ?? patient)?.id }),
              }}
              aria-label={project.title}
              className="grid size-6 shrink-0 place-items-center rounded-control text-fg-muted outline-none hover:text-fg focus-visible:focus-ring"
              data-guide="workspace-project"
            >
              <FolderOpen aria-hidden className="size-4" />
            </Link>
          </Focusable>
        </Tooltip>
        {patient && (
          <>
            <ChevronRight aria-hidden className="size-3.5 shrink-0 text-fg-muted rtl:rotate-180" />
            <span
              // It keeps its width: the study and series beside it yield theirs.
              className="max-w-48 shrink-0 wrap-anywhere font-mono text-sm leading-4 font-semibold"
              title={patient.meta.pseudonym}
              data-guide="workspace-patient"
            >
              {patient.meta.pseudonym}
            </span>
          </>
        )}
        {context && (
          <span
            className="min-w-0 shrink wrap-break-word text-dense leading-4 text-fg-muted max-md:hidden"
            title={context}
            data-guide="workspace-context"
          >
            {context}
          </span>
        )}
      </nav>
      {index && series?.meta.derivedFrom && (
        <DerivedFrom
          projectId={project.id}
          index={index}
          entry={series}
          visitor={isVisitor(project)}
          collapsed={crowded}
        />
      )}
      {!isVisitor(project) && <FullAccessBadges project={project} />}
      <div className="min-w-1 flex-1" />
      {sync}
      {!isVisitor(project) && (
        <ItemJobs projectId={project.id} located={located} assetId={assetId} />
      )}
      <RunProcessorButton
        project={project}
        manifest={manifest}
        located={located}
        index={index}
        iconOnly
      />
      <ModeSwitch />
      {viewOnly && (
        <span
          className="shrink-0 rounded-control border border-line px-2 py-0.5 text-xs text-fg-muted"
          title={intl.formatMessage(messages.viewOnlyHint)}
          data-guide="view-only"
        >
          <FormattedMessage {...messages.viewOnly} />
          <span className="sr-only">: {intl.formatMessage(messages.viewOnlyHint)}</span>
        </span>
      )}
      {/* After the mode switch, in a place it keeps in annotation mode (where "Next item" is the
          task panel's last step), so the switch never moves under the pointer. */}
      {next}
    </>
  );
}

type WorkspaceSearch = {
  item?: string;
  asset?: string;
  volume?: number;
  form?: UrlFormFilters;
  mode?: "annotate" | "anonymize";
  /** Going through a release's pictures (`anonymize/lookThrough.ts`). */
  look?: "release";
  repeat?: RepeatReading;
  frame?: number;
  status?: StatusFilter;
  site?: string;
  slice?: number;
  w?: number;
  l?: number;
  z?: number;
  x?: number;
  y?: number;
  layout?: string;
  protocol?: string;
  cells?: (CellView | null)[];
  task?: string;
  entry?: string;
};

/** What the address keeps of the open item's view and task page: kept by moves on the same item. */
function heldOnItem(search: WorkspaceSearch): WorkspaceSearch {
  const { slice, w, l, z, x, y, layout, protocol, cells, task, entry } = search;
  return {
    ...(slice !== undefined && { slice }),
    ...(w !== undefined && l !== undefined && { w, l }),
    ...(z !== undefined && { z }),
    ...(x !== undefined && y !== undefined && { x, y }),
    ...(layout !== undefined && { layout }),
    ...(protocol !== undefined && { protocol }),
    ...(cells !== undefined && { cells }),
    ...(task !== undefined && { task }),
    ...(entry !== undefined && { entry }),
  };
}

/**
 * The mode an address holds. Anonymize is chosen on a picture, never where somebody lands: an
 * address without one opens the workspace as ever.
 */
function keptMode({ item, mode }: Pick<WorkspaceSearch, "item" | "mode">): WorkspaceSearch["mode"] {
  return mode === "anonymize" && item === undefined ? undefined : mode;
}

function Workspace({ project, userId }: { project: Project; userId: string }) {
  const intl = useIntl();
  const {
    item,
    asset,
    volume,
    form,
    mode: addressMode,
    repeat,
    frame,
    status: statusFilter,
    site,
    slice,
    w: windowWidth,
    l: windowLevel,
    z: zoom,
    x: panX,
    y: panY,
    layout: chosenLayout,
    protocol: chosenProtocol,
    cells: cellViews,
    task: taskPage,
    entry: studyEntry,
    look: lookAt,
  } = route.useSearch();
  const urlMode = keptMode({ item, mode: addressMode });
  const routeNavigate = route.useNavigate();
  // The pop-out window shows decrypted work: a Lock or sign-out closes it with the keys (after
  // `beforeLock`, so its answers have reached their device drafts).
  useEffect(() => onLock(() => closePopOut()), []);
  // Every move keeps the worklist's filters (clinical form `?form=`, `status`, `site`) and
  // annotation mode, as the address has it when the move happens (a move may be one scheduled
  // before the mode changed); a move on the same item keeps its view and task page.
  const navigate = ({ search, replace }: { search: WorkspaceSearch; replace?: boolean }) =>
    routeNavigate({
      search: (previous) => ({
        ...(search.item !== undefined && search.item === previous.item && heldOnItem(previous)),
        ...search,
        ...(form && { form }),
        ...(previous.status && { status: previous.status }),
        ...(previous.site && { site: previous.site }),
        // A move may ask for annotation mode (the next item, opened as the workspace opens).
        ...((search.mode ?? keptMode(previous)) && { mode: search.mode ?? keptMode(previous) }),
        ...(previous.look && { look: previous.look }),
      }),
      ...(replace && { replace }),
    });
  const index = useQuery(projectIndexQuery(project.id));
  const sites = useQuery(sitesQuery(project.id));
  const manifest = usePublishedManifest(project);
  // Derived series get their on-upload processors from members' browsers (chaining, §39).
  useChaining(project, manifest, index.data);
  const entries = useMemo(
    (): ReadonlyMap<string, ManifestModality> =>
      new Map((manifest?.modalities ?? []).map((entry) => [entry.id, entry])),
    [manifest],
  );
  const [view, setView] = useState<WorklistView | null>(null);
  // A visitor lists no processors (spec §9); the derived series they made are the project's.
  const processorName = useDerivedNames(project.id, !isVisitor(project));
  const formControls = useMemo(() => formFilterControls(manifest, registry), [manifest]);
  const formTypes = useMemo(() => fieldTypes(manifest, registry), [manifest]);
  const located = useMemo(() => (index.data ? locate(index.data, item) : {}), [index.data, item]);
  const open = useMemo((): OpenItem => {
    const assetId = located.series ? asset : undefined;
    // A second reading the queue brought back, while its target is on screen.
    const path = [located.patient?.id, located.study?.id, located.series?.id, assetId];
    const reading =
      repeat && path.includes(repeat.target) ? withRatings(manifest, repeat) : undefined;
    return { ...located, assetId, ...(reading && { repeat: reading }) };
  }, [located, asset, repeat, manifest]);
  const visitor = isVisitor(project);
  const queryClient = useQueryClient();
  // The More menu's entries of the app: Feedback, then the account's.
  const account = useAccountEntries();
  const feedbackEntry = useFeedbackEntry();
  const { session, sync, recorder, masks } = useAnnotationSession(project.id, userId, visitor);
  // The task sheet's choice on a phone; on a desktop, the side bar's Opinions panel.
  const [panelMode, setPanelMode] = useState<PanelMode>("annotate");
  const compact = useMediaQuery(COMPACT_QUERY);
  const [railOpen, setRailOpen] = useState<string | null>(null);
  // A session of the item's history previewed in the viewer (view mode only).
  const [preview, setPreview] = useState<{
    readonly id: string;
    readonly states: readonly OpenedAnnotation[];
  } | null>(null);
  // Where the reader is in their queue ("Next item"), by the item it opened.
  const [places, setPlaces] = useState<QueuePlaces>(() => new Map());
  const screen = screenKey(item, asset, repeat?.target);
  const onScreen = asset ?? item;
  /** Whether a queue item is answered on this screen: its target is on the open item's path. */
  const isOnScreen = (next: NextItem) => {
    if (open.repeat) return next.reading === 2 && next.target.id === repeat?.target;
    if (next.reading === 2) return false;
    const { patient, study, series } = open;
    // A series of one image shows it whether or not the address names it.
    const image = next.seriesId === series?.id && series?.assetCount === 1;
    return next.target.kind === "asset"
      ? next.target.id === open.assetId || image
      : [patient?.id, study?.id, series?.id].includes(next.target.id);
  };

  // Shapes: the reader's drawings on the open series, shared by the viewers and the task panel.
  const [undo] = useState(() => new UndoStack());
  const permissions = project.membership?.permissions ?? [];
  // A visitor of a demo project annotates too, in this tab's memory (spec §9).
  const canWrite =
    project.status === "active" && (permissions.includes("annotations.write") || visitor);
  // Annotation mode (spec §12): readers who may annotate change answers only in it. A phone
  // views only: no annotation mode below `sm` (the address keeps it for a wider window).
  const small = usePhone();
  const annotating = canWrite && !small && urlMode === "annotate";
  // The Anonymize mode (spec §7): every annotator's, in any folder, where the project has it on.
  const mayAnonymize =
    project.anonymize && !visitor && project.status === "active" && canWrite && !small;
  const anonymizing = mayAnonymize && urlMode === "anonymize";
  // A reader whose project the operator closed sees Annotate unavailable, with the reason.
  const closed =
    !canWrite &&
    permissions.includes("annotations.write") &&
    (project.status === "read-only" || project.status === "archived")
      ? intl.formatMessage(
          project.status === "read-only" ? messages.closedReadOnly : messages.closedArchived,
        )
      : undefined;
  // Admins record consensuses (permission `annotations.consensus`).
  const decides = project.status === "active" && permissions.includes("annotations.consensus");
  // The worklist's marks: the member's own work, and the items waiting for a consensus.
  const tracksWork = canWrite && !visitor;
  const work = useRowWork(project, tracksWork);
  const showsOthers = useWorkShowsOthers(project, tracksWork);
  const pageFolders = usePageFolders(project, userId, located.patient, tracksWork);
  const { folders, here: folder } = pageFolders;
  const { namesOf: namesOn } = pageFolders;
  const namesOf = useCallback(
    (patientId: string) => namesOn(index.data?.patients.get(patientId)),
    [namesOn, index.data],
  );
  const consensusItems = useConsensusItems(project, decides && !visitor, {
    manifest,
    namesOf,
    shared: folders?.items.some(({ readers }) => readers.length > 1) ?? false,
  });
  // What this member may do in somebody else's folder: go on with what is theirs already.
  const workStatus = useQuery({ ...workQuery(project.id), enabled: tracksWork });
  const workItems = workStatus.data?.items;
  const folderHere = useMemo((): FolderHere | undefined => {
    if (!folder) return undefined;
    const path = [open.patient?.id, open.study?.id, open.series?.id, open.assetId];
    // A task of several shapes a target would take a new one: only what is one answer goes on.
    const single = new Set(
      (manifest?.tasks ?? [])
        .filter(({ type }) => !type.startsWith("ygg.geometry."))
        .map(({ id }) => id),
    );
    const mine = (workItems ?? []).filter(
      (row) => row.status !== null && path.includes(row.target.id) && single.has(row.task),
    );
    return { own: folder.own, mine: new Set(mine.map((row) => row.task)) };
  }, [folder, open, manifest, workItems]);
  // On a patient of a folder with names, those are the readers of its items.
  const namesHere = folder?.readers.length ?? 0;
  const manifestHere = useMemo(
    () => manifest && manifestIn(manifest, namesHere),
    [manifest, namesHere],
  );
  // Another item, or leaving annotation mode: the marks catch up with what was just done.
  useEffect(() => {
    if (!tracksWork) return;
    void queryClient.invalidateQueries({ queryKey: workQuery(project.id).queryKey });
    void queryClient.invalidateQueries({ queryKey: foldersQuery(project.id).queryKey });
  }, [item, annotating]);
  // An item the index lacks (another site's, removed, a stale link) leaves the address, and
  // the canvas says why; so does annotation mode for a member who may not annotate.
  const [lostItem, setLostItem] = useState<string | null>(null);
  const unknownItem = item !== undefined && index.data !== undefined && !located.patient;
  useEffect(() => {
    if (!unknownItem && !(urlMode !== undefined && !canWrite)) return;
    if (unknownItem) setLostItem(item ?? null);
    void routeNavigate({
      search: (previous) => {
        const { item: _item, asset: _asset, volume: _volume, frame: _frame, ...others } = previous;
        const { layout: _layout, task: _task, protocol: _p, cells: _cells, ...more } = others;
        const { entry: _entry, ...view } = more;
        const rest = withoutView(view);
        const kept = unknownItem ? rest : previous;
        if (canWrite) return kept;
        const { mode: _mode, ...viewing } = kept;
        return viewing;
      },
      replace: true,
    });
  }, [unknownItem, urlMode, canWrite]);
  useEffect(() => {
    if (item !== undefined && located.patient) setLostItem(null);
  }, [item, located.patient]);
  const statusKeep = useCallback(
    (id: string) =>
      statusFilter !== undefined && matches(statusFilter, work.get(id), consensusItems.get(id)),
    [statusFilter, work, consensusItems],
  );
  const adjudicating = decides && statusFilter === "consensus";
  const adjudicationOrder = useMemo(
    () =>
      adjudicating && index.data ? itemsInOrder(index.data, (id) => consensusItems.has(id)) : [],
    [adjudicating, index.data, consensusItems],
  );
  const mode: PanelMode = annotating
    ? "annotate"
    : compact
      ? // A member who may not annotate has only the readers' answers to show.
        canWrite
        ? panelMode
        : "opinions"
      : railOpen === "opinions"
        ? "opinions"
        : "annotate";
  useEffect(() => setPreview(null), [item, annotating, mode]);
  const previewed = preview?.states;
  // A picture's calibration changes every reader's measurements: uploaders and admins set it.
  const canCalibrate = project.status === "active" && permissions.includes("data.upload");
  // The guide covers the zones and the tasks on screen, in the project's own words.
  const tourOptions = useTourOptions();
  const tasksOnScreen = useMemo(
    () =>
      manifest ? sectionsOf(manifest, registry, open).flatMap((section) => section.tasks) : [],
    [manifest, open],
  );
  const tour = useMemo(
    () =>
      manifest
        ? workspaceTour({
            ...tourOptions,
            manifest,
            tasks: tasksOnScreen,
            canWrite,
            annotating,
          })
        : null,
    [manifest, tasksOnScreen, canWrite, annotating, tourOptions],
  );
  // The first-time guide to drawing and fixing outlines, over an outline task in annotation mode
  // (a polygon or freehand task: `shapeKind` folds the one into the other).
  const polygonTasks = useMemo(
    () =>
      tasksOnScreen.filter((task) => {
        const shape = registry.annotationType(task.type)?.shape;
        return shape !== undefined && shapeKind(shape) === "polygon";
      }),
    [tasksOnScreen],
  );
  // Whether the workspace is still choosing what to open (below): the address names no item.
  // On a phone a reader picks from the list; a demo's visitor sees images there too.
  const [enters, setEnters] = useState(
    () => item === undefined && (!small || isVisitor(project)) && opensNextItem(),
  );
  const entering = enters && item === undefined;
  // The tour starts by itself the first time the account opens the workspace, once what it shows
  // is on screen (it can be left at any step), and stays in the More menu's Guide. A demo's visitor
  // came to look: nothing stands in front of the images, and the menu's dot says it is there.
  usePageGuide(
    anonymizing ? TOURS.anonymize : tour,
    anonymizing ? "workspace.anonymize" : `workspace.${project.membership?.role ?? "member"}`,
    {
      autoStart: !anonymizing && !entering && !isVisitor(project) && index.data !== undefined,
    },
  );
  const guideBusy = useGuideBusy();
  const startGuide = useStartGuide();
  const guideUntaken = useGuideUntaken();
  const patientId = located.patient?.id;
  // A second reading shows none of the first readings (`inReading`).
  const inView = useCallback(
    (rows: OpenedAnnotation[]) => inReading(rows, open.repeat, userId, areaTasks(manifest)),
    [open.repeat, userId, manifest],
  );
  const annotations = useQuery({
    ...patientAnnotationsQuery(project.id, patientId ?? ""),
    enabled: patientId !== undefined,
    select: inView,
  });
  const series = located.series;
  const followsViewer =
    series !== undefined && manifest !== undefined && hasAssetTasks(manifest, series.modality);
  // The viewer's image becomes the panel's (asset-level tasks), a moment after scrolling stops.
  const imageTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(imageTimer.current), []);
  const onImage = (seriesId: string, assetId: string) => {
    clearTimeout(imageTimer.current);
    if (!followsViewer || seriesId !== series?.id || assetId === asset) return;
    imageTimer.current = setTimeout(
      () =>
        void navigate({
          search: { item, asset: assetId, volume, ...(repeat && { repeat }) },
          replace: true,
        }),
      250,
    );
  };
  // The view in the address (`slice`, `w`, `l`, `z`, `x`, `y`): a reload or a shared link opens
  // the series on the same slice, window, zoom and pan. The viewer reports it as the reader
  // moves; the address follows a moment after they stop, replacing its entry.
  const shownView = useMemo(
    () =>
      viewerView({
        ...(slice !== undefined && { slice }),
        ...(windowWidth !== undefined &&
          windowLevel !== undefined && { w: windowWidth, l: windowLevel }),
        ...(zoom !== undefined && { z: zoom }),
        ...(panX !== undefined && panY !== undefined && { x: panX, y: panY }),
      }),
    [slice, windowWidth, windowLevel, zoom, panX, panY],
  );
  const viewTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(viewTimer.current), []);
  const onView = useCallback(
    (next: ViewerView) => {
      clearTimeout(viewTimer.current);
      const shown = item;
      viewTimer.current = setTimeout(
        () =>
          void routeNavigate({
            search: (previous) => {
              if (previous.item !== shown) return previous;
              return { ...withoutView(previous), ...addressView(next) };
            },
            replace: true,
          }),
        300,
      );
    },
    [item, routeNavigate],
  );
  // A study's hanging protocol cells keep their views (and volumes) in `cells`, by position in the
  // protocol shown (`protocol`): each cell's view follows a moment after it stops moving.
  const cellTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const clearCellTimers = useCallback(() => {
    for (const timer of cellTimers.current.values()) clearTimeout(timer);
    cellTimers.current.clear();
  }, []);
  useEffect(() => clearCellTimers, [clearCellTimers]);
  const changeCell = useCallback(
    (place: HangingPlace, change: (cell: CellView) => CellView) => {
      const shown = item;
      void routeNavigate({
        search: (previous) => {
          if (previous.item !== shown) return previous;
          const { cells: kept, ...rest } = previous;
          const same = previous.protocol === undefined || previous.protocol === place.protocol;
          const cells = withCell(same ? kept : undefined, place.cell, change);
          return { ...rest, protocol: place.protocol, ...(cells && { cells }) };
        },
        replace: true,
      });
    },
    [item, routeNavigate],
  );
  const hanging = useMemo(
    (): HangingAddress => ({
      protocol: chosenProtocol,
      cells: cellViews,
      onProtocol: (next) => {
        // The other protocol's cells: none of the last one's views, nor its pending ones.
        clearCellTimers();
        const shown = item;
        void routeNavigate({
          search: (previous) => {
            if (previous.item !== shown) return previous;
            const { cells: _cells, ...rest } = previous;
            return { ...rest, protocol: next };
          },
          replace: true,
        });
      },
      onCellView: (place, next) => {
        clearTimeout(cellTimers.current.get(place.cell));
        cellTimers.current.set(
          place.cell,
          setTimeout(
            () => changeCell(place, (cell) => ({ ...withoutView(cell), ...addressView(next) })),
            300,
          ),
        );
      },
      // Another volume opens on its own window, as in the single viewer.
      onCellVolume: (place, next) =>
        changeCell(place, ({ volume: _volume, w: _w, l: _l, ...rest }) => ({
          ...rest,
          volume: next,
        })),
    }),
    [chosenProtocol, cellViews, item, routeNavigate, changeCell, clearCellTimers],
  );
  // The task page open (annotation mode) in the address: a reload or a link opens on it.
  const onTaskPage = useCallback(
    (kind: string) => {
      const shown = item;
      void routeNavigate({
        search: (previous) =>
          previous.item !== shown || previous.task === kind
            ? previous
            : { ...previous, task: kind },
        replace: true,
      });
    },
    [item, routeNavigate],
  );
  const onLayout = (next: string) =>
    void routeNavigate({ search: (previous) => ({ ...previous, layout: next }), replace: true });
  // An `asset` that is not an image of the open series (a link kept from another series, or
  // typed) leaves the address rather than naming an image nobody shows.
  const seriesAssets = useQuery({
    ...seriesAssetsQuery(project.id, series?.id ?? ""),
    enabled: series !== undefined && asset !== undefined,
  });
  const foreignAsset =
    asset !== undefined &&
    seriesAssets.data !== undefined &&
    !seriesAssets.data.assets.some(({ row }) => row.id === asset);
  useEffect(() => {
    if (!foreignAsset) return;
    void navigate({ search: { item, volume, ...(repeat && { repeat }) }, replace: true });
    // Once per foreign `asset`: the move itself changes nothing else here.
  }, [foreignAsset]);
  // Undo and redo per item, and per image where the panel follows the viewer's image (asset-level
  // tasks): each keeps its history while the item is open, and in annotation mode for the whole
  // session, so coming back to an item brings its history back (never undoing what is off screen).
  const undoScope = `${item ?? ""}/${followsViewer ? (asset ?? "") : ""}`;
  useEffect(() => undo.use(undoScope), [undo, undoScope]);
  useEffect(() => undo.onStep((step) => logProcess({ type: step })), [undo]);
  const openPath = useMemo(() => pathOf(open), [open]);
  // Label colours this reader chose on this device, in place of the manifest's.
  const colours = useLabelColours(project.id);
  // Videos: the player's position for temporal fields and tracked shapes, the frames it steps
  // between.
  const [player] = useState(() => new PlayerPosition());
  // A study open in its grid (or a patient): its series whose modality has series- or image-level
  // tasks, which the task panel offers to open when the item has no tasks of its own.
  const seriesWithTasks = useMemo(() => {
    const { study, series: inSeries, patient } = located;
    if (!patient || inSeries || !index.data || !manifest) return [];
    const data = index.data;
    const withTasks = new Set(
      manifest.tasks
        .filter((task) => task.level === "series" || task.level === "asset")
        .map((task) => task.modality),
    );
    // A study's series; a patient's, of every study (a patient of one study shows its series).
    const studies = study ? [study] : data.studiesOf(patient.id);
    const list = studies
      .flatMap((one) => inSequenceOrder(data.seriesOf(one.id), entries))
      .filter((item) => withTasks.has(item.modality));
    const order = [...entries.keys()];
    const rank = (modality: string) => {
      const at = order.indexOf(modality);
      return at === -1 ? order.length : at;
    };
    // The entry the grid shows first, then the others in manifest order.
    return [...list]
      .sort(
        (a, b) =>
          Number(b.modality === studyEntry) - Number(a.modality === studyEntry) ||
          rank(a.modality) - rank(b.modality),
      )
      .map((item) => {
        const siblings = list.filter((other) => other.modality === item.modality);
        const place = siblings.length > 1 ? siblings.indexOf(item) + 1 : undefined;
        const name =
          placedSeriesName(entries, item, patient?.meta.pseudonym, place) ??
          seriesName(entries, item);
        return {
          id: item.id,
          name:
            siblings.length < list.length
              ? `${modalityName(entries, item.modality)} · ${name}`
              : name,
        };
      });
  }, [located, index.data, manifest, entries, studyEntry]);
  // Labels drawn on closed shapes: the reader's choice of this browser, else each task's default.
  const readerLabels = useReaderLabelsOnShapes();
  // Tasks of other people, or on a patient of their folder: nothing of theirs changes here.
  const others = useOthersTasks(project, manifest, userId, folderHere, pageFolders.waiting);
  const shapes = useWorkspaceShapes({
    session,
    manifest: manifestHere,
    registry,
    colours,
    annotations: annotations.data,
    dismissed: useDismissedProposals(project.id),
    userId,
    opinions: mode === "opinions",
    canWrite: annotating,
    others,
    seriesId: series?.id,
    image: series ? asset : undefined,
    onImage,
    preview: previewed,
    player,
    ...(open.repeat && { repeat: open.repeat }),
    undo,
    path: openPath,
    calibration: (assetId, frame) => calibrationOf(series?.meta, assetId, frame),
    ...(series &&
      canCalibrate && {
        calibrate: async (seriesId, assetId, frame, line, length) => {
          if (seriesId !== series.id) return;
          try {
            await storeCalibration(project.id, series, assetId, frame, line, length);
          } finally {
            await queryClient.invalidateQueries({
              queryKey: projectIndexQuery(project.id).queryKey,
            });
          }
        },
      }),
    // A picture's display transform changes what every reader sees: uploaders and admins set it.
    transform: (assetId, frame) => transformOf(series?.meta, assetId, frame),
    ...(series &&
      canCalibrate && {
        setTransform: async (seriesId, assetId, frame, transform) => {
          if (seriesId !== series.id) return;
          try {
            await storeTransform(project.id, series, assetId, frame, transform);
          } finally {
            await queryClient.invalidateQueries({
              queryKey: projectIndexQuery(project.id).queryKey,
            });
          }
        },
      }),
  });
  const [seek, setSeek] = useState<VideoLayer["seek"]>();
  // Each request a new nonce, even two in the same millisecond.
  const seeks = useRef(0);
  const seriesId = series?.id;
  useEffect(() => {
    player.set(null);
    setSeek(undefined);
  }, [player, seriesId]);
  // A frame in the address (a hard example of a video's frame, a copied link): the player goes
  // there once the video is ready. The address then follows the player (`followFrame`).
  // The frame the address asked for, until the player shows it: the address waits for it.
  const addressFrame = useRef<number | null>(null);
  useEffect(() => {
    // The address counts frames from 1, as the player shows them.
    if (!seriesId || frame === undefined) return;
    // The address only caught up with the player: nothing to seek.
    if (player.at(seriesId)?.frame === frame - 1) return;
    addressFrame.current = frame - 1;
    setSeek({ seriesId, frame: frame - 1, nonce: ++seeks.current });
  }, [seriesId, frame, player]);
  // The player's frame in the address (replaced, never pushed), once it stays for a moment: a
  // reload or a copied link opens the same frame, without an address change per frame played.
  const frameTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(frameTimer.current), []);
  const followFrame = (shown: number) => {
    if (addressFrame.current !== null) {
      if (shown !== addressFrame.current) return;
      addressFrame.current = null;
    }
    clearTimeout(frameTimer.current);
    frameTimer.current = setTimeout(() => {
      void routeNavigate({
        search: (previous) =>
          previous.frame === shown + 1 ? previous : { ...previous, frame: shown + 1 },
        replace: true,
      });
    }, FRAME_ADDRESS_MS);
  };
  const media = useMemo(
    () =>
      player.services(seriesId, (frame) => {
        if (seriesId) setSeek({ seriesId, frame, nonce: ++seeks.current });
      }),
    [player, seriesId],
  );
  // Labelmaps: the reader's masks on the open series (painted in the volume viewer) and its images.
  const labelmaps = useWorkspaceLabelmaps({
    projectId: project.id,
    session,
    manifest: manifestHere,
    registry,
    colours,
    annotations: annotations.data,
    userId,
    opinions: mode === "opinions",
    canWrite: annotating,
    seriesId: series?.id,
    image: series ? asset : undefined,
    undo,
    media,
    preview: previewed,
    ...(masks && { io: masks }),
    ...(open.repeat && { repeat: open.repeat }),
  });
  // The area to annotate of the task on screen, which the viewers show and its card names.
  const area = useWorkspaceArea({
    manifest,
    modality: series?.modality,
    annotations: annotations.data,
    session,
    annotating,
    taskPage,
    image: screen,
  });
  // Smart segment: an interactive processor as a segmentation tool on the open series' tasks.
  const assist = useAiAssist({
    project,
    manifest,
    series: series && { id: series.id, modality: series.modality, plugin: series.plugin },
    labelmaps,
    shapes,
    canWrite: annotating,
    ...(asset !== undefined && { assetId: asset }),
    media,
  });
  // Agent replays (`replay/`): the open series' attachments of an agent's run, one of them replayed
  // in the viewer, read-only, outside annotation mode.
  const replays = useMemo(
    () => replayFiles(annotations.data, series?.id),
    [annotations.data, series?.id],
  );
  const [replayFile, setReplayFile] = useState<ReplayFile | null>(null);
  useEffect(() => setReplayFile(null), [item, annotating]);
  const replaySeries = useQuery({
    ...seriesAssetsQuery(project.id, series?.id ?? ""),
    enabled: series !== undefined && replayFile !== null,
  });
  const replayAssets = replaySeries.data?.assets;
  const playerFrame = useCallback(
    () => (replayFile && seriesId ? (player.at(seriesId)?.frame ?? null) : null),
    [replayFile, seriesId, player],
  );
  const videoFrame = useSyncExternalStore(player.subscribe, playerFrame);
  const replay = useReplay({
    projectId: project.id,
    file: replayFile?.file ?? null,
    seriesId: series?.id,
    geometry: labelmaps.geometry,
    videoAsset: replayAssets?.length === 1 ? replayAssets[0]?.row.id : undefined,
    videoFrame,
  });
  const replaying = replay.status === "ready";
  // A run chosen from the list plays at once (paused, under reduced motion: the reader starts it);
  // the next run, offered at the end of one, too.
  const replayAutoplay = useRef(false);
  const replayClock = replaying ? replay.clock : null;
  useEffect(() => {
    if (!replayClock || !replayAutoplay.current) return;
    replayAutoplay.current = false;
    replayClock.play();
  }, [replayClock]);
  // Playing a run from the list takes the list away, and closing a run takes its player: the
  // focus they held, lost, goes to the player's Play, then back to the side bar's Replay.
  const wasReplaying = useRef(false);
  useEffect(() => {
    if (wasReplaying.current === replaying) return;
    wasReplaying.current = replaying;
    const focused = document.activeElement;
    if (focused && focused !== document.body) return;
    document
      .querySelector<HTMLElement>(
        replaying ? '[data-guide="replay-play"]' : '[data-guide="rail-replay"]',
      )
      ?.focus();
  }, [replaying]);
  const replayIndex = replayFile
    ? replays.findIndex(({ file }) => file.asset === replayFile.file.asset)
    : -1;
  const nextReplay =
    replayIndex >= 0 && replays.length > 1
      ? (replays[(replayIndex + 1) % replays.length] ?? null)
      : null;
  // Read ahead, so the end of a run can name the next one's model.
  const nextReplayDoc = useQuery({
    ...replayQuery(project.id, nextReplay?.file ?? { asset: "", name: "", mediaType: "", size: 0 }),
    enabled: replaying && nextReplay !== null,
  });
  // Dictation: transcription processors on the free-text tasks of the open series, or of the open
  // study (its series side by side). A transcribe session reads nothing: its series only names
  // where the reader works (processor api-v1 §6), so on a study it is the study's first one.
  const dictationSeries =
    series ?? (located.study ? index.data?.seriesOf(located.study.id)[0] : undefined);
  const dictation = useDictationHost({
    project,
    manifest,
    series: dictationSeries && { id: dictationSeries.id, plugin: dictationSeries.plugin },
    canWrite: annotating,
  });
  // The tool armed, for the process log.
  const armed = assist.on
    ? { tool: "smart-segment", task: assist.on.taskId, label: assist.on.labelId }
    : labelmaps.tool
      ? { tool: labelmaps.brush.mode, task: labelmaps.tool.taskId, label: labelmaps.tool.labelId }
      : shapes.tool
        ? {
            tool: shapes.tool.hole
              ? "hole"
              : (shapeWord(shapes.tasks.get(shapes.tool.taskId)?.task.type) ?? "shape"),
            task: shapes.tool.taskId,
            label: shapes.tool.labelId,
          }
        : null;
  const armedKey = annotating ? JSON.stringify(armed) : "";
  const armedRef = useRef(armed);
  armedRef.current = armed;
  // The armed tool holds the viewers' primary button: their own tools show it and put it down.
  const disarmAll = useRef(() => {});
  disarmAll.current = () => {
    assist.disarm();
    labelmaps.disarm();
    shapes.disarm();
  };
  const armedTool = armed !== null;
  const annotationTool = useMemo(
    () => (armedTool ? { disarm: () => disarmAll.current() } : null),
    [armedTool],
  );
  useEffect(() => {
    if (armedKey) logProcess({ type: "tool", ...(armedRef.current ?? { tool: "none" }) });
  }, [armedKey]);
  // The toolbar's Overlays switch: every mask and shape drawn over the image, or none.
  const [overlaysShown, setOverlaysShown] = useState(true);
  const shownMasks = [...labelmaps.layer.labelmaps, ...assist.shownLabelmaps];
  const shownShapes = assist.shownShape
    ? [...shapes.layer.shapes, assist.shownShape]
    : shapes.layer.shapes;
  // Shown while the open series has something to overlay (layers hold the open series' shapes).
  // A replay's masks and prompts are overlays too.
  const seriesOverlays =
    series !== undefined &&
    (replaying ||
      shownMasks.some(({ seriesId }) => seriesId === series.id) ||
      area.taskId !== undefined ||
      shownShapes.length > 0);
  // The open series' closed shape tasks: the Overlays group's "Labels on shapes" switch.
  const closedTasks = (manifest?.tasks ?? []).filter(
    (task) => series !== undefined && task.modality === series.modality && closedShapeTask(task),
  );
  const labelsShown = readerLabels ?? closedTasks.some(labelsOnShapesByDefault);
  const shownArea = area.taskId !== undefined && overlaysShown;
  const labelmapLayer = replaying
    ? { ...labelmaps.layer, labelmaps: overlaysShown ? replay.labelmaps : [], tool: null }
    : !overlaysShown
      ? { ...labelmaps.layer, labelmaps: [] }
      : assist.shownLabelmaps.length > 0
        ? { ...labelmaps.layer, labelmaps: shownMasks }
        : labelmaps.layer;
  // A replay shows its prompts only, read-only.
  const shapeLayer = replaying
    ? {
        ...shapes.layer,
        shapes: overlaysShown ? replay.shapes : [],
        tool: null,
        selected: null,
        sketches: [],
      }
    : !overlaysShown
      ? { ...shapes.layer, shapes: [] }
      : assist.shownShape
        ? { ...shapes.layer, shapes: shownShapes }
        : shapes.layer;
  const anonymize = useAnonymize({
    project,
    userId,
    series,
    active: anonymizing,
    undo,
    player,
    ...(shapes.layer.slices && { slices: shapes.layer.slices }),
    base: shapes.layer,
  });
  const look = useLookThrough(project.id, mayAnonymize && lookAt === "release");
  const areaLayer =
    replaying || !shownArea ? shapeLayer : area.shapeLayer(shapeLayer, mode === "opinions");
  const paintLayer = replaying ? labelmapLayer : area.labelmapLayer(labelmapLayer);
  // Recordings: the signal tasks' marks in the waveform viewer, its cursor for the panel.
  const signals = useWorkspaceSignals({
    session,
    manifest,
    seriesId: series?.id,
    modality: series?.modality,
    canWrite: annotating,
    others,
    undo,
  });
  // The time axis the panel's temporal fields mark: the video player, or the waveform viewer.
  const timeAxis = useMemo(
    () =>
      timeAxisServices(
        player,
        seriesId,
        (frame) => {
          if (seriesId) setSeek({ seriesId, frame, nonce: ++seeks.current });
        },
        signals.services,
      ),
    [player, seriesId, signals.services],
  );
  // Phases: the phase tasks' markers on the player's and the waveform viewer's timeline.
  const timeline = useWorkspacePhases({
    session,
    manifest,
    seriesId: series?.id,
    modality: series?.modality,
    player,
    canWrite: annotating,
    others,
    undo,
  });
  const frameRate = annotationFrameRate(
    manifest,
    series?.modality,
    shapes.tool?.taskId ?? labelmaps.tool?.taskId,
  );
  const labelmapsReady = labelmaps.ready;
  const workspaceVideo = useMemo(
    (): VideoLayer => ({
      // Annotation frames (the bar's marks, steps and note) only where something is annotated.
      ...(annotating && frameRate !== undefined && { frameRate }),
      ...(seek && { seek }),
      onFrame: (position) => {
        // A step or a jump of the reader's, in the process log (annotation mode holds the frame).
        logFrame(player.at(position.seriesId), position);
        player.set(position);
        followFrame(position.frame);
      },
      // A frame shows with its masks: the player waits for them.
      ready: (onSeries, frame) =>
        onSeries === seriesId ? labelmapsReady(frame) : Promise.resolve(),
      // Annotation mode holds a video's frame (spec §12).
      ...(annotating && { locked: true }),
    }),
    [frameRate, seek, player, annotating, seriesId, labelmapsReady],
  );
  // A replay moves a video to the frame of each view and prompt, and holds it there.
  const replaySeek = replaying ? replay.seek : undefined;
  const videoLayer = useMemo(
    (): VideoLayer =>
      replaying
        ? { ...workspaceVideo, ...(replaySeek && { seek: replaySeek }), locked: true }
        : workspaceVideo,
    [workspaceVideo, replaying, replaySeek],
  );
  // Background sync: every device draft of the project reaches the server, after unlocking (the
  // workspace mounts with the keys) and when the connection comes back.
  const runSync = () => {
    if (!manifest || !canWrite) return;
    void sync.run({
      manifest,
      isShape: (task) => shapes.tasks.has(task.id),
      selectorOf: (task, frame) =>
        labelmaps.tasks.has(task.id) ? labelmapSelector(task, frame) : undefined,
    });
  };
  const syncRef = useRef(runSync);
  syncRef.current = runSync;
  useEffect(() => syncRef.current(), [manifest, canWrite]);
  // Masks wait for their series: listed again once another item is open.
  useEffect(() => {
    if (sync.getSnapshot().problems.some((problem) => problem.kind === "mask")) syncRef.current();
  }, [item]);
  useAutosaveLifecycle(session, labelmaps.store, sync, () => syncRef.current());
  // Leaving annotation mode, or the item while annotating: explicit submission submits (the
  // sections' hooks), and what is pending is saved now rather than on a timer.
  const [leaveHooks] = useState(() => new LeaveHooks());
  const [unsaved] = useState(() => new UnsavedBoard());
  const leaveItem = () => {
    leaveHooks.run();
    void session.flush();
    void labelmaps.store.flush();
  };
  // The server's annotation session: one per span of annotation mode, ended once what is pending
  // has been saved, so that its last revisions name it.
  const flushAll = async () => {
    await labelmaps.store.flush(); // A saved mask then waits in the session.
    await session.flush();
  };
  // The process log (spec §12): what the reader does in each session, encrypted.
  useProcessLog({
    projectId: project.id,
    recorder,
    // A visitor's work is no project's process: never logged.
    level: visitor ? "off" : (manifest?.settings?.processLog ?? "full"),
    annotating,
    item: located.patient && {
      patient: located.patient.id,
      ...(located.study && { study: located.study.id }),
      ...(located.series && { series: located.series.id }),
      // The queue's second reading of a hidden repeat item: its effort is kept apart.
      ...(open.repeat && { reading: 2 as const }),
    },
  });
  useSessionRecorder(recorder, annotating, flushAll);
  // A smart segment result not accepted yet is asked about before the task on screen is left.
  const leaving = useSmartSegmentLeave(assist);
  const openItem = (id: string) => leaving.leave(() => void navigate({ search: { item: id } }));
  const setAnnotating = (on: boolean) => {
    if (on === annotating) return;
    if (on) turnAnnotating(true);
    else leaving.leave(() => turnAnnotating(false));
  };
  /** Into the Anonymize mode, or out of it: the picture, its place and the list stay. */
  const setAnonymizing = (on: boolean) => {
    if (on === anonymizing) return;
    const turn = () => {
      if (annotating) {
        leaveItem();
        void recorder.finish(flushAll());
      }
      void routeNavigate({
        search: (previous) => {
          const { mode: _, look: _look, ...rest } = previous;
          return on ? { ...rest, mode: "anonymize" as const } : rest;
        },
        replace: true,
      });
    };
    if (annotating) leaving.leave(turn);
    else turn();
  };
  const turnAnnotating = (on: boolean) => {
    if (!on) {
      leaveItem();
      void recorder.finish(flushAll());
    }
    void routeNavigate({
      search: (previous) => {
        const { mode: _, look: _look, ...rest } = previous;
        return on ? { ...rest, mode: "annotate" as const } : rest;
      },
      replace: true,
    });
  };
  // One tool at a time: arming the brush puts the drawing tool down, and the other way round.
  const brushArmed = labelmaps.tool !== null;
  const shapeArmed = shapes.tool !== null;
  const { disarm: disarmShapes } = shapes;
  const { disarm: disarmBrush } = labelmaps;
  useEffect(() => {
    if (brushArmed) disarmShapes();
  }, [brushArmed]);
  useEffect(() => {
    if (shapeArmed) disarmBrush();
  }, [shapeArmed]);

  // A queue item offered for a region task: its first shape lacking the answer is selected once
  // the item is open, so the answer's controls are on screen.
  const [selectPending, setSelectPending] = useState<string | null>(null);
  const { pending: pendingShapes, select: selectShape } = shapes;
  const selectedShape = shapes.layer.selected;
  useEffect(() => {
    if (selectPending === null || selectPending !== onScreen) return;
    // Only once the patient's annotations are loaded, and not a shape whose answer is saved
    // there: until the session holds them, every shape looks unanswered.
    const saved = annotations.data;
    if (!saved) return;
    const answered = (parentId: string) =>
      saved.some(
        ({ row }) =>
          row.deletedAt === null &&
          row.target.kind === "annotation" &&
          row.target.id === parentId &&
          row.provenance.actor.kind === "user" &&
          row.provenance.actor.id === userId,
      );
    const first = [...pendingShapes].find((key) => {
      const state = session.get(key);
      return state?.info.target.id === selectPending && !answered(state.id);
    });
    if (first === undefined) return;
    setSelectPending(null);
    if (selectedShape === null) selectShape(first);
  }, [selectPending, onScreen, pendingShapes, selectedShape, annotations.data]);

  const openQueued = (next: NextItem, onEntry = false) => {
    const regionTask = next.tasks.some(
      (ref) => manifest?.tasks.find((task) => task.id === ref.split("@")[0])?.level === "region",
    );
    setSelectPending(regionTask ? next.target.id : null);
    // A patient- or study-level task is answered over an image: a series under its target opens
    // (the panel lists the questions of every level on the open item's path), and the queue's
    // place stays the target's.
    const id =
      next.seriesId ??
      (index.data && firstSeriesOf(index.data, next)) ??
      next.studyId ??
      next.patientId;
    // A second reading (hidden repeat item): its target and tasks, which the panel alone shows.
    const reading =
      next.reading === 2
        ? { repeat: { target: next.target.id, tasks: next.tasks.map((ref) => taskIdOf(ref)) } }
        : {};
    setPlaces((before) =>
      placed(before, screenKey(id, next.assetId ?? undefined, reading.repeat?.target), next),
    );
    void navigate({
      search: {
        item: id,
        ...(next.assetId && { asset: next.assetId }),
        ...reading,
        // As the workspace opens: straight into the work, and Back leaves the workspace.
        ...(onEntry && { mode: "annotate" as const }),
      },
      ...(onEntry && { replace: true }),
    });
  };

  /** Both "Next item" buttons' queue (the top bar's, the task panel's). */
  const queue = {
    place: placeOf(places, screen),
    screen,
    isOnScreen,
    settle: async () => {
      await labelmaps.store.flush();
      await session.flush();
    },
    onOpen: openQueued,
  };

  // Opening the workspace with no item in its address (`workspace/entry.ts`): a reader goes straight
  // to their work, in annotation mode; with nothing left to annotate, or no right to, the first
  // patient opens in view mode beside the worklist. Once per visit: an item closed later leaves the
  // worklist.
  const enter = async () => {
    if (!index.data) return;
    const shown = { index: index.data, folders: folders?.items ?? [], userId };
    if (tracksWork) {
      const own = firstOwnItem(shown, work);
      // Offline, or the queue refused: the first patient is still there to see.
      const next = await nextItem(project.id).catch(() => null);
      if (next && (!own || own.patientId === next.patientId)) return () => openQueued(next, true);
      if (own) {
        const search = { item: own.item, mode: "annotate" as const };
        return () => void navigate({ search, replace: true });
      }
    }
    const first = firstToSee(shown, work);
    if (first) return () => void navigate({ search: { item: first }, replace: true });
  };
  const enterRef = useRef(enter);
  enterRef.current = enter;
  const enterReady =
    entering &&
    manifest !== undefined &&
    index.data !== undefined &&
    !pageFolders.waiting &&
    !workStatus.isLoading;
  useEffect(() => {
    if (!enterReady) return;
    let current = true;
    void enterRef.current().then((open) => {
      if (!current) return;
      open?.();
      setEnters(false);
    });
    return () => {
      current = false;
    };
  }, [enterReady, project.id]);
  // The address names an item (the next one, or one picked meanwhile): nothing left to open.
  useEffect(() => {
    if (item !== undefined) setEnters(false);
  }, [item]);
  // Nothing open, and the worklist is the way to open something.
  const noItem = item === undefined || (index.data !== undefined && !located.patient);
  // The work column: annotation mode's, with the open item's tasks. It stands ready while the next
  // item is looked up, which opens in annotation mode. (While the manifest and the index load too:
  // an address in annotation mode opens with its column in place, rather than with a worklist that
  // leaves a moment later.)
  const hasWork =
    canWrite &&
    (manifest === undefined || manifest.tasks.length > 0) &&
    (entering || (annotating && !noItem));
  // The Anonymize mode's panel stands with nothing open too: it says what is left to check.
  const showsPanel = hasWork || (anonymizing && !noItem);
  const openReplay = (file: ReplayFile | null, autoplay = true) => {
    replayAutoplay.current =
      file !== null &&
      autoplay &&
      !(typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);
    setReplayFile(file);
  };

  // The side bar (spec §12): what is open, and outside annotation mode the reader's own answers,
  // the readers' opinions and the history; the guidelines when the tasks have some.
  const railItems = useMemo((): RailItem[] => {
    const items: RailItem[] = [
      {
        id: "info",
        icon: Info,
        label: intl.formatMessage(railMessages.info),
        keys: "shift+i",
        "data-guide": "rail-info",
      },
    ];
    if (!manifest) return items;
    if (!annotating) {
      // The reader's own answers, with what processors and imports gave the item: a member who may
      // not annotate has none, and reads the readers' under Opinions.
      if (canWrite && !noItem && manifest.tasks.length > 0) {
        items.push({
          id: "answers",
          icon: ListChecks,
          label: intl.formatMessage(railMessages.answers),
          keys: "shift+n",
          "data-guide": "rail-answers",
        });
      }
      if (
        decides ||
        !canWrite ||
        seesOpinions(project, manifest) ||
        (manifestHere && seesOpinions(project, manifestHere))
      ) {
        items.push({
          id: "opinions",
          icon: MessagesSquare,
          label: intl.formatMessage(railMessages.opinions),
          keys: "shift+p",
          "data-guide": "rail-opinions",
        });
      }
    }
    if (manifest.tasks.some((task) => hasGuidelines(manifest, task, registry))) {
      items.push({
        id: "guidelines",
        icon: BookOpen,
        label: intl.formatMessage(railMessages.guidelines),
        keys: "shift+e",
        "data-guide": "rail-guidelines",
      });
    }
    if (!annotating && replays.length > 0) {
      items.push({
        id: "replay",
        icon: Clapperboard,
        label: intl.formatMessage(railMessages.replay),
        "data-guide": "rail-replay",
      });
    }
    if (!annotating && !visitor) {
      items.push({
        id: "history",
        icon: History,
        label: intl.formatMessage(railMessages.history),
        keys: "shift+h",
        "data-guide": "rail-history",
      });
    }
    return items;
  }, [
    intl,
    manifest,
    manifestHere,
    annotating,
    project,
    decides,
    visitor,
    canWrite,
    noItem,
    replays.length,
  ]);
  const railShown = railItems.some(({ id }) => id === railOpen) ? railOpen : null;

  let worklist: ReactNode;
  if (index.isError) {
    worklist = (
      <p role="alert" className="p-3 text-sm text-error-fg">
        {errorMessage(intl, index.error)}
      </p>
    );
  } else if (!index.data) {
    worklist = (
      <p role="status" className="p-3 text-sm text-fg-muted" data-guide="worklist-loading">
        <FormattedMessage {...messages.decrypting} />
      </p>
    );
  } else {
    worklist = (
      <Worklist
        index={index.data}
        sites={sites.data ?? []}
        scopedSiteId={project.membership?.siteId ?? null}
        selected={item}
        selectedEntry={studyEntry}
        onSelect={(id, entry) =>
          leaving.leave(
            () => void navigate({ search: { item: id, ...(entry !== undefined && { entry }) } }),
          )
        }
        view={view}
        onViewChange={setView}
        entries={entries}
        syncing={index.isFetching}
        onRefresh={() => void refreshFolders(queryClient, project.id)}
        thumbnail={(seriesId) => <SeriesThumbnail projectId={project.id} seriesId={seriesId} />}
        processorName={processorName}
        site={{
          value: site ?? "",
          onChange: (next) =>
            void routeNavigate({
              search: (previous) => {
                const { site: _, ...rest } = previous;
                return next ? { ...rest, site: next } : rest;
              },
              replace: true,
            }),
        }}
        {...(pageFolders.worklist && { folders: pageFolders.worklist })}
        {...((tracksWork || decides) && {
          status: {
            work: (id) => work.get(id),
            consensus: (id) => (decides ? consensusItems.get(id) : undefined),
            review: reviewOnly(manifest),
            filter: statusFilter,
            filters: [
              ...(tracksWork ? (["todo", "draft", "done"] as const) : []),
              ...(tracksWork && showsOthers ? (["others", "nobody"] as const) : []),
              ...(decides ? (["consensus"] as const) : []),
            ],
            onFilterChange: (next) =>
              void routeNavigate({
                search: (previous) => {
                  const { status: _, ...rest } = previous;
                  return next ? { ...rest, status: next } : rest;
                },
                replace: true,
              }),
            keep: statusKeep,
          },
        })}
        form={{
          controls: formControls,
          types: formTypes,
          filters: form,
          onFiltersChange: (next) =>
            void routeNavigate({
              search: (previous) => {
                const { form: _, ...rest } = previous;
                return next ? { ...rest, form: next } : rest;
              },
              replace: true,
            }),
        }}
      />
    );
  }

  return (
    <ShapeLayerContext.Provider value={anonymizing ? anonymize.layer : areaLayer}>
      <SignalLayerContext.Provider value={signals.layer}>
        <TimelineLayerContext.Provider value={timeline}>
          <VideoLayerContext.Provider value={videoLayer}>
            <LabelmapLayerContext.Provider
              // Nothing over the picture but what covers it.
              value={anonymizing ? { ...paintLayer, labelmaps: [], tool: null } : paintLayer}
            >
              <AssistLayerContext.Provider value={assist.layer}>
                <AssistProvider assist={assist} leaving={leaving}>
                  <DictationContext.Provider value={dictation}>
                    <WorkspaceShell
                      header={
                        <TopBar
                          project={project}
                          manifest={manifest}
                          index={index.data}
                          located={located}
                          assetId={asset}
                          viewOnly={!canWrite && closed === undefined}
                          sync={
                            canWrite &&
                            !visitor && (
                              <SyncIndicator
                                session={session}
                                masks={labelmaps.store}
                                sync={sync}
                                unsaved={unsaved}
                              />
                            )
                          }
                          next={
                            adjudicating && !annotating && !anonymizing ? (
                              <AdjudicateButton
                                order={adjudicationOrder}
                                current={item}
                                onOpen={(id) => {
                                  void navigate({ search: { item: id } });
                                  setRailOpen("opinions");
                                }}
                              />
                            ) : canWrite && !visitor && manifest ? (
                              (annotating || anonymizing) && !noItem ? (
                                // In these modes what comes next is the panel's last step: the bar
                                // keeps its place, so nothing beside it moves.
                                <NextItemPlace />
                              ) : (
                                <NextItemButton
                                  projectId={project.id}
                                  session={session}
                                  {...queue}
                                />
                              )
                            ) : null
                          }
                        />
                      }
                      notice={
                        visitor ? (
                          <DemoBanner project={project} />
                        ) : (
                          <StatusNotice
                            project={project}
                            className="rounded-none border-x-0 border-t-0"
                          />
                        )
                      }
                      // Focus mode keeps where the work stands on screen.
                      focusStatus={
                        canWrite &&
                        !visitor && (
                          <SyncIndicator
                            session={session}
                            masks={labelmaps.store}
                            sync={sync}
                            unsaved={unsaved}
                          />
                        )
                      }
                      work={showsPanel}
                      // Nothing open: the worklist is the way in (not while the next item is on
                      // its way).
                      needsItem={noItem && !entering}
                      menu={
                        <>
                          {feedbackEntry}
                          {account?.entries}
                        </>
                      }
                      worklist={worklist}
                      rail={{ items: railItems, open: railShown, onOpenChange: setRailOpen }}
                      onNotice={(notice) => toasts.add(notice, { timeout: 10_000 })}
                      taskPanel={
                        <>
                          {anonymizing && (
                            <AnonymizeColumn
                              project={project}
                              userId={userId}
                              anonymize={anonymize}
                              seriesId={series?.id}
                              folders={folders}
                              look={look}
                              onOpen={openItem}
                            />
                          )}
                          <div className="contents" hidden={anonymizing}>
                            <TaskPanel
                              project={project}
                              userId={userId}
                              manifest={manifestHere}
                              registry={registry}
                              item={open}
                              taskPage={taskPage}
                              onTaskPage={onTaskPage}
                              summary={
                                <ItemSummary
                                  projectId={project.id}
                                  located={located}
                                  entries={entries}
                                  index={index.data}
                                  manifest={manifest}
                                  siteName={(id) =>
                                    sites.data?.find((site) => site.id === id)?.name
                                  }
                                />
                              }
                              session={session}
                              sync={sync}
                              unsaved={unsaved}
                              mode={mode}
                              onModeChange={setPanelMode}
                              onOpenItem={openItem}
                              seriesWithTasks={seriesWithTasks}
                              annotating={annotating}
                              leave={leaveHooks}
                              onRefused={() => setRailOpen("answers")}
                              onAsset={(id) =>
                                void navigate({ search: { item, asset: id, volume } })
                              }
                              shapes={shapes}
                              area={area}
                              others={others}
                              readsFolder={folder?.own ?? false}
                              {...(folder &&
                                !folder.own &&
                                folders && {
                                  folderNotice: <FolderNotice folder={folder} folders={folders} />,
                                })}
                              labelmaps={labelmaps}
                              media={media}
                              signal={signals.services}
                              timeAxis={timeAxis}
                              previewing={preview?.id ?? null}
                              onPreview={(id, states) => setPreview(id ? { id, states } : null)}
                              {...(canWrite && !visitor && manifest !== undefined && !noItem
                                ? {
                                    nextItem: (
                                      hidden: boolean,
                                      submits: boolean,
                                      missing: number,
                                    ) => (
                                      <NextItemButton
                                        projectId={project.id}
                                        session={session}
                                        {...queue}
                                        leave={leaveItem}
                                        primary
                                        hidden={hidden}
                                        submits={submits}
                                        missing={missing}
                                        {...(item !== undefined && { current: item })}
                                        onReturn={openItem}
                                      />
                                    ),
                                    footerStatus: (
                                      <SyncLine
                                        session={session}
                                        masks={labelmaps.store}
                                        sync={sync}
                                        unsaved={unsaved}
                                      />
                                    ),
                                  }
                                : {})}
                            />
                          </div>
                        </>
                      }
                      // Cleared on another item, or, in annotation mode, when the session ends.
                      undoScope={
                        annotating ? "annotating" : anonymizing ? `anonymize ${item}` : (item ?? "")
                      }
                      undo={undo}
                      onGuide={() => startGuide()}
                      guideUntaken={guideUntaken}
                      {...(closed !== undefined &&
                        !small && {
                          annotate: { active: false, onChange: setAnnotating, closed },
                        })}
                      {...(canWrite &&
                        !small && {
                          annotate: {
                            active: annotating,
                            onChange: setAnnotating,
                            tool:
                              anonymizing && anonymize.armed
                                ? { disarm: () => anonymize.arm(false) }
                                : annotationTool,
                            ...(mayAnonymize && {
                              anonymize: { active: anonymizing, onChange: setAnonymizing },
                            }),
                            // Escape discards a smart segment prompt, cancels picking a value from
                            // the image, or puts the tool or the brush down before it leaves
                            // annotation mode.
                            cancel: () => {
                              if (anonymizing) {
                                if (anonymize.selected !== null) anonymize.select(null);
                                else if (anonymize.armed) anonymize.arm(false);
                                else return false;
                                return true;
                              }
                              if (assist.cancel()) return true;
                              if (labelmaps.picking !== null) {
                                labelmaps.setPicking(null);
                                return true;
                              }
                              if (labelmaps.tool === null) return false;
                              labelmaps.disarm();
                              return true;
                            },
                          },
                        })}
                    >
                      {seriesOverlays && !anonymizing && (
                        <OverlaysControl
                          shown={overlaysShown}
                          onShown={setOverlaysShown}
                          {...(closedTasks.length > 0 && {
                            labels: { shown: labelsShown, onShown: setReaderLabelsOnShapes },
                          })}
                          opacity={labelmaps.opacity}
                          onOpacity={labelmaps.setOpacity}
                          masks={replaying || shownMasks.length > 0}
                        />
                      )}
                      {replays.length > 0 && !annotating && (
                        <RailPanel id="replay">
                          {replay.status === "ready" ? (
                            <ReplayRun
                              replay={replay}
                              caseName={located.patient?.meta.pseudonym}
                              onClose={() => openReplay(null)}
                            />
                          ) : (
                            <ReplayList
                              projectId={project.id}
                              files={replays}
                              open={replayFile?.file.asset ?? null}
                              onOpen={(file) => openReplay(file)}
                            />
                          )}
                        </RailPanel>
                      )}
                      {replay.status === "ready" && <ReplayKeys clock={replay.clock} />}
                      <ReplayStage
                        replay={replay}
                        onClose={() => openReplay(null)}
                        next={
                          nextReplay && {
                            model: nextReplayDoc.data?.agent.model ?? null,
                            onPlay: () => openReplay(nextReplay),
                          }
                        }
                      >
                        <ViewerArea
                          project={project}
                          canUpload={
                            project.status === "active" &&
                            !!project.membership?.permissions.includes("data.upload")
                          }
                          visitor={visitor}
                          opening={entering}
                          annotates={tracksWork}
                          index={index.data}
                          item={item ?? lostItem ?? undefined}
                          onOpenItem={openItem}
                          located={located}
                          entries={entries}
                          studyEntry={studyEntry}
                          volume={volume}
                          onVolume={(next) =>
                            // Another volume opens on its own window (the viewer resets it), so the
                            // address drops the last one's; it keeps the slice and a second reading.
                            void routeNavigate({
                              search: (previous) => {
                                if (previous.item !== item) return previous;
                                const { asset: _a, volume: _v, w: _w, l: _l, ...rest } = previous;
                                return {
                                  ...rest,
                                  ...(asset !== undefined && { asset }),
                                  ...(next > 0 && { volume: next }),
                                };
                              },
                              replace: true,
                            })
                          }
                          view={shownView}
                          onView={onView}
                          layout={chosenLayout}
                          onLayout={onLayout}
                          hanging={hanging}
                        />
                      </ReplayStage>
                    </WorkspaceShell>
                    {account?.dialog}
                    {/* After the workspace's own tour, when both are new to the account. */}
                    {annotating && polygonTasks.length > 0 && !guideBusy && (
                      <AnnotationPrimer
                        others={polygonTasks.some(derivesAny)}
                        submits={manifest?.settings?.submission === "explicit"}
                        keys={{
                          magnetic: keyText(MAGNETIC_KEY),
                          next: keyText(NEXT_KEY),
                        }}
                      />
                    )}
                  </DictationContext.Provider>
                </AssistProvider>
              </AssistLayerContext.Provider>
            </LabelmapLayerContext.Provider>
          </VideoLayerContext.Provider>
        </TimelineLayerContext.Provider>
      </SignalLayerContext.Provider>
    </ShapeLayerContext.Provider>
  );
}

export function WorkspacePage() {
  const intl = useIntl();
  const { projectId } = route.useParams();
  const project = useQuery(projectQuery(projectId));
  const me = useQuery(meQuery);
  if (project.data && me.data) return <Workspace project={project.data} userId={me.data.id} />;
  // A project that is gone or out of reach never gets here: the route's gate shows that state.
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-6">
      <Link
        to="/"
        className="inline-flex items-center gap-1 self-start rounded-control text-sm text-fg-muted outline-none hover:text-fg focus-visible:focus-ring"
      >
        <ArrowLeft aria-hidden className="size-4" />
        <FormattedMessage {...messages.back} />
      </Link>
      {project.isError ? (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, project.error)}
        </p>
      ) : (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      )}
    </main>
  );
}

/** A shape type's word for the process log: `ygg.geometry.polygon@1` is `polygon`. */
function shapeWord(type: string | undefined): string | undefined {
  return word(type?.split("@")[0]?.split(".").at(-1));
}
