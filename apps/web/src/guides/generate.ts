/**
 * Tours generated from the manifest (spec §12: "Segment the tumour core with the brush (B)", not
 * a generic tool description). They are `urn:ygg:schema:guides:tour:1` documents like the built-in
 * ones: steps name the app's anchors and messages, with the project's names, labels and
 * guidelines as values or as paragraphs of their own. Pure functions, so the wizard previews them
 * and tests snapshot them for the starter templates.
 */
import { type PluginRegistry, shapeKind, type TextLookup } from "@yggdrasil/plugin-api";
import type { Manifest, Name, Task, Text, Tour, TourStep, TourText } from "@yggdrasil/specs";
import {
  HOLE_KEY,
  INTERPOLATE_KEY,
  MAGNETIC_KEY,
  MODE_KEYS,
  NEXT_KEY,
  PAINT_OVER_KEY,
  SMART_SEGMENT_KEY,
  TOOL_KEYS,
} from "../annotate/keys.ts";
import { holdsFiles } from "../annotate/regions.ts";

export interface GenerateOptions {
  readonly manifest: Manifest;
  readonly registry: PluginRegistry;
  /** Display text of manifest names and guidelines (empty when there is none to show). */
  readonly text: TextLookup;
  /** Joins items for display, as `intl.formatList` does. */
  readonly list: (items: readonly string[]) => string;
}

export interface WorkspaceTourOptions extends GenerateOptions {
  /** The tasks on screen, in the panel's order; every task of the manifest when left out. */
  readonly tasks?: readonly Task[];
  /** Whether the reader may answer; viewers are told they only read. */
  readonly canWrite?: boolean;
  /** Whether the workspace is in annotation mode (spec §12): the tour tells the way in or out. */
  readonly annotating?: boolean;
}

/** The key that opens and closes the worklist drawer (the shell's `shell.worklist`). */
const WORKLIST_KEY = "T";

const message = (id: string, values?: Record<string, string | number>): TourText =>
  values ? { message: `guide.${id}`, values } : { message: `guide.${id}` };

/** A manifest text as a paragraph, when it has any to show. */
function plain(text: TextLookup, value: Name | Text | undefined): TourText[] {
  if (value === undefined) return [];
  const shown = text(value).trim();
  return shown ? [{ text: shown }] : [];
}

const nameOf = (text: TextLookup, value: Name | undefined, fallback: string) =>
  (value === undefined ? "" : text(value).trim()) || fallback;

const step = (
  anchor: string,
  body: readonly TourText[],
  extra: Omit<TourStep, "anchor" | "body"> = {},
): TourStep[] => {
  const [first, ...rest] = body;
  return first ? [{ anchor, ...extra, body: [first, ...rest] }] : [];
};

/** A plugin's reading of a config, or `fallback` for a config it cannot read (a draft's). */
function attempt<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** The last number key of `count` options: 1–9, then 0 for the tenth. */
const lastKey = (count: number) => (count >= 10 ? "0" : String(count));

/**
 * The steps of one task in the panel: a drawing task gets a step per label (pick it, then draw,
 * with the key that arms its tool when this task is the one the key reaches), a labelmap task a
 * step per label and its brush settings, other tasks one step saying how to answer.
 */
export function taskSteps(
  task: Task,
  options: GenerateOptions,
  keys: { tool?: string; brush?: boolean } = {},
): TourStep[] {
  const { registry, text, manifest } = options;
  const type = registry.annotationType(task.type);
  const within = `task-${task.id}`;
  const title: TourText = { text: nameOf(text, task.name, task.id) };
  const guideline = plain(text, manifest.guides?.tasks?.[task.id]);
  const required = task.required ? [message("task.required")] : [];
  const labelGuides = new Map(
    attempt(() => type?.guidelines?.items(task.config) ?? [], []).map((item) => [
      item.id,
      item.guideline,
    ]),
  );
  const key = (value: string | undefined) => (value ? keyText(value) : "none");
  // Smart segment: an interactive processor bound to the task is one of its tools.
  const assisted = (manifest.processors ?? []).some(
    (entry) =>
      entry.trigger === "interactive" && (entry.outputs ?? []).some((o) => o.task === task.id),
  );
  // Its button is the toolbar's, once for every task that has it (`workspaceTour`).
  const smart = () =>
    assisted
      ? step("palette-smart-segment", [
          message("task.smartSegment", { key: SMART_SEGMENT_KEY.toUpperCase() }),
        ])
      : [];
  // Tasks on videos with an annotation frame rate say which frames they annotate.
  const frames =
    task.frameRate !== undefined ? [message("task.frameRate", { rate: task.frameRate })] : [];

  if (type?.shape) {
    const geometry = type.shape.geometry.toLowerCase();
    const kind = shapeKind(type.shape);
    const shape = type.shape;
    // Shapes on surface meshes are placed and painted in 3D.
    const entry = manifest.modalities.find(({ id }) => id === task.modality);
    const onMesh =
      entry !== undefined &&
      (registry.modality(entry.plugin)?.descriptor.coordinateSpaces.includes("mesh") ?? false);
    const messageOf = (): string =>
      onMesh && kind === "point"
        ? "task.meshPoint"
        : `task.${kind.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())}`;
    const labels = attempt(() => shape.labels(task.config), []);
    return labels
      .flatMap((label, index) =>
        step(
          `shape-label-${label.id}`,
          [
            message(messageOf(), {
              label: nameOf(text, label.name, label.id),
              key: key(index === 0 ? keys.tool : undefined),
            }),
            ...(index === 0 ? [...frames, ...guideline, ...required] : []),
            ...plain(text, labelGuides.get(label.id)),
          ],
          { within, title },
        ),
      )
      .concat(
        // Editing without dragging, and holes, once the task has labels to draw.
        labels.length === 0
          ? []
          : step(
              "shape-labels",
              [
                message(onMesh ? "task.meshShapeEdit" : "task.shapeEdit"),
                ...(geometry === "polygon"
                  ? [
                      message("task.hole", { key: keyText(HOLE_KEY) }),
                      ...(kind === "polygon"
                        ? [message("task.redraw", { key: keyText(MAGNETIC_KEY) })]
                        : []),
                    ]
                  : []),
              ],
              { within, title },
            ),
      )
      .concat(
        // On a volume the list follows the slice shown.
        labels.length === 0 || onMesh || task.level !== "series"
          ? []
          : step("slice-scope", [message("task.sliceScope")], { within }),
      )
      .concat(
        // The toolbar's polygon tool: selecting a polygon turns it on, to fix the outline.
        kind === "polygon" && labels.length > 0
          ? step("palette-tool-polygon", [
              message("task.polygonTool", {
                key: keyText(TOOL_KEYS.polygon),
                magnetic: keyText(MAGNETIC_KEY),
              }),
            ])
          : [],
      )
      .concat(geometry === "polygon" ? smart() : []);
  }
  if (type?.labelmap) {
    // Masks of asset-level tasks lie on one image each and are painted on it;
    // on videos, one mask per annotated frame.
    const image = task.level === "asset";
    const entry = manifest.modalities.find(({ id }) => id === task.modality);
    const video =
      image &&
      entry !== undefined &&
      (registry.modality(entry.plugin)?.descriptor.coordinateSpaces.includes("media-time") ??
        false);
    const tool = type.labelmap;
    const labels = attempt(() => tool.labels(task.config), []);
    return [
      ...labels.flatMap((label, index) =>
        step(
          `labelmap-label-${label.id}`,
          [
            message(image ? "task.labelmapImage" : "task.labelmap", {
              label: nameOf(text, label.name, label.id),
              key: key(index === 0 && keys.brush ? MODE_KEYS.brush : undefined),
            }),
            ...(index === 0 ? [...guideline, ...required] : []),
            ...plain(text, labelGuides.get(label.id)),
          ],
          { within, title },
        ),
      ),
      ...(video
        ? step("labelmap-frames", [message("task.frameMasks"), ...frames], { within })
        : []),
      // The brush modes are the toolbar's.
      ...step("palette-tools", [
        message("task.brushModes", {
          brush: MODE_KEYS.brush.toUpperCase(),
          eraser: MODE_KEYS.eraser.toUpperCase(),
          grow: MODE_KEYS.grow.toUpperCase(),
          lasso: keyText(MODE_KEYS.lasso),
          rectangle: keyText(MODE_KEYS.rectangle),
          circle: keyText(MODE_KEYS.circle),
        }),
      ]),
      ...step("labelmap-size", [message(image ? "task.brushSizeImage" : "task.brushSize")], {
        within,
      }),
      ...(image ? [] : step("labelmap-range", [message("task.brushOptions")], { within })),
      // On a volume the labels painted follow the slice shown.
      ...(image ? [] : step("slice-scope", [message("task.sliceScope")], { within })),
      // Whether a stroke replaces other classes: the reader's toggle, or the task's setting.
      ...step("palette-paint-over", [
        (task.config as { paintOverLocked?: unknown } | undefined)?.paintOverLocked === true
          ? message("task.paintOverLocked")
          : message("task.paintOver", { key: keyText(PAINT_OVER_KEY) }),
      ]),
      ...(image
        ? []
        : step("palette-interpolate", [
            message("task.interpolate", { key: INTERPOLATE_KEY.toUpperCase() }),
          ])),
      ...(image ? [] : smart()),
    ];
  }
  // Coded terms and files say how their control works.
  const special = type?.id.startsWith("ygg.ontology.")
    ? "task.ontology"
    : type?.id.startsWith("ygg.attachment.")
      ? "task.attachment"
      : type?.id === "ygg.temporal.interval"
        ? "task.interval"
        : type?.id === "ygg.temporal.frame-tag"
          ? "task.frameTag"
          : type?.id === "ygg.temporal.phases"
            ? "task.phases"
            : type?.id === "ygg.signal.interval"
              ? "task.signalInterval"
              : type?.id === "ygg.signal.event"
                ? "task.signalEvent"
                : undefined;
  if (special) {
    return step(within, [message(special), ...frames, ...required, ...guideline], { title });
  }
  const keysOf = type?.numberKeys;
  const count = keysOf
    ? Math.min(
        10,
        attempt(() => keysOf.count(task.config), 0),
      )
    : 0;
  const how =
    count > 0
      ? message("task.choice", { count, last: lastKey(count) })
      : type?.input
        ? message("task.value")
        : message("task.other");
  // Dictation: a transcription processor bound to a free-text task.
  const dictated =
    assisted && type?.id === "ygg.value.text"
      ? step("dictation", [message("task.dictation")], { within })
      : [];
  return [...step(within, [how, ...required, ...guideline], { title }), ...dictated];
}

/**
 * The step of a geometry or labelmap task's region-level tasks, on the task in the panel:
 * which tasks each of its shapes or masks answers, and, when one is required, the mark on shapes
 * still missing it. Region tasks the panel does not offer (geometry, labelmaps) are left out.
 */
export function regionSteps(task: Task, options: GenerateOptions): TourStep[] {
  const { manifest, registry, text, list } = options;
  const regions = manifest.tasks.filter((candidate) => {
    if (candidate.level !== "region" || candidate.regionOf !== task.id) return false;
    const type = registry.annotationType(candidate.type);
    return type !== undefined && !type.shape && !holdsFiles(type);
  });
  if (regions.length === 0) return [];
  const name = nameOf(text, task.name, task.id);
  return step(
    `task-${task.id}`,
    [
      message("task.region", {
        task: name,
        tasks: list(regions.map((region) => nameOf(text, region.name, region.id))),
      }),
      ...(regions.some((region) => region.required) ? [message("task.regionRequired")] : []),
      ...regions.flatMap((region) => plain(text, manifest.guides?.tasks?.[region.id])),
    ],
    { title: message("task.regionTitle", { task: name }) },
  );
}

/**
 * The workspace tour: the project's introduction, the zones (the worklist drawer, the viewer, its
 * toolbar, the work column, the side bar), the tasks on screen in the panel's order (with their
 * keys and guidelines, and the region tasks of their shapes), then submitting, the queue and the
 * More menu.
 */
export function workspaceTour(options: WorkspaceTourOptions): Tour {
  const { manifest, registry, text } = options;
  const tasks = options.tasks ?? manifest.tasks;
  const canWrite = options.canWrite ?? true;
  const annotating = options.annotating ?? false;
  const explicit = options.manifest.settings?.submission === "explicit";
  // A tool key arms the first task on screen with that geometry; the brush keys, the first
  // labelmap task.
  const toolTaken = new Set<string>();
  let brushTaken = false;
  // Region-level tasks are told with the task whose shapes they annotate.
  const perTask = tasks.flatMap((task) => {
    if (task.level === "region") return [];
    const type = registry.annotationType(task.type);
    const kind = type?.shape ? shapeKind(type.shape) : undefined;
    let tool: string | undefined;
    if (kind && !toolTaken.has(kind)) {
      toolTaken.add(kind);
      tool = TOOL_KEYS[kind];
    }
    // The brush keys reach the first labelmap task, on a volume or on an image.
    const painted = !!type?.labelmap;
    const brush = painted && !brushTaken;
    if (painted) brushTaken = true;
    return [
      ...taskSteps(task, options, canWrite ? { tool, brush } : {}),
      ...regionSteps(task, options),
    ];
  });
  const opinions = [
    message("workspace.review"),
    ...(tasks.some((task) => (task.readers ?? 1) > 1 || task.correction === true)
      ? [message("workspace.opinions")]
      : []),
  ];
  const steps: TourStep[] = [
    ...step("workspace-top-bar", plain(text, manifest.guides?.intro), {
      title: message("workspace.introTitle"),
    }),
    // The worklist is a drawer: its way in is the top bar's first button.
    ...step("toggle-worklist", [message("workspace.worklist", { key: WORKLIST_KEY })]),
    ...step("workspace-viewer", [message("workspace.viewer")]),
    // The toolbar, above the image.
    ...step("viewer-toolbar", [message("workspace.toolbar")]),
    // Shown only on a picture, to members who may upload.
    ...step("stack-picture", [message("workspace.picture")]),
    // Shown only on a video or an ultrasound cine loop.
    ...step("video-bar", [message("workspace.video")]),
    // Shown only on an ultrasound image with calibrated regions.
    ...step("stack-regions", [message("workspace.regions")]),
    // Shown only on a whole-slide image.
    ...step("slide-canvas", [message("workspace.slide")]),
    // Shown only on a surface mesh.
    ...step("mesh-canvas", [message("workspace.mesh")]),
    // Shown only on a recording.
    ...step("signal-canvas", [message("workspace.signal")]),
    // Shown only on a slide of several planes, a confocal stack.
    ...step("slide-planes", [message("workspace.slidePlanes")]),
    // The work column holds the item's tasks in view and annotation mode alike; a member who
    // may not annotate has none, and is told so on the bar's View only.
    ...(canWrite
      ? step("workspace-task-panel", [message("workspace.tasks")])
      : step("view-only", [message("workspace.readOnly")])),
    ...step("rail", [message("workspace.rail")]),
    // Annotation mode shows one task at a time.
    ...(annotating ? step("task-switcher", [message("workspace.switcher")]) : []),
    // Answers change in annotation mode only.
    ...(canWrite
      ? annotating
        ? step("view-mode", [
            message("workspace.exitAnnotate", { submits: explicit ? "yes" : "no" }),
          ])
        : step("annotate-mode", [message("workspace.annotate")])
      : []),
    ...perTask,
    // The sync cloud says where answers stand, and the tour how they become submitted.
    ...(canWrite
      ? step("sync-state", [message("workspace.sync", { submits: explicit ? "yes" : "no" })])
      : []),
    ...(canWrite
      ? step("next-item", [message("workspace.next", { key: NEXT_KEY.toUpperCase() })])
      : []),
    // Opinions: the side bar's on a desktop, the task sheet's choice on a phone.
    ...["rail-opinions", "task-mode"].flatMap((anchor) => step(anchor, opinions)),
    ...step("rail-guidelines", [message("workspace.guidelines")]),
    // Agent replays of the open series, in view mode: shown only when it has some.
    ...(annotating ? [] : step("rail-replay", [message("workspace.replay")])),
    // An item's annotation sessions, in view mode.
    ...(annotating ? [] : step("rail-history", [message("workspace.history")])),
    // The top bar's More menu: the keyboard shortcuts, focus mode, pop out (the task panel in
    // annotation mode, and the viewer; where the browser can), this guide and the account.
    ...step("workspace-more", [
      message("workspace.more"),
      ...(annotating ? [message("workspace.popOut")] : []),
      message("workspace.popOutViewer"),
    ]),
  ];
  // A toolbar tool told by several tasks (smart segment, the brush) is told once.
  const told = new Set<string>();
  const once = steps.filter(({ anchor, within }) => {
    if (within !== undefined || !anchor.startsWith("palette-")) return true;
    if (told.has(anchor)) return false;
    told.add(anchor);
    return true;
  });
  return { id: "workspace", steps: once as Tour["steps"] };
}

/**
 * The upload tour: what to drop (each modality entry's formats and sequences), pseudonyms, the
 * clinical form, timepoints and required series, then review and upload.
 */
export function uploadTour(options: GenerateOptions): Tour {
  const { manifest, registry, text, list } = options;
  const imaging = manifest.modalities.filter(
    (entry) => (registry.modality(entry.plugin)?.descriptor.formats.length ?? 0) > 0,
  );
  const entryName = (entry: (typeof manifest.modalities)[number]) =>
    nameOf(text, entry.name, entry.id);
  const entries = imaging.flatMap((entry) => {
    const formats = registry
      .modality(entry.plugin)
      ?.descriptor.formats.filter((format) => !entry.formats || entry.formats.includes(format.id))
      .map((format) => format.name);
    const sequences = entry.sequences?.map((sequence) => nameOf(text, sequence.name, sequence.id));
    return [
      message("upload.entry", { entry: entryName(entry), formats: list(formats ?? []) }),
      ...(sequences?.length
        ? [message("upload.sequences", { entry: entryName(entry), sequences: list(sequences) })]
        : []),
    ];
  });
  const structure = manifest.structure;
  const fields = (structure?.clinicalForm ?? []).map((field) => nameOf(text, field.name, field.id));
  const timepoints = (structure?.timepoints ?? []).map((timepoint) =>
    nameOf(text, timepoint.name, timepoint.id),
  );
  const required = (structure?.requiredSeries ?? []).map((rule) => {
    const entry = manifest.modalities.find((candidate) => candidate.id === rule.modality);
    const sequence = entry?.sequences?.find((candidate) => candidate.id === rule.sequence);
    const name = entry ? entryName(entry) : rule.modality;
    return sequence ? `${name} ${nameOf(text, sequence.name, sequence.id)}` : name;
  });
  const steps: TourStep[] = [
    ...(imaging.length > 0
      ? step("upload-drop", [message("upload.drop"), ...entries, message("upload.scan")])
      : step("upload-add-patient", [message("upload.addPatient")])),
    ...step("upload-pseudonym", [message("upload.pseudonym")]),
    ...step("upload-import-mapping", [message("upload.mapping")]),
    ...(fields.length > 0
      ? step("upload-form", [message("upload.form", { fields: list(fields) })])
      : []),
    ...(timepoints.length > 0
      ? step("upload-timepoint", [message("upload.timepoint", { timepoints: list(timepoints) })])
      : []),
    ...(required.length > 0
      ? step("upload-study", [message("upload.required", { series: list(required) })])
      : []),
    ...(imaging.length > 0 ? step("upload-series-modality", [message("upload.assign")]) : []),
    ...(imaging.length > 0 ? step("upload-review", [message("upload.review")]) : []),
    // Shown only for ultrasound images with calibrated regions.
    ...(imaging.some(
      (entry) => registry.modality(entry.plugin)?.descriptor.category === "ultrasound",
    )
      ? step("upload-review-scan", [message("upload.scanRegions")])
      : []),
    // Shown for series whose pixels can be previewed: pictures and image DICOM.
    ...(imaging.length > 0 ? step("upload-review-pixels", [message("upload.pixels")]) : []),
    ...step("upload-start", [message("upload.start")]),
    ...(imaging.length > 0 ? step("upload-resume", [message("upload.kept")]) : []),
  ];
  return { id: "upload", steps: steps as Tour["steps"] };
}

/** The first step of the project page's tour, which says what the reader's role does there. */
export function projectRoleStep(role: string | undefined): TourStep {
  return {
    anchor: "project-role",
    body: [message("project.role", { role: role ?? "other" })],
  };
}

/** A key as the guides write it: `G`, `Shift+D`, `Alt+G`. */
export function keyText(value: string): string {
  return value
    .split("+")
    .map((part) =>
      part.length > 1 ? `${part.charAt(0).toUpperCase()}${part.slice(1)}` : part.toUpperCase(),
    )
    .join("+");
}
