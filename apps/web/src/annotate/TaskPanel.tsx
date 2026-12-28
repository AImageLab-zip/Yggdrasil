/**
 * The workspace's task panel (spec §12): generated from the manifest for the open item, it shows
 * the tasks of each level on the item's path with the reader's answers, which autosave (device
 * first, then server) and are submitted per target. Answers change only in annotation mode, in the
 * work column; outside it the side bar's Answers shows them read-only. Opinions mode shows the
 * readers' submitted work, the corrections and the consensus, which admins record. "Next item"
 * walks the reader's queue; progress is the Statistics page's. Digits pick the options of the active task. In annotation
 * mode, the tools of the tasks on screen are also in the viewer toolbar (the floating palette in
 * focus mode).
 */
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { stackImages } from "@yggdrasil/cornerstone/stack";
import {
  type AnnotationServices,
  AnnotationServicesContext,
  type MediaServices,
  type PluginRegistry,
  type ShapeKind,
  type SignalServices,
  type StoredFile,
  shapeKind,
  type TaskLevel,
  type TimeAxisServices,
} from "@yggdrasil/plugin-api";
import type { Manifest, Name, Task } from "@yggdrasil/specs";
import {
  Button,
  cn,
  EmptyState,
  Select,
  SelectItem,
  ToggleButton,
  ToggleButtonGroup,
} from "@yggdrasil/ui";
import { isTransient } from "@yggdrasil/upload/retry";
import {
  outsideArea,
  RailPanel,
  ToolAction,
  ToolButton,
  ToolbarGroup,
  useShell,
  useShortcut,
  useUndo,
} from "@yggdrasil/viewer-shell";
import { Layers, Magnet, Replace, ShieldCheck, WandSparkles } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { KEYED, keyWorker } from "../crypto/keys.ts";
import { seriesAssetsQuery } from "../data/assets.ts";
import { errorMessage } from "../errors.ts";
import type { FieldContext } from "../fields/check.ts";
import { contactText } from "../processors/Contact.tsx";
import { ProcessorNamesProvider } from "../processors/names.tsx";
import { isSilent } from "../processors/pipeline.ts";
import { startReadyJobs } from "../processors/trigger.ts";
import { isVisitor, type Project, projectKeysQuery } from "../projects/data.ts";
import { membersQuery, readerNames } from "../projects/members.ts";
import { adminsQuery } from "../projects/trust.ts";
import { toasts } from "../toasts.ts";
import type { AssetParent } from "../upload/sealing.ts";
import { AnnotateSection, type TaskStatus } from "./AnnotateSection.tsx";
import { AREA_TOGGLE, AREA_ZOOM, AreaLimits, AreaSection, areaMessages } from "./AreaSection.tsx";
import { assignmentsQuery } from "./Assignments.tsx";
import { isImported, type OpenedAnnotation, patientAnnotationsQuery } from "./api.ts";
import { areaTasks, type WorkspaceArea } from "./area.ts";
import type { AssignedTo } from "./assigned.ts";
import { useAssist } from "./assist.ts";
import { serverAnnotation } from "./backend.ts";
import { BRUSH_ICONS, BRUSH_MODE_MESSAGES } from "./brushModes.ts";
import { DeviceDraftsNotice } from "./DeviceDraftsNotice.tsx";
import { HistorySection } from "./HistorySection.tsx";
import {
  AREA_KEY,
  AREA_ZOOM_KEY,
  HOLE_KEY,
  INTERPOLATE_KEY,
  MAGNETIC_KEY,
  MODE_KEYS,
  NEXT_TASK_KEY,
  PAINT_OVER_KEY,
  PREVIOUS_TASK_KEY,
  SMART_SEGMENT_KEY,
  TOOL_KEYS,
  TOOL_KINDS,
} from "./keys.ts";
import { quickLabels } from "./LabelChooser.tsx";
import { BRUSH_SIZES, labelmapSelector, type WorkspaceLabelmaps } from "./labelmaps.ts";
import type { LeaveHooks } from "./leave.ts";
import { magneticRedraw, setMagneticRedraw, useMagneticRedraw } from "./magnetic.ts";
import { OpinionsSection } from "./OpinionsSection.tsx";
import { annotatedFrame } from "./player.ts";
import { attachFile, downloadFile } from "./references.ts";
import { isRegionField, regionParents, slotAnswers } from "./regions.ts";
import { inReading, slotInReading } from "./research.ts";
import { smartSegmentMessages } from "./SmartSegment.tsx";
import { useLeaveTask } from "./SmartSegmentLeave.tsx";
import type { UnsavedBoard } from "./SyncIndicator.tsx";
import {
  type AnnotationSession,
  decodeEntry,
  editable,
  frameKey,
  keyOfSlot,
  type LocalDraft,
  readingKey,
  type ServerAnnotation,
  type Sketch,
  shapeKey,
  slotKey,
} from "./session.ts";
import { SHAPE_KIND_ICONS, toolMessages } from "./shapeKinds.ts";
import { selectorOf, type WorkspaceShapes } from "./shapes.ts";
import type { DraftProblem, DraftSync } from "./sync.ts";
import { TaskGuidelines } from "./TaskGuidelines.tsx";
import {
  TaskFooter,
  type TaskPage,
  TaskSwitcher,
  taskPageMessages,
  taskPages,
  useQuestionsName,
} from "./TaskSwitcher.tsx";
import {
  type FrameRef,
  frameSlotsOf,
  hasAssetTasks,
  keyOf,
  misplacedTask,
  type OpenItem,
  pathOf,
  type RegionParent,
  regionSlotsOf,
  type Section,
  type SectionLevel,
  type ShapeRef,
  sectionsOf,
  shapeSlotsOf,
  slotsOf,
} from "./tasks.ts";
import { problemEntry, type UnsavedEntry } from "./UnsavedDrafts.tsx";

const messages = defineMessages({
  offline: {
    id: "tasks.offline",
    defaultMessage: "Offline: earlier answers hidden. New ones sync later.",
  },
  tasks: { id: "tasks.title", defaultMessage: "Tasks" },
  mode: { id: "tasks.mode", defaultMessage: "Show" },
  answers: { id: "tasks.answers", defaultMessage: "Answers" },
  opinions: { id: "tasks.opinions", defaultMessage: "Opinions" },
  paintGroup: { id: "tasks.paintGroup", defaultMessage: "Paint" },
  drawGroup: { id: "tasks.drawGroup", defaultMessage: "Draw" },
  aiGroup: { id: "tasks.aiGroup", defaultMessage: "AI" },
  noTasks: { id: "tasks.noTasks", defaultMessage: "No tasks for this item." },
  seriesTasks: {
    id: "tasks.seriesTasks",
    defaultMessage: "The tasks are on each series. Open one to annotate it:",
  },
  noTasksNext: {
    id: "tasks.noTasksNext",
    defaultMessage: "No tasks at this level or modality.",
  },
  noManifest: { id: "tasks.noManifest", defaultMessage: "No published manifest." },
  loading: { id: "tasks.loading", defaultMessage: "Decrypting…" },
  patient: { id: "tasks.level.patient", defaultMessage: "Patient" },
  study: { id: "tasks.level.study", defaultMessage: "Study" },
  series: { id: "tasks.level.series", defaultMessage: "Series" },
  image: { id: "tasks.image", defaultMessage: "Image" },
  region: { id: "tasks.level.region", defaultMessage: "Region" },
  nothingToPaintOn: {
    id: "tasks.nothingToPaintOn",
    defaultMessage: "Nothing to paint on in this view.",
  },
  chooseImage: {
    id: "tasks.chooseImage",
    defaultMessage: "Select an image.",
  },
  shortcutGroup: { id: "tasks.shortcutGroup", defaultMessage: "Tasks" },
  encrypted: { id: "tasks.encrypted", defaultMessage: "Encrypted" },
  drawingGroup: { id: "tasks.drawingGroup", defaultMessage: "Drawing" },
  segmentationGroup: { id: "tasks.segmentationGroup", defaultMessage: "Segmentation" },
  smartAccept: { id: "tasks.smartAccept", defaultMessage: "Accept result" },
  smartUndo: { id: "tasks.smartUndo", defaultMessage: "Undo last smart segment" },
  interpolate: { id: "tasks.interpolate", defaultMessage: "Interpolate slices" },
  paintOver: { id: "tasks.paintOver", defaultMessage: "Paint over other classes" },
  magnetic: { id: "tasks.magnetic", defaultMessage: "Magnetic" },
  magneticOn: {
    id: "tasks.magneticOn",
    defaultMessage:
      "On: a stroke from the selected outline to another point of it follows the image's edges.",
  },
  magneticOff: {
    id: "tasks.magneticOff",
    defaultMessage:
      "Off: a stroke from the selected outline to another point of it goes where you draw.",
  },
  outlineNote: {
    id: "tasks.outlineNote",
    defaultMessage: "Click for corners, drag to trace.",
  },
  paintOverOn: { id: "tasks.paintOverOn", defaultMessage: "On: replaces other classes." },
  paintOverOff: { id: "tasks.paintOverOff", defaultMessage: "Off: keeps other classes." },
  paintOverLocked: { id: "tasks.paintOverLocked", defaultMessage: "Set by the task." },
  interpolateNote: {
    id: "tasks.interpolateNote",
    defaultMessage: "Fills slices between two painted slices.",
  },
  interpolateNeedsLabel: {
    id: "tasks.interpolateNeedsLabel",
    defaultMessage: "Pick a label and paint first.",
  },
  interpolateNeedsSeries: {
    id: "tasks.interpolateNeedsSeries",
    defaultMessage: "Only for masks on a series with several slices.",
  },
  nothingToInterpolate: {
    id: "tasks.nothingToInterpolate",
    defaultMessage: "Paint two slices with a gap first.",
  },
  smaller: { id: "tasks.brushSmaller", defaultMessage: "Smaller brush" },
  larger: { id: "tasks.brushLarger", defaultMessage: "Larger brush" },
});

const interpolated = defineMessage<{ count: number; from: number; to: number }>({
  id: "tasks.interpolated",
  defaultMessage: "Filled {count, plural, one {# slice} other {# slices}} ({from}–{to}).",
});

const modeMessages = BRUSH_MODE_MESSAGES;

/** The keys that arm each drawing tool (spec §12: keyboard shortcuts for every tool). */
const labelShortcut = defineMessage<{ n: number; task: string }>({
  id: "tasks.labelShortcut",
  defaultMessage: "Label {n} of {task}",
});

const imageLabel = defineMessage<{ n: number; total: number }>({
  id: "tasks.imageOf",
  defaultMessage: "Image {n} of {total}",
});
const optionShortcut = defineMessage<{ n: number; task: string }>({
  id: "tasks.optionShortcut",
  defaultMessage: "Option {n} of {task}",
});

export type PanelMode = "annotate" | "opinions";

/** Number keys reach ten options: 1–9, then 0. */
const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"] as const;

export interface TaskPanelProps {
  project: Project;
  userId: string;
  /** The published manifest, names opened; undefined while loading or before publishing. */
  manifest: Manifest | undefined;
  registry: PluginRegistry;
  item: OpenItem;
  /** What the panel shows above the tasks: the open item. */
  summary: ReactNode;
  session: AnnotationSession;
  /** The background sync of device drafts, and what it could not send. */
  sync: DraftSync;
  /** Where the drafts not on the server are listed (the workspace's sync cloud shows them). */
  unsaved: UnsavedBoard;
  mode: PanelMode;
  onModeChange: (mode: PanelMode) => void;
  /** Opens a patient, study or series by ID (an unsaved draft's item). */
  onOpenItem: (id: string) => void;
  /**
   * On a study or patient with no tasks of its own whose series have some (a study laid out in
   * its grid): the series to open for them, shown instead of "No tasks for this item".
   */
  seriesWithTasks?: readonly { readonly id: string; readonly name: string }[];
  /** Annotation mode (spec §12): answers change only while it is on. */
  annotating: boolean;
  /** What leaving annotation mode or the item does: sections add their explicit submission. */
  leave: LeaveHooks;
  /** Leaving could not submit an answer: the page shows the answers, which say why. */
  onRefused?: () => void;
  onAsset: (assetId: string) => void;
  /** Geometry tasks, the drawing tool and the reader's shapes (shared with the viewers). */
  shapes: WorkspaceShapes;
  /** The area to annotate of the task on screen (shared with the viewers). */
  area: WorkspaceArea;
  /** Tasks only other people annotate (`assigned.ts`); undefined while that is not known. */
  others: ReadonlyMap<string, AssignedTo> | undefined;
  /** The folder of the patient on screen, when it names other people: a line says whose. */
  folderNotice?: ReactNode;
  /** The member is a name on that folder: an admin's answers there are readings. */
  readsFolder?: boolean;
  /** Labelmap tasks, the brush and the reader's masks (shared with the viewers). */
  labelmaps: WorkspaceLabelmaps;
  /** The open series' video player, for temporal tasks. */
  media?: MediaServices;
  /** The open series' waveform viewer, for signal tasks. */
  signal?: SignalServices;
  /** The open series' time axis (the player or the waveform viewer), for temporal tasks. */
  timeAxis?: TimeAxisServices;
  /** The session of the item's history previewed in the viewer, if one is. */
  previewing?: string | null;
  /** Shows a session's final state in the viewer (`HistorySection`; null: none). */
  onPreview?: (id: string | null, states: readonly OpenedAnnotation[]) => void;
  /**
   * "Next item" at the foot of the panel in annotation mode, hidden while a next task comes first
   * (`TaskFooter`).
   */
  nextItem?: (hidden: boolean, submits: boolean, missing: number) => ReactNode;
  /** One line at the foot of the panel in annotation mode: where the reader's work stands. */
  footerStatus?: ReactNode;
  /**
   * The task page to open on (annotation mode), as the host keeps it (the address' `task`): a
   * page's `kind`. Another item opens on its own first task not done unless the host names one.
   */
  taskPage?: string | undefined;
  /** The task page shown changed (annotation mode, once the item's answers are in). */
  onTaskPage?: (kind: string) => void;
}

/**
 * Whether the project shows readers' opinions: of a task with several readers or a correction
 * stage, an annotator sees those of the items they submitted or correct, a viewer all (the server
 * decides). A visitor of a demo project sees what it publishes there (spec §9).
 */
export function seesOpinions(project: Project, manifest: Manifest): boolean {
  return (
    isVisitor(project) ||
    manifest.tasks.some((task) => (task.readers ?? 1) > 1 || task.correction === true)
  );
}

/** A section's key among the panel's: its level and target. */
const sectionKey = (section: Section) => `${section.level}-${section.target.id}`;

const misplacedMessage = defineMessage<{ level: string; needs: string }>({
  id: "tasks.misplaced",
  defaultMessage:
    "Nobody can annotate this task as it is set up: its level is “{level}”, and it needs “{needs}”. A project admin can change the level in Settings, Annotation tasks.",
});

/** Reads a manifest name: opened text, or a placeholder for text this member cannot open. */
function nameOf(name: Name, placeholder: string): string {
  return typeof name === "string" ? name : placeholder;
}

/**
 * Drafts kept on this device for the project, decoded: answers and shapes, and shapes in
 * progress. A draft that does not open is left to the background sync, which lists it.
 */
const deviceDraftsQuery = (projectId: string, patientId: string) => ({
  queryKey: [...KEYED, projectId, "annotation-drafts", patientId],
  queryFn: async ({
    client,
  }: {
    client: QueryClient;
  }): Promise<{ answers: LocalDraft[]; sketches: Sketch[] }> => {
    await client.ensureQueryData(projectKeysQuery(projectId));
    const opened = await keyWorker().loadAnnotationDrafts(projectId);
    const answers: LocalDraft[] = [];
    const sketches: Sketch[] = [];
    for (const entry of opened) {
      if (!("text" in entry)) continue;
      const decoded = decodeEntry(entry.annotationId, entry.text);
      if (decoded?.kind === "answer") answers.push(decoded.draft);
      else if (decoded?.kind === "sketch") sketches.push(decoded.sketch);
    }
    return { answers, sketches };
  },
  staleTime: 0,
  gcTime: 0,
  // The device's own store: read offline too, so an item can be answered without a network.
  networkMode: "always" as const,
});

/** Digit `digit` picks an option of the active task while it is mounted. */
function DigitShortcut({ digit, label, run }: { digit: string; label: string; run: () => void }) {
  const intl = useIntl();
  useShortcut({
    id: `tasks.option-${digit}`,
    keys: digit,
    label,
    group: intl.formatMessage(messages.shortcutGroup),
    run,
  });
  return null;
}

const NO_SERIES: readonly { readonly id: string; readonly name: string }[] = [];
const NO_PAGES: readonly TaskPage[] = [];

export function TaskPanel({
  project,
  userId,
  manifest,
  registry,
  item: opened,
  summary,
  session,
  sync,
  unsaved: board,
  mode,
  onModeChange,
  onOpenItem,
  seriesWithTasks = NO_SERIES,
  annotating,
  leave,
  onRefused,
  onAsset,
  shapes,
  area,
  others,
  folderNotice,
  readsFolder = false,
  labelmaps,
  media,
  signal,
  timeAxis,
  previewing = null,
  onPreview,
  nextItem,
  footerStatus,
  taskPage,
  onTaskPage,
}: TaskPanelProps) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { compact } = useShell();
  const placeholder = intl.formatMessage(messages.encrypted);
  const assist = useAssist();
  const assistOn = assist?.on;
  const assistDisarm = () => assist?.disarm();
  const permissions = project.membership?.permissions ?? [];
  const writable = project.status === "active";
  const visitor = isVisitor(project);
  // A visitor of a demo project answers too, in its tab's memory (spec §9, `practice.ts`).
  const canWrite = writable && (permissions.includes("annotations.write") || visitor);
  // Answers, shapes and masks change in annotation mode only (spec §12).
  const editing = canWrite && annotating;
  const canDecide = writable && permissions.includes("annotations.consensus");
  // Tasks whose new answers of this admin's are known answers (manifest `knownAnswers`): the
  // admin is no assignee of the task (spec §6).
  const assigned = useQuery({
    ...assignmentsQuery(project.id),
    enabled:
      canDecide &&
      (manifest?.tasks ?? []).some((task) => task.knownAnswers && task.assignment === "assigned"),
  });
  const knownAnswers = useMemo(
    () =>
      new Set(
        canDecide && project.membership?.role === "admin"
          ? (manifest?.tasks ?? [])
              .filter(
                (task) =>
                  task.knownAnswers === true &&
                  (task.assignment === "assigned" || !readsFolder) &&
                  (task.assignment !== "assigned" ||
                    (assigned.data !== undefined &&
                      !assigned.data.some(
                        (entry) => entry.task === task.id && entry.userIds.includes(userId),
                      ))),
              )
              .map((task) => task.id)
          : [],
      ),
    [canDecide, project.membership?.role, manifest, assigned.data, userId, readsFolder],
  );
  const opinions = manifest !== undefined && seesOpinions(project, manifest);
  // An open project's admins publish annotations to its visitors (spec §9).
  const canPublish = project.open && permissions.includes("members.manage");
  // How answers become submitted (spec §6): automatically unless the manifest asks for Submit.
  const submission = manifest?.settings?.submission === "explicit" ? "explicit" : "auto";
  useEffect(() => session.setSubmission(submission), [session, submission]);
  const patientId = opened.patient?.id;
  const series = opened.series;
  const assets = useQuery({
    ...seriesAssetsQuery(project.id, series?.id ?? ""),
    enabled:
      series !== undefined && manifest !== undefined && hasAssetTasks(manifest, series.modality),
  });
  // Numbered as the stack viewer shows them ("Image 2 of 5" is the same picture in both), not
  // as the server lists them.
  const assetList = useMemo(() => {
    const listed = assets.data?.assets ?? [];
    const byId = new Map(listed.map((asset) => [asset.row.id, asset]));
    const shown = stackImages(listed.map(({ row, meta }) => ({ id: row.id, meta })));
    return [...new Set(shown.map(({ assetId }) => assetId))].flatMap((id) => byId.get(id) ?? []);
  }, [assets.data]);
  // A series of one image answers its asset-level tasks on that image.
  const only = assetList.length === 1 ? assetList[0]?.row.id : undefined;
  const item = useMemo(
    (): OpenItem => ({ ...opened, assetId: opened.assetId ?? only }),
    [opened, only],
  );

  const slots = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );
  const shapeTasks = shapes.tasks;
  const maskTasks = labelmaps.tasks;
  // Region-level tasks: the reader's shapes and saved masks on the item's targets have
  // their slots; the selected shape and the masks show them in their section.
  const regionTasks = useMemo(() => {
    const byParent = new Map<string, Task[]>();
    for (const task of manifest?.tasks ?? []) {
      if (task.level !== "region" || !task.regionOf || !isRegionField(task, registry)) continue;
      byParent.set(task.regionOf, [...(byParent.get(task.regionOf) ?? []), task]);
    }
    return byParent;
  }, [manifest, registry]);
  const targetIds = useMemo(
    () =>
      new Set(
        manifest ? sectionsOf(manifest, registry, item).map((section) => section.target.id) : [],
      ),
    [manifest, registry, item],
  );
  const parentList = regionParents(slots, (taskId) => maskTasks.has(taskId)).filter(
    (parent) =>
      targetIds.has(parent.targetId) &&
      regionTasks.has(parent.taskId) &&
      // The shapes and masks of the reading on screen (a page keeps every reading's slots).
      slotInReading(
        {
          taskId: parent.taskId,
          target: { kind: parent.targetKind ?? "series", id: parent.targetId },
          ...(parent.reading && { reading: parent.reading }),
        },
        item.repeat,
      ),
  );
  const parentsKey = parentList.map((p) => `${p.key}>${p.id}`).join(",");
  const parents = useMemo((): RegionParent[] => parentList, [parentsKey]);
  const selectedShape = shapes.layer.selected;
  const shown = useMemo(
    () => parents.filter((parent) => parent.key === selectedShape || maskTasks.has(parent.taskId)),
    [parents, selectedShape, maskTasks],
  );
  // A video's frames' masks: each such task's slot on screen is the annotated frame the
  // player is on. Read as text, so playing a video re-renders the panel only when it changes.
  const framedTasks = useMemo(
    () => [...maskTasks.values()].filter((entry) => entry.framed).map((entry) => entry.task),
    [maskTasks],
  );
  const subscribeMedia = useMemo(
    () => (listener: () => void) => media?.subscribe(listener) ?? (() => {}),
    [media],
  );
  const framesText = useSyncExternalStore(subscribeMedia, () => {
    const position = media?.position() ?? null;
    return framedTasks
      .map((task) => `${task.id}=${annotatedFrame(position, task.frameRate) ?? ""}`)
      .join(";");
  });
  const limits = useMemo(() => areaTasks(manifest), [manifest]);
  const sections = useMemo((): Section[] => {
    if (!manifest) return [];
    const mine = (section: Section): Section[] => {
      if (!canWrite || mode !== "annotate") return [section];
      // An area to annotate that others draw is no task of this member's: the image shows it.
      const tasks = section.tasks.filter(
        ({ id }) => !(limits.has(id) && (others === undefined || others.has(id))),
      );
      return tasks.length > 0 ? [{ ...section, tasks }] : [];
    };
    const frames = new Map<string, number | null>();
    for (const pair of framesText ? framesText.split(";") : []) {
      const [taskId = "", frame = ""] = pair.split("=");
      frames.set(taskId, frame === "" ? null : Number(frame));
    }
    return sectionsOf(manifest, registry, item, shown)
      .flatMap(mine)
      .map((section) =>
        section.level === "asset" && frames.size > 0 ? { ...section, frames } : section,
      );
  }, [manifest, registry, item, shown, framesText, canWrite, mode, others, limits]);
  const regionTasksFor = useMemo(
    () =>
      (taskId: string): readonly Task[] =>
        regionTasks.get(taskId) ?? [],
    [regionTasks],
  );
  // Annotation mode shows one task at a time (`TaskSwitcher`): the sections report their visible
  // tasks, which become the switcher's pages.
  const drawing = editing && mode === "annotate";
  const [reports, setReports] = useState<ReadonlyMap<string, readonly TaskStatus[]>>(
    () => new Map(),
  );
  const onTasks = useCallback(
    (sectionKey: string) => (tasks: readonly TaskStatus[]) =>
      setReports((before) => new Map(before).set(sectionKey, tasks)),
    [],
  );
  const questionsName = useQuestionsName();
  // The open item's task pages, whatever the mode: the header over them counts them.
  const itemPages = useMemo(
    () =>
      taskPages(
        sections.map((section) => ({
          key: sectionKey(section),
          level: section.level,
          tasks: reports.get(sectionKey(section)),
        })),
        ({ task }) => nameOf(task.name, placeholder),
        (level) =>
          questionsName(
            level,
            level ? intl.formatMessage(messages[level === "asset" ? "image" : level]) : "",
          ),
      ),
    [sections, reports, placeholder, questionsName, intl],
  );
  // Annotation mode turns them one at a time.
  const pages = drawing ? itemPages : NO_PAGES;
  // The host's page (the address'), else none yet: settled below once the answers are in.
  const [pageKind, setPageKind] = useState<string | null>(taskPage ?? null);
  // The page picked, else the first required one not done, else the first not done, else the
  // first: what the item still needs comes first.
  const page =
    pages.find(({ kind }) => kind === pageKind) ??
    pages.find(({ done, required }) => required && !done) ??
    pages.find(({ done, others }) => !done && !others) ??
    pages[0];
  // The page shown stays when its task becomes done (the reader moves on with Next task), and on
  // another image of the series. Another item starts again at its first task not done.
  const itemKey = [item.patient?.id, item.study?.id, item.series?.id].join("/");
  const hostPage = useRef(taskPage);
  hostPage.current = taskPage;
  useEffect(() => setPageKind(hostPage.current ?? null), [itemKey]);
  // The address changed the page (back, forward, a link on the same item): show it.
  useEffect(() => {
    if (taskPage !== undefined) setPageKind(taskPage);
  }, [taskPage]);
  const onPage = (key: string) => page === undefined || page.keys.includes(key);
  const shows = drawing && page ? onPage : undefined;
  /**
   * Whether a video frame's slot `key` is on the page on another frame: the frame on screen
   * changes the panel's key before the page lists it, and a tool armed on the task (smart segment
   * through a video) stays up across frames.
   */
  const onPageAnyFrame = (key: string) => {
    const frameless = (k: string) => k.replace(/#[^~]*/, "");
    return key.includes("#") && (page?.keys.some((k) => frameless(k) === frameless(key)) ?? true);
  };
  const leaveTask = useLeaveTask();
  /** Another page: the tools of this one go down. */
  const turnTo = (id: string) => {
    const next = pages.find((candidate) => candidate.id === id);
    if (!next || next === page) return;
    leaveTask(() => {
      shapes.disarm();
      labelmaps.disarm();
      assistDisarm();
      setPageKind(next.kind);
    });
  };
  // Alt+↑ and Alt+↓: the previous and next task page.
  const pageIndex = page ? pages.indexOf(page) : -1;
  const pageShortcut = (id: string, keys: string, label: MessageDescriptor, step: number) =>
    drawing && pages.length > 1
      ? {
          id,
          keys,
          label: intl.formatMessage(label),
          group: intl.formatMessage(messages.shortcutGroup),
          run: () => {
            const next = pages[pageIndex + step];
            if (!next) return false;
            turnTo(next.id);
          },
        }
      : null;
  useShortcut(
    pageShortcut("tasks.previous-page", PREVIOUS_TASK_KEY, taskPageMessages.previousTask, -1),
  );
  useShortcut(pageShortcut("tasks.next-page", NEXT_TASK_KEY, taskPageMessages.nextTask, 1));

  // A second reading shows none of the first readings (`inReading`).
  const repeat = opened.repeat;
  const inView = useCallback(
    (rows: OpenedAnnotation[]) => inReading(rows, repeat, userId, limits),
    [repeat, userId, limits],
  );
  const annotations = useQuery({
    ...patientAnnotationsQuery(project.id, patientId ?? ""),
    enabled: patientId !== undefined,
    select: inView,
  });
  const drafts = useQuery({
    ...deviceDraftsQuery(project.id, patientId ?? ""),
    enabled: patientId !== undefined && canWrite,
  });
  const members = useQuery({
    ...membersQuery(project.id),
    enabled: mode === "opinions" && permissions.includes("usage.read"),
  });

  // Who imported an annotation is an admin, whom every member may name.
  const hasImported = annotations.data?.some(({ row }) => isImported(row)) ?? false;
  const admins = useQuery({ ...adminsQuery(project.id), enabled: hasImported && !visitor });
  const importers = useMemo(
    () =>
      readerNames((admins.data ?? []).map((admin) => ({ ...admin, userId: admin.keys.userId }))),
    [admins.data],
  );

  // The reader's own annotations, by slot and by ID; shapes and a video's frames' masks have a
  // slot each.
  const mine = useMemo(() => {
    const bySlot = new Map<string, ServerAnnotation>();
    const byId = new Map<string, OpenedAnnotation>();
    const shapeRefs: ShapeRef[] = [];
    const frameRefs: FrameRef[] = [];
    for (const opened of annotations.data ?? []) {
      const actor = opened.row.provenance.actor;
      // A consensus a reviewer wrote is no reading of theirs, nor a dataset they imported.
      if (
        actor.kind !== "user" ||
        actor.id !== userId ||
        opened.row.consensus ||
        isImported(opened.row)
      ) {
        continue;
      }
      const taskId = opened.row.task.split("@")[0] ?? "";
      const targetId = opened.row.target.id;
      // Second readings' slots have keys of their own (`keyOfSlot`).
      const reading = opened.row.reading === 2 ? 2 : 1;
      const own = (key: string) =>
        opened.row.target.kind === "annotation" ? key : readingKey(key, reading);
      if (shapeTasks.has(taskId)) {
        bySlot.set(own(shapeKey(taskId, targetId, opened.row.id)), serverAnnotation(opened, true));
        shapeRefs.push({ taskId, targetId, id: opened.row.id, reading });
      } else if (typeof opened.row.frame === "number") {
        const frame = opened.row.frame;
        bySlot.set(own(frameKey(taskId, targetId, frame)), serverAnnotation(opened));
        frameRefs.push({ taskId, targetId, frame, reading });
      } else {
        bySlot.set(own(slotKey(taskId, targetId)), serverAnnotation(opened));
      }
      byId.set(opened.row.id, opened);
    }
    return { bySlot, byId, shapeRefs, frameRefs };
  }, [annotations.data, userId, shapeTasks]);
  // Masks of video frames kept on this device only (strokes, or an answer not on the server yet).
  const maskVersion = useSyncExternalStore(labelmaps.store.subscribe, labelmaps.store.getVersion);
  const keptFrames = useMemo((): FrameRef[] => {
    const answers = (drafts.data?.answers ?? []).flatMap((draft) =>
      draft.frame === undefined
        ? []
        : [
            {
              taskId: draft.taskId,
              targetId: draft.target.id,
              frame: draft.frame,
              reading: draft.reading ?? (1 as const),
            },
          ],
    );
    return [...answers, ...labelmaps.store.keptFrames()];
  }, [drafts.data, labelmaps.store, maskVersion]);
  // Frames processors wrote masks of (a propagation): each has a slot, so the reader can start
  // their masks there from them all at once.
  const proposedFrames = useMemo(
    (): FrameRef[] =>
      (annotations.data ?? []).flatMap(({ row }) =>
        row.deletedAt === null &&
        (row.provenance.actor.kind === "processor" || isImported(row)) &&
        typeof row.frame === "number"
          ? [{ taskId: row.task.split("@")[0] ?? "", targetId: row.target.id, frame: row.frame }]
          : [],
      ),
    [annotations.data],
  );
  const slotInfos = useMemo(() => {
    if (!manifest) return [];
    const isShape = (task: Task) => shapeTasks.has(task.id);
    const selectorOf = (task: Task, frame?: number) =>
      maskTasks.has(task.id) ? labelmapSelector(task, frame) : undefined;
    return [
      ...slotsOf(manifest, sections, isShape, selectorOf),
      ...frameSlotsOf(
        manifest,
        sections,
        [...mine.frameRefs, ...keptFrames, ...proposedFrames],
        selectorOf,
      ),
      ...shapeSlotsOf(manifest, sections, isShape, mine.shapeRefs, drafts.data?.answers ?? []),
      ...regionSlotsOf(manifest, parents, (task) => isRegionField(task, registry)),
    ];
  }, [
    manifest,
    sections,
    shapeTasks,
    maskTasks,
    mine,
    keptFrames,
    proposedFrames,
    drafts.data,
    parents,
    registry,
  ]);

  // Offline, an item not opened before is answered from its device drafts alone: the
  // list comes when the connection is back, and a reading saved meanwhile elsewhere meets the
  // reader's as a conflict at the first save.
  const unreachable =
    annotations.data === undefined &&
    ((annotations.isError && isTransient(annotations.error)) ||
      annotations.fetchStatus === "paused");
  const ready =
    (annotations.isSuccess || unreachable) &&
    (drafts.isSuccess || !canWrite) &&
    others !== undefined;
  // Settled once the item's answers are in, so it is the first task not done indeed.
  useEffect(() => {
    if (pageKind === null && page && ready) setPageKind(page.kind);
  }, [pageKind, page?.kind, ready]);
  // The page shown goes to the host (the address), once the item's answers are in.
  const reportPage = useRef(onTaskPage);
  reportPage.current = onTaskPage;
  const shownPage = drawing && ready ? page?.kind : undefined;
  useEffect(() => {
    if (shownPage !== undefined) reportPage.current?.(shownPage);
  }, [shownPage]);
  useEffect(() => {
    if (!ready) return;
    session.load(slotInfos, mine.bySlot, drafts.data?.answers ?? []);
    session.restoreSketches(drafts.data?.sketches ?? []);
  }, [ready, session, slotInfos, mine, drafts.data]);

  // Show-if across levels: the reader's current answers anywhere on the path.
  const types = useMemo(
    () =>
      new Map((manifest?.tasks ?? []).map((task) => [task.id, registry.annotationType(task.type)])),
    [manifest, registry],
  );
  const context = useMemo(
    (): FieldContext => ({
      items: manifest?.tasks ?? [],
      path: pathOf(item),
      answer: slotAnswers(manifest, registry, slots),
    }),
    [registry, slots, manifest, item],
  );

  // The task number keys go to: the one last focused, else the first unanswered choice task.
  const [focused, setFocused] = useState<string | undefined>();
  // The item each field's control says the reader is on (plugin API 1.10.0), for the digits.
  const focusedItems = useRef(new Map<string, string>());
  const onItemFocus = (key: string, item: string | undefined) => {
    if (item === undefined) focusedItems.current.delete(key);
    else focusedItems.current.set(key, item);
  };
  const keyTasks = sections.flatMap((section) => [
    ...section.tasks
      .filter((task) => types.get(task.id)?.numberKeys)
      .map((task) => ({ key: keyOf(section, task), task, page: keyOf(section, task) })),
    // The shown region tasks too (the selected shape's), on their shape's page.
    ...(section.regions ?? []).flatMap((region) =>
      regionTasksFor(region.parent.taskId)
        .filter((task) => types.get(task.id)?.numberKeys)
        .flatMap((task) => {
          const parent = section.tasks.find(({ id }) => id === region.parent.taskId);
          return parent
            ? [{ key: slotKey(task.id, region.parent.id), task, page: keyOf(section, parent) }]
            : [];
        }),
    ),
  ]);
  const usable = keyTasks.filter(({ key, page }) => {
    const state = slots.get(key);
    return (
      state !== undefined &&
      editable(state) &&
      !others?.has(state.info.taskId) &&
      (!shows || shows(page))
    );
  });
  // On a drawn task's page the digits are its labels', until the reader uses a question on one of
  // its shapes.
  const usedRegion = usable.some(({ key, page }) => key === focused && key !== page);
  const active =
    usable.find(({ key }) => key === focused) ??
    usable.find(({ key }) => slots.get(key)?.value === undefined) ??
    usable[0];
  const activeKeys = active ? types.get(active.task.id)?.numberKeys : undefined;
  const activeConfig = active
    ? registry.annotationType(active.task.type)?.config.validate(active.task.config ?? {})
    : undefined;
  const smartTask = assistOn?.taskId;
  // A task published at a level nobody can annotate it at has no tools: its card says why.
  const taskLevelName = (level: TaskLevel) =>
    intl.formatMessage(messages[level === "asset" ? "image" : level]);
  const needsLevel = (task: Task) => manifest && misplacedTask(manifest, registry, task);
  // Nor has a task other people annotate.
  const hasTools = (task: Task) => !needsLevel(task) && !others?.has(task.id);
  // Digits pick the labels of a geometry task while its tool (or smart segment) is armed or its
  // field has focus.
  const shapeTargets = sections.flatMap((section) =>
    section.tasks
      .filter((task) => shapeTasks.has(task.id) && hasTools(task))
      .map((task) => ({
        key: keyOf(section, task),
        task,
        series: section.target.kind === "series",
      })),
  );
  const activeShape =
    drawing && !usedRegion
      ? (shapeTargets.find(({ task }) => task.id === shapes.tool?.taskId) ??
        shapeTargets.find(({ task }) => task.id === smartTask) ??
        shapeTargets.find(({ key }) => key === focused && onPage(key)) ??
        shapeTargets.find(({ key }) => page?.taskId !== undefined && page.keys.includes(key)))
      : undefined;
  // Digits pick the labels of a labelmap task while its brush (or smart segment) is armed or its
  // field has focus.
  const maskTargets = sections.flatMap((section) =>
    section.tasks
      .filter((task) => maskTasks.has(task.id) && hasTools(task))
      .map((task) => ({
        key: keyOf(section, task),
        task,
        target: section.target,
        series: section.target.kind === "series",
      })),
  );
  const activeMask =
    drawing && !activeShape && !usedRegion
      ? (maskTargets.find(({ task }) => task.id === labelmaps.tool?.taskId) ??
        maskTargets.find(({ task }) => task.id === smartTask) ??
        maskTargets.find(({ key }) => key === focused && onPage(key)) ??
        maskTargets.find(({ key }) => page?.taskId !== undefined && page.keys.includes(key)))
      : undefined;
  // The labels the number keys pick: a long list's recent ones only (LabelChooser).
  const activeLabels = activeShape
    ? quickLabels(activeShape.task.id, shapeTasks.get(activeShape.task.id)?.labels ?? [])
    : activeMask
      ? quickLabels(activeMask.task.id, maskTasks.get(activeMask.task.id)?.labels ?? [])
      : [];
  const activeCount =
    activeShape || activeMask
      ? Math.min(activeLabels.length, DIGITS.length)
      : drawing && activeKeys && activeConfig?.ok
        ? activeKeys.count(activeConfig.value)
        : 0;

  // Undo: one command per change, consecutive changes of one field merged.
  const { stack } = useUndo();
  const last = useRef<{ key: string; at: number; command: { after: unknown } } | null>(null);
  const change = (key: string, task: Task, value: unknown, derivedFrom?: readonly string[]) => {
    const before = session.get(key)?.value;
    session.change(key, value, derivedFrom ? { derivedFrom } : {});
    const now = Date.now();
    const previous = last.current;
    if (previous && previous.key === key && now - previous.at < 1500) {
      previous.command.after = value;
      previous.at = now;
      return;
    }
    const command = { after: value };
    const label = nameOf(task.name, placeholder);
    stack.push({
      label,
      undo: () => {
        last.current = null;
        session.change(key, before);
      },
      redo: () => {
        last.current = null;
        session.change(key, command.after);
      },
    });
    last.current = { key, at: now, command };
  };

  const pick = (index: number) => {
    const smartOn = activeShape ?? activeMask;
    if (assist && smartOn && smartOn.task.id === smartTask) {
      const label = activeLabels[index];
      if (label) assist.setLabel(label.id);
      return;
    }
    if (activeShape) {
      const label = activeLabels[index];
      if (label) shapes.arm(activeShape.task.id, label.id);
      return;
    }
    if (activeMask) {
      const label = activeLabels[index];
      if (label) labelmaps.arm(activeMask.task.id, label.id);
      return;
    }
    if (!active || !activeKeys || !activeConfig?.ok) return;
    const value = slots.get(active.key)?.value;
    const item = focusedItems.current.get(active.key);
    change(
      active.key,
      active.task,
      activeKeys.pick(
        activeConfig.value,
        value as never,
        index,
        item === undefined ? {} : { item },
      ),
    );
  };
  const activeTask = activeShape?.task ?? activeMask?.task ?? active?.task;
  const activeName = activeTask ? nameOf(activeTask.name, placeholder) : "";

  // Tool keys arm a geometry task of their kind: the armed one, else the first on screen. Pressed
  // again, they put the tool down.
  const kindOf = (taskId: string) => {
    const shape = shapeTasks.get(taskId)?.type.shape;
    return shape ? shapeKind(shape) : undefined;
  };
  // In annotation mode only the current task's tools are offered: another task's come with it.
  const toolTask = (kind: ShapeKind) => {
    const ofKind = shapeTargets.filter(
      ({ task, key }) => kindOf(task.id) === kind && (!shows || shows(key)),
    );
    return ofKind.find(({ task }) => task.id === shapes.tool?.taskId) ?? ofKind[0];
  };
  const toolKeys = new Map<string, string>();
  for (const { task } of shapeTargets) {
    const kind = kindOf(task.id);
    if (kind && toolTask(kind)?.task.id === task.id) toolKeys.set(task.id, TOOL_KEYS[kind]);
  }
  const toolShortcut = (kind: ShapeKind) => {
    const target = drawing ? toolTask(kind) : undefined;
    if (!target) return null;
    return {
      id: `tasks.tool-${kind}`,
      keys: TOOL_KEYS[kind],
      label: intl.formatMessage(toolMessages[kind]),
      group: intl.formatMessage(messages.drawingGroup),
      run: () => {
        if (shapes.tool?.taskId === target.task.id) shapes.disarm();
        else {
          setFocused(target.key);
          shapes.arm(target.task.id);
        }
      },
    };
  };
  // One hook per kind, always in the same order.
  for (const kind of TOOL_KINDS) {
    useShortcut(toolShortcut(kind));
  }
  // Shift+G cuts a hole in the selected polygon of the reader's (again: puts the tool down).
  const holeTarget = (() => {
    const key = shapes.layer.selected;
    const shape = key ? shapes.layer.shapes.find((s) => s.key === key) : undefined;
    return drawing && shape?.editable && shape.selector.geometry?.type === "Polygon"
      ? shape.key
      : undefined;
  })();
  useShortcut(
    holeTarget
      ? {
          id: "tasks.tool-hole",
          keys: HOLE_KEY,
          label: intl.formatMessage(toolMessages.hole),
          group: intl.formatMessage(messages.drawingGroup),
          run: () => shapes.cutHole(holeTarget),
        }
      : null,
  );
  // Alt+G turns "Magnetic" of the outline tool's redraw strokes on or off.
  const magnetic = useMagneticRedraw();
  const magneticTarget = drawing ? toolTask("polygon") : undefined;
  const toggleMagnetic = () => setMagneticRedraw(!magneticRedraw());
  useShortcut(
    magneticTarget
      ? {
          id: "tasks.magnetic",
          keys: MAGNETIC_KEY,
          label: intl.formatMessage(messages.magnetic),
          group: intl.formatMessage(messages.drawingGroup),
          run: toggleMagnetic,
        }
      : null,
  );
  // The brush: B, E, L and the fills' Shift+L, Shift+R and Shift+C arm the labelmap task on
  // screen (the armed one, else the first) in that mode, and put it down when pressed again in the
  // same mode; I interpolates, [ and ] resize.
  const brushTarget = drawing
    ? (maskTargets.find(({ task }) => task.id === labelmaps.tool?.taskId) ??
      maskTargets.find(({ key }) => onPage(key)))
    : undefined;
  const brushShortcut = (mode: keyof typeof MODE_KEYS) =>
    brushTarget
      ? {
          id: `tasks.brush-${mode}`,
          keys: MODE_KEYS[mode],
          label: intl.formatMessage(modeMessages[mode]),
          group: intl.formatMessage(messages.segmentationGroup),
          run: () => {
            if (labelmaps.tool && labelmaps.brush.mode === mode) labelmaps.disarm();
            else {
              setFocused(brushTarget.key);
              labelmaps.arm(brushTarget.task.id, undefined, mode);
            }
          },
        }
      : null;
  useShortcut(brushShortcut("brush"));
  useShortcut(brushShortcut("eraser"));
  useShortcut(brushShortcut("grow"));
  useShortcut(brushShortcut("lasso"));
  useShortcut(brushShortcut("rectangle"));
  useShortcut(brushShortcut("circle"));
  // Shift+B turns "Paint over other classes" of the brush's task on or off (not when it is locked).
  const paintOver = brushTarget ? labelmaps.paintOver(brushTarget.task.id) : undefined;
  const togglePaintOver = () => {
    if (brushTarget && paintOver && !paintOver.locked) {
      labelmaps.setPaintOver(brushTarget.task.id, !paintOver.on);
    }
  };
  useShortcut(
    brushTarget && paintOver && !paintOver.locked
      ? {
          id: "tasks.paint-over",
          keys: PAINT_OVER_KEY,
          label: intl.formatMessage(messages.paintOver),
          group: intl.formatMessage(messages.segmentationGroup),
          run: togglePaintOver,
        }
      : null,
  );
  // The area to annotate of the task on screen: Shift+Q hides it for a moment, Shift+Z frames it.
  const areaOnScreen = sections.some(({ target }) => area.on(target.id).length > 0);
  const areaShortcut = (id: string, keys: string, label: MessageDescriptor, run: () => void) =>
    areaOnScreen
      ? {
          id,
          keys,
          label: intl.formatMessage(label),
          group: intl.formatMessage(messages.shortcutGroup),
          run,
        }
      : null;
  useShortcut(
    areaShortcut(AREA_TOGGLE, AREA_KEY, areaMessages.show, () => area.setShown(!area.shown)),
  );
  useShortcut(areaShortcut(AREA_ZOOM, AREA_ZOOM_KEY, areaMessages.zoom, area.frame));
  /** What a drawn task's card says about the area: its own, or the tasks it limits. */
  const areaCard = (task: Task, section: Section): ReactNode => {
    const limited = (manifest?.tasks ?? []).filter(({ within }) => within === task.id);
    if (limited.length > 0) {
      return editing ? (
        <AreaLimits tasks={limited} taskName={(other) => nameOf(other.name, placeholder)} />
      ) : null;
    }
    if (task.within === undefined || area.taskId !== task.within) return null;
    const drawn = area.on(section.target.id);
    const page = pages.find(({ taskId }) => taskId === task.within);
    return (
      <AreaSection
        area={area}
        drawn={drawn.length > 0}
        outside={
          [...slots.values()].filter(({ info, value }) => {
            const own = info.taskId === task.id && info.target.id === section.target.id;
            const selector = own ? selectorOf(value) : undefined;
            return selector !== undefined && outsideArea(selector, drawn);
          }).length
        }
        {...(page && { onDraw: () => turnTo(page.id) })}
      />
    );
  };
  const segmentation = intl.formatMessage(messages.segmentationGroup);
  // Interpolation fills slices: volume masks only.
  const interpolates =
    labelmaps.tool !== null && maskTasks.get(labelmaps.tool.taskId)?.task.level === "series";
  // What interpolation did, said briefly (it may fill nothing, or slices off screen).
  const interpolate = () => {
    const done = labelmaps.interpolate();
    if (done === undefined) return;
    toasts.add(
      done
        ? {
            title: intl.formatMessage(interpolated, {
              count: done.slices,
              from: done.from,
              to: done.to,
            }),
            tone: "ok",
          }
        : { title: intl.formatMessage(messages.nothingToInterpolate), tone: "info" },
      { timeout: 6000 },
    );
  };
  useShortcut(
    interpolates
      ? {
          id: "tasks.interpolate",
          keys: INTERPOLATE_KEY,
          label: intl.formatMessage(messages.interpolate),
          group: segmentation,
          run: interpolate,
        }
      : null,
  );
  const resize = (factor: number) => () => {
    if (!brushTarget) return;
    const { size, max } = labelmaps.brushSize(brushTarget.target);
    let next = Math.round(size * factor);
    if (next === size) next += factor > 1 ? 1 : -1;
    labelmaps.setBrushSize(brushTarget.target, Math.min(max, Math.max(BRUSH_SIZES.min, next)));
  };
  useShortcut(
    labelmaps.tool
      ? {
          id: "tasks.brush-smaller",
          keys: "[",
          label: intl.formatMessage(messages.smaller),
          group: segmentation,
          run: resize(0.8),
        }
      : null,
  );
  useShortcut(
    labelmaps.tool
      ? {
          id: "tasks.brush-larger",
          keys: "]",
          label: intl.formatMessage(messages.larger),
          group: segmentation,
          run: resize(1.25),
        }
      : null,
  );
  // Smart segment: S arms it on the task on screen bound to an interactive processor (the armed
  // one, else the brush's, else the first labelmap task, else the first polygon task), and puts
  // it down when pressed again. A volume viewer of one plane keeps S for its sagittal plane.
  const smartTargets = drawing
    ? [
        ...maskTargets,
        ...shapeTargets.filter(
          ({ task }) => shapeTasks.get(task.id)?.type.shape.geometry === "Polygon",
        ),
      ].filter(
        ({ task, key, series }) =>
          (series || (assist?.framesFor(task.id) ?? false)) &&
          (!shows || shows(key) || onPageAnyFrame(key)) &&
          (assist?.offers(task.id) ?? false),
      )
    : [];
  const smartTarget =
    smartTargets.find(({ task }) => task.id === smartTask) ??
    smartTargets.find(({ task }) => task.id === labelmaps.tool?.taskId) ??
    smartTargets[0];
  // Before it is armed, the button says when no processor has been heard of for a while.
  const smartProcessors = smartTarget ? (assist?.processorsFor(smartTarget.task.id) ?? []) : [];
  const smartSilent =
    smartProcessors.length > 0 && smartProcessors.every(({ processor }) => isSilent(processor));
  const smartNote =
    smartSilent && smartProcessors[0] ? contactText(intl, smartProcessors[0].processor) : undefined;
  const toggleSmart = () => {
    if (!assist || !smartTarget) return;
    if (smartTask !== undefined) assist.disarm();
    else {
      setFocused(smartTarget.key);
      const brushLabel =
        labelmaps.tool?.taskId === smartTarget.task.id ? labelmaps.tool.labelId : undefined;
      assist.arm(smartTarget.task.id, brushLabel);
    }
  };
  useShortcut(
    smartTarget
      ? {
          id: "tasks.smart-segment",
          keys: SMART_SEGMENT_KEY,
          label: intl.formatMessage(smartSegmentMessages.tool),
          group: intl.formatMessage(messages.segmentationGroup),
          run: toggleSmart,
          fallback: true,
        }
      : null,
  );
  // Enter accepts the result shown (when no drawing tool has a shape to finish).
  useShortcut(
    assist?.result === "preview"
      ? {
          id: "tasks.smart-segment-accept",
          keys: "enter",
          label: intl.formatMessage(messages.smartAccept),
          group: intl.formatMessage(messages.segmentationGroup),
          run: () => assist.accept(),
          fallback: true,
        }
      : null,
  );
  // Backspace takes back the last prompt of a processor that answers in 3D.
  useShortcut(
    assist?.canUndo
      ? {
          id: "tasks.smart-segment-undo",
          keys: "backspace",
          label: intl.formatMessage(messages.smartUndo),
          group: intl.formatMessage(messages.segmentationGroup),
          run: () => assist.undo(),
          fallback: true,
        }
      : null,
  );
  // The tool goes down with its task leaving the screen, or annotation mode.
  const smartOnScreen = smartTargets.some(({ task }) => task.id === smartTask);
  useEffect(() => {
    if (smartTask !== undefined && !smartOnScreen) assist?.disarm();
  }, [smartTask, smartOnScreen, assist]);

  const armedMask = labelmaps.tool?.taskId;
  const maskOnScreen = maskTargets.some(({ task }) => task.id === armedMask);
  useEffect(() => {
    if (armedMask !== undefined && (!maskOnScreen || !drawing)) labelmaps.disarm();
  }, [armedMask, maskOnScreen, drawing, labelmaps]);

  // A tool whose task left the screen is put down.
  const armedTask = shapes.tool?.taskId;
  const onScreen = shapeTargets.some(({ task }) => task.id === armedTask);
  useEffect(() => {
    if (armedTask !== undefined && !onScreen) shapes.disarm();
  }, [armedTask, onScreen, shapes]);

  // Leaving annotation mode puts the drawing tool down.
  useEffect(() => {
    if (!drawing && armedTask !== undefined) shapes.disarm();
  }, [drawing, armedTask, shapes]);

  const refresh = () => {
    if (patientId) {
      void queryClient.invalidateQueries({
        queryKey: patientAnnotationsQuery(project.id, patientId).queryKey,
      });
    }
  };

  // A submitted answer (a correction among them) may be what a stacked processor waits for
  // (contracts 1.34.0): start it now rather than at the workspace's next pass.
  const submitted = () => {
    refresh();
    void startReadyJobs(queryClient, project, manifest).catch(() => undefined);
  };

  // Drafts kept on this device and not on the server, with why: never dropped unseen.
  const syncState = useSyncExternalStore(sync.subscribe, sync.getSnapshot);
  const unsaved = useMemo((): UnsavedEntry[] => {
    if (!canWrite) return [];
    const onScreen = new Set(slotInfos.map(keyOfSlot));
    // An image or a region answer is not an item of the worklist.
    const openOf = (target: { kind: string; id: string }) =>
      target.kind === "asset" || target.kind === "annotation"
        ? undefined
        : () => onOpenItem(target.id);
    const maskHere = (problem: DraftProblem) =>
      problem.kind === "mask" &&
      (problem.target.id === series?.id || problem.target.id === item.assetId);
    const movedMask = (problem: DraftProblem) =>
      problem.kind === "mask" && maskHere(problem) && others?.get(problem.taskId) === "folder";
    const entries: UnsavedEntry[] = syncState.problems
      // Masks of the series and the image on screen are the labelmap store's to restore.
      .filter((problem) => !maskHere(problem) || movedMask(problem))
      .map((problem) =>
        problemEntry(
          problem,
          () => void sync.discard(problem),
          (target) => openOf(target)?.(),
          movedMask(problem),
        ),
      );
    for (const [key, state] of slots) {
      const here = onScreen.has(key);
      const { taskId, target } = state.info;
      if (state.stuck && state.error) {
        entries.push({
          key: `slot|${key}`,
          taskId,
          target,
          reason: { kind: "refused", code: state.error },
          text: JSON.stringify(state.value ?? null),
          retry: () => void session.retry(key),
          busy: state.saving,
          discard: () => session.discard(key),
          ...(!here && { open: openOf(target) }),
        });
      } else if (state.conflict && !here) {
        entries.push({
          key: `slot|${key}`,
          taskId,
          target,
          reason: { kind: "conflict" },
          open: openOf(target),
        });
      }
    }
    return entries;
  }, [
    canWrite,
    slotInfos,
    syncState,
    slots,
    series?.id,
    item.assetId,
    sync,
    session,
    onOpenItem,
    others,
  ]);
  useEffect(() => board.set(unsaved), [board, unsaved]);
  useEffect(() => () => board.set([]), [board]);

  const levelName: Record<SectionLevel, string> = {
    patient: intl.formatMessage(messages.patient),
    study: intl.formatMessage(messages.study),
    series: intl.formatMessage(messages.series),
    asset: intl.formatMessage(messages.image),
  };
  const assetIndex = assetList.findIndex(({ row }) => row.id === item.assetId);
  const heading = (section: Section): ReactNode => {
    if (section.level === "patient")
      return `${levelName.patient} ${item.patient?.meta.pseudonym ?? ""}`;
    if (section.level === "study") {
      const meta = item.study?.meta;
      return [levelName.study, meta?.label ?? meta?.timepoint, meta?.date]
        .filter(Boolean)
        .join(" · ");
    }
    if (section.level === "series") {
      return [levelName.series, item.series?.meta.description].filter(Boolean).join(" · ");
    }
    return assetIndex >= 0 && assetList.length > 1
      ? intl.formatMessage(imageLabel, { n: assetIndex + 1, total: assetList.length })
      : levelName.asset;
  };

  // Authors by their profile name, else their email; those not listed get a number, in the order
  // they appear.
  const names = useMemo(() => readerNames(members.data ?? []), [members.data]);
  const readers = useMemo(() => {
    const numbers = new Map<string, number>();
    for (const { row } of annotations.data ?? []) {
      const actor = row.provenance.actor;
      if (
        actor.kind === "user" &&
        actor.id !== userId &&
        !row.consensus &&
        !isImported(row) &&
        !numbers.has(actor.id)
      ) {
        numbers.set(actor.id, numbers.size + 1);
      }
    }
    return numbers;
  }, [annotations.data, userId]);

  // Attachments: files stored under the section's target.
  const services = useMemo(
    (): AnnotationServices => ({
      download: (file: StoredFile) => downloadFile(project.id, file),
      ...(media && { media }),
      ...(signal && { signal }),
      ...(timeAxis && { timeAxis }),
    }),
    [project.id, media, signal, timeAxis],
  );
  const seriesId = item.series?.id;
  /** Where files stored on a section's target are filed (attachments, recordings). */
  const parentFor = (section: Section): AssetParent | undefined => {
    if (!editing) return undefined;
    const { id } = section.target;
    return section.level === "patient"
      ? { patientId: id }
      : section.level === "study"
        ? { studyId: id }
        : section.level === "series"
          ? { seriesId: id }
          : seriesId !== undefined
            ? { seriesId }
            : undefined;
  };
  const attachFor = (section: Section): ((file: File) => Promise<StoredFile>) | undefined => {
    const parent = parentFor(section);
    return parent && ((file: File) => attachFile(queryClient, project.id, parent, file));
  };
  // Nothing to pick on a series of one image once it is the one shown.
  const onlyImage = assetList.length === 1 && assetList[0]?.row.id === item.assetId;
  const imagePicker =
    series &&
    manifest &&
    hasAssetTasks(manifest, series.modality) &&
    assetList.length > 0 &&
    !onlyImage ? (
      <Select
        label={intl.formatMessage(messages.image)}
        selectedKey={item.assetId ?? null}
        onSelectionChange={(key) => key !== null && onAsset(String(key))}
        placeholder={intl.formatMessage(messages.chooseImage)}
        data-guide="task-image"
      >
        {assetList.map(({ row }, n) => (
          <SelectItem key={row.id} id={row.id}>
            {intl.formatMessage(imageLabel, { n: n + 1, total: assetList.length })}
          </SelectItem>
        ))}
      </Select>
    ) : null;
  const assetSection = sections.some((section) => section.level === "asset");

  // What stands in for the tasks until they can show: no manifest, an error, the wait.
  let pending: ReactNode;
  let waits = true;
  if (!manifest) {
    pending = (
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...messages.noManifest} />
      </p>
    );
  } else if (!patientId) {
    pending = null;
  } else if (annotations.isError && !unreachable) {
    pending = (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, annotations.error)}
      </p>
    );
  } else if (!ready) {
    pending = (
      <p role="status" className="text-sm text-fg-muted" data-guide="tasks-loading">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  } else if (sections.length === 0 && !imagePicker && seriesWithTasks.length > 0) {
    // A study shown in its grid: the tasks are on its series, each a press away.
    pending = (
      <div className="flex flex-col gap-2" data-guide="series-tasks">
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.seriesTasks} />
        </p>
        <ul className="flex flex-col gap-1">
          {seriesWithTasks.map((series) => (
            <li key={series.id}>
              <Button
                variant="secondary"
                className="w-full justify-start"
                onPress={() => onOpenItem(series.id)}
                data-guide="series-tasks-open"
              >
                <span className="min-w-0 wrap-break-word">{series.name}</span>
              </Button>
            </li>
          ))}
        </ul>
      </div>
    );
  } else if (sections.length === 0 && !imagePicker) {
    pending = (
      <EmptyState
        size="compact"
        title={<FormattedMessage {...messages.noTasks} />}
        description={<FormattedMessage {...messages.noTasksNext} />}
        data-guide="no-tasks"
      />
    );
  } else {
    waits = false;
  }
  // The readers' submitted work, the corrections and the consensus (the side bar's Opinions).
  const opinionsBody =
    mode !== "opinions"
      ? null
      : waits || !manifest
        ? pending
        : sections.map((section) => (
            <OpinionsSection
              key={`${section.level}-${section.target.id}`}
              projectId={project.id}
              section={section}
              heading={heading(section)}
              annotations={annotations.data ?? []}
              registry={registry}
              userId={userId}
              names={names}
              importers={importers}
              readers={readers}
              canDecide={canDecide}
              canPublish={canPublish}
              taskName={(task) => nameOf(task.name, placeholder)}
              labelmaps={labelmaps}
              regionTasks={regionTasksFor}
              manifestVersion={manifest.manifestVersion}
              onRecorded={refresh}
            />
          ));
  // The reader's own answers: read-only outside annotation mode.
  const answersBody =
    waits || !manifest ? (
      pending
    ) : (
      <>
        {unreachable && (
          <p role="status" className="text-xs text-fg-muted" data-guide="tasks-offline">
            <FormattedMessage {...messages.offline} />
          </p>
        )}
        {sections.map((section) => (
          <AnnotateSection
            key={`${section.level}-${section.target.id}`}
            submission={submission}
            projectId={project.id}
            section={section}
            heading={heading(section)}
            slots={slots}
            session={session}
            registry={registry}
            context={context}
            userId={userId}
            canWrite={editing}
            viewing={canWrite && !annotating}
            leave={leave}
            {...(onRefused && { onRefused })}
            {...(shows && { shows })}
            onTasks={onTasks(sectionKey(section))}
            active={activeShape?.key ?? activeMask?.key ?? active?.key}
            onActivate={setFocused}
            onItemFocus={onItemFocus}
            onChange={change}
            onSubmitted={submitted}
            taskName={(task) => nameOf(task.name, placeholder)}
            shapes={shapes}
            toolKeys={toolKeys}
            misplaced={(task) => {
              const levels = needsLevel(task);
              return levels
                ? intl.formatMessage(misplacedMessage, {
                    level: taskLevelName(task.level),
                    needs: intl.formatList(levels.map(taskLevelName), { type: "disjunction" }),
                  })
                : null;
            }}
            area={(task) => areaCard(task, section)}
            assignedTo={(task) => others?.get(task.id)}
            labelmaps={labelmaps}
            annotations={annotations.data ?? []}
            importers={importers}
            parents={parents.filter((parent) => parent.targetId === section.target.id)}
            regionTasks={regionTasksFor}
            attach={attachFor(section)}
            recordParent={parentFor(section)}
            knownAnswers={knownAnswers}
          >
            {section.level === "asset" ? imagePicker : null}
          </AnnotateSection>
        ))}
        {imagePicker && !assetSection && (
          <div className="flex flex-col gap-2 border-t border-line pt-3">
            {imagePicker}
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.chooseImage} />
            </p>
          </div>
        )}
      </>
    );

  // On a desktop, what the panel shows beside its tasks is the side bar's: what is open, the
  // opinions, the history and the guidelines. On a phone the task sheet shows it all.
  const part = (id: string, node: ReactNode, padded = true) =>
    compact ? (
      node
    ) : (
      <RailPanel id={id}>
        {padded ? <div className="flex flex-col gap-3 p-3">{node}</div> : node}
      </RailPanel>
    );
  const onScreenTasks = sections.flatMap((section) => section.tasks);
  const history = onPreview &&
    !visitor &&
    manifest &&
    patientId &&
    ready &&
    !annotating &&
    !repeat &&
    mode === "annotate" && (
      <HistorySection
        projectId={project.id}
        userId={userId}
        item={{ patientId, studyId: opened.study?.id, seriesId: series?.id }}
        session={session}
        canWrite={canWrite}
        canSeeMembers={permissions.includes("usage.read")}
        taskName={(taskId) => {
          const task = manifest.tasks.find((each) => each.id === taskId);
          return task ? nameOf(task.name, placeholder) : taskId;
        }}
        answerTask={(taskId) => {
          const task = manifest.tasks.find((each) => each.id === taskId);
          if (!task || shapeTasks.has(taskId) || maskTasks.has(taskId)) return undefined;
          return { ...task, name: nameOf(task.name, placeholder) };
        }}
        registry={registry}
        previewing={previewing}
        onPreview={onPreview}
      />
    );

  // On a desktop (or in the pop-out window) the panel is annotation mode's work column: its
  // header, then the tasks, edge to edge, one at a time, between it and the foot. In view mode the
  // side bar's Answers shows them, read-only, as a list of cards. On a phone the panel's parts are
  // padded, in the sheet.
  const column = !compact;
  const inColumn = annotating || !patientId;
  const header = (
    <TaskSwitcher pages={itemPages} current={drawing ? page : undefined} onChange={turnTo} />
  );
  const answers = (
    <ProcessorNamesProvider projectId={project.id}>
      {compact ? (
        mode === "opinions" ? (
          opinionsBody
        ) : (
          answersBody
        )
      ) : (
        <>
          {/* The same node, moved and never remounted: the sections' submission on leaving
              annotation mode goes on. */}
          <RailPanel id="answers" here={inColumn}>
            {!inColumn && header}
            <div className={drawing ? "flex flex-col" : "flex flex-col gap-3 p-3"}>
              {answersBody}
            </div>
          </RailPanel>
          <RailPanel id="opinions">
            <div className="flex flex-col gap-3 p-3">{opinionsBody}</div>
          </RailPanel>
        </>
      )}
    </ProcessorNamesProvider>
  );
  return (
    <AnnotationServicesContext.Provider value={services}>
      <div
        className={cn("flex flex-col", column ? "min-h-0 flex-1" : "flex-1 gap-3 p-3")}
        data-guide="task-panel"
      >
        {DIGITS.slice(0, activeCount).map((digit, index) => (
          <DigitShortcut
            key={digit}
            digit={digit}
            label={intl.formatMessage(activeShape || activeMask ? labelShortcut : optionShortcut, {
              n: index + 1,
              task: activeName,
            })}
            run={() => pick(index)}
          />
        ))}
        {drawing && (
          <TaskTools
            brush={
              brushTarget && {
                mode: labelmaps.tool ? labelmaps.brush.mode : null,
                ...(!labelmaps.geometryOf(brushTarget.target) && {
                  note: intl.formatMessage(messages.nothingToPaintOn),
                }),
              }
            }
            // The toolbar's tools choose a mode, radio-like: pressing the armed one keeps it
            // (a label picked first arms the brush; Escape or the key puts it down).
            onBrush={(mode) => {
              if (labelmaps.tool && labelmaps.brush.mode === mode) return;
              brushShortcut(mode)?.run();
            }}
            interpolate={
              interpolates
                ? interpolate
                : intl.formatMessage(
                    brushTarget && brushTarget.task.level !== "series"
                      ? messages.interpolateNeedsSeries
                      : messages.interpolateNeedsLabel,
                  )
            }
            shapeKinds={TOOL_KINDS.flatMap((kind) => {
              const target = toolTask(kind);
              return target ? [{ kind, armed: shapes.tool?.taskId === target.task.id }] : [];
            })}
            onShape={(kind) => toolShortcut(kind)?.run()}
            magnetic={magneticTarget ? magnetic : undefined}
            onMagnetic={toggleMagnetic}
            smart={
              smartTarget
                ? { armed: smartTask !== undefined, ...(smartNote && { note: smartNote }) }
                : null
            }
            onSmart={toggleSmart}
            paintOver={paintOver}
            onPaintOver={togglePaintOver}
          />
        )}
        {part("info", summary, false)}
        {/* The column's header: the task on screen, chosen here (the top bar names the item). */}
        {column ? inColumn && header : drawing && page && header}
        {annotating && [...(others?.values() ?? [])].includes("folder") && folderNotice}
        {compact && (canDecide || opinions) && !annotating && (
          <ToggleButtonGroup
            label={intl.formatMessage(messages.mode)}
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[mode]}
            onSelectionChange={(keys) => {
              const [key] = [...keys];
              if (key === "annotate" || key === "opinions") onModeChange(key);
            }}
            data-guide="task-mode"
          >
            <ToggleButton id="annotate">
              <FormattedMessage {...messages.answers} />
            </ToggleButton>
            <ToggleButton id="opinions" data-guide="task-mode-review">
              <FormattedMessage {...messages.opinions} />
            </ToggleButton>
          </ToggleButtonGroup>
        )}
        {/* The same elements in every mode (only their classes change): the answers below must
            never remount when annotation mode ends, or their explicit submission would not run. */}
        <div
          className={column ? "flex min-h-0 flex-1 flex-col overflow-y-auto" : "contents"}
          data-guide="task-scroll"
        >
          {canWrite && (
            <div className={column ? "px-3 pt-2 empty:hidden" : "contents"}>
              <DeviceDraftsNotice device={session.device} />
            </div>
          )}
          {answers}
        </div>
        {history && part("history", history, false)}
        {manifest &&
          part(
            "guidelines",
            <TaskGuidelines
              manifest={manifest}
              tasks={onScreenTasks}
              current={drawing ? page?.taskId : undefined}
              registry={registry}
              projectId={project.id}
              taskName={(task) => nameOf(task.name, placeholder)}
            />,
          )}
        {/* The way on, pinned at the column's foot. */}
        {drawing && (ready || !patientId) && (pages.length > 0 || nextItem) && (
          <TaskFooter
            pages={pages}
            current={page}
            onNext={turnTo}
            nextItem={
              nextItem
                ? (hidden, missing) =>
                    // Nothing of the reader's on a patient of somebody else's folder.
                    nextItem(
                      hidden,
                      submission === "explicit" && pages.some((each) => !each.others),
                      missing,
                    )
                : () => null
            }
            status={footerStatus}
          />
        )}
      </div>
    </AnnotationServicesContext.Provider>
  );
}

const SHAPE_ICONS = SHAPE_KIND_ICONS;

/** A key as the tooltips show it: `shift+l` is `Shift+L`. */
const keyText = (keys: string) =>
  keys
    .split("+")
    .map((part) =>
      part.length === 1 ? part.toUpperCase() : part[0]?.toUpperCase() + part.slice(1),
    )
    .join("+");

/**
 * The current task's tools in the viewer toolbar (annotation mode), as icons in the toolbar's
 * annotate section: the brush modes of its labelmap (and interpolation), its drawing tool, and
 * smart segment when it offers it. Each works as its key does: pressed again, it puts the tool
 * down. Another task's tools come with that task.
 */
function TaskTools({
  brush,
  onBrush,
  interpolate,
  shapeKinds,
  onShape,
  magnetic,
  onMagnetic,
  smart,
  onSmart,
  paintOver,
  onPaintOver,
}: {
  /**
   * The brush of the current labelmap task (its armed mode, if armed), if any, and why it cannot
   * paint, when it cannot: its card says more.
   */
  brush: { mode: keyof typeof MODE_KEYS | null; note?: string } | undefined;
  onBrush: (mode: keyof typeof MODE_KEYS) => void;
  /** Fills the slices between the armed label's painted ones; why it cannot, when it cannot. */
  interpolate: (() => void) | string;
  shapeKinds: readonly { kind: ShapeKind; armed: boolean }[];
  onShape: (kind: ShapeKind) => void;
  /** "Magnetic" of the outline tool's redraw strokes, when the task on screen draws outlines. */
  magnetic: boolean | undefined;
  onMagnetic: () => void;
  /**
   * Smart segment, armed or not, and, when its processor has gone silent, since when; null when
   * the current task does not offer it.
   */
  smart: { armed: boolean; note?: string } | null;
  onSmart: () => void;
  /** "Paint over other classes" of the brush's task, when there is a brush. */
  paintOver: { on: boolean; locked: boolean } | undefined;
  onPaintOver: () => void;
}) {
  const intl = useIntl();
  return (
    <>
      {brush && (
        <ToolbarGroup
          label={intl.formatMessage(messages.paintGroup)}
          section="annotate"
          data-guide="palette-tools"
        >
          {(Object.keys(MODE_KEYS) as (keyof typeof MODE_KEYS)[]).map((mode) => (
            <ToolButton
              key={mode}
              icon={BRUSH_ICONS[mode]}
              label={intl.formatMessage(modeMessages[mode])}
              keys={keyText(MODE_KEYS[mode])}
              {...(brush.note !== undefined && { note: brush.note, isDisabled: true })}
              isSelected={brush.mode === mode}
              onChange={() => onBrush(mode)}
              data-guide={`palette-brush-${mode}`}
            />
          ))}
          <ToolAction
            icon={Layers}
            label={intl.formatMessage(messages.interpolate)}
            note={
              typeof interpolate === "string"
                ? interpolate
                : intl.formatMessage(messages.interpolateNote)
            }
            keys={INTERPOLATE_KEY.toUpperCase()}
            isDisabled={typeof interpolate === "string"}
            onPress={() => {
              if (typeof interpolate === "function") interpolate();
            }}
            data-guide="palette-interpolate"
          />
          {paintOver && (
            // Icon only (the workspace has no text labels): the icon and the pressed style say
            // whether it replaces other classes, the tooltip says it in words.
            <ToolButton
              icon={paintOver.on ? Replace : ShieldCheck}
              label={intl.formatMessage(messages.paintOver)}
              {...(!paintOver.locked && { keys: keyText(PAINT_OVER_KEY) })}
              note={[
                intl.formatMessage(paintOver.on ? messages.paintOverOn : messages.paintOverOff),
                ...(paintOver.locked ? [intl.formatMessage(messages.paintOverLocked)] : []),
              ].join(" ")}
              isSelected={paintOver.on}
              isDisabled={paintOver.locked}
              onChange={onPaintOver}
              data-guide="palette-paint-over"
            />
          )}
        </ToolbarGroup>
      )}
      {shapeKinds.length > 0 && (
        <ToolbarGroup
          label={intl.formatMessage(messages.drawGroup)}
          section="annotate"
          data-guide="palette-shapes"
        >
          {shapeKinds.map(({ kind, armed }) => (
            <ToolButton
              key={kind}
              icon={SHAPE_ICONS[kind]}
              label={intl.formatMessage(toolMessages[kind])}
              keys={keyText(TOOL_KEYS[kind])}
              // The outline tool's two gestures are not in its icon: the tooltip says them.
              {...(kind === "polygon" && { note: intl.formatMessage(messages.outlineNote) })}
              isSelected={armed}
              onChange={() => onShape(kind)}
              data-guide={`palette-tool-${kind}`}
            />
          ))}
          {magnetic !== undefined && (
            <ToolButton
              icon={Magnet}
              label={intl.formatMessage(messages.magnetic)}
              keys={keyText(MAGNETIC_KEY)}
              note={intl.formatMessage(magnetic ? messages.magneticOn : messages.magneticOff)}
              isSelected={magnetic}
              onChange={onMagnetic}
              data-guide="palette-magnetic"
            />
          )}
        </ToolbarGroup>
      )}
      {smart && (
        <ToolbarGroup
          label={intl.formatMessage(messages.aiGroup)}
          section="annotate"
          data-guide="palette-ai"
        >
          <ToolButton
            icon={WandSparkles}
            label={intl.formatMessage(smartSegmentMessages.tool)}
            keys={SMART_SEGMENT_KEY.toUpperCase()}
            {...(smart.note && { note: smart.note })}
            isSelected={smart.armed}
            onChange={onSmart}
            data-guide="palette-smart-segment"
          />
        </ToolbarGroup>
      )}
    </>
  );
}
