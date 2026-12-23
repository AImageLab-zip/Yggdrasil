/**
 * Step 5, annotation tasks (spec §6, §11 step 5): a type from the catalog bound to a level and,
 * at the series and asset levels, to a modality entry whose descriptor lists the type (region
 * tasks name the geometry or segmentation task they refine); the type's config editor; required,
 * readers, how items are split and assigned, independent opinions and the consensus rule, the
 * correction stage, community correction, whether processors' outputs count as they are, show-if; and the task's
 * written guideline.
 *
 * A task's type can change until annotations use it: then the server's rule 6 refuses
 * it, and the type select of a published task with live annotations is disabled.
 *
 * A published task whose built-in type was withdrawn since (relation links) is grandfathered: it
 * shows read-only with a note, and may stay or be removed (its annotations archived), never
 * edited; no new task can take the type.
 */

import { useQuery } from "@tanstack/react-query";
import type { AnnotationTypePlugin, TaskLevel } from "@yggdrasil/plugin-api";
import { pluginRef } from "@yggdrasil/plugin-api";
import {
  Button,
  Checkbox,
  EmptyState,
  Menu,
  MenuItem,
  MenuTrigger,
  NumberField,
  Select,
  SelectItem,
  TextArea,
} from "@yggdrasil/ui";
import { LayoutTemplate, Plus } from "lucide-react";
import { useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { SPLIT_DESIGNS, type SplitDesign } from "../annotate/split.ts";
import { api, unwrap } from "../api/client.ts";
import { registry } from "../plugins.ts";
import { typeName as pluginTypeName } from "../pluginText.ts";
import { addAreaTask, areaChoices, limitedBy, takesArea } from "./area.ts";
import { ItemList, useSelectedItem } from "./ItemList.tsx";
import {
  ConfigField,
  conditionRefs,
  IdField,
  ItemCard,
  initialConfig,
  moveItem,
  NameField,
  RequiredField,
  ShowIfField,
  typeName,
  useText,
} from "./items.tsx";
import { parseManifest, problemsAt, withdrawnTask } from "./manifest.ts";
import {
  type Draft,
  type DraftTask,
  dropRefs,
  freshId,
  idFollowingName,
  renameRefs,
  repeatable,
  useDraft,
} from "./model.ts";
import { startingLevel } from "./normalize.ts";
import { describeProblem, ProblemList } from "./ProblemList.tsx";
import { GoToStep, Notice, ReadOnly, Section, type WizardState } from "./parts.tsx";
import { WorkspacePreview } from "./preview/WorkspacePreview.tsx";
import { templateNames } from "./TemplateActions.tsx";
import { TypeHelp } from "./TypeHelp.tsx";
import { entriesFor, fitLevel, isVideoEntry, levelsFor } from "./taskFit.ts";
import { STARTER_TEMPLATES } from "./templates.ts";

const messages = defineMessages({
  tasksTitle: { id: "wizard.tasks.tasksTitle", defaultMessage: "Tasks" },
  tasksText: {
    id: "wizard.tasks.tasksText",
    defaultMessage:
      "Each task asks readers for one kind of annotation on one level of the data: the patient, a study, a series, an image, or a region drawn by another task.",
  },
  none: { id: "wizard.tasks.none", defaultMessage: "No task yet." },
  noneNext: {
    id: "wizard.tasks.noneNext",
    defaultMessage: "Pick a type below, or start from an example task.",
  },
  example: { id: "wizard.tasks.example", defaultMessage: "Start from an example" },
  examples: { id: "wizard.tasks.examples", defaultMessage: "Example tasks" },
  noModalities: {
    id: "wizard.tasks.noModalities",
    defaultMessage: "Series and image tasks need a modality entry (step Modalities).",
  },
  level: { id: "wizard.tasks.level", defaultMessage: "Level" },
  modality: { id: "wizard.tasks.modality", defaultMessage: "Modality" },
  regionOf: { id: "wizard.tasks.regionOf", defaultMessage: "Regions of" },
  readers: { id: "wizard.tasks.readers", defaultMessage: "Readers per item" },
  frameRate: { id: "wizard.tasks.frameRate", defaultMessage: "Annotation frame rate" },
  frameRateText: {
    id: "wizard.tasks.frameRateText",
    defaultMessage: "Empty: every frame.",
  },
  readersText: {
    id: "wizard.tasks.readersText",
    defaultMessage: "1 to 20",
  },
  assignment: { id: "wizard.tasks.assignment", defaultMessage: "Who annotates" },
  assignmentText: {
    id: "wizard.tasks.assignmentText",
    defaultMessage: "Chosen on the People page after publishing.",
  },
  split: { id: "wizard.tasks.split", defaultMessage: "Split items" },
  splitText: {
    id: "wizard.tasks.splitText",
    defaultMessage: "Fixed by the seed; previewed in People.",
  },
  overlap: { id: "wizard.tasks.overlap", defaultMessage: "Items read twice (%)" },
  seed: { id: "wizard.tasks.seed", defaultMessage: "Seed" },
  correctors: { id: "wizard.tasks.correctors", defaultMessage: "Correctors per item" },
  correctorsText: {
    id: "wizard.tasks.correctorsText",
    defaultMessage: "Empty: any other annotator.",
  },
  consensus: { id: "wizard.tasks.consensus", defaultMessage: "Consensus" },
  consensusText: {
    id: "wizard.tasks.consensusText",
    defaultMessage: "Derived; readers' answers are kept.",
  },
  independent: {
    id: "wizard.tasks.independent",
    defaultMessage: "Independent readers: hide the others' answers until a reader submits",
  },
  autoAccept: {
    id: "wizard.tasks.autoAccept",
    defaultMessage: "Take processor outputs as answers, without a reader correcting them",
  },
  correction: {
    id: "wizard.tasks.correction",
    defaultMessage: "Correction stage (another annotator corrects submitted items)",
  },
  deriveAny: {
    id: "wizard.tasks.deriveAny",
    defaultMessage:
      "Community correction: annotators see each other's work and start from it (theirs stays)",
  },
  area: { id: "wizard.tasks.area", defaultMessage: "Area to annotate" },
  areaText: {
    id: "wizard.tasks.areaText",
    defaultMessage:
      "Annotators see it on the image, the rest dimmed. An image waits until its area is drawn.",
  },
  areaWhole: { id: "wizard.tasks.areaWhole", defaultMessage: "The whole image" },
  areaNew: { id: "wizard.tasks.areaNew", defaultMessage: "A part I draw on each image" },
  areaName: { id: "wizard.tasks.areaName", defaultMessage: "Area to annotate" },
  areaLabel: { id: "wizard.tasks.areaLabel", defaultMessage: "Area" },
  imported: { id: "wizard.tasks.imported", defaultMessage: "Imported ground truth" },
  importedHelp: {
    id: "wizard.tasks.importedHelp",
    defaultMessage: "When annotators see a dataset's own annotations brought in with ygg annotate.",
  },
  importedDefault: {
    id: "wizard.tasks.importedDefault",
    defaultMessage: "Default (after submitting on independent tasks, else always)",
  },
  importedAlways: { id: "wizard.tasks.importedAlways", defaultMessage: "Always" },
  importedAfter: {
    id: "wizard.tasks.importedAfter",
    defaultMessage: "After submitting their own answer",
  },
  importedNever: { id: "wizard.tasks.importedNever", defaultMessage: "Never (admins only)" },
  research: { id: "wizard.tasks.research", defaultMessage: "Research options" },
  researchText: {
    id: "wizard.tasks.researchText",
    defaultMessage: "For reader studies; all off unless chosen.",
  },
  confidence: {
    id: "wizard.tasks.confidence",
    defaultMessage: "Ask readers how confident they are in each answer (1 to 5)",
  },
  knownAnswers: {
    id: "wizard.tasks.knownAnswers",
    defaultMessage: "Known answers (admins' reference, hidden from readers)",
  },
  randomAssist: {
    id: "wizard.tasks.randomAssist",
    defaultMessage: "Randomise AI help per item",
  },
  assistPercent: { id: "wizard.tasks.assistPercent", defaultMessage: "Items with AI help (%)" },
  assistKeepTools: {
    id: "wizard.tasks.assistKeepTools",
    defaultMessage: "Keep smart segment on every item",
  },
  repeat: {
    id: "wizard.tasks.repeat",
    defaultMessage: "Hidden repeat items (self-agreement)",
  },
  repeatPercent: { id: "wizard.tasks.repeatPercent", defaultMessage: "Items read twice (%)" },
  repeatAfter: { id: "wizard.tasks.repeatAfter", defaultMessage: "Back after (items)" },
  confidenceOfText: {
    id: "wizard.tasks.confidenceOfText",
    defaultMessage: "Same items, level and modality as that task.",
  },
  guideline: { id: "wizard.tasks.guideline", defaultMessage: "Annotation guideline" },
  guidelineText: {
    id: "wizard.tasks.guidelineText",
    defaultMessage: "Shown to readers with the task.",
  },
  encryptedGuideline: {
    id: "wizard.tasks.encryptedGuideline",
    defaultMessage: "This guideline is encrypted and cannot be edited here.",
  },
  taskType: { id: "wizard.tasks.taskType", defaultMessage: "Task type" },
  addTask: { id: "wizard.tasks.addTask", defaultMessage: "Add task" },
});

const confidenceOfMessage = defineMessage<{ task: string }>({
  id: "wizard.tasks.confidenceOf",
  defaultMessage: "Confidence in {task}",
});

const areaFromMessage = defineMessage<{ task: string }>({
  id: "wizard.tasks.areaFrom",
  defaultMessage: "The part drawn in “{task}”",
});
const drawsAreaMessage = defineMessage<{ tasks: string }>({
  id: "wizard.tasks.drawsArea",
  defaultMessage:
    "What is drawn here is the area to annotate for {tasks}. Set to “Assigned people”, the project's admins draw it until you assign someone.",
});

const confidenceName = defineMessage<{ task: string }>({
  id: "wizard.tasks.confidenceName",
  defaultMessage: "Confidence: {task}",
});

const confidenceLevels = defineMessages({
  1: { id: "wizard.tasks.confidence.level1", defaultMessage: "Very unsure" },
  2: { id: "wizard.tasks.confidence.level2", defaultMessage: "Unsure" },
  3: { id: "wizard.tasks.confidence.level3", defaultMessage: "Neither sure nor unsure" },
  4: { id: "wizard.tasks.confidence.level4", defaultMessage: "Sure" },
  5: { id: "wizard.tasks.confidence.level5", defaultMessage: "Very sure" },
});

const CONFIDENCE_TYPE = "ygg.classification.ordinal@1";

const withdrawnMessage = defineMessage<{ type: string }>({
  id: "wizard.tasks.withdrawn",
  defaultMessage:
    "Type {type} was withdrawn. This task stays as published and its annotations stay readable and exportable, but it cannot be edited, and no new task can use this type. Remove it to archive its annotations.",
});

const typeMessages = defineMessages({
  type: { id: "wizard.tasks.type", defaultMessage: "Type" },
  typeText: {
    id: "wizard.tasks.typeText",
    defaultMessage: "Changing the type resets the configuration.",
  },
  typeUsed: {
    id: "wizard.tasks.typeUsed",
    defaultMessage: "Annotations use this task, so its type cannot change.",
  },
});

const levelMessages: Readonly<Record<TaskLevel, MessageDescriptor>> = defineMessages({
  patient: { id: "wizard.level.patient", defaultMessage: "Patient" },
  study: { id: "wizard.level.study", defaultMessage: "Study" },
  series: { id: "wizard.level.series", defaultMessage: "Series" },
  asset: { id: "wizard.level.asset", defaultMessage: "Image" },
  region: { id: "wizard.level.region", defaultMessage: "Region" },
});

const assignmentMessages = defineMessages({
  open: { id: "wizard.tasks.assignment.open", defaultMessage: "Any annotator" },
  assigned: { id: "wizard.tasks.assignment.assigned", defaultMessage: "Assigned people" },
});

const splitMessages = defineMessages({
  none: {
    id: "wizard.tasks.split.none",
    defaultMessage: "First come, until each item has its readers",
  },
  everyone: { id: "wizard.tasks.split.everyone", defaultMessage: "Everyone reads every item" },
  balanced: { id: "wizard.tasks.split.balanced", defaultMessage: "Readers per item, balanced" },
  overlap: {
    id: "wizard.tasks.split.overlap",
    defaultMessage: "One reader, some items read twice",
  },
  site: { id: "wizard.tasks.split.site", defaultMessage: "Readers per item, from the item's site" },
});

const consensusMessages = defineMessages({
  default: { id: "wizard.tasks.consensus.default", defaultMessage: "The type's rule" },
  "majority-vote": { id: "wizard.tasks.consensus.majority", defaultMessage: "Majority vote" },
  median: { id: "wizard.tasks.consensus.median", defaultMessage: "Median" },
  mean: { id: "wizard.tasks.consensus.mean", defaultMessage: "Mean" },
  staple: { id: "wizard.tasks.consensus.staple", defaultMessage: "STAPLE (masks)" },
  adjudicator: { id: "wizard.tasks.consensus.adjudicator", defaultMessage: "Adjudicator's pick" },
});

const LEVELS: readonly TaskLevel[] = ["patient", "study", "series", "asset", "region"];

/** How deep a level's targets are: a region is drawn on a series or an image. */
const DEPTH: Readonly<Record<TaskLevel, number>> = {
  patient: 0,
  study: 1,
  series: 2,
  asset: 3,
  region: 4,
};
const ASSIGNMENTS = ["open", "assigned"] as const;
/** `none` stands for no `split` in the manifest: first come, first served. */
const SPLITS = ["none", ...SPLIT_DESIGNS] as const;
/** `default` stands for no `consensus` in the manifest: the annotation type's own rule. */
const CONSENSUS = ["default", "majority-vote", "median", "mean", "staple", "adjudicator"] as const;

/** Types the app offers, in registration order: the built-ins, then the catalog's. */
const types = () => registry.annotationTypes().map((type) => ({ ref: pluginRef(type), type }));
/**
 * The types a task may take, its own included: a superseded type (`supersededBy`: freehand,
 * whose outlines the polygon type's tool now traces) is offered only to the tasks that have it.
 */
const typesFor = (own?: string) =>
  types().filter(({ ref, type }) => type.supersededBy === undefined || ref === own);

/** Tasks a region task may refine: series- or asset-level geometry or segmentation tasks. */
function regionTargets(draft: Draft, self: string) {
  return draft.tasks.filter(
    (task) =>
      task.id !== self &&
      (task.level === "series" || task.level === "asset") &&
      (!task.type.startsWith("ygg.") ||
        task.type.startsWith("ygg.geometry.") ||
        task.type.startsWith("ygg.segmentation.")),
  );
}

/** Moves `task` to `level`, keeping its binding when it still fits and picking one otherwise. */
function bind(draft: Draft, task: DraftTask, level: TaskLevel): void {
  task.level = level;
  if (level === "series" || level === "asset") {
    delete task.regionOf;
    const entries = entriesFor(draft.modalities, task.type);
    if (!entries.some((e) => e.id === task.modality)) {
      const first = entries[0];
      if (first) task.modality = first.id;
      else delete task.modality;
    }
  } else if (level === "region") {
    delete task.modality;
    delete task.split;
    const targets = regionTargets(draft, task.id);
    if (!targets.some((t) => t.id === task.regionOf)) {
      const first = targets[0];
      if (first) task.regionOf = first.id;
      else delete task.regionOf;
    }
  } else {
    delete task.modality;
    delete task.regionOf;
  }
  if (!isVideoEntry(draft.modalities, task.modality)) delete task.frameRate;
  fitLevel(draft.modalities, task);
}

/**
 * A new task's level: with a fitting modality entry (the task's own first), the one its type
 * starts at there; else patient, else any.
 */
function firstLevel(
  draft: Draft,
  type: AnnotationTypePlugin,
  ref: string,
  modality?: string,
): TaskLevel {
  const entries = entriesFor(draft.modalities, ref);
  const entry = entries.find(({ id }) => id === modality) ?? entries[0];
  const level = entry && startingLevel(type, registry.modality(entry.plugin)?.descriptor);
  if (level) return level;
  if (type.levels.includes("patient")) return "patient";
  return type.levels[0] ?? "patient";
}

/**
 * Tasks of the starter templates (spec §11), offered as examples where tasks are added: a copy
 * joins the draft with a fresh ID, bound to this draft's modalities, without show-if conditions
 * (they name the template's other items).
 */
const EXAMPLE_TASKS: readonly { key: string; template: string; task: DraftTask }[] =
  STARTER_TEMPLATES.flatMap(({ id, text }) =>
    ((parseManifest(text)?.tasks ?? []) as DraftTask[])
      .filter((task) => registry.annotationType(task.type))
      .map((task) => ({ key: `${id}/${task.id}`, template: id, task })),
  );

function addExample(draft: Draft, example: DraftTask): void {
  const plugin = registry.annotationType(example.type);
  if (!plugin) return;
  const { showIf: _, ...rest } = structuredClone(example);
  const task: DraftTask = {
    ...rest,
    id: freshId(
      example.id,
      draft.tasks.map((t) => t.id),
    ),
  };
  bind(
    draft,
    task,
    plugin.levels.includes(task.level) &&
      task.level !== "series" &&
      (task.level !== "asset" || entriesFor(draft.modalities, task.type).length > 0)
      ? task.level
      : firstLevel(draft, plugin, task.type),
  );
  draft.tasks.push(task);
}

/** The task members whose problems show on their own field (server orphan refusals among them). */
const FIELDS = ["name", "id", "type", "level", "modality", "regionOf", "within"] as const;

/** Gives `task` another type: its config starts again, and its level stays if the type has it. */
function retype(draft: Draft, task: DraftTask, ref: string): void {
  const plugin = registry.annotationType(ref);
  if (!plugin || task.type === ref) return;
  task.type = ref;
  const config = initialConfig(ref);
  if (config) task.config = config;
  else delete task.config;
  bind(
    draft,
    task,
    plugin.levels.includes(task.level) && task.level !== "series"
      ? task.level
      : firstLevel(draft, plugin, ref, task.modality),
  );
}

/** IDs of the published version's tasks. */
function publishedTasks(base: string | undefined): ReadonlySet<string> {
  const tasks = base === undefined ? undefined : parseManifest(base)?.tasks;
  return new Set(
    Array.isArray(tasks)
      ? tasks.flatMap((task: { id?: unknown }) => (typeof task.id === "string" ? [task.id] : []))
      : [],
  );
}

/** Whether live annotations use a published task (one is enough). */
const taskUsedQuery = (projectId: string, taskId: string) => ({
  queryKey: ["projects", projectId, "task-used", taskId],
  queryFn: async () =>
    unwrap(
      await api.GET("/v1/projects/{project_id}/annotations", {
        params: { path: { project_id: projectId }, query: { task: taskId, limit: 1 } },
      }),
    ).items.length > 0,
  staleTime: 0,
});

function TypeField({
  wizard,
  task,
  error,
  onChange,
}: {
  wizard: WizardState;
  task: DraftTask;
  error: { isInvalid?: boolean; errorMessage?: string };
  onChange: (ref: string) => void;
}) {
  const intl = useIntl();
  const published = wizard.editing && publishedTasks(wizard.base).has(task.id);
  const used = useQuery({
    ...taskUsedQuery(wizard.project.id, task.id),
    enabled: published,
  });
  const locked = published && used.data !== false;
  const known = types().some(({ ref }) => ref === task.type);
  return (
    <Select
      label={intl.formatMessage(typeMessages.type)}
      description={intl.formatMessage(
        published && used.data === true ? typeMessages.typeUsed : typeMessages.typeText,
      )}
      value={task.type}
      onChange={(key) => key !== null && onChange(String(key))}
      isDisabled={wizard.readOnly || locked}
      {...error}
      className="min-w-48"
      data-guide="task-type"
    >
      {[
        ...(known ? [] : [{ ref: task.type, name: typeName(task.type) }]),
        ...typesFor(task.type).map(({ ref, type }) => ({ ref, name: pluginTypeName(intl, type) })),
      ].map(({ ref, name }) => (
        <SelectItem key={ref} id={ref}>
          {name}
        </SelectItem>
      ))}
    </Select>
  );
}

const exampleMessage = defineMessage<{ task: string; template: string }>({
  id: "wizard.tasks.exampleItem",
  defaultMessage: "{task} ({template})",
});

/** The area choices that are no task: never a task's ID, which starts with a letter or digit. */
const AREA_WHOLE = "-whole";
const AREA_NEW = "-new";

const fieldPointer = (index: number, member: string) => `/tasks/${index}/${member}`;

function TaskFields({
  wizard,
  draft,
  task,
  index,
  update,
}: {
  wizard: WizardState;
  draft: Draft;
  task: DraftTask;
  index: number;
  update: (change: (task: DraftTask, draft: Draft) => void) => void;
}) {
  const intl = useIntl();
  /** The problems of one member, as a field's validation state. */
  const fieldErrors = (member: (typeof FIELDS)[number]) => {
    const found = problemsAt(wizard.shown, fieldPointer(index, member));
    return found.length === 0
      ? {}
      : {
          isInvalid: true,
          errorMessage: found.map((problem) => describeProblem(intl, problem)).join(" "),
        };
  };
  const text = useText();
  /** Whether some items take more than one reader: consensus and independence then apply. */
  const multiReader =
    task.split?.design === "everyone" ||
    task.split?.design === "overlap" ||
    (task.readers ?? 1) > 1;
  if (withdrawnTask(task, wizard.base)) {
    return (
      <Notice tone="warn" guide="task-withdrawn">
        {intl.formatMessage(withdrawnMessage, { type: task.type })}
      </Notice>
    );
  }
  const guidelineField = (
    <GuidelineField wizard={wizard} draft={draft} task={task} update={update} text={text} />
  );
  if (task.confidenceOf !== undefined) {
    // A confidence task follows the task it rates (`bindConfidenceTasks`): its name, ID, scale
    // and guideline are its own.
    const rated = draft.tasks.find((other) => other.id === task.confidenceOf);
    return (
      <>
        <div className="flex flex-wrap items-start gap-2">
          <NameField
            value={task.name}
            error={fieldErrors("name").errorMessage}
            onChange={(name) =>
              update((t) => {
                t.name = name;
              })
            }
          />
          <IdField
            error={fieldErrors("id").errorMessage}
            value={task.id}
            onChange={(id) =>
              update((t, d) => {
                renameRefs(
                  d,
                  "task",
                  d.tasks.map((x) => x.id),
                  t.id,
                  id,
                );
                t.id = id;
              })
            }
          />
        </div>
        <Notice guide="task-confidence-of">
          {intl.formatMessage(confidenceOfMessage, {
            task: rated ? text(rated.name) || rated.id : (task.confidenceOf ?? ""),
          })}{" "}
          <FormattedMessage {...messages.confidenceOfText} />
        </Notice>
        <ConfigField
          item={task}
          onChange={(config) =>
            update((t) => {
              t.config = config;
            })
          }
        />
        {guidelineField}
      </>
    );
  }
  const rating = draft.tasks.find((other) => other.confidenceOf === task.id);
  // Only levels the task can be annotated at; one it already has, though it cannot, stays shown.
  const taken = levelsFor(draft.modalities, task);
  const levels = LEVELS.filter((level) => !taken || taken.includes(level) || level === task.level);
  const entries = entriesFor(draft.modalities, task.type);
  const targets = regionTargets(draft, task.id);
  const limited = limitedBy(draft, task);
  const areas = areaChoices(draft, task);
  return (
    <>
      <div className="flex flex-wrap items-start gap-2">
        <NameField
          value={task.name}
          error={fieldErrors("name").errorMessage}
          onChange={(name) =>
            update((t, d) => {
              // A new task's ID follows its name until the admin types one (published IDs stay:
              // exports and statistics name them).
              const next = publishedTasks(wizard.base).has(t.id)
                ? undefined
                : idFollowingName(
                    t.id,
                    typeof t.name === "string" ? t.name : "",
                    name,
                    "task",
                    d.tasks.map((x) => x.id),
                  );
              if (next) {
                renameRefs(
                  d,
                  "task",
                  d.tasks.map((x) => x.id),
                  t.id,
                  next,
                );
                t.id = next;
              }
              t.name = name;
            })
          }
        />
        <IdField
          error={fieldErrors("id").errorMessage}
          value={task.id}
          onChange={(id) =>
            update((t, d) => {
              renameRefs(
                d,
                "task",
                d.tasks.map((x) => x.id),
                t.id,
                id,
              );
              t.id = id;
            })
          }
        />
      </div>
      <TypeField
        wizard={wizard}
        task={task}
        error={fieldErrors("type")}
        onChange={(ref) => update((t, d) => retype(d, t, ref))}
      />
      <TypeHelp type={registry.annotationType(task.type)} guide="task-type-help" />
      <div className="flex flex-wrap items-start gap-3" data-guide="task-binding">
        <Select
          label={intl.formatMessage(messages.level)}
          value={task.level}
          onChange={(key) => key !== null && update((t, d) => bind(d, t, key as TaskLevel))}
          isRequired
          {...fieldErrors("level")}
          className="min-w-32"
        >
          {levels.map((level) => (
            <SelectItem key={level} id={level}>
              {intl.formatMessage(levelMessages[level])}
            </SelectItem>
          ))}
        </Select>
        {(task.level === "series" || task.level === "asset") && (
          <Select
            label={intl.formatMessage(messages.modality)}
            value={entries.some((e) => e.id === task.modality) ? (task.modality ?? null) : null}
            onChange={(key) =>
              key !== null &&
              update((t, d) => {
                t.modality = String(key);
                if (!isVideoEntry(d.modalities, t.modality)) delete t.frameRate;
                fitLevel(d.modalities, t);
              })
            }
            isRequired
            {...fieldErrors("modality")}
            className="min-w-40"
          >
            {entries.map((entry) => (
              <SelectItem key={entry.id} id={entry.id}>
                {(entry.name === undefined ? "" : text(entry.name)) || entry.id}
              </SelectItem>
            ))}
          </Select>
        )}
        {(task.level === "series" || task.level === "asset") &&
          isVideoEntry(draft.modalities, task.modality) && (
            <NumberField
              label={intl.formatMessage(messages.frameRate)}
              description={intl.formatMessage(messages.frameRateText)}
              value={task.frameRate ?? Number.NaN}
              onChange={(rate) =>
                update((t) => {
                  if (Number.isNaN(rate) || rate <= 0) delete t.frameRate;
                  else t.frameRate = rate;
                })
              }
              minValue={0.001}
              maxValue={1000}
              formatOptions={{ maximumFractionDigits: 3 }}
              className="w-56"
              data-guide="task-frame-rate"
            />
          )}
        {task.level === "region" && (
          <Select
            label={intl.formatMessage(messages.regionOf)}
            value={targets.some((t) => t.id === task.regionOf) ? (task.regionOf ?? null) : null}
            onChange={(key) =>
              key !== null &&
              update((t) => {
                t.regionOf = String(key);
              })
            }
            isRequired
            {...fieldErrors("regionOf")}
            className="min-w-40"
          >
            {targets.map((target) => (
              <SelectItem key={target.id} id={target.id}>
                {text(target.name) || target.id}
              </SelectItem>
            ))}
          </Select>
        )}
      </div>
      {limited.length > 0 && (
        <Notice guide="task-draws-area">
          {intl.formatMessage(drawsAreaMessage, {
            tasks: intl.formatList(
              limited.map((other) => text(other.name) || other.id),
              { type: "conjunction" },
            ),
          })}
        </Notice>
      )}
      {(task.within !== undefined ||
        (limited.length === 0 && takesArea(draft, task, registry))) && (
        <Select
          label={intl.formatMessage(messages.area)}
          description={
            task.within !== undefined ? intl.formatMessage(messages.areaText) : undefined
          }
          value={task.within ?? AREA_WHOLE}
          onChange={(key) =>
            key !== null &&
            update((t, d) => {
              if (key === AREA_WHOLE) delete t.within;
              else if (key === AREA_NEW) {
                addAreaTask(d, t, {
                  name: intl.formatMessage(messages.areaName),
                  label: intl.formatMessage(messages.areaLabel),
                });
              } else t.within = String(key);
            })
          }
          {...fieldErrors("within")}
          className="max-w-96 min-w-64"
          data-guide="task-within"
        >
          <SelectItem id={AREA_WHOLE}>{intl.formatMessage(messages.areaWhole)}</SelectItem>
          {areas.map((other) => (
            <SelectItem key={other.id} id={other.id}>
              {intl.formatMessage(areaFromMessage, { task: text(other.name) || other.id })}
            </SelectItem>
          ))}
          <SelectItem id={AREA_NEW}>{intl.formatMessage(messages.areaNew)}</SelectItem>
        </Select>
      )}
      <ConfigField
        item={task}
        onChange={(config) =>
          update((t) => {
            t.config = config;
          })
        }
      />
      <div className="flex flex-wrap items-start gap-3" data-guide="task-workflow">
        {task.level !== "region" && (
          <Select
            label={intl.formatMessage(messages.split)}
            description={task.split ? intl.formatMessage(messages.splitText) : undefined}
            value={task.split?.design ?? "none"}
            onChange={(key) =>
              key !== null &&
              update((t) => {
                if (key === "none") {
                  delete t.split;
                  return;
                }
                const design = key as SplitDesign;
                const seed = t.split?.seed;
                const correctors = t.split?.correctors;
                t.split = {
                  design,
                  ...(design === "overlap" ? { overlap: t.split?.overlap ?? 20 } : {}),
                  ...(seed !== undefined ? { seed } : {}),
                  ...(correctors !== undefined && design !== "everyone" ? { correctors } : {}),
                };
              })
            }
            className="min-w-40"
            data-guide="task-split"
          >
            {SPLITS.map((split) => (
              <SelectItem key={split} id={split}>
                {intl.formatMessage(splitMessages[split])}
              </SelectItem>
            ))}
          </Select>
        )}
        {task.split?.design === "overlap" && (
          <NumberField
            label={intl.formatMessage(messages.overlap)}
            value={task.split.overlap ?? 20}
            onChange={(overlap) =>
              update((t) => {
                if (t.split) t.split.overlap = Number.isNaN(overlap) ? 20 : overlap;
              })
            }
            minValue={1}
            maxValue={100}
            step={1}
            className="w-40"
          />
        )}
        {task.split && (
          <NumberField
            label={intl.formatMessage(messages.seed)}
            value={task.split.seed ?? 0}
            onChange={(seed) =>
              update((t) => {
                if (!t.split) return;
                if (Number.isNaN(seed) || seed === 0) delete t.split.seed;
                else t.split.seed = seed;
              })
            }
            minValue={0}
            maxValue={2147483647}
            step={1}
            className="w-32"
          />
        )}
        {task.correction === true && task.split && task.split.design !== "everyone" && (
          <NumberField
            label={intl.formatMessage(messages.correctors)}
            description={intl.formatMessage(messages.correctorsText)}
            value={task.split.correctors ?? Number.NaN}
            onChange={(correctors) =>
              update((t) => {
                if (!t.split) return;
                if (Number.isNaN(correctors)) delete t.split.correctors;
                else t.split.correctors = correctors;
              })
            }
            minValue={1}
            maxValue={20}
            step={1}
            className="w-40"
            data-guide="task-correctors"
          />
        )}
        {(!task.split || task.split.design === "balanced" || task.split.design === "site") && (
          <NumberField
            label={intl.formatMessage(messages.readers)}
            description={intl.formatMessage(messages.readersText)}
            value={task.readers ?? 1}
            onChange={(readers) =>
              update((t) => {
                t.readers = Number.isNaN(readers) ? 1 : readers;
              })
            }
            minValue={1}
            maxValue={20}
            step={1}
            className="w-40"
          />
        )}
        <Select
          label={intl.formatMessage(messages.assignment)}
          description={
            task.assignment === "assigned" ? intl.formatMessage(messages.assignmentText) : undefined
          }
          value={task.assignment ?? "open"}
          onChange={(key) =>
            key !== null &&
            update((t) => {
              if (key === "assigned") t.assignment = "assigned";
              else delete t.assignment;
            })
          }
          className="min-w-40"
          data-guide="task-assignment"
        >
          {ASSIGNMENTS.map((assignment) => (
            <SelectItem key={assignment} id={assignment}>
              {intl.formatMessage(assignmentMessages[assignment])}
            </SelectItem>
          ))}
        </Select>
        {multiReader && (
          <Select
            label={intl.formatMessage(messages.consensus)}
            description={intl.formatMessage(messages.consensusText)}
            value={task.consensus ?? "default"}
            onChange={(key) =>
              key !== null &&
              update((t) => {
                if (key === "default") delete t.consensus;
                else t.consensus = key as NonNullable<DraftTask["consensus"]>;
              })
            }
            className="min-w-40"
            data-guide="task-consensus"
          >
            {CONSENSUS.map((rule) => (
              <SelectItem key={rule} id={rule}>
                {intl.formatMessage(consensusMessages[rule])}
              </SelectItem>
            ))}
          </Select>
        )}
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        <RequiredField
          value={task.required}
          onChange={(on) =>
            update((t) => {
              t.required = on;
            })
          }
        />
        <Checkbox
          isSelected={task.autoAccept === true}
          onChange={(on) =>
            update((t) => {
              t.autoAccept = on;
            })
          }
        >
          <FormattedMessage {...messages.autoAccept} />
        </Checkbox>
        {task.level !== "region" && task.correction !== true && (
          <Checkbox
            isSelected={task.derive === "any"}
            onChange={(on) =>
              update((t) => {
                if (on) {
                  t.derive = "any";
                  t.independent = false;
                } else delete t.derive;
              })
            }
            data-guide="task-derive-any"
          >
            <FormattedMessage {...messages.deriveAny} />
          </Checkbox>
        )}
        {task.level !== "region" &&
          !task.type.startsWith("ygg.geometry.") &&
          task.derive !== "any" && (
            <Checkbox
              isSelected={task.correction === true}
              onChange={(on) =>
                update((t) => {
                  if (on) t.correction = true;
                  else {
                    delete t.correction;
                    delete t.split?.correctors;
                  }
                })
              }
              data-guide="task-correction"
            >
              <FormattedMessage {...messages.correction} />
            </Checkbox>
          )}
        {multiReader && (
          <Checkbox
            isSelected={task.independent !== false}
            // Community correction shows the others' work: it is never independent.
            isDisabled={task.derive === "any"}
            onChange={(on) =>
              update((t) => {
                if (on) delete t.independent;
                else t.independent = false;
              })
            }
            data-guide="task-independent"
          >
            <FormattedMessage {...messages.independent} />
          </Checkbox>
        )}
        {task.level !== "region" && (
          <Select
            label={intl.formatMessage(messages.imported)}
            description={intl.formatMessage(messages.importedHelp)}
            value={task.importedVisibility ?? "default"}
            onChange={(key) =>
              update((t) => {
                if (key === null || key === "default") delete t.importedVisibility;
                else t.importedVisibility = key as NonNullable<DraftTask["importedVisibility"]>;
              })
            }
            className="min-w-64"
            data-guide="task-imported-visibility"
          >
            <SelectItem id="default">{intl.formatMessage(messages.importedDefault)}</SelectItem>
            <SelectItem id="always">{intl.formatMessage(messages.importedAlways)}</SelectItem>
            <SelectItem id="after-submitting">
              {intl.formatMessage(messages.importedAfter)}
            </SelectItem>
            <SelectItem id="never">{intl.formatMessage(messages.importedNever)}</SelectItem>
          </Select>
        )}
      </div>
      <fieldset className="flex flex-col gap-2" data-guide="task-research">
        <legend className="text-sm font-medium">
          <FormattedMessage {...messages.research} />
        </legend>
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.researchText} />
        </p>
        <Checkbox
          isSelected={rating !== undefined}
          onChange={(on) =>
            update((t, d) => {
              if (!on) {
                d.tasks = d.tasks.filter((other) => other.confidenceOf !== t.id);
                return;
              }
              if (d.tasks.some((other) => other.confidenceOf === t.id)) return;
              d.tasks.splice(d.tasks.indexOf(t) + 1, 0, {
                id: freshId(
                  `${t.id}-confidence`,
                  d.tasks.map((other) => other.id),
                ),
                name: intl.formatMessage(confidenceName, { task: text(t.name) || t.id }),
                type: CONFIDENCE_TYPE,
                level: t.level,
                config: {
                  scale: ([1, 2, 3, 4, 5] as const).map((n) => ({
                    id: String(n),
                    name: intl.formatMessage(confidenceLevels[n]),
                  })),
                },
                confidenceOf: t.id,
              });
            })
          }
          data-guide="task-confidence"
        >
          <FormattedMessage {...messages.confidence} />
        </Checkbox>
        {limited.length === 0 && (
          <Checkbox
            isSelected={task.knownAnswers === true}
            onChange={(on) =>
              update((t) => {
                if (on) t.knownAnswers = true;
                else delete t.knownAnswers;
              })
            }
            data-guide="task-known-answers"
          >
            <FormattedMessage {...messages.knownAnswers} />
          </Checkbox>
        )}
        {task.level !== "region" && (
          <div className="flex flex-wrap items-end gap-3">
            <Checkbox
              isSelected={task.randomAssist !== undefined}
              onChange={(on) =>
                update((t) => {
                  if (on) t.randomAssist = { percent: 50 };
                  else delete t.randomAssist;
                })
              }
              data-guide="task-random-assist"
            >
              <FormattedMessage {...messages.randomAssist} />
            </Checkbox>
            {task.randomAssist && (
              <>
                <NumberField
                  label={intl.formatMessage(messages.assistPercent)}
                  value={task.randomAssist.percent}
                  onChange={(percent) =>
                    update((t) => {
                      if (t.randomAssist) {
                        t.randomAssist.percent = Number.isNaN(percent) ? 50 : percent;
                      }
                    })
                  }
                  minValue={1}
                  maxValue={99}
                  step={1}
                  className="w-44"
                />
                <NumberField
                  label={intl.formatMessage(messages.seed)}
                  value={task.randomAssist.seed ?? 0}
                  onChange={(seed) =>
                    update((t) => {
                      if (!t.randomAssist) return;
                      if (Number.isNaN(seed) || seed === 0) delete t.randomAssist.seed;
                      else t.randomAssist.seed = seed;
                    })
                  }
                  minValue={0}
                  maxValue={2147483647}
                  step={1}
                  className="w-32"
                />
                <Checkbox
                  isSelected={task.randomAssist.tools === "kept"}
                  onChange={(on) =>
                    update((t) => {
                      if (!t.randomAssist) return;
                      if (on) t.randomAssist.tools = "kept";
                      else delete t.randomAssist.tools;
                    })
                  }
                  data-guide="task-random-assist-tools"
                >
                  <FormattedMessage {...messages.assistKeepTools} />
                </Checkbox>
              </>
            )}
          </div>
        )}
        {repeatable(task) && (
          <div className="flex flex-wrap items-end gap-3">
            <Checkbox
              isSelected={task.repeat !== undefined}
              onChange={(on) =>
                update((t) => {
                  if (on) t.repeat = { percent: 10 };
                  else delete t.repeat;
                })
              }
              data-guide="task-repeat"
            >
              <FormattedMessage {...messages.repeat} />
            </Checkbox>
            {task.repeat && (
              <>
                <NumberField
                  label={intl.formatMessage(messages.repeatPercent)}
                  value={task.repeat.percent}
                  onChange={(percent) =>
                    update((t) => {
                      if (t.repeat) t.repeat.percent = Number.isNaN(percent) ? 10 : percent;
                    })
                  }
                  minValue={1}
                  maxValue={100}
                  step={1}
                  className="w-44"
                />
                <NumberField
                  label={intl.formatMessage(messages.repeatAfter)}
                  value={task.repeat.after ?? 10}
                  onChange={(after) =>
                    update((t) => {
                      if (!t.repeat) return;
                      if (Number.isNaN(after) || after === 10) delete t.repeat.after;
                      else t.repeat.after = after;
                    })
                  }
                  minValue={1}
                  maxValue={1000}
                  step={1}
                  className="w-44"
                />
                <NumberField
                  label={intl.formatMessage(messages.seed)}
                  value={task.repeat.seed ?? 0}
                  onChange={(seed) =>
                    update((t) => {
                      if (!t.repeat) return;
                      if (Number.isNaN(seed) || seed === 0) delete t.repeat.seed;
                      else t.repeat.seed = seed;
                    })
                  }
                  minValue={0}
                  maxValue={2147483647}
                  step={1}
                  className="w-32"
                />
              </>
            )}
          </div>
        )}
      </fieldset>
      <ShowIfField
        value={task.showIf}
        refs={conditionRefs(
          // Conditions read answers on the same target or an ancestor, never a deeper one.
          draft.tasks.filter((other) => DEPTH[other.level] <= DEPTH[task.level]),
          task.id,
          text,
        )}
        onChange={(showIf) =>
          update((t) => {
            if (showIf) t.showIf = showIf;
            else delete t.showIf;
          })
        }
      />
      {guidelineField}
    </>
  );
}

/** A task's written guideline (`guides.tasks`), shown to readers with the task. */
function GuidelineField({
  wizard,
  draft,
  task,
  update,
  text,
}: {
  wizard: WizardState;
  draft: Draft;
  task: DraftTask;
  update: (change: (task: DraftTask, draft: Draft) => void) => void;
  text: ReturnType<typeof useText>;
}) {
  const intl = useIntl();
  const guideline = draft.guides?.tasks?.[task.id];
  return (
    <>
      <TextArea
        label={intl.formatMessage(messages.guideline)}
        description={intl.formatMessage(
          guideline !== undefined && typeof guideline !== "string"
            ? messages.encryptedGuideline
            : messages.guidelineText,
        )}
        value={guideline === undefined ? "" : text(guideline)}
        isDisabled={guideline !== undefined && typeof guideline !== "string"}
        maxLength={20000}
        onChange={(value) =>
          update((t, d) => {
            d.guides ??= {};
            d.guides.tasks ??= {};
            if (value) d.guides.tasks[t.id] = value;
            else delete d.guides.tasks[t.id];
          })
        }
      />
      <ProblemList
        problems={problemsAt(
          wizard.shown,
          `/guides/tasks/${task.id.replaceAll("~", "~0").replaceAll("/", "~1")}`,
        )}
      />
    </>
  );
}

export function TasksStep({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const text = useText();
  const { draft, edit } = useDraft(wizard);
  const [type, setType] = useState(() => typesFor()[0]?.ref ?? "");
  const selection = useSelectedItem("tasks", draft.tasks.length);
  const add = () => {
    selection[1](draft.tasks.length);
    edit((d) => {
      const plugin = registry.annotationType(type);
      if (!plugin) return;
      const config = initialConfig(type);
      const task: DraftTask = {
        id: freshId(
          `task-${d.tasks.length + 1}`,
          d.tasks.map((t) => t.id),
        ),
        name: "",
        type,
        level: "patient",
        ...(config && { config }),
      };
      bind(d, task, firstLevel(d, plugin, type));
      d.tasks.push(task);
    });
  };
  return (
    // As on every step with a preview: the content takes the whole width, the preview follows.
    <div className="flex flex-col gap-4">
      <ReadOnly wizard={wizard}>
        <Section
          title={intl.formatMessage(messages.tasksTitle)}
          guide="wizard-task-list"
          pointer="/tasks"
          deep={false}
          help={<FormattedMessage {...messages.tasksText} />}
        >
          {draft.modalities.length === 0 && (
            <Notice>
              <FormattedMessage {...messages.noModalities} />
              <GoToStep step="modalities" />
            </Notice>
          )}
          {draft.tasks.length === 0 ? (
            <EmptyState
              size="compact"
              title={<FormattedMessage {...messages.none} />}
              description={<FormattedMessage {...messages.noneNext} />}
              data-guide="tasks-empty"
            />
          ) : (
            <ItemList
              selection={selection}
              label={intl.formatMessage(messages.tasksTitle)}
              guide={(index) => `task-row-${index}`}
              rows={draft.tasks.map((task, index) => {
                const plugin = registry.annotationType(task.type);
                return {
                  title: text(task.name) || task.id,
                  summary: [
                    plugin ? pluginTypeName(intl, plugin) : task.type,
                    intl.formatMessage(levelMessages[task.level]),
                  ].join(" · "),
                  problems: problemsAt(wizard.shown, `/tasks/${index}`).length,
                };
              })}
              detail={(index) => {
                const task = draft.tasks[index];
                if (!task) return null;
                return (
                  <ItemCard
                    // Keyed by position: keying by the ID would remount a card while its ID is typed.
                    key={index}
                    title={text(task.name) || task.id}
                    guide={`task-${index}`}
                    index={index}
                    count={draft.tasks.length}
                    onMove={(to) => edit((d) => moveItem(d.tasks, index, to))}
                    onRemove={() =>
                      edit((d) => {
                        const [removed] = d.tasks.splice(index, 1);
                        if (removed) dropRefs(d, "task", removed.id);
                      })
                    }
                    pointer={`/tasks/${index}`}
                    problems={problemsAt(wizard.shown, `/tasks/${index}`).filter(
                      (p) => !FIELDS.some((member) => p.pointer === fieldPointer(index, member)),
                    )}
                  >
                    <TaskFields
                      wizard={wizard}
                      draft={draft}
                      task={task}
                      index={index}
                      update={(change) =>
                        edit((d) => {
                          const target = d.tasks[index];
                          if (target) change(target, d);
                        })
                      }
                    />
                  </ItemCard>
                );
              }}
            />
          )}
          <div className="flex flex-wrap items-end gap-2" data-guide="add-task">
            <Select
              label={intl.formatMessage(messages.taskType)}
              value={type}
              onChange={(key) => key !== null && setType(String(key))}
              className="min-w-48"
            >
              {typesFor().map(({ ref, type: plugin }) => (
                <SelectItem key={ref} id={ref}>
                  {pluginTypeName(intl, plugin)}
                </SelectItem>
              ))}
            </Select>
            <Button onPress={add}>
              <Plus aria-hidden />
              <FormattedMessage {...messages.addTask} />
            </Button>
            <MenuTrigger>
              <Button variant="ghost" data-guide="add-example-task">
                <LayoutTemplate aria-hidden />
                <FormattedMessage {...messages.example} />
              </Button>
              <Menu
                aria-label={intl.formatMessage(messages.examples)}
                onAction={(key) => {
                  const example = EXAMPLE_TASKS.find((e) => e.key === key);
                  if (!example) return;
                  selection[1](draft.tasks.length);
                  edit((d) => addExample(d, example.task));
                }}
              >
                {EXAMPLE_TASKS.map(({ key, task, template }) => {
                  const named = templateNames[template];
                  return (
                    <MenuItem key={key} id={key}>
                      {intl.formatMessage(exampleMessage, {
                        task: typeof task.name === "string" ? task.name : task.id,
                        template: named ? intl.formatMessage(named) : template,
                      })}
                    </MenuItem>
                  );
                })}
              </Menu>
            </MenuTrigger>
            <div className="basis-full">
              <TypeHelp type={registry.annotationType(type)} guide="add-task-help" />
            </div>
          </div>
          <ProblemList
            problems={problemsAt(wizard.shown, "/tasks").filter(
              (p) => !/^\/tasks\/[0-9]/.test(p.pointer),
            )}
          />
        </Section>
      </ReadOnly>
      <WorkspacePreview draft={draft} />
    </div>
  );
}
