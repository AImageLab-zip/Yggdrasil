/**
 * The processor pipeline as a graph (spec §10): what starts each processor, what it reads, what it
 * writes, and the processors that read what it writes, derived from the published manifest's
 * processor entries and tasks, the project's registrations and their verified descriptors. Nothing
 * here is stored: the graph is the manifest's bindings drawn left to right (in reading order).
 *
 * Columns: 0 holds the triggers (an upload of a modality, a member's run, a reader's tool) and the
 * tasks people annotate that processors read; then each processor's column, followed by the column
 * of what it writes. A processor that reads a task another processor writes (a stacked processor,
 * contracts 1.34.0) sits two columns right of the deepest such writer, so a chain reads as
 * When → Processor → Writes into → Then → Writes into …
 *
 * Only verified descriptors (by registration ID) are read: a registration whose descriptor does
 * not check shows only what its manifest entry binds (review finding R1-M4).
 */
import type { Manifest, ManifestProcessor, ProcessorDescriptor } from "@yggdrasil/specs";
import type { Processor } from "./api.ts";
import {
  annotationInputs,
  inputStatuses,
  inputTasks,
  isSeriesOutput,
  seriesTaken,
} from "./descriptor.ts";

/** Where a processor entry stands, worst first in `PROCESSOR_STATES` order. */
export type ProcessorState =
  /** No active registration: the entry waits for an admin to register its processor. */
  | "unregistered"
  /** The served descriptor does not check against the signed record: it cannot run. */
  | "untrusted"
  /** Full-project access without the current epoch's key: its jobs are refused. */
  | "needs-key"
  /** The descriptor check has not answered yet. */
  | "checking"
  /**
   * Registered and verified, but the processor has not reached the server for `SILENT_MS` (or
   * never did): nothing picks up its jobs.
   */
  | "silent"
  | "ready";

/** The descriptor check of one registration, as `descriptorCheckQuery` answers it. */
export type CheckStatus = "verified" | "mismatch" | "unverified";

export type PipelineNode =
  | {
      readonly kind: "upload";
      readonly id: string;
      /** The manifest modality entry an upload adds series of; undefined: any. */
      readonly modality: string | undefined;
    }
  | { readonly kind: "manual"; readonly id: string }
  | { readonly kind: "interactive"; readonly id: string }
  | {
      readonly kind: "task";
      readonly id: string;
      readonly task: string;
      /** Written by no processor: people annotate it, and processors read it. */
      readonly source: boolean;
    }
  | { readonly kind: "series"; readonly id: string; readonly modality: string }
  | {
      readonly kind: "processor";
      readonly id: string;
      /** The manifest entry. */
      readonly entry: string;
      readonly trigger: ManifestProcessor["trigger"];
      readonly access: ManifestProcessor["access"];
      /** The registration shown: the active one, else the latest; undefined: none. */
      readonly registration: string | undefined;
      readonly state: ProcessorState;
      /** How many processors feed it, through the tasks it reads (0: none). */
      readonly depth: number;
    };

export type PipelineNodeKind = PipelineNode["kind"];

/**
 * `trigger`: what starts a processor; `ready`: the annotations an automatic processor waits
 * for (it starts once they exist); `reads`: annotations a processor reads but does not wait for
 * (it is started otherwise, or they are optional);
 * `writes`: a processor's results in a task or a derived series; `tool`: an interactive
 * processor's results, drawn as a reader works.
 */
export type EdgeKind = "trigger" | "ready" | "reads" | "writes" | "tool";

export interface PipelineEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: EdgeKind;
  /** For `ready` and `reads`: the statuses the input counts (empty: unknown). */
  readonly statuses?: readonly string[];
}

export interface PlacedNode {
  readonly node: PipelineNode;
  readonly column: number;
  /** Vertical slot, in card pitches from the top; fractional slots align a card with its feeders. */
  readonly slot: number;
}

/** What a column holds, for its heading. */
export type ColumnRole = "when" | "processor" | "chained" | "writes";

export interface Pipeline {
  /** In reading order: column by column, top to bottom (the keyboard order). */
  readonly nodes: readonly PlacedNode[];
  readonly edges: readonly PipelineEdge[];
  readonly columns: readonly ColumnRole[];
  /** The tallest column's height, in slots. */
  readonly slots: number;
}

export interface PipelineInput {
  readonly manifest: Pick<Manifest, "modalities" | "tasks" | "processors"> | undefined;
  readonly processors: readonly Processor[];
  /** Verified descriptors by registration ID. */
  readonly verified: ReadonlyMap<string, ProcessorDescriptor>;
  /** Descriptor checks by registration ID; a missing one is pending. */
  readonly checks: ReadonlyMap<string, CheckStatus>;
  /** The time states are judged at (whether a processor went silent); now by default. */
  readonly now?: number;
}

export const nodeId = {
  upload: (modality: string | undefined) => `upload:${modality ?? "*"}`,
  manual: "trigger:manual",
  interactive: "trigger:interactive",
  task: (task: string) => `task:${task}`,
  series: (modality: string) => `series:${modality}`,
  processor: (entry: string) => `processor:${entry}`,
};

/** The registration an entry shows: its active one, if any. */
export function registrationOf(
  entry: string,
  processors: readonly Processor[],
): Processor | undefined {
  // A revoked registration is gone from the page: the entry reads as not registered.
  return processors.find((p) => p.processor === entry && p.status === "active");
}

/**
 * How long a registration may go without its processor reaching the server before the page says
 * nothing picks up its jobs. A running processor asks for work at least every minute.
 */
export const SILENT_MS = 5 * 60_000;

/**
 * Whether the processor has not reached the server for `SILENT_MS`: since it was last seen, or,
 * if it never was, since it was registered (a fresh registration gets time to start).
 */
export function isSilent(
  registration: Pick<Processor, "lastSeenAt" | "created">,
  now = Date.now(),
): boolean {
  const since = Date.parse(registration.lastSeenAt ?? registration.created);
  return now - since >= SILENT_MS;
}

export function processorState(
  registration: Processor | undefined,
  check: CheckStatus | undefined,
  now = Date.now(),
): ProcessorState {
  if (!registration) return "unregistered";
  if (registration.status !== "active") return "unregistered";
  if (check === "mismatch" || check === "unverified") return "untrusted";
  if (registration.access === "full-project" && !registration.holdsKey) return "needs-key";
  if (check === undefined) return "checking";
  if (isSilent(registration, now)) return "silent";
  return "ready";
}

interface TaskRead {
  readonly task: string;
  readonly statuses: readonly string[];
  /** Read where there is one: nothing waits for it. */
  readonly optional: boolean;
}

interface EntryShape {
  readonly entry: ManifestProcessor;
  readonly registration: Processor | undefined;
  readonly descriptor: ProcessorDescriptor | undefined;
  /** Tasks each read reaches, with its statuses (unknown without a descriptor). */
  readonly reads: readonly TaskRead[];
  /** Tasks and modality entries it writes. */
  readonly writes: readonly { readonly task?: string; readonly modality?: string }[];
}

function shapeOf(
  entry: ManifestProcessor,
  input: PipelineInput,
  tasks: readonly { readonly id: string; readonly type: string }[],
): EntryShape {
  const registration = registrationOf(entry.id, input.processors);
  const descriptor = registration && input.verified.get(registration.id);
  const reads: TaskRead[] = [];
  if (descriptor) {
    const bound = inputTasks(descriptor, entry);
    annotationInputs(descriptor).forEach((required, i) => {
      const task = bound[i];
      const statuses = inputStatuses(required);
      // An unbound input reads every task of its type.
      const reached =
        task !== undefined
          ? [task]
          : tasks.filter((t) => t.type === required.type).map((t) => t.id);
      for (const id of reached) {
        const at = reads.findIndex((r) => r.task === id);
        if (at < 0) reads.push({ task: id, statuses, optional: !!required.optional });
        // Read by a required input too: it is waited for.
        else if (reads[at]?.optional && !required.optional) {
          reads[at] = { task: id, statuses, optional: false };
        }
      }
    });
  } else {
    for (const binding of entry.inputs ?? []) {
      if (!reads.some((r) => r.task === binding.task)) {
        reads.push({ task: binding.task, statuses: [], optional: false });
      }
    }
  }
  const known = new Set(tasks.map((t) => t.id));
  const writes = (entry.outputs ?? []).flatMap(
    (binding): { task?: string; modality?: string }[] => {
      // A series output binds a modality entry; with the descriptor, trust its kind.
      const output = descriptor?.outputs.find((o) => o.id === binding.output);
      if (binding.modality !== undefined && (!output || isSeriesOutput(output))) {
        return [{ modality: binding.modality }];
      }
      return binding.task !== undefined && known.has(binding.task) ? [{ task: binding.task }] : [];
    },
  );
  return {
    entry,
    registration,
    descriptor,
    reads: reads.filter((r) => known.has(r.task)),
    writes,
  };
}

/** The pipeline of a project, laid out in columns. Empty without processor entries. */
export function buildPipeline(input: PipelineInput): Pipeline {
  const manifest = input.manifest;
  const entries = manifest?.processors ?? [];
  const tasks = manifest?.tasks ?? [];
  const modalities = manifest?.modalities ?? [];
  const shapes = entries.map((entry) => shapeOf(entry, input, tasks));

  // Who writes each task.
  const writers = new Map<string, string[]>();
  for (const shape of shapes) {
    for (const write of shape.writes) {
      if (write.task === undefined) continue;
      writers.set(write.task, [...(writers.get(write.task) ?? []), shape.entry.id]);
    }
  }

  // Depth: 0 when it reads nothing another processor writes; else one past its deepest writer.
  // A loop (two processors reading each other's tasks) stops at the entry seen twice.
  const depths = new Map<string, number>();
  const byId = new Map(shapes.map((shape) => [shape.entry.id, shape]));
  const depthOf = (id: string, seen: ReadonlySet<string>): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    const shape = byId.get(id);
    if (!shape || seen.has(id)) return 0;
    const next = new Set(seen).add(id);
    let depth = 0;
    for (const read of shape.reads) {
      for (const writer of writers.get(read.task) ?? []) {
        if (writer === id || next.has(writer)) continue;
        depth = Math.max(depth, depthOf(writer, next) + 1);
      }
    }
    depths.set(id, depth);
    return depth;
  };
  for (const shape of shapes) depthOf(shape.entry.id, new Set());

  const column = new Map<string, number>();
  const nodes = new Map<string, PipelineNode>();
  const edges: PipelineEdge[] = [];
  const addEdge = (edge: Omit<PipelineEdge, "id">) => {
    const id = `${edge.from}->${edge.to}`;
    if (!edges.some((e) => e.id === id)) edges.push({ ...edge, id });
  };
  const place = (node: PipelineNode, col: number) => {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
    column.set(node.id, Math.max(column.get(node.id) ?? 0, col));
  };

  for (const shape of shapes) {
    const { entry, registration, descriptor } = shape;
    const depth = depths.get(entry.id) ?? 0;
    const id = nodeId.processor(entry.id);
    const check = registration && input.checks.get(registration.id);
    place(
      {
        kind: "processor",
        id,
        entry: entry.id,
        trigger: entry.trigger,
        access: entry.access,
        registration: registration?.id,
        state: processorState(registration, check, input.now),
        depth,
      },
      1 + 2 * depth,
    );

    // What starts it.
    const waits = entry.trigger === "on-upload" && shape.reads.some((read) => !read.optional);
    if (entry.trigger === "on-upload" && !waits) {
      const takes = descriptor && seriesTaken(descriptor, entry, manifest);
      const read = takes
        ? modalities.filter((m) => takes({ plugin: m.plugin, modality: m.id }))
        : [];
      const starts = read.length > 0 ? read.map((m) => m.id) : [undefined];
      for (const modality of starts) {
        const upload = nodeId.upload(modality);
        place({ kind: "upload", id: upload, modality }, 0);
        addEdge({ from: upload, to: id, kind: "trigger" });
      }
    } else if (entry.trigger === "manual") {
      place({ kind: "manual", id: nodeId.manual }, 0);
      addEdge({ from: nodeId.manual, to: id, kind: "trigger" });
    } else if (entry.trigger === "interactive") {
      place({ kind: "interactive", id: nodeId.interactive }, 0);
      addEdge({ from: nodeId.interactive, to: id, kind: "trigger" });
    }

    // What it reads: a task's column is settled below, once every writer is placed.
    for (const read of shape.reads) {
      addEdge({
        from: nodeId.task(read.task),
        to: id,
        kind: waits && !read.optional ? "ready" : "reads",
        statuses: read.statuses,
      });
    }

    // What it writes.
    for (const write of shape.writes) {
      const target =
        write.task !== undefined ? nodeId.task(write.task) : nodeId.series(write.modality ?? "");
      if (write.task !== undefined) {
        place({ kind: "task", id: target, task: write.task, source: false }, 2 + 2 * depth);
      } else if (write.modality !== undefined) {
        place({ kind: "series", id: target, modality: write.modality }, 2 + 2 * depth);
      }
      addEdge({ from: id, to: target, kind: entry.trigger === "interactive" ? "tool" : "writes" });
    }
  }

  // Tasks only people write, which processors read: they start the chain.
  for (const edge of edges) {
    if (nodes.has(edge.from)) continue;
    const task = edge.from.slice("task:".length);
    place({ kind: "task", id: edge.from, task, source: true }, 0);
  }

  const columnCount = Math.max(0, ...column.values()) + (nodes.size > 0 ? 1 : 0);
  const columns: ColumnRole[] = Array.from({ length: columnCount }, (_, i) =>
    i === 0 ? "when" : i % 2 === 0 ? "writes" : i === 1 ? "processor" : "chained",
  );

  return { ...arrange(nodes, column, edges, { tasks, modalities, entries }), edges, columns };
}

/** The manifest's order of things, which breaks ties between equally placed cards. */
interface Order {
  readonly tasks: readonly { readonly id: string }[];
  readonly modalities: readonly { readonly id: string }[];
  readonly entries: readonly { readonly id: string }[];
}

const KIND_ORDER: Record<PipelineNodeKind, number> = {
  upload: 0,
  manual: 1,
  interactive: 2,
  task: 3,
  processor: 4,
  series: 5,
};

function manifestRank(node: PipelineNode, order: Order): number {
  switch (node.kind) {
    case "upload":
      return node.modality === undefined
        ? order.modalities.length
        : order.modalities.findIndex((m) => m.id === node.modality);
    case "series":
      return order.modalities.findIndex((m) => m.id === node.modality);
    case "task":
      return order.tasks.findIndex((t) => t.id === node.task);
    case "processor":
      return order.entries.findIndex((e) => e.id === node.entry);
    default:
      return 0;
  }
}

/**
 * Slots per column: the first column in manifest order, each next one sorted by where its feeders
 * sit (the mean of their slots) and pushed down to stay one pitch apart, so a card lines up with
 * what feeds it whenever there is room.
 */
function arrange(
  nodes: ReadonlyMap<string, PipelineNode>,
  column: ReadonlyMap<string, number>,
  edges: readonly PipelineEdge[],
  order: Order,
): { nodes: PlacedNode[]; slots: number } {
  const columns: PipelineNode[][] = [];
  for (const node of nodes.values()) {
    const col = column.get(node.id) ?? 0;
    columns[col] = [...(columns[col] ?? []), node];
  }
  const slot = new Map<string, number>();
  const placed: PlacedNode[] = [];
  let slots = 0;
  columns.forEach((members = [], col) => {
    const wanted = (node: PipelineNode): number | undefined => {
      const feeders = edges
        .filter((e) => e.to === node.id && (column.get(e.from) ?? 0) < col)
        .map((e) => slot.get(e.from))
        .filter((s): s is number => s !== undefined);
      return feeders.length === 0
        ? undefined
        : feeders.reduce((sum, s) => sum + s, 0) / feeders.length;
    };
    const ranked = members
      .map((node) => ({ node, want: wanted(node) }))
      .sort(
        (a, b) =>
          (a.want ?? Number.POSITIVE_INFINITY) - (b.want ?? Number.POSITIVE_INFINITY) ||
          KIND_ORDER[a.node.kind] - KIND_ORDER[b.node.kind] ||
          manifestRank(a.node, order) - manifestRank(b.node, order),
      );
    let next = 0;
    for (const { node, want } of ranked) {
      const at = Math.max(next, want ?? next);
      slot.set(node.id, at);
      placed.push({ node, column: col, slot: at });
      next = at + 1;
    }
    slots = Math.max(slots, next);
  });
  return { nodes: placed, slots };
}

/** The edges that touch `id`, and the nodes at their other ends. */
export function neighbourhood(
  pipeline: Pick<Pipeline, "edges">,
  id: string | null,
): { edges: ReadonlySet<string>; nodes: ReadonlySet<string> } {
  const edges = new Set<string>();
  const nodes = new Set<string>();
  if (id === null) return { edges, nodes };
  for (const edge of pipeline.edges) {
    if (edge.from !== id && edge.to !== id) continue;
    edges.add(edge.id);
    nodes.add(edge.from === id ? edge.to : edge.from);
  }
  return { edges, nodes };
}

/** Each processor entry's registered processor's open jobs. */
export interface JobCounts {
  readonly queued: number;
  readonly running: number;
}

/**
 * Open jobs counted by registration: queued (or claimed) and running (or uploading results), from
 * the list the page already holds. Failures are not counted: they show only in the jobs list.
 */
export function countJobs(
  jobs: readonly { readonly processor: string; readonly status: string }[],
): Map<string, JobCounts> {
  const counts = new Map<string, JobCounts>();
  for (const job of jobs) {
    const was = counts.get(job.processor) ?? { queued: 0, running: 0 };
    const key =
      job.status === "queued" || job.status === "claimed"
        ? "queued"
        : job.status === "running" || job.status === "uploading"
          ? "running"
          : undefined;
    if (key) counts.set(job.processor, { ...was, [key]: was[key] + 1 });
  }
  return counts;
}

/**
 * The card a left or right arrow moves to from `id` (`step`: +1 toward the inline end): the
 * nearest card it connects to in that direction, else the nearest card of the next column that
 * has any, by slot.
 */
export function sideways(pipeline: Pick<Pipeline, "nodes" | "edges">, id: string, step: 1 | -1) {
  const from = pipeline.nodes.find((n) => n.node.id === id);
  if (!from) return undefined;
  const ahead = (n: PlacedNode) => (n.column - from.column) * step > 0;
  const nearest = (candidates: readonly PlacedNode[]) =>
    [...candidates].sort(
      (a, b) =>
        Math.abs(a.column - from.column) - Math.abs(b.column - from.column) ||
        Math.abs(a.slot - from.slot) - Math.abs(b.slot - from.slot),
    )[0];
  const linked = new Set(
    pipeline.edges.flatMap((e) => (e.from === id ? [e.to] : e.to === id ? [e.from] : [])),
  );
  const connected = pipeline.nodes.filter((n) => ahead(n) && linked.has(n.node.id));
  if (connected.length > 0) return nearest(connected)?.node.id;
  const next = nearest(pipeline.nodes.filter(ahead));
  if (!next) return undefined;
  return nearest(pipeline.nodes.filter((n) => n.column === next.column))?.node.id;
}
