/**
 * Processor descriptors and keys as an admin hands them to the app (spec §10): the descriptor's
 * exact bytes (the registration record commits to their SHA-256, which the processor checks
 * against the file it runs with), the operator's public keys (`ygg-processor public-keys`), and
 * the manifest entry that enables the processor, checked as the server checks it.
 */
import type {
  Manifest,
  ManifestProcessor,
  ProcessorDescriptor,
  ProcessorInputBinding,
  ProcessorOutputBinding,
} from "@yggdrasil/specs";
import { COVERS_TASK, validate } from "@yggdrasil/specs";

const DESCRIPTOR = "urn:ygg:schema:processor:descriptor:1";
const LOCAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const KEY = /^[A-Za-z0-9+/]{43}=$/;

export interface ParsedDescriptor {
  readonly descriptor: ProcessorDescriptor;
  /** The exact bytes, which the registration hashes. */
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly sha256: Uint8Array<ArrayBuffer>;
}

/** One thing wrong with a descriptor, in terms a person can act on. */
export interface DescriptorProblem {
  /** The member, as a dotted path (`outputs.0.kind`); empty for the whole file. */
  readonly field: string;
  /** Missing, not allowed there, of the wrong type, a value not allowed, or anything else. */
  readonly kind: "missing" | "extra" | "type" | "value" | "other";
  readonly detail: string;
}

/** Why a descriptor or a key file was refused. */
export type InputProblem =
  | { readonly code: "not-json" }
  | {
      readonly code: "invalid";
      readonly pointer: string;
      readonly detail: string;
      /** Every problem, one per member, in the file's order. */
      readonly problems: readonly DescriptorProblem[];
    }
  | { readonly code: "keys" }
  /** The processor's own keys file (`ygg-processor keygen`): private, never to be shared. */
  | { readonly code: "private-keys" };

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** A descriptor file's bytes, parsed and validated against its schema. */
export async function parseDescriptor(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<ParsedDescriptor | InputProblem> {
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { code: "not-json" };
  }
  const result = validate(DESCRIPTOR, document);
  if (!result.ok) {
    const [first] = result.errors;
    return {
      code: "invalid",
      pointer: first?.instancePath || "/",
      detail: first?.message ?? "",
      problems: descriptorProblems(result.errors),
    };
  }
  return { descriptor: result.value, bytes, sha256: await sha256(bytes) };
}

const KINDS: Readonly<Record<string, DescriptorProblem["kind"]>> = {
  required: "missing",
  additionalProperties: "extra",
  type: "type",
  enum: "value",
  const: "value",
  pattern: "value",
  format: "value",
  minLength: "value",
  maxLength: "value",
  minimum: "value",
  maximum: "value",
  minItems: "value",
  maxItems: "value",
  uniqueItems: "value",
};

interface SchemaError {
  readonly instancePath: string;
  readonly keyword: string;
  readonly message?: string | undefined;
  readonly params?: unknown;
}

/**
 * A schema's errors as one problem per member: the error a member names itself (missing, not
 * allowed) is kept over the `anyOf`/`oneOf` around it.
 */
export function descriptorProblems(errors: readonly SchemaError[]): DescriptorProblem[] {
  const found = new Map<string, DescriptorProblem>();
  for (const error of errors) {
    const params = (error.params ?? {}) as {
      missingProperty?: string;
      additionalProperty?: string;
    };
    const member = params.missingProperty ?? params.additionalProperty;
    const pointer = member === undefined ? error.instancePath : `${error.instancePath}/${member}`;
    const field = pointer.split("/").filter(Boolean).join(".");
    const kind = KINDS[error.keyword] ?? "other";
    const kept = found.get(field);
    if (!kept || (kept.kind === "other" && kind !== "other")) {
      found.set(field, { field, kind, detail: error.message ?? error.keyword });
    }
  }
  return [...found.values()];
}

export interface PublicKeys {
  /** Base64, as the registration request takes them. */
  readonly x25519: string;
  readonly ed25519: string;
}

/** The operator's public keys: the JSON `ygg-processor public-keys` prints. */
export function parsePublicKeys(text: string): PublicKeys | InputProblem {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return { code: "not-json" };
  }
  if (typeof document !== "object" || document === null) return { code: "keys" };
  const { x25519, ed25519 } = document as Record<string, unknown>;
  const secret = (key: unknown) =>
    typeof key === "object" && key !== null && ("private" in key || "seed" in key);
  if (secret(x25519) || secret(ed25519)) return { code: "private-keys" };
  if (typeof x25519 !== "string" || typeof ed25519 !== "string") return { code: "keys" };
  if (!KEY.test(x25519) || !KEY.test(ed25519) || x25519 === ed25519) return { code: "keys" };
  return { x25519, ed25519 };
}

export function isProblem<T extends object>(value: T | InputProblem): value is InputProblem {
  return "code" in value;
}

/** A manifest entry ID for a descriptor: the last segment of its ID. */
export function entryIdOf(descriptor: ProcessorDescriptor, taken: Iterable<string>): string {
  const base = (descriptor.id.split(".").at(-1) ?? "processor").slice(0, 60);
  const id = LOCAL_ID.test(base) ? base : "processor";
  const used = new Set(taken);
  if (!used.has(id)) return id;
  let n = 2;
  while (used.has(`${id}-${n}`)) n++;
  return `${id}-${n}`;
}

/** What a manifest's tasks look like to an entry: ID, type and, for its labels, config. */
export interface TaskRef {
  readonly id: string;
  readonly type: string;
  readonly config?: unknown;
}

/** A pipeline's label mapping of an output (contracts 1.63.0): processor label → task label. */
export type OutputMapping = Readonly<Record<string, string | null>>;

/**
 * The labels `output` declares it writes that `task` lacks once `mapping` (the pipeline's, for
 * this output) renames or drops them (registration.py): a processor's results name them, and a
 * task without them refuses each result once the work is done.
 */
export function missingLabels(
  output: ProcessorDescriptor["outputs"][number],
  task: TaskRef,
  mapping: OutputMapping = {},
): string[] {
  const declared = "labels" in output ? (output.labels ?? []) : [];
  if (declared.length === 0) return [];
  const config = task.config as { labels?: readonly { id?: unknown }[] } | undefined;
  const have = new Set((config?.labels ?? []).map((label) => label.id));
  const lacking = new Set<string>();
  for (const label of declared) {
    const target = label in mapping ? mapping[label] : label;
    if (target !== null && target !== undefined && !have.has(target)) lacking.add(target);
  }
  return [...lacking];
}

/** Why the server would refuse to register `descriptor` for `entry` (registration.py). */
export type EntryProblem =
  | { readonly code: "not-in-manifest" }
  | { readonly code: "access-mismatch" }
  | { readonly code: "unsupported-trigger" }
  | { readonly code: "invalid-binding"; readonly output: string; readonly task: string }
  | {
      readonly code: "missing-labels";
      readonly output: string;
      readonly task: string;
      readonly labels: readonly string[];
    }
  | { readonly code: "invalid-input-binding"; readonly input: string; readonly task: string };

/** A manifest modality entry, which a series output's binding names (contracts 1.28.0). */
export interface ModalityRef {
  readonly id: string;
  readonly plugin: string;
}

/** What a box output may suggest instead of answering a task: parts to cover (spec §7). */
export const COVER_TYPE = "ygg.geometry.box@1";

/** Whether an output may suggest what to cover in pictures. */
export const mayCover = (output: ProcessorDescriptor["outputs"][number]): boolean =>
  !isSeriesOutput(output) && output.type === COVER_TYPE;

/** Whether a descriptor output writes derived series rather than annotations (1.28.0). */
export function isSeriesOutput(output: ProcessorDescriptor["outputs"][number]): boolean {
  return output.kind === "series";
}

export function entryProblems(
  descriptor: ProcessorDescriptor,
  entry: ManifestProcessor | undefined,
  tasks: readonly TaskRef[],
  modalities: readonly ModalityRef[] = [],
): EntryProblem[] {
  if (!entry) return [{ code: "not-in-manifest" }];
  const problems: EntryProblem[] = [];
  if (entry.access !== descriptor.access) problems.push({ code: "access-mismatch" });
  if (!descriptor.triggers.includes(entry.trigger)) problems.push({ code: "unsupported-trigger" });
  const types = new Map(tasks.map((task) => [task.id, task.type]));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const plugins = new Map(modalities.map((entry) => [entry.id, entry.plugin]));
  for (const binding of entry.outputs ?? []) {
    const output = descriptor.outputs.find((o) => o.id === binding.output);
    // A series output binds a modality entry of the plugin it produces, an annotation
    // output a task of its type (registration.py).
    const fits =
      output !== undefined &&
      (isSeriesOutput(output)
        ? binding.modality !== undefined && plugins.get(binding.modality) === output.modality
        : binding.task === COVERS_TASK
          ? output.type === COVER_TYPE
          : binding.task !== undefined && types.get(binding.task) === output.type);
    if (!fits) {
      problems.push({
        code: "invalid-binding",
        output: binding.output,
        task: binding.task ?? binding.modality ?? "",
      });
      continue;
    }
    const task = binding.task === undefined ? undefined : byId.get(binding.task);
    const mapping = (binding as { labels?: OutputMapping }).labels;
    const labels = output && task ? missingLabels(output, task, mapping) : [];
    if (task && labels.length > 0) {
      problems.push({ code: "missing-labels", output: binding.output, task: task.id, labels });
    }
  }
  // Input bindings (contracts 1.34.0): an input ID of the descriptor, bound once, to a task of
  // its type.
  const bound = new Set<string>();
  for (const binding of entry.inputs ?? []) {
    const input = annotationInputs(descriptor).find((r) => r.id === binding.input);
    if (!input || bound.has(binding.input) || types.get(binding.task) !== input.type) {
      problems.push({ code: "invalid-input-binding", input: binding.input, task: binding.task });
    }
    bound.add(binding.input);
  }
  return problems;
}

/** An annotation a descriptor reads (`inputs.annotations[]`). */
export type AnnotationInput = NonNullable<ProcessorDescriptor["inputs"]["annotations"]>[number];

/**
 * The statuses an input annotation counts (spec §10), as `ygg_api.processors.inputs.statuses`:
 * the descriptor's (`accepted` when it names none), where `accepted` means `submitted` since
 * annotations are corrected rather than reviewed and `rejected` matches nothing.
 */
export function inputStatuses(input: Pick<AnnotationInput, "status">): string[] {
  const named = new Set<string>(
    (input.status ?? ["accepted"]).map((status) => (status === "accepted" ? "submitted" : status)),
  );
  return ["draft", "submitted", "proposal"].filter((status) => named.has(status));
}

/** The annotations the descriptor reads, required and optional. */
export function annotationInputs(descriptor: ProcessorDescriptor): readonly AnnotationInput[] {
  return descriptor.inputs.annotations ?? [];
}

/**
 * Those each target must have before the processor can run on it: every one but the `optional`
 * (contracts 1.81.0). An automatic processor without any starts on new data. As
 * `ygg_api.processors.inputs.awaited`.
 */
export function requiredInputs(descriptor: ProcessorDescriptor): readonly AnnotationInput[] {
  return annotationInputs(descriptor).filter((input) => !input.optional);
}

/**
 * The task each input annotation reads (contracts 1.34.0), in the descriptor's order: the
 * one `entry` binds its input ID to, or undefined (every task of its type) when it is unbound or
 * has no ID. As `ygg_api.processors.inputs.input_tasks`.
 */
export function inputTasks(
  descriptor: ProcessorDescriptor,
  entry: Pick<ManifestProcessor, "inputs"> | undefined,
): (string | undefined)[] {
  const bound = new Map((entry?.inputs ?? []).map((b) => [b.input, b.task]));
  return annotationInputs(descriptor).map((r) =>
    r.id === undefined ? undefined : bound.get(r.id),
  );
}

/**
 * The modality entries a step's results belong to: those of the tasks its outputs are bound to, or
 * undefined (no restriction) when it binds none, a task without a `modality`, or an output that
 * writes new series. As `ygg_api.processors.inputs.output_modalities`.
 */
export function outputModalities(
  entry: Pick<ManifestProcessor, "outputs"> | undefined,
  manifest: Pick<Manifest, "tasks"> | undefined,
): ReadonlySet<string> | undefined {
  const byTask = new Map(manifest?.tasks.map((task) => [task.id, task.modality]));
  const found = new Set<string>();
  for (const { task } of entry?.outputs ?? []) {
    const modality = task === undefined ? undefined : byTask.get(task);
    if (modality === undefined) return undefined;
    found.add(modality);
  }
  return found.size > 0 ? found : undefined;
}

/** A series as the choice of targets sees it: its modality plugin and its modality entry. */
export interface SeriesRef {
  readonly plugin: string;
  /** Absent in an upload kept by an earlier version of the app: judged by its plugin alone. */
  readonly modality?: string;
}

/**
 * Which series a step runs on: those of the plugins its descriptor reads and, when its results
 * belong to some modality entries (`outputModalities`), of these. Every choice of targets goes
 * through it, so a processor added once per task does not run on the other tasks' images.
 */
export function seriesTaken(
  descriptor: Pick<ProcessorDescriptor, "inputs">,
  entry: Pick<ManifestProcessor, "outputs"> | undefined,
  manifest: Pick<Manifest, "tasks"> | undefined,
): (series: SeriesRef) => boolean {
  const modalities = outputModalities(entry, manifest);
  return ({ plugin, modality }) =>
    descriptor.inputs.modalities.includes(plugin) &&
    (!modalities || modality === undefined || modalities.has(modality));
}

/** Tasks an input may be bound to: those of its type. */
export function inputBindable(input: AnnotationInput, tasks: readonly TaskRef[]): TaskRef[] {
  return tasks.filter((task) => task.type === input.type);
}

/**
 * Tasks an annotation output may be bound to: those of its type with every label it declares
 * (none for a series output).
 */
export function bindable<Task extends TaskRef>(
  output: ProcessorDescriptor["outputs"][number],
  tasks: readonly Task[],
): Task[] {
  if (isSeriesOutput(output)) return [];
  return tasks.filter(
    (task) => task.type === output.type && missingLabels(output, task).length === 0,
  );
}

/**
 * A new entry for `descriptor`: its access, its trigger (on upload when it supports it, else
 * manual, else interactive), and each output bound to the only task of its type (outputs with
 * several or no candidates are left unbound).
 */
export function newEntry(
  descriptor: ProcessorDescriptor,
  id: string,
  tasks: readonly TaskRef[],
): ManifestProcessor {
  const outputs: ProcessorOutputBinding[] = [];
  for (const output of descriptor.outputs) {
    const [only, ...others] = bindable(output, tasks);
    if (only && others.length === 0) outputs.push({ output: output.id, task: only.id });
  }
  // New data is processed as it arrives whenever the processor can be (the owner's review,
  // 16 October 2026); an interactive processor is used from its tasks.
  const trigger = descriptor.triggers.includes("on-upload")
    ? "on-upload"
    : descriptor.triggers.includes("manual")
      ? "manual"
      : "interactive";
  // Each input with an ID reads the only task of its type, when there is one (1.34.0).
  const inputs: ProcessorInputBinding[] = [];
  for (const input of annotationInputs(descriptor)) {
    const [only, ...others] = inputBindable(input, tasks);
    if (input.id !== undefined && only && others.length === 0) {
      inputs.push({ input: input.id, task: only.id });
    }
  }
  const [first, ...rest] = outputs;
  const [firstInput, ...restInputs] = inputs;
  return {
    id,
    trigger,
    access: descriptor.access,
    ...(firstInput && { inputs: [firstInput, ...restInputs] }),
    ...(first && { outputs: [first, ...rest] }),
  };
}

/**
 * Why the app refuses a processor step: a registration that does not fit the local
 * descriptor file, full-project access not confirmed, a server copy that differs from what was
 * signed, a processor whose descriptor cannot be checked against its signed record, or a job
 * target its signed descriptor does not take (`target-refused`, review finding R1-M4).
 */
export class ProcessorTrustError extends Error {
  constructor(
    readonly code:
      | "registration-refused"
      | "confirmation-required"
      | "served-mismatch"
      | "descriptor-unverified"
      | "target-refused",
    message: string,
  ) {
    super(message);
    this.name = "ProcessorTrustError";
  }
}

/** JSON text with sorted keys: equal for equal JSON values, whatever their key order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : item,
  );
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** A processor as the server serves it to members. */
export interface ServedProcessor {
  /** The manifest entry. */
  readonly processor: string;
  readonly access: ProcessorDescriptor["access"];
  readonly descriptorDocument: unknown;
  /** The descriptor file's exact bytes (base64), when the registration carried them. */
  readonly descriptorBytes?: string | null;
}

/** What an admin signed for a processor: its `processor` record in the verified log. */
export interface SignedRegistration {
  readonly entryId: string;
  readonly access: ProcessorDescriptor["access"];
  readonly descriptorSha256: Uint8Array;
}

/**
 * The served descriptor checked against the signed record (threat-model limit 11): the exact
 * bytes must hash to the record's `descriptorSha256` and parse to the served document, and the
 * entry and access must be the record's. `unverified`: the server holds no bytes to check.
 */
export type DescriptorCheck =
  | { readonly status: "verified"; readonly descriptor: ProcessorDescriptor }
  | { readonly status: "unverified" }
  | { readonly status: "mismatch" };

export async function checkServedDescriptor(
  served: ServedProcessor,
  signed: SignedRegistration | undefined,
): Promise<DescriptorCheck> {
  if (!signed || signed.entryId !== served.processor || signed.access !== served.access) {
    return { status: "mismatch" };
  }
  if (!served.descriptorBytes) return { status: "unverified" };
  const bytes = fromBase64(served.descriptorBytes);
  if (!bytes || !sameBytes(await sha256(bytes), signed.descriptorSha256)) {
    return { status: "mismatch" };
  }
  const parsed = await parseDescriptor(bytes);
  if (isProblem(parsed)) return { status: "mismatch" };
  if (parsed.descriptor.access !== signed.access) return { status: "mismatch" };
  if (canonicalJson(parsed.descriptor) !== canonicalJson(served.descriptorDocument)) {
    return { status: "mismatch" };
  }
  return { status: "verified", descriptor: parsed.descriptor };
}

/** Why a registration cannot be signed: the entry's problems, or full access not confirmed. */
export type RegistrationProblem = EntryProblem | { readonly code: "confirm-full-project" };

/**
 * Checks a registration before anything is signed. The access, entry and hash come from the
 * descriptor file the admin chose; the manifest entry (the server's copy) must name the same
 * access, and full-project access needs the admin's explicit confirmation.
 */
export function registrationProblems(
  descriptor: ProcessorDescriptor,
  entry: ManifestProcessor | undefined,
  tasks: readonly TaskRef[],
  confirmedFullProject: boolean,
  modalities: readonly ModalityRef[] = [],
): RegistrationProblem[] {
  const problems: RegistrationProblem[] = entryProblems(descriptor, entry, tasks, modalities);
  if (descriptor.access === "full-project" && !confirmedFullProject) {
    problems.push({ code: "confirm-full-project" });
  }
  return problems;
}
