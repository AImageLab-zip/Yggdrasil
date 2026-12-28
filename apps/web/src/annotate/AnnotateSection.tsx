/**
 * One target of the open item in the task panel: its tasks rendered with `FieldRenderer`, each
 * with, when a save met another version, the choice between the two. Where the answers stand on
 * the server is the workspace's sync cloud's (spec §12); in a project with explicit submission,
 * leaving annotation mode submits the section's answers (spec §6).
 */

import { useQuery } from "@tanstack/react-query";
import {
  AnnotationServicesContext,
  type PluginRegistry,
  type StoredFile,
  useAnnotationServices,
} from "@yggdrasil/plugin-api";
import type { Name, Task, Text, ValueTextBody } from "@yggdrasil/specs";
import { Button, cn } from "@yggdrasil/ui";
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { type FieldContext, isInvalid, resolveFields } from "../fields/check.ts";
import { FieldRenderer } from "../fields/FieldRenderer.tsx";
import type { AssetParent } from "../upload/sealing.ts";
import { setAcceptNoticeRead, useAcceptNoticeRead } from "./acceptNotice.ts";
import { itemStagesQuery, type OpenedAnnotation } from "./api.ts";
import type { AssignedTo } from "./assigned.ts";
import { answersMask, maskComplete, masksComplete, shapesDone } from "./completion.ts";
import { DictationPanel } from "./DictationPanel.tsx";
import { useDismissedProposals } from "./dismissed.ts";
import { LabelmapTaskField } from "./LabelmapTaskField.tsx";
import type { WorkspaceLabelmaps } from "./labelmaps.ts";
import type { LeaveHooks } from "./leave.ts";
import { ImportedAnswers, importedAnswers } from "./Origin.tsx";
import { PanelNote, PanelSection } from "./PanelSection.tsx";
import {
  correctable,
  derivesAny,
  jobFrames,
  othersWork,
  Proposals,
  processorAnswers,
  processorProposals,
} from "./Proposals.tsx";
import { missingRegions, regionContext, regionFields } from "./regions.ts";
import { ShapeTaskField, shapeNames } from "./ShapeTaskField.tsx";
import { SmartSegment } from "./SmartSegment.tsx";
import {
  type AnnotationSession,
  editable,
  frameKey,
  type SlotState,
  slotKey,
  withdrawable,
} from "./session.ts";
import { labelOf, type ShapeTask, type WorkspaceShapes } from "./shapes.ts";
import { keyOf, type RegionParent, type RegionSection, readingIn, type Section } from "./tasks.ts";

const acceptNotice = defineMessage<{ count: number }>({
  id: "annotate.acceptNotice",
  defaultMessage:
    "{count, plural, one {Submitting accepts the outline you leave as it is: it becomes part of your answer.} other {Submitting accepts the # outlines you leave as they are: they become part of your answer.}} Change or relabel any that are wrong first.",
});
const acceptNoticeDismiss = defineMessage({
  id: "annotate.acceptNotice.dismiss",
  defaultMessage: "Got it",
});
const messages = defineMessages({
  recovered: {
    id: "annotate.recovered",
    defaultMessage: "Recovered unsynced changes.",
  },
  missing: { id: "annotate.missing", defaultMessage: "Answer the required tasks first." },
  readOnly: {
    id: "annotate.readOnly",
    defaultMessage: "View only.",
  },
  conflictChanged: {
    id: "annotate.conflict.changed",
    defaultMessage: "Changed elsewhere.",
  },
  conflictDeleted: {
    id: "annotate.conflict.deleted",
    defaultMessage: "Deleted elsewhere.",
  },
  forPeople: {
    id: "annotate.assigned.people",
    defaultMessage:
      "For the annotators assigned to this task. You can look at it, but not change it.",
  },
  forNobody: {
    id: "annotate.assigned.nobody",
    defaultMessage: "Nobody is assigned to this task yet. You can look at it, but not change it.",
  },
  keepMine: { id: "annotate.keepMine", defaultMessage: "Keep my answer" },
  useSaved: { id: "annotate.useSaved", defaultMessage: "Use server version" },
  savedVersion: { id: "annotate.savedVersion", defaultMessage: "Server version" },
  noSavedValue: { id: "annotate.noSavedValue", defaultMessage: "No server version." },
});

const knownAnswersMessage = defineMessage<{ tasks: string }>({
  id: "annotate.knownAnswers",
  defaultMessage: "Known answers for {tasks}: hidden from readers, used as reference.",
});

/** Manifest text as shown here: opened names, or a placeholder for one that could not be opened. */
const shown = (name: Name | Text) => (typeof name === "string" ? name : "…");

const missingRegion = defineMessage<{ task: string; shape: string }>({
  id: "annotate.missingRegion",
  defaultMessage: "Answer {task} for {shape} first.",
});
const frameMaskName = defineMessage<{ task: string; frame: number }>({
  id: "annotate.frameMask",
  defaultMessage: "{task}, frame {frame}",
});
const regionHeading = defineMessage<{ name: string }>({
  id: "annotate.regionHeading",
  defaultMessage: "{name}: region tasks",
});

const saveError = defineMessage<{ code: string }>({
  id: "annotate.saveError",
  defaultMessage: "Not synced ({code}).",
});

interface ConflictProps {
  state: SlotState;
  task: Task;
  registry: PluginRegistry;
  onResolve: (choice: "mine" | "theirs") => void;
}

/** The two versions of an answer, and the reader's choice between them. */
function ConflictCard({ state, task, registry, onResolve }: ConflictProps) {
  const intl = useIntl();
  const conflict = state.conflict;
  if (!conflict) return null;
  const text = {
    changed: messages.conflictChanged,
    deleted: messages.conflictDeleted,
  }[conflict.reason];
  const saved = conflict.server?.body;
  return (
    <fieldset
      className="flex flex-col gap-2 rounded-control border border-warn/40 bg-warn/10 p-2"
      data-guide="annotation-conflict"
    >
      <legend className="float-start text-sm">
        <FormattedMessage {...text} />
      </legend>
      {saved === undefined ? (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.noSavedValue} />
        </p>
      ) : (
        <FieldRenderer
          fields={[
            {
              ...task,
              id: `${task.id}-saved`,
              name: intl.formatMessage(messages.savedVersion),
              showIf: undefined,
              required: false,
            },
          ]}
          values={{ [`${task.id}-saved`]: saved }}
          onChange={() => {}}
          registry={registry}
          disabled
          density="compact"
        />
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onPress={() => onResolve("mine")} data-guide="keep-mine">
          <FormattedMessage {...messages.keepMine} />
        </Button>
        <Button onPress={() => onResolve("theirs")} data-guide="use-saved">
          <FormattedMessage {...messages.useSaved} />
        </Button>
      </div>
    </fieldset>
  );
}

/**
 * A shape source's label (name, colour and place in the task's label list) for the task panel's
 * rows, which list each author's shapes in label order, as the Shapes list does.
 */
function shapeLabelOf(entry: ShapeTask) {
  const labels = new Map(entry.labels.map((label, order) => [label.id, { label, order }]));
  return (item: OpenedAnnotation) => {
    const id = labelOf(entry, item.payload);
    const found = id === undefined ? undefined : labels.get(id);
    return (
      found && {
        name: typeof found.label.name === "string" ? found.label.name : "…",
        color: found.label.color,
        order: found.order,
      }
    );
  };
}

export interface AnnotateSectionProps {
  projectId: string;
  section: Section;
  heading: ReactNode;
  /** The slots of the session, by key. */
  slots: ReadonlyMap<string, SlotState>;
  session: AnnotationSession;
  registry: PluginRegistry;
  context: FieldContext;
  /** The reader: who corrects the readers' annotations of a correction stage. */
  userId: string;
  canWrite: boolean;
  /** The task number keys go to. */
  active: string | undefined;
  onActivate: (key: string) => void;
  /**
   * The item of a field's answer the reader is on, as its control reports it (plugin API 1.10.0),
   * by the field's key: the number keys apply to it.
   */
  onItemFocus?: (key: string, item: string | undefined) => void;
  /**
   * A field's new value; `derivedFrom` names a proposal, or the readers' annotation it corrects,
   * the value was taken from.
   */
  onChange: (key: string, task: Task, value: unknown, derivedFrom?: readonly string[]) => void;
  onSubmitted: () => void;
  taskName: (task: Task) => string;
  /** Geometry tasks, the armed tool and the reader's shapes. */
  shapes: WorkspaceShapes;
  /** The keys that arm geometry tasks' tools, by task ID. */
  toolKeys: ReadonlyMap<string, string>;
  /** Why nobody can do a task as it is set up, said in its card in place of its tools. */
  misplaced?: (task: Task) => string | null;
  /** What a drawn task's card says first about the area to annotate, if anything. */
  area?: (task: Task) => ReactNode;
  /** Who annotates a task that is not the reader's (`assigned.ts`): it shows read-only. */
  assignedTo?: (task: Task) => AssignedTo | undefined;
  /** Labelmap tasks, the brush and the reader's masks. */
  labelmaps: WorkspaceLabelmaps;
  /** The patient's annotations, opened (processor proposals, readers' annotations to correct). */
  annotations: readonly OpenedAnnotation[];
  /** The names, by member ID, of those who may have imported an annotation. */
  importers?: ReadonlyMap<string, string>;
  /** Rendered between the heading and the tasks (the image choice of an asset section). */
  children?: ReactNode;
  /** The reader's shapes and saved masks on the section's target. */
  parents?: readonly RegionParent[];
  /** The region-level tasks the panel renders for a geometry or labelmap task. */
  regionTasks?: (taskId: string) => readonly Task[];
  /** Stores a file attached on the section's target; none for readers who may not. */
  attach?: (file: File) => Promise<StoredFile>;
  /** Where dictation recordings on the section's target are filed. */
  recordParent?: AssetParent;
  /**
   * How answers become submitted (manifest `settings.submission`, spec §6): `auto` (the default)
   * submits each complete, valid answer as it saves; `explicit` submits when the reader leaves
   * annotation mode or the item (`leave`).
   */
  submission?: "auto" | "explicit";
  /** The reader may answer, outside annotation mode (spec §12): the panel says how, not this. */
  viewing?: boolean;
  /**
   * What leaving annotation mode or the item runs: with explicit submission, the section submits
   * what the reader answered (spec §6).
   */
  leave?: LeaveHooks;
  /** The submission on leaving did not go through, and the reader is in view mode: show why. */
  onRefused?: () => void;
  /** Tasks whose new answers of the reader's are known answers (an admin's, `knownAnswers`). */
  knownAnswers?: ReadonlySet<string>;
  /**
   * Annotation mode's task switcher: which of the section's tasks (by key) are on screen; the
   * others stay mounted, and saving, but hidden. Without it, every task shows.
   */
  shows?: (key: string) => boolean;
  /** Tells the panel the section's visible tasks and where each stands, when that changes. */
  onTasks?: (tasks: readonly TaskStatus[]) => void;
}

/** A visible task of a section, as the task switcher lists it. */
export interface TaskStatus {
  readonly key: string;
  readonly task: Task;
  /** Drawn on the image (shapes, masks), rather than answered in a form. */
  readonly drawing: boolean;
  readonly required: boolean;
  /**
   * Answered: a valid value; a shape or a mask, with the required region tasks on each of them
   * answered too.
   */
  readonly done: boolean;
  /** An answer of it, or on one of its shapes or masks, is invalid: the reader has to fix it. */
  readonly invalid: boolean;
  /** Only other people annotate it (`assigned.ts`): it is here to look at. */
  readonly others?: boolean;
}

const NO_NAMES: ReadonlyMap<string, string> = new Map();

export function AnnotateSection({
  projectId,
  section,
  heading,
  slots,
  session,
  registry,
  context,
  userId,
  canWrite,
  active,
  onActivate,
  onItemFocus,
  onChange,
  onSubmitted,
  taskName,
  shapes,
  toolKeys,
  misplaced,
  area,
  assignedTo = () => undefined,
  labelmaps,
  annotations,
  importers = NO_NAMES,
  children,
  parents = [],
  regionTasks = () => [],
  attach,
  recordParent,
  submission = "auto",
  viewing = false,
  leave,
  onRefused,
  knownAnswers,
  shows,
  onTasks,
}: AnnotateSectionProps) {
  const intl = useIntl();
  // In a folder with names, the server says who corrects this item.
  const corrected = section.tasks.some((task) => task.correction);
  const stages = useQuery({
    ...itemStagesQuery(projectId, section.target.id),
    enabled: corrected && (canWrite || viewing),
  });
  const stageOf = (task: Task, targetId: string) =>
    stages.data?.find((stage) => stage.task === task.id && stage.targetId === targetId);
  const dismissed = useDismissedProposals(projectId);
  /** The answers of readable proposals the reader has not dismissed. */
  const proposedAnswers = (proposals: readonly OpenedAnnotation[]) =>
    proposals.flatMap(({ row, body }) =>
      body === undefined || dismissed.ids.has(row.id) ? [] : [body],
    );
  // The panel's services, with file storage on this section's target.
  const outer = useAnnotationServices();
  const services = useMemo(() => ({ ...outer, attach }), [outer, attach]);
  const [showMissing, setShowMissing] = useState(false);
  // Masks not saved yet: their strokes are saved before the section is submitted.
  const { store } = labelmaps;
  useSyncExternalStore(store.subscribe, store.getVersion);
  /** Whether a slot of a task here is of the reading on screen (a second, in a repeat). */
  const inReading = (state: SlotState, task: Task) =>
    (state.info.reading ?? 1) === readingIn(section, task);
  /** A video's frames' masks of a task here: one slot per frame. */
  const framesOf = (task: Task) =>
    [...slots].filter(
      ([, state]) =>
        state.info.frame !== undefined &&
        state.info.taskId === task.id &&
        state.info.target.id === section.target.id &&
        inReading(state, task),
    );
  const isFramed = (task: Task) => section.frames?.has(task.id) === true;
  const maskKeys = section.tasks
    .filter((task) => labelmaps.tasks.has(task.id))
    .flatMap((task) =>
      isFramed(task) ? framesOf(task).map(([key]) => key) : [keyOf(section, task)],
    );
  const maskStates = maskKeys.map((key) => store.state(key));
  const masks = maskStates.some((m) => m?.saving)
    ? "saving"
    : maskStates.some((m) => m?.dirty)
      ? "unsaved"
      : null;
  const maskError = maskStates.find((m) => m?.error)?.error;
  const [queued, setQueued] = useState(false);
  // A submission under way: leaving again does not start another.
  const submitting = useRef(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  /** The reader's live shapes of a geometry task on the section's target. */
  const shapesOf = (task: Task) =>
    [...slots].filter(
      ([, state]) =>
        state.info.shape !== undefined &&
        state.info.taskId === task.id &&
        state.info.target.id === section.target.id &&
        inReading(state, task) &&
        state.value !== undefined,
    );
  const isShape = (task: Task) => shapes.tasks.has(task.id);
  /** The task's shapes as its list shows them: the reader's, and the ground truth left as it is. */
  const listedOf = (task: Task) => shapes.listed(task.id, section.target.id, shapesOf(task));
  // Tasks built on any annotation (`derivesAny`): the ground truth the reader leaves as it is,
  // they accept by submitting, as copies of theirs (`acceptGroundTruth`).
  const acceptable = (task: Task) =>
    canWrite && isShape(task) && derivesAny(task) && !assignedTo(task)
      ? shapes.groundTruthLeft([task.id], section.target.id)
      : [];
  /** Every slot of a task here: its answer, or its shapes. */
  const slotsOfTask = (task: Task): (readonly [string, SlotState])[] => {
    if (isShape(task)) return shapesOf(task);
    if (isFramed(task)) return framesOf(task);
    const key = keyOf(section, task);
    const state = slots.get(key);
    return state ? [[key, state]] : [];
  };
  // Region answers on the reader's shapes and masks here, of the tasks they show (show-if).
  const regionSlots = parents.flatMap((parent) =>
    regionFields(regionTasks(parent.taskId), slots, parent, registry, context)
      .filter(({ visible }) => visible)
      .flatMap(({ field }): (readonly [string, SlotState])[] => {
        const key = slotKey(field.id, parent.id);
        const state = slots.get(key);
        return state ? [[key, state]] : [];
      }),
  );
  // Region answers hidden by show-if: their drafts are withdrawn when the section is submitted.
  const hiddenRegionSlots = parents.flatMap((parent) =>
    regionFields(regionTasks(parent.taskId), slots, parent, registry, context)
      .filter(({ visible }) => !visible)
      .flatMap(({ field }): (readonly [string, SlotState])[] => {
        const key = slotKey(field.id, parent.id);
        const state = slots.get(key);
        return state ? [[key, state]] : [];
      }),
  );
  const missing = missingRegions(regionTasks, registry, slots, parents, context).filter(
    ({ task }) => !assignedTo(task),
  );
  const states = [
    ...section.tasks.flatMap((task) => slotsOfTask(task).map(([, state]) => state)),
    ...regionSlots.map(([, state]) => state),
  ];
  /** Whether a mask of `task` is an answer (an empty one, only where that counts as one). */
  const answersOf = (task: Task, value: unknown) => {
    const mask = labelmaps.tasks.get(task.id);
    return mask !== undefined && answersMask(mask, value);
  };
  // A geometry task is answered once it has a shape, or ground truth that submitting accepts: its
  // first one stands for it.
  const values = Object.fromEntries(
    section.tasks.map((task) => [
      task.id,
      isShape(task)
        ? (
            (shapesOf(task)[0]?.[1].value ?? acceptable(task)[0]?.payload) as
              | { body?: unknown }
              | undefined
          )?.body
        : isFramed(task)
          ? framesOf(task).find(([, state]) => answersOf(task, state.value))?.[1].value
          : slots.get(keyOf(section, task))?.value,
    ]),
  );
  const resolved = resolveFields(section.tasks, values, registry, context);
  const visible = resolved.filter((field) => field.visible);
  const knownTasks = visible
    .map(({ field }) => field as Task)
    .filter((task) => knownAnswers?.has(task.id));
  // A task of a type this app cannot show (a catalog plugin not loaded; withdrawn built-in types
  // never reach the panel, `sectionsOf`) is not the reader's to answer: it neither blocks Submit nor counts as unanswered.
  const answerable = visible.filter(({ problem }) => problem?.code !== "config");
  // Shapes and masks first: a region answer's annotation must be on the server before it.
  const toSubmit = [
    ...visible.flatMap(({ field }) => slotsOfTask(field as Task)),
    ...regionSlots,
  ].filter(
    ([, state]) =>
      state.value !== undefined &&
      editable(state) &&
      (state.dirty || state.server?.status === "draft"),
  );
  // Drafts of tasks hidden by show-if (spec §6: hidden tasks are unanswered): submitting the
  // section deletes them, so no draft of a question the reader was not asked stays behind.
  // Submitted annotations stay; masks stay with their labelmap store.
  const toWithdraw = [
    ...resolved
      .filter(({ visible, field }) => !visible && !labelmaps.tasks.has(field.id))
      .flatMap(({ field }) => slotsOfTask(field as Task)),
    ...hiddenRegionSlots,
  ]
    .filter(([, state]) => state.value !== undefined && withdrawable(state))
    .map(([key]) => key);
  const accepting = visible.flatMap(({ field }) => acceptable(field as Task));
  const acceptNoticeRead = useAcceptNoticeRead();
  const recovered = states.some((state) => state.recovered);
  const done = (state: SlotState | undefined) => state?.server?.status === "submitted";
  /** What the reader calls a shape or mask: its list name ("Lesion 2"), or its task's name. */
  const parentNames = new Map<string, string>();
  for (const task of section.tasks) {
    const entry = shapes.tasks.get(task.id);
    if (entry) {
      for (const [key, name] of shapeNames(intl, entry, listedOf(task), shown)) {
        parentNames.set(key, name);
      }
    } else if (isFramed(task)) {
      for (const [key, state] of framesOf(task)) {
        parentNames.set(
          key,
          intl.formatMessage(frameMaskName, {
            task: taskName(task),
            frame: (state.info.frame ?? 0) + 1,
          }),
        );
      }
    } else if (labelmaps.tasks.has(task.id)) {
      parentNames.set(keyOf(section, task), taskName(task));
    }
  }

  /**
   * Auto submission (spec §6): which of the section's slots hold a complete answer. A form task's
   * answer is complete when it is given and valid (no problem: required, bounds, the type's
   * rules); a shape or a video frame's mask once it exists; a mask once saved with each label its
   * task needs painted (`maskComplete`: erasing one makes it a draft again); a region answer when
   * given and valid. Tasks hidden by show-if are never complete, so their answers stay drafts.
   */
  const auto = submission === "auto";
  const ready = new Set<string>();
  if (auto) {
    for (const { field, problem } of answerable) {
      const task = field as Task;
      const form = !isShape(task) && !isFramed(task) && !labelmaps.tasks.has(task.id);
      if (form && problem) continue;
      const mask = labelmaps.tasks.get(task.id);
      for (const [key, state] of slotsOfTask(task)) {
        if (state.value === undefined) continue;
        if (mask && !(isFramed(task) ? answersMask : maskComplete)(mask, state.value)) continue;
        ready.add(key);
      }
    }
    for (const parent of parents) {
      for (const { field, visible, problem } of regionFields(
        regionTasks(parent.taskId),
        slots,
        parent,
        registry,
        context,
      )) {
        const key = slotKey(field.id, parent.id);
        if (visible && !problem && slots.get(key)?.value !== undefined) ready.add(key);
      }
    }
  }
  const ownKeys = [
    ...section.tasks.flatMap((task) => slotsOfTask(task).map(([key]) => key)),
    ...regionSlots.map(([key]) => key),
  ];
  // The session decides each save's status from this (`autoSubmits`); a saved draft that is
  // complete now is submitted at once.
  const promote = [...ready].filter((key) => {
    const state = slots.get(key);
    return state?.server?.status === "draft" && !state.dirty && !state.saving && editable(state);
  });
  const readyKey = [...ready].sort().join("|");
  useEffect(() => {
    for (const key of ownKeys) session.markComplete(key, ready.has(key));
  }, [readyKey, ownKeys.join("|")]);
  const promoteKey = promote.join("|");
  useEffect(() => {
    if (!auto || !canWrite || promote.length === 0) return;
    session.submit(promote).catch(() => {
      // A failed submission stays a draft; the slot says why, and the next save tries again.
    });
  }, [promoteKey]);
  // The switcher's view of the section: its visible tasks, drawn or answered, and which are done
  // (a geometry task once each label has a shape, masks once they hold each label needed, and
  // both once nothing is missing on them: their region tasks).
  const statuses = answerable.map(({ field, problem, required }): TaskStatus => {
    const task = field as Task;
    const shape = shapes.tasks.get(task.id);
    const mask = labelmaps.tasks.get(task.id);
    const valuesOf = (own: readonly (readonly [string, SlotState])[]) =>
      own.map(([, state]) => state.value);
    const regions = missing.filter(({ parent }) => parent.taskId === task.id);
    const answered = shape
      ? shapesDone(shape, [
          ...valuesOf(shapesOf(task)),
          // The ground truth the reader accepts as it is by submitting counts as answered.
          ...accepting
            .filter(({ row }) => row.task.split("@")[0] === task.id)
            .map(({ payload }) => payload),
        ])
      : mask
        ? masksComplete(mask, valuesOf(slotsOfTask(task)))
        : values[task.id] !== undefined && !problem;
    return {
      key: keyOf(section, task),
      task,
      drawing: shape !== undefined || mask !== undefined,
      required: required && !assignedTo(task),
      done: answered && regions.length === 0,
      invalid: isInvalid(problem) || regions.some(({ invalid }) => invalid),
      others: assignedTo(task) !== undefined,
    };
  });
  const statusKey = statuses
    .map(
      ({ key, done, required, invalid, others }) =>
        `${key}:${done ? 1 : 0}${required ? 1 : 0}${invalid ? 1 : 0}${others ? 1 : 0}`,
    )
    .join("|");
  const report = useRef(onTasks);
  report.current = onTasks;
  useEffect(() => report.current?.(statuses), [statusKey]);
  const hide = (key: string) => (shows ? !shows(key) : undefined);
  const sectionHidden = shows ? !statuses.some(({ key }) => shows(key)) : false;

  // A save that submitted an answer: others' opinions may show now (independent tasks).
  const submittedCount = states.filter((state) => done(state)).length;
  const [seenSubmitted, setSeenSubmitted] = useState(submittedCount);
  useEffect(() => {
    if (auto && submittedCount > seenSubmitted) onSubmitted();
    setSeenSubmitted(submittedCount);
  }, [submittedCount]);

  const submit = async () => {
    setSubmitError(null);
    if (masks) {
      // Submitted once the masks are saved (the effect below).
      setQueued(true);
      void store.flush(maskKeys);
      return;
    }
    if (answerable.some(({ field, problem }) => problem && !assignedTo(field as Task))) {
      setShowMissing(true);
      setSubmitError(intl.formatMessage(messages.missing));
      return;
    }
    const [first] = missing;
    if (first) {
      // Named, and its shape selected so its region tasks show.
      setShowMissing(true);
      if (shapes.tasks.has(first.parent.taskId)) shapes.select(first.parent.key);
      setSubmitError(
        intl.formatMessage(missingRegion, {
          task: taskName(first.task),
          shape: parentNames.get(first.parent.key) ?? "",
        }),
      );
      return;
    }
    if (submitting.current) return;
    submitting.current = true;
    try {
      const accepted = shapes.acceptGroundTruth(accepting);
      await session.submit([...toSubmit.map(([key]) => key), ...accepted]);
      await session.withdraw(toWithdraw);
      onSubmitted();
    } catch (error) {
      const code = error instanceof Error && "kind" in error ? String(error.kind) : "error";
      setSubmitError(intl.formatMessage(saveError, { code }));
    } finally {
      submitting.current = false;
    }
  };

  // Explicit submission: leaving submits what there is to submit (a mask is saved first).
  const leaving = useRef<() => void>(() => {});
  leaving.current = () => {
    if (toSubmit.length > 0 || toWithdraw.length > 0 || accepting.length > 0 || masks !== null) {
      void submit();
    }
  };
  useEffect(() => {
    if (auto || !leave) return;
    return leave.add(() => leaving.current());
  }, [auto, leave]);
  const refused = viewing === true && submitError !== null;
  useEffect(() => {
    if (refused) onRefused?.();
  }, [refused]);

  useEffect(() => {
    if (!queued) return;
    if (maskError) {
      setQueued(false);
      setSubmitError(intl.formatMessage(saveError, { code: maskError }));
    } else if (!masks) {
      setQueued(false);
      void submit();
    }
  }, [queued, masks, maskError]);

  /**
   * A task's card in the panel: bordered and spaced apart from the next, so it is plain where one
   * annotation ends and the next starts; the task the number keys go to is outlined. With the
   * switcher, which shows one drawn task at a time, the card is the panel itself.
   */
  const taskCard = (isActive: boolean) =>
    shows
      ? // One task at a time (the switcher): the panel is its card, its sections edge to edge.
        "relative flex flex-col"
      : cn(
          "relative flex flex-col gap-2 rounded-panel border bg-surface p-3",
          isActive ? "border-line-strong" : "border-line",
        );

  /**
   * A drawn task's card (shapes, a mask): its sections edge to edge, the task named in the first
   * one's heading; with the switcher, the panel itself.
   */
  const drawnCard = (isActive: boolean) =>
    shows
      ? "relative flex flex-col"
      : cn(
          "relative flex flex-col overflow-hidden rounded-panel border bg-surface [&>*:last-child]:border-b-0",
          isActive ? "border-line-strong" : "border-line",
        );

  /** The line on a task other people annotate: who it is for (a folder's names: `TaskPanel`). */
  const assignedNote = (task: Task) => {
    const to = canWrite || viewing ? assignedTo(task) : undefined;
    return to && to !== "folder"
      ? intl.formatMessage(to === "people" ? messages.forPeople : messages.forNobody)
      : undefined;
  };

  /** A task answered as a field: its value, proposals, what it corrects and its conflict. */
  const fieldBlock = (
    key: string,
    task: Task,
    values: Readonly<Record<string, unknown>>,
    context: FieldContext,
    targetId: string,
    nested = false,
  ): ReactNode => {
    const state = slots.get(key);
    const note = assignedNote(task);
    const mine = canWrite && !assignedTo(task);
    const writable = mine && !!state && editable(state);
    const hasKeys = registry.annotationType(task.type)?.numberKeys !== undefined;
    // The question the digits answer: it shows its keys, on a tint.
    const takesKeys = hasKeys && writable && active === key;
    /** The question, with what a dictation shows in it (`shown`, read-only while `busy`). */
    const field = (shown: unknown, busy: boolean, placeholder: string | undefined) => (
      <FieldRenderer
        fields={[task]}
        values={shown ? { ...values, [task.id]: shown } : values}
        onChange={(_, value) => onChange(key, task, value)}
        {...(onItemFocus && { onItemFocus: (_, item) => onItemFocus(key, item) })}
        // Processors' answers, marked on the question (the reader's dismissed ones left out).
        proposed={{
          [task.id]: proposedAnswers(processorAnswers(annotations, task.id, targetId)),
        }}
        {...(takesKeys && { takesKeys: task.id })}
        registry={registry}
        context={context}
        showMissing={showMissing}
        // Read-only while a take is under way: the text heard so far shows inside the box.
        disabled={!writable || busy}
        {...(placeholder !== undefined && { placeholders: { [task.id]: placeholder } })}
        // Outside annotation mode, and for members who cannot answer it: answers as text.
        asText={!mine}
        density="compact"
      />
    );
    return (
      <div
        key={key}
        hidden={nested ? undefined : hide(key)}
        className={
          nested
            ? cn(
                "flex flex-col gap-1.5 rounded-control border-s-2 ps-2",
                active === key ? "border-fg" : "border-transparent",
              )
            : shows
              ? // A question of the page: padded, ruled off from the next.
                cn(
                  "relative flex flex-col gap-2 border-b border-line px-3 py-3",
                  takesKeys && "bg-subtle",
                )
              : taskCard(active === key)
        }
        data-guide={`task-${task.id}`}
        data-active={active === key || undefined}
        onFocusCapture={() => hasKeys && onActivate(key)}
      >
        {note && (
          <p className="wrap-break-word text-xs text-fg-muted" data-guide="task-assigned">
            {note}
          </p>
        )}
        {task.type.startsWith("ygg.value.text@") ? (
          <DictationPanel
            task={task}
            value={values[task.id] as ValueTextBody | undefined}
            onChange={(body) => onChange(key, task, body)}
            canWrite={writable}
            projectId={projectId}
            parent={recordParent}
          >
            {({ shown, busy, placeholder }) => field(shown, busy, placeholder)}
          </DictationPanel>
        ) : (
          field(undefined, false, undefined)
        )}
        <ImportedAnswers
          task={task}
          items={importedAnswers(annotations, task.id, targetId)}
          registry={registry}
          names={importers}
          onUse={{
            enabled: writable,
            use: (item) => onChange(key, task, item.body, [item.row.id]),
          }}
        />
        <Proposals
          projectId={projectId}
          task={task}
          proposals={processorProposals(annotations, task.id, targetId)}
          registry={registry}
          withBodies
          canWrite={writable}
          onAdopt={(proposal) => onChange(key, task, proposal.body, [proposal.row.id])}
          compact={shows !== undefined && !nested}
        />
        {!nested && (
          <Proposals
            projectId={projectId}
            task={task}
            proposals={
              task.correction && stages.isLoading
                ? []
                : correctable(
                    annotations,
                    task,
                    targetId,
                    userId,
                    undefined,
                    stageOf(task, targetId),
                  )
            }
            registry={registry}
            withBodies
            correcting
            canWrite={writable}
            onAdopt={(reading) => onChange(key, task, reading.body, [reading.row.id])}
            compact={shows !== undefined}
          />
        )}
        {state?.conflict && (
          <ConflictCard
            state={state}
            task={task}
            registry={registry}
            onResolve={(choice) => session.resolve(key, choice)}
          />
        )}
      </div>
    );
  };

  /** A shape's or mask's region-level tasks, under it. */
  const regionBlock = (region: RegionSection | undefined): ReactNode => {
    if (!region) return null;
    const tasks = regionTasks(region.parent.taskId);
    if (tasks.length === 0) return null;
    const { id } = region.parent;
    const regionValues = Object.fromEntries(
      tasks.map((task) => [task.id, slots.get(slotKey(task.id, id))?.value]),
    );
    const inner = regionContext(context, region.parent);
    const name = parentNames.get(region.parent.key) ?? "";
    return (
      <section
        className="flex flex-col gap-2 border-t border-line pt-2"
        aria-label={intl.formatMessage(regionHeading, { name })}
        data-guide="region-tasks"
        data-parent={id}
      >
        <h4 className="text-xs font-semibold">{intl.formatMessage(regionHeading, { name })}</h4>
        {resolveFields(tasks, regionValues, registry, inner)
          .filter((field) => field.visible)
          .map(({ field }) =>
            fieldBlock(slotKey(field.id, id), field as Task, regionValues, inner, id, true),
          )}
      </section>
    );
  };
  const regionOfTask = (task: Task) =>
    section.regions?.find((region) => region.parent.taskId === task.id);

  return (
    <AnnotationServicesContext.Provider value={services}>
      <section
        hidden={sectionHidden}
        className={cn(
          "flex flex-col",
          shows ? "empty:hidden" : "gap-4 border-t border-line pt-3 first:border-t-0 first:pt-0",
        )}
        data-guide={`task-section-${section.level}`}
      >
        {/* The switcher names the task; an image's section still says which image it is. */}
        {!shows && <h3 className="text-sm font-semibold">{heading}</h3>}
        {shows && section.level === "asset" && (
          <h3 className="flex min-h-8.5 items-center py-1 wrap-break-word border-b border-line px-3 text-dense font-semibold">
            {heading}
          </h3>
        )}
        {children}
        {recovered && (
          <p
            role="status"
            className={
              shows ? "wrap-break-word px-3 py-1.5 text-xs text-info-fg" : "text-sm text-info-fg"
            }
            data-guide="draft-recovered"
          >
            <FormattedMessage {...messages.recovered} />
          </p>
        )}
        {!canWrite && !viewing && (
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.readOnly} />
          </p>
        )}
        {canWrite && knownTasks.length > 0 && (
          <p
            className={
              shows ? "wrap-break-word px-3 py-1.5 text-xs text-info-fg" : "text-sm text-info-fg"
            }
            title={intl.formatMessage(knownAnswersMessage, {
              tasks: intl.formatList(
                knownTasks.map((task) => taskName(task)),
                {
                  type: "conjunction",
                },
              ),
            })}
            data-guide="known-answers"
          >
            {intl.formatMessage(knownAnswersMessage, {
              tasks: intl.formatList(
                knownTasks.map((task) => taskName(task)),
                {
                  type: "conjunction",
                },
              ),
            })}
          </p>
        )}
        {visible.map(({ field, problem }) => {
          const task = field as Task;
          const key = keyOf(section, task);
          const why = misplaced?.(task);
          if (why) {
            return (
              <div key={key} hidden={hide(key)} data-guide={`task-${task.id}`}>
                <PanelSection title={taskName(task)}>
                  <PanelNote tone="warn" data-guide="task-misplaced">
                    {why}
                  </PanelNote>
                </PanelSection>
              </div>
            );
          }
          const note = assignedNote(task);
          const mine = canWrite && !assignedTo(task);
          const entry = shapes.tasks.get(task.id);
          if (entry) {
            return (
              <div
                key={key}
                hidden={hide(key)}
                className={drawnCard(active === key)}
                data-guide={`task-${task.id}`}
                data-active={active === key || undefined}
                onFocusCapture={() => onActivate(key)}
              >
                {area?.(task)}
                {note && <PanelNote data-guide="task-assigned">{note}</PanelNote>}
                <ShapeTaskField
                  projectId={projectId}
                  task={task}
                  target={section.target}
                  entry={entry}
                  listed={listedOf(task)}
                  shapes={shapes}
                  canWrite={mine}
                  missing={showMissing && problem?.code === "required"}
                  toolKey={toolKeys.get(task.id)}
                  active={active === key}
                  text={(name) => (typeof name === "string" ? name : "…")}
                  region={regionBlock(regionOfTask(task))}
                  {...(!shows && { heading: taskName(task) })}
                />
                {entry.type.shape.geometry === "Polygon" && (
                  <SmartSegment
                    task={task}
                    target={section.target}
                    labels={entry.labels}
                    kind="polygon"
                    canWrite={mine}
                    shown={!hide(key)}
                    text={(name) => (typeof name === "string" ? name : "…")}
                  />
                )}
                <ImportedAnswers
                  task={task}
                  // Without the shapes the reader deleted, as the list and the image are.
                  items={importedAnswers(annotations, task.id, section.target.id).filter(
                    ({ row }) => !dismissed.ids.has(row.id),
                  )}
                  registry={registry}
                  names={importers}
                />
                <Proposals
                  projectId={projectId}
                  task={task}
                  proposals={processorProposals(annotations, task.id, section.target.id)}
                  registry={registry}
                  withBodies
                  canWrite={mine}
                  onAdopt={(proposal) => shapes.adopt(proposal)}
                  onAdoptAll={(proposals) => shapes.adoptAll(proposals)}
                  shapeLabel={shapeLabelOf(entry)}
                  onShow={(proposal) => shapes.reveal(proposal)}
                  taken={shapes.taken}
                  compact
                />
                {derivesAny(task) && (
                  <Proposals
                    projectId={projectId}
                    task={task}
                    proposals={othersWork(annotations, task, section.target.id, userId)}
                    registry={registry}
                    withBodies
                    correcting
                    canWrite={mine}
                    onAdopt={(shape) => shapes.adopt(shape)}
                    onAdoptAll={(work) => shapes.adoptAll(work, { replace: true })}
                    shapeLabel={shapeLabelOf(entry)}
                    onShow={(shape) => shapes.reveal(shape)}
                    taken={shapes.taken}
                    compact
                  />
                )}
              </div>
            );
          }
          const mask = labelmaps.tasks.get(task.id);
          if (mask) {
            const frame = isFramed(task) ? (section.frames?.get(task.id) ?? null) : undefined;
            // A video's: the proposals and readings of the annotated frame on screen.
            const proposals =
              frame === null
                ? []
                : processorProposals(annotations, task.id, section.target.id, frame);
            const readings =
              frame === null || (task.correction && stages.isLoading)
                ? []
                : correctable(
                    annotations,
                    task,
                    section.target.id,
                    userId,
                    frame,
                    stageOf(task, section.target.id),
                  );
            return (
              <div
                key={key}
                hidden={hide(key)}
                className={drawnCard(active === key)}
                data-guide={`task-${task.id}`}
                data-active={active === key || undefined}
                onFocusCapture={() => onActivate(key)}
              >
                {area?.(task)}
                {note && <PanelNote data-guide="task-assigned">{note}</PanelNote>}
                <LabelmapTaskField
                  projectId={projectId}
                  task={task}
                  target={section.target}
                  entry={mask}
                  slotKey={key}
                  state={slots.get(key)}
                  labelmaps={labelmaps}
                  session={session}
                  canWrite={mine}
                  missing={showMissing && problem?.code === "required"}
                  active={active === key}
                  renderProposals={(extra) => (
                    <>
                      {frame !== null && (
                        <ImportedAnswers
                          task={task}
                          items={importedAnswers(annotations, task.id, section.target.id, frame)}
                          registry={registry}
                          names={importers}
                        />
                      )}
                      <Proposals
                        projectId={projectId}
                        task={task}
                        proposals={proposals}
                        registry={registry}
                        withBodies={false}
                        canWrite={mine}
                        onAdopt={() => {}}
                        compact
                        {...extra}
                      />
                      <Proposals
                        projectId={projectId}
                        task={task}
                        proposals={readings}
                        registry={registry}
                        withBodies={false}
                        correcting
                        canWrite={mine}
                        onAdopt={() => {}}
                        compact
                        {...extra}
                      />
                    </>
                  )}
                  text={(name) => (typeof name === "string" ? name : "…")}
                  {...(!shows && { heading: taskName(task) })}
                  {...(isFramed(task) && {
                    // A propagation's masks on every frame; Accept gives them to the frames
                    // the reader has no mask of yet (never replacing one they have).
                    jobFrames: (proposal: OpenedAnnotation) =>
                      jobFrames(annotations, proposal).map((item) => {
                        const at = item.row.frame ?? 0;
                        const frameSlot = frameKey(task.id, section.target.id, at);
                        const state = slots.get(frameSlot);
                        const free =
                          mine &&
                          state !== undefined &&
                          editable(state) &&
                          !labelmaps.holds(frameSlot);
                        return { frame: at, key: frameSlot, proposal: item, free };
                      }),
                    frame: section.frames?.get(task.id) ?? null,
                    // Frames with a mask: saved, or strokes not saved yet (not one emptied).
                    frames: framesOf(task)
                      .filter(([frameSlot]) => labelmaps.answered(frameSlot))
                      .map(([frameSlot, state]) => ({
                        frame: state.info.frame ?? 0,
                        key: frameSlot,
                      }))
                      .sort((a, b) => a.frame - b.frame),
                  })}
                />
                <SmartSegment
                  task={task}
                  target={section.target}
                  labels={mask.labels}
                  kind="labelmap"
                  canWrite={mine}
                  shown={!hide(key)}
                  text={(name) => (typeof name === "string" ? name : "…")}
                />
                {regionBlock(regionOfTask(task))}
              </div>
            );
          }
          return fieldBlock(key, task, values, context, section.target.id);
        })}
        {accepting.length > 0 && !acceptNoticeRead && (
          <div
            className={cn(
              "flex items-start gap-2 rounded-panel border border-line bg-surface text-fg",
              shows ? "mx-3 my-1.5 p-2 text-xs" : "p-3 text-sm",
            )}
            data-guide="accept-notice"
          >
            <p className="flex-1">
              {intl.formatMessage(acceptNotice, { count: accepting.length })}
            </p>
            <Button variant="ghost" onPress={setAcceptNoticeRead}>
              {intl.formatMessage(acceptNoticeDismiss)}
            </Button>
          </div>
        )}
        {submitError && (
          <p
            role="alert"
            className={shows ? "px-3 py-1.5 text-xs text-error-fg" : "text-sm text-error-fg"}
            data-guide="submit-error"
          >
            {submitError}
          </p>
        )}
      </section>
    </AnnotationServicesContext.Provider>
  );
}
