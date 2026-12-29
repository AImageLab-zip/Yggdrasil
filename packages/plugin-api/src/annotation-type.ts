import {
  type ConsensusRule,
  type DocumentSchemaId,
  type Measurements,
  type Name,
  type SchemaTypes,
  type Selector,
  type Task,
  type Text,
  type ValidationResult,
  validate,
} from "@yggdrasil/specs";
import type { ComponentType } from "react";

export type TaskLevel = Task["level"];

/** A selector geometry type (`specs/annotation/selectors-v1`). */
export type GeometryType =
  | "Point"
  | "Box"
  | "Polygon"
  | "LineString"
  | "MultiLineString"
  | "Ellipse"
  | "OrientedBox"
  | "VertexSet";

/**
 * How a shape type is drawn and measured: the gesture its tool takes and the quantities it
 * reports. Several kinds share a geometry (a probe is a point). `freehand` is kept so types that
 * name it still load, but since 1.15.0 it is drawn as `polygon` is, with the one outline tool
 * (clicks for corners, drags to trace): `shapeKind` answers `polygon` for it.
 */
export type ShapeKind =
  | "point"
  | "probe"
  | "box"
  | "polygon"
  | "freehand"
  | "line"
  | "polyline"
  | "angle"
  | "cobb"
  | "bidirectional"
  | "ellipse"
  | "oriented-box"
  | "mesh-region";

/** The drawing kind of a geometry when a type names none. */
export const DEFAULT_KINDS: Readonly<Record<GeometryType, ShapeKind>> = {
  Point: "point",
  Box: "box",
  Polygon: "polygon",
  LineString: "polyline",
  MultiLineString: "cobb",
  Ellipse: "ellipse",
  OrientedBox: "oriented-box",
  VertexSet: "mesh-region",
};

/** A catalog message: its ID and English text (what React Intl's `defineMessages` returns). */
export interface HelpMessage {
  readonly id: string;
  readonly defaultMessage: string;
}

/**
 * A message of a plugin's catalog with the values it formats (1.10.0): what the host shows for a
 * plugin in the interface's language, such as an upload refusal's reason. `id` is a catalog ID
 * (a catalog plugin's are under its package ID, `docs/architecture.md` §36) and `defaultMessage`
 * its English text, shown when no catalog holds the ID.
 */
export interface PluginMessage {
  readonly id: string;
  readonly defaultMessage: string;
  /** ICU arguments of the message. */
  readonly values?: Readonly<Record<string, string | number>>;
}

/**
 * A type's `description`, `example` and `helpIds` from two catalog messages (1.4.0), so that the
 * host translates them: `...typeHelp(messages.description, messages.example)`.
 */
export function typeHelp(
  description: HelpMessage,
  example: HelpMessage,
): Required<Pick<AnnotationTypePlugin, "description" | "example" | "helpIds">> {
  return {
    description: description.defaultMessage,
    example: example.defaultMessage,
    helpIds: { description: description.id, example: example.id },
  };
}

/**
 * How a plugin's option reads in the project set-up (1.19.0): the row that offers it, and its "How
 * it works" card. Built-in plugins name catalog messages of the app, catalog plugins messages of
 * their own catalogs.
 */
export interface PluginCard {
  /** The row's few words, from the reader's side ("Paint structures"); without it, the name. */
  readonly title?: HelpMessage;
  /** How readers do it, in two sentences at most. */
  readonly how: HelpMessage;
  /** What data comes out of it, in one sentence. */
  readonly data?: HelpMessage;
  /** A small picture, where one helps (`Drawing` of `@yggdrasil/ui`); it takes no props. */
  readonly drawing?: ComponentType;
}

/**
 * Where an annotation type stands among what readers can be asked to do: marked on the image, a
 * measure taken on it, a question answered, or marked in time.
 */
export type TypeGroup = "image" | "measure" | "question" | "time";

/** An annotation type's card (1.19.0). */
export interface TypeCard extends PluginCard {
  /** Without it, a type that draws is `image` and any other `question`. */
  readonly group?: TypeGroup;
}

/** The value a show-if condition compares (`specs/README.md`, Show-if conditions). */
export type ConditionValue = string | number | boolean | readonly string[];

/**
 * An annotation-type plugin (spec §6, layer 1). Built-in and third-party types implement the same
 * contract; `Body` and `Config` are the types their schemas describe.
 */
export interface AnnotationTypePlugin<Body = unknown, Config = unknown> {
  /** Plugin ID; manifests refer to the type as `id@<major of version>`. */
  readonly id: string;
  readonly version: string;
  /** English display name; `nameId` translates it. */
  readonly name: string;
  /**
   * The catalog ID under which the host's message catalogs translate `name` (1.10.0): an ID of
   * the app's catalogs (built-in types), or of the plugin's own catalogs, which a catalog plugin
   * ships in its package (`messages`) and the host merges for the interface's language. Without
   * it, or while no catalog holds it, `name` shows.
   */
  readonly nameId?: string;
  /**
   * The ref (`id@major`) of the type new tasks take instead of this one (1.15.0). The host no
   * longer offers this type where a new task's type is picked (the settings editor, the
   * assistant), but it stays registered: tasks that already have it keep loading, showing and
   * editing their annotations, and their type picker still names it. Built-in: the freehand type,
   * superseded by the polygon type, whose outline tool both clicks and traces.
   */
  readonly supersededBy?: string;
  /**
   * What a task of the type records, in one or two English sentences, for the wizard's "Add
   * task" picker and task editor (1.4.0). Optional: plugins built against older versions have
   * none and are listed by name.
   */
  readonly description?: string;
  /** A short English example of when to use the type, such as "Lung-RADS category" (1.4.0). */
  readonly example?: string;
  /**
   * Catalog IDs under which the host's message catalogs translate `description` and `example`
   * (1.4.0). Built-in types name the app's catalog IDs; since 1.10.0 a catalog plugin names IDs
   * of its own catalogs (see `nameId`).
   */
  readonly helpIds?: { readonly description: string; readonly example: string };
  /**
   * The type's row and "How it works" card in the project set-up (1.19.0). Optional: without it
   * the row shows the type's name and the card its `description` and `example`.
   */
  readonly card?: TypeCard;
  /** The body schema and its validator. */
  readonly body: SchemaCheck<Body>;
  /** The task-config schema and its validator. */
  readonly config: SchemaCheck<Config>;
  /**
   * The config a new task or form field of the type starts from in the wizard. The app
   * knows the built-in types' starting configs; third-party types whose configs need values give
   * one here.
   */
  readonly defaultConfig?: Config;
  /** Task levels the type may be configured at: the target kinds it allows (region → annotation). */
  readonly levels: readonly TaskLevel[];
  /**
   * The modality plugins (refs, `id@major`) whose series a third-party type's series-, asset- and
   * region-level tasks may target. Built-in modality descriptors list the built-in types
   * they take (`annotationTypes`); a catalog plugin cannot change them, so its types name the
   * modalities instead. Without it, a third-party type is offered at patient and study level and
   * on entries of third-party modalities. Built-in types leave it out.
   */
  readonly modalities?: readonly string[];
  readonly selector: SelectorRule;
  /** Checks that need the task config, such as option IDs existing (payload rule 1). */
  readonly validate?: (body: Body, config: Config) => readonly PayloadProblem[];
  /** The value show-if conditions compare; types without one cannot be referenced. */
  readonly conditionValue?: (body: Body) => ConditionValue | undefined;
  /**
   * The config's IDs that bodies refer to (options, levels, labels). Manifest rule 6 keeps those
   * in use: before publishing a version without some of them, the wizard decrypts the task's
   * annotations and counts the bodies that use them. Types with no such IDs leave it out.
   */
  readonly references?: References<Body, Config>;
  /**
   * Number keys (spec §12): digits 1–9 and 0 pick the type's options. Inputs bind them while
   * focus is inside the field; a task panel binds them to its active task.
   */
  readonly numberKeys?: NumberKeys<Body, Config>;
  /**
   * How several readers' annotations combine by default (a task's `consensus` overrides it):
   * `majority-vote`, `median`, `mean`, `staple`, or `none` (only an adjudicator's pick).
   */
  readonly aggregation: string;
  /**
   * The consensus of readers' bodies by `rule`, or undefined when they have none (a tie,
   * or a rule the type does not support). Types whose bodies the host combines (masks) and those
   * with no consensus but an adjudicator's pick leave it out.
   */
  readonly consensus?: (
    bodies: readonly Body[],
    rule: ConsensusRule,
    config: Config,
  ) => Body | undefined;
  /**
   * How the statistics page compares readers' answers: the scale of the answer and the
   * value a body gives. Shapes and masks are compared by the host (Dice and IoU of their areas),
   * so `shape` and `labelmap` types leave it out, as do types with no measure (free text).
   */
  readonly agreement?: Agreement<Body, Config>;
  /**
   * How large an annotation is (1.6.0): a mask's volume, a shape's area or length, an interval's
   * duration, how many options or files it holds, a text's length. The statistics page sums and
   * compares it per label. Types with no such size (a point, a single choice, a number) leave it
   * out.
   */
  readonly extent?: Extent<Body, Config>;
  /**
   * How two readers' annotations of one target are compared pair by pair (1.6.0): by overlap
   * (Dice and IoU of masks, areas, mesh regions; temporal IoU of intervals) or by the distance
   * between matched positions (points, tagged frames, events). Types compared on a scale
   * (`agreement`: kappa, alpha, ICC) leave it out, as do types with no measure (free text).
   */
  readonly compare?: Comparison<Body, Config>;
  /** Form control or drawing tool. */
  readonly input?: ComponentType<InputProps<Body, Config>>;
  /**
   * An answer as text (1.8.0): what the task panel shows outside annotation mode, and to members
   * who cannot answer, in place of a disabled `input`. The host shows the field's name above it
   * and says when there is no answer, so it renders a body only. Types without one are shown
   * with their `input`, disabled.
   */
  readonly display?: ComponentType<DisplayProps<Body, Config>>;
  /** Wizard editor for the task config. */
  readonly configEditor?: ComponentType<ConfigEditorProps<Config>>;
  /**
   * Drawing: each annotation of the type is one shape, drawn in viewers with the tool of
   * its selector geometry and carrying one label. Viewers draw saved shapes from their selectors,
   * so a type needs no rendering code of its own.
   */
  readonly shape?: ShapeTool<Body, Config>;
  /**
   * Segmentation: each annotation of the type is one multi-label mask held in a derived
   * asset (`specs/geometry/volume-v1.md` §6), painted in volume viewers. The host keeps the mask
   * and its saving; the type says how its body names the mask and its segments.
   */
  readonly labelmap?: LabelmapTool<Body, Config>;
  /**
   * The derived assets a body references (spec §6: dense data lives in its own asset). Writers
   * list them on the revision, so the server checks that they exist under the target's series.
   */
  readonly assets?: (body: Body) => readonly string[];
  /**
   * In-page guides: the options, levels or labels of a config with their written
   * guidelines, which the task panel shows as cards and the wizard edits. Types whose configs
   * list no such items leave it out.
   */
  readonly guidelines?: Guidelines<Config>;
}

/**
 * What a type's answers measure, for inter-reader agreement:
 *
 * - `nominal`: one category (Cohen's and Fleiss' kappa, Krippendorff's alpha);
 * - `ordinal`: one category of an ordered scale (also Krippendorff's ordinal alpha);
 * - `interval`: a number (ICC, Krippendorff's interval alpha);
 * - `set`: a subset of the categories, compared category by category as yes or no.
 */
export type AgreementScale = "nominal" | "ordinal" | "interval" | "set";

/** A category an answer may take, in config order: a name, or a catalog message (yes, no). */
export interface AgreementCategory {
  readonly id: string;
  readonly name?: Name;
  /** A FormatJS message descriptor the host formats when the category has no `name`. */
  readonly message?: { readonly id: string; readonly defaultMessage: string };
}

export interface Agreement<Body, Config> {
  readonly scale: AgreementScale;
  /** A category ID (`nominal`, `ordinal`), a number (`interval`) or category IDs (`set`). */
  readonly value: (body: Body) => string | number | readonly string[];
  /** The categories, in order (an ordinal scale's from lowest); none for `interval`. */
  readonly categories?: (config: Config) => readonly AgreementCategory[];
}

/**
 * What an annotation's extent measures (1.6.0): `volume`, `area` or `length` of what it covers,
 * `duration` of its intervals, `count` of the options, terms or files it holds, `characters` of
 * its text.
 */
export type ExtentKind = "volume" | "area" | "length" | "duration" | "count" | "characters";

/** A body's extent, or that of its part with one label. */
export interface ExtentPart {
  /** The label (or option) the part has; none when the whole body counts. */
  readonly label?: string;
  readonly value: number;
  /**
   * The unit: `mm3`, `mm2`, `mm` (or `px3`, `px2`, `px` without a scale), `s` (seconds), `frames`,
   * or `1` (a plain count).
   */
  readonly unit: string;
}

export interface Extent<Body, Config> {
  readonly kind: ExtentKind;
  /**
   * The body's extent, per label where its labels have one; empty when the body does not say
   * (a shape drawn before its client measured it: the host may measure its selector). Without
   * `of`, the host measures: a mask by its voxels, a mesh region by its vertices.
   */
  readonly of?: (body: Body, config: Config) => readonly ExtentPart[];
}

/** How much two readers' annotations cover of one label, in the unit of the type's extent. */
export interface LabelOverlap {
  readonly label: string;
  /** What the first reader covers. */
  readonly a: number;
  /** What the second reader covers. */
  readonly b: number;
  /** What both cover. Dice is 2·both / (a + b), IoU both / (a + b − both). */
  readonly both: number;
}

/** How far apart two readers' positions of one label are. */
export interface LabelDistance {
  readonly label: string;
  /**
   * The mean distance from each position of either reader to the nearest of the other's (the
   * symmetric mean surface distance of point sets); null when only one reader has the label.
   */
  readonly distance: number | null;
  /** The unit: `mm`, `px`, `s`, `frames`. */
  readonly unit: string;
  /** How many positions the first and the second reader have. */
  readonly a: number;
  readonly b: number;
}

/**
 * A pairwise comparison (1.6.0). Without `of`, the host compares: masks by their voxels, shapes
 * by their selectors (areas by overlap, points by distance).
 */
export type Comparison<Body, Config> =
  | {
      readonly measure: "overlap";
      readonly of?: (a: Body, b: Body, config: Config) => readonly LabelOverlap[];
    }
  | {
      readonly measure: "distance";
      readonly of?: (a: Body, b: Body, config: Config) => readonly LabelDistance[];
    };

/** An example image of an option, level or label: an asset of role `example`. */
export interface GuidelineExample {
  /** The example asset's ID. */
  readonly asset: string;
}

/** An option, level or label of a task config, with its written guideline. */
export interface GuidelineItem {
  readonly id: string;
  readonly name: Name;
  readonly guideline?: Text;
  /** Its example images, in order (1–4); none when it has none. */
  readonly examples?: readonly GuidelineExample[];
  /** A label's colour (`#RRGGBB`); options and levels have none. */
  readonly color?: string;
}

/** Where a type's config keeps a guideline per option, level or label. */
export interface Guidelines<Config> {
  /** The items of `config`, in config order. */
  readonly items: (config: Config) => readonly GuidelineItem[];
  /** `config` with item `id`'s guideline replaced, or removed when `guideline` is undefined. */
  readonly withGuideline: (config: Config, id: string, guideline: Text | undefined) => Config;
  /** `config` with item `id`'s example images replaced, or removed when `examples` is empty. */
  readonly withExamples: (
    config: Config,
    id: string,
    examples: readonly GuidelineExample[],
  ) => Config;
}

/**
 * The guidelines of configs that list their items under `key` (`options`, `scale`, `labels`),
 * each item an `Option` or a `Label` of the common schema.
 */
export function itemGuidelines<Config>(key: string): Guidelines<Config> {
  type Item = {
    id: string;
    name: Name;
    guideline?: Text;
    examples?: readonly GuidelineExample[];
    color?: string;
  };
  const list = (config: Config): readonly Item[] => {
    const items: unknown =
      typeof config === "object" && config !== null ? (config as Record<string, unknown>)[key] : [];
    return Array.isArray(items) ? (items as Item[]) : [];
  };
  return {
    items: (config) =>
      list(config).map(({ id, name, guideline, examples, color }) => ({
        id,
        name,
        ...(guideline !== undefined && { guideline }),
        ...(examples !== undefined && examples.length > 0 && { examples }),
        ...(color !== undefined && { color }),
      })),
    withGuideline: (config, id, guideline) =>
      ({
        ...(config as object),
        [key]: list(config).map((item) => {
          if (item.id !== id) return item;
          const next: Item = { ...item };
          if (guideline === undefined) delete next.guideline;
          else next.guideline = guideline;
          return next;
        }),
      }) as Config,
    withExamples: (config, id, examples) =>
      ({
        ...(config as object),
        [key]: list(config).map((item) => {
          if (item.id !== id) return item;
          const next: Item = { ...item };
          if (examples.length === 0) delete next.examples;
          else next.examples = examples.map((example) => ({ ...example }));
          return next;
        }),
      }) as Config,
  };
}

/** How a segmentation type's bodies carry their mask and labels. */
export interface LabelmapTool<Body, Config> {
  /** The labels a mask may hold, in config order, with their colours (`#RRGGBB`). */
  readonly labels: (config: Config) => readonly ShapeLabel[];
  /** The body of mask asset `mask` whose voxel values stand for `segments`. */
  readonly body: (mask: string, segments: readonly LabelmapSegmentRef[]) => Body;
  /** The asset ID of a body's mask. */
  readonly mask: (body: Body) => string;
  /** The voxel values of a body's mask and the label IDs they stand for. */
  readonly segments: (body: Body) => readonly LabelmapSegmentRef[];
}

/** A voxel value of a mask (1–65535; 0 is background) and the label ID it stands for. */
export interface LabelmapSegmentRef {
  readonly value: number;
  readonly label: string;
  /** How many voxels hold `value` (1.9.0), as counted when the mask was saved; absent: unknown. */
  readonly voxels?: number;
}

/** How a shape type's annotations are drawn and labelled. */
export interface ShapeTool<Body, Config> {
  /** The selector geometry each annotation carries. */
  readonly geometry: GeometryType;
  /** The drawing gesture and the measurements; the geometry's default when absent. */
  readonly kind?: ShapeKind;
  /** The labels a shape may carry, in config order, with their colours (`#RRGGBB`). */
  readonly labels: (config: Config) => readonly ShapeLabel[];
  /**
   * The body of a new shape with label `label` (a label ID) and, for types that measure, what the
   * viewer measured on it (`common/v1` `Measurements`).
   */
  readonly body: (label: string, measurements?: Measurements) => Body;
  /** The label ID of a body. */
  readonly label: (body: Body) => string;
  /** The measurements a body holds, for types that measure. */
  readonly measurements?: (body: Body) => Measurements | undefined;
  /**
   * Checks of the selector's geometry beyond the schema (the number of positions a line, an
   * angle or a Cobb angle has), as payload problems with pointers into the geometry.
   */
  readonly checkGeometry?: (geometry: { readonly type: string }) => readonly PayloadProblem[];
}

/**
 * The drawing kind of a shape type. A `freehand` kind is drawn with the outline tool, as a
 * polygon is (1.15.0): one tool clicks corners and traces, so freehand tasks get its gesture, key
 * and edits.
 */
export function shapeKind(shape: {
  readonly geometry: GeometryType;
  readonly kind?: ShapeKind;
}): ShapeKind {
  const kind = shape.kind ?? DEFAULT_KINDS[shape.geometry];
  return kind === "freehand" ? "polygon" : kind;
}

export interface ShapeLabel {
  readonly id: string;
  readonly name: Name;
  readonly color: string;
}

/** The IDs a task config defines for bodies to use, and those a body uses (manifest rule 6). */
export interface References<Body, Config> {
  /** Every ID of `config` that a body may name. */
  readonly defined: (config: Config) => readonly string[];
  /** The IDs of the config that `body` names. */
  readonly used: (body: Body) => readonly string[];
  /**
   * `body` with the IDs `map` names replaced by their new IDs (a manifest edit renamed or
   * merged options, levels or labels); IDs it does not name stay. Merged IDs collapse where the
   * body keeps a set. The host validates the result against the new config: a body it cannot
   * map (two segments of a mask on one label) is archived instead.
   */
  readonly rename: (body: Body, map: ReadonlyMap<string, string>) => Body;
}

/** `id` renamed by `map`, or as it is. */
export function renamed(id: string, map: ReadonlyMap<string, string>): string {
  return map.get(id) ?? id;
}

/** `ids` renamed by `map`, merged ones once, in their first order. */
export function renamedSet<T extends string>(
  ids: readonly T[],
  map: ReadonlyMap<string, string>,
): T[] {
  return [...new Set(ids.map((id) => renamed(id, map) as T))];
}

/** What the number keys of a type do: option `index` is the key `(index + 1) % 10`. */
export interface NumberKeys<Body, Config> {
  /** How many options of `config` the keys reach (at most 10). */
  readonly count: (config: Config) => number;
  /**
   * The body after the key of option `index` (0 for the key 1); `undefined` is unanswered.
   * `context` (1.10.0) says where the key landed: the item the reader last chose in the type's
   * control (`InputProps.onItemFocus`), so that a type whose answer holds several items (a tooth
   * chart, a table's rows) can apply the digit to that item only. Hosts before 1.10.0 pass none.
   */
  readonly pick: (
    config: Config,
    value: Body | undefined,
    index: number,
    context?: NumberKeyContext,
  ) => Body | undefined;
}

/** Where a number key landed (1.10.0). */
export interface NumberKeyContext {
  /**
   * The item of the answer the reader last chose in the type's control, as the control reported
   * it (`InputProps.onItemFocus`); absent when it reported none, or cleared it.
   */
  readonly item?: string;
}

/** A JSON Schema `$id` and a validator for it that compiles nothing at runtime. */
export interface SchemaCheck<T> {
  readonly schema: string;
  readonly validate: (data: unknown) => ValidationResult<T>;
}

/** A check against one of the schemas in `@yggdrasil/specs`. */
export function specsSchema<K extends DocumentSchemaId>(schema: K): SchemaCheck<SchemaTypes[K]> {
  return { schema, validate: (data) => validate(schema, data) };
}

/**
 * Which selectors a payload may carry (payload rule 2). With `geometry`, a selector with that
 * geometry is required; without, the selector designates a whole frame or volume and has none.
 */
export interface SelectorRule {
  readonly required: boolean;
  readonly geometry?: GeometryType;
  /** Selector spaces allowed; any when omitted. */
  readonly spaces?: readonly Selector["space"][];
}

/** A payload rule violation. `pointer` is a JSON pointer into the payload; `code` is stable. */
export interface PayloadProblem {
  readonly pointer: string;
  readonly code: string;
  /** Developer-facing detail (English), never shown as is. */
  readonly detail?: string;
}

/**
 * Display text for a manifest `Name` or `Text` (`specs/README.md`): the plaintext, the decrypted
 * text of an `EncryptedText`, or a placeholder while it cannot be decrypted. The host supplies it.
 */
export type TextLookup = (text: Name) => string;

/**
 * Props of a type's form control. `undefined` is unanswered: a control reports it when its
 * value is cleared rather than producing a body its schema rejects (an empty text or selection).
 */
export interface InputProps<Body, Config> {
  readonly config: Config;
  readonly value: Body | undefined;
  readonly onChange: (value: Body | undefined) => void;
  /** The field's name, already resolved for display. */
  readonly label: string;
  readonly required: boolean;
  readonly disabled?: boolean;
  /** Why the value is invalid or missing, already localized by the host; shown with the field. */
  readonly errorMessage?: string;
  /** Resolves option and level names from the config. */
  readonly text: TextLookup;
  /**
   * The control reports the item of its answer the reader is on (1.10.0): a tooth, a row, a
   * part. The host passes it to `numberKeys.pick` (`NumberKeyContext.item`) when a digit is
   * pressed on the task panel outside the control; `undefined` clears it. Hosts before 1.10.0
   * pass none, and controls without items need not call it.
   */
  readonly onItemFocus?: (item: string | undefined) => void;
  /**
   * Answers processors propose for this field (1.13.0): the control marks what they propose on
   * the question itself (the option a proposal picks), without answering. Taking a proposal is
   * the host's. Hosts before 1.13.0 pass none, and controls may ignore it.
   */
  readonly proposed?: readonly Body[];
  /**
   * The empty field's hint (1.14.0), as the host words it for this field: "Start dictating…"
   * where the reader can dictate a free-text answer. Controls with a hint of their own may
   * prefer it; hosts before 1.14.0 pass none.
   */
  readonly placeholder?: string;
  /**
   * The host's number keys act on this field now (1.17.0): of several fields that take digits
   * (`numberKeys`), one at a time. A control that shows its options' keys shows them while this is
   * true or the focus is inside it, when it answers the digits itself; at no other time.
   */
  readonly takesKeys?: boolean;
}

/** Props of a type's `display` (1.8.0): an answer, read only. */
export interface DisplayProps<Body, Config> {
  readonly config: Config;
  readonly value: Body;
  /** The field's name, already resolved for display; the host shows it. */
  readonly label: string;
  /** Resolves option and level names from the config. */
  readonly text: TextLookup;
}

/**
 * Props of a type's task-config editor. It reports every edit, including configs that are not
 * yet valid; the host validates them against the type's config schema. Names it edits become
 * plaintext strings; an encrypted name it leaves alone stays as it was.
 */
export interface ConfigEditorProps<Config> {
  readonly value: Config;
  readonly onChange: (value: Config) => void;
  readonly text: TextLookup;
}
