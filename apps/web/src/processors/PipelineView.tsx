/**
 * The processor pipeline (spec §10): the project's processors as a graph read in the inline
 * direction, When → Processor → Writes into → Then, built by `buildPipeline` from the manifest's
 * entries and bindings, the registrations and their verified descriptors. Selecting a card (a
 * listbox option: arrow keys move between cards by where they sit) highlights its edges and opens
 * the inspector beside the graph, which says in words what the card does and offers its actions;
 * the listbox and the inspector are the graph's text alternative.
 *
 * Live shows each processor's open jobs and its failures of the last seven days, from the jobs
 * list the server answers; nothing is estimated.
 *
 * RTL: cards are placed with `inset-inline-start`, and the edges' SVG mirrors with them.
 */
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import type { Manifest, PipelineStep, ProcessorDescriptor } from "@yggdrasil/specs";
import { Button, cn, EmptyState, IconButton, ToggleButton } from "@yggdrasil/ui";
import { useMediaQuery } from "@yggdrasil/viewer-shell";
import {
  Activity,
  AlertTriangle,
  Cpu,
  Hand,
  Layers,
  type LucideIcon,
  Maximize2,
  Sparkles,
  Tag,
  Upload,
  Workflow,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ListBox, ListBoxItem, useLocale } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  useIntl,
} from "react-intl";
import { meQuery } from "../auth/session.ts";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { isVisitor, type Project } from "../projects/data.ts";
import { withPipeline } from "../projects/published.ts";
import { descriptorCheckQuery, jobsQuery, OPEN_JOBS, processorsQuery } from "./api.ts";
import { projectOffersQuery } from "./catalog.ts";
import { DictationHint } from "./Dictation.tsx";
import { AddProcessorButton, AddProcessorDialog, DraftBar } from "./PipelineEditor.tsx";
import { PipelineInspector } from "./PipelineInspector.tsx";
import {
  buildPipeline,
  type CheckStatus,
  type ColumnRole,
  countJobs,
  type JobCounts,
  neighbourhood,
  nodeId,
  type PipelineEdge,
  type PipelineNode,
  type PlacedNode,
  type ProcessorState,
  sideways,
} from "./pipeline.ts";
import {
  applyPipeline,
  changed,
  offers as offersFor,
  publishPipeline,
  stepsOf,
} from "./pipelineDraft.ts";
import { type CardText, cardText, entryName, type Naming } from "./pipelineText.ts";

const route = getRouteApi("/app/keys/projects/$projectId/processors");

/** Card and grid sizes, in CSS pixels. */
/** Card width and column gap at their widest, and their least before the canvas scrolls. */
const CARD_W = 224;
const CARD_W_MIN = 168;
const CARD_H = 104;
const COL_GAP = 88;
const COL_GAP_MIN = 52;
const ROW_GAP = 20;
const PAD = 20;
const HEAD = 44;
const PITCH = CARD_H + ROW_GAP;

const messages = defineMessages({
  label: { id: "processors.pipeline.label", defaultMessage: "Pipeline" },
  intro: {
    id: "processors.pipeline.intro",
    defaultMessage: "Select a card for details.",
  },
  live: { id: "processors.pipeline.live", defaultMessage: "Live" },
  zoomIn: { id: "processors.pipeline.zoomIn", defaultMessage: "Zoom in" },
  zoomOut: { id: "processors.pipeline.zoomOut", defaultMessage: "Zoom out" },
  fit: { id: "processors.pipeline.fit", defaultMessage: "Fit to the view" },
  loading: { id: "processors.pipeline.loading", defaultMessage: "Loading the pipeline…" },
  empty: { id: "processors.pipeline.empty", defaultMessage: "No processors yet" },
  emptyNext: {
    id: "processors.pipeline.emptyNext",
    defaultMessage: "Add a processor in Settings, then register it.",
  },
  emptyMember: {
    id: "processors.pipeline.emptyMember",
    defaultMessage: "The project's admins add and register them.",
  },
  addInSetup: { id: "processors.pipeline.addInSetup", defaultMessage: "Add in Settings" },
  attention: { id: "processors.pipeline.attention", defaultMessage: "Needs attention" },
  legendWrites: { id: "processors.pipeline.legendWrites", defaultMessage: "Starts or writes" },
  legendWaits: { id: "processors.pipeline.legendWaits", defaultMessage: "Waits for, reads" },
  legendTool: { id: "processors.pipeline.legendTool", defaultMessage: "Tool while annotating" },
  legend: { id: "processors.pipeline.legend", defaultMessage: "Edges" },
});

const columnMessages = defineMessages({
  when: { id: "processors.pipeline.column.when", defaultMessage: "When" },
  processor: { id: "processors.pipeline.column.processor", defaultMessage: "Processor" },
  writes: { id: "processors.pipeline.column.writes", defaultMessage: "Writes into" },
  chained: { id: "processors.pipeline.column.chained", defaultMessage: "Then" },
});

const liveMessages = {
  running: defineMessage<{ count: number }>({
    id: "processors.pipeline.card.running",
    defaultMessage: "{count} running",
  }),
  queued: defineMessage<{ count: number }>({
    id: "processors.pipeline.card.queued",
    defaultMessage: "{count} queued",
  }),
};
const idleMessage = defineMessage({
  id: "processors.pipeline.card.idle",
  defaultMessage: "No open jobs",
});

/** "1 running · 4 queued", the parts that are not zero. */
function liveText(intl: IntlShape, counts: JobCounts): string {
  const parts = (["running", "queued"] as const)
    .filter((key) => counts[key] > 0)
    .map((key) => intl.formatMessage(liveMessages[key], { count: counts[key] }));
  return parts.length === 0 ? intl.formatMessage(idleMessage) : parts.join(" · ");
}
const optionMessage = defineMessage<{ kind: string; name: string; line: string; links: string }>({
  id: "processors.pipeline.option",
  defaultMessage: "{kind}: {name}. {line}. {links}",
});
const fromMessage = defineMessage<{ names: string }>({
  id: "processors.pipeline.from",
  defaultMessage: "From {names}.",
});
const toMessage = defineMessage<{ names: string }>({
  id: "processors.pipeline.to",
  defaultMessage: "To {names}.",
});
const unregisteredAttention = defineMessage<{ name: string }>({
  id: "processors.pipeline.attention.unregistered",
  defaultMessage: "{name} not registered: never runs.",
});
const untrustedAttention = defineMessage<{ name: string }>({
  id: "processors.pipeline.attention.untrusted",
  defaultMessage: "{name}: descriptor not verified, can't run.",
});
const needsKeyAttention = defineMessage<{ name: string }>({
  id: "processors.pipeline.attention.needsKey",
  defaultMessage: "{name} lacks the current key: jobs refused.",
});
const attentionMessages: Partial<Record<ProcessorState, typeof needsKeyAttention>> = {
  unregistered: unregisteredAttention,
  untrusted: untrustedAttention,
  "needs-key": needsKeyAttention,
};
const silentAttention = defineMessage<{ name: string; when: string; count: number }>({
  id: "processors.pipeline.attention.silent",
  defaultMessage:
    "{name} not picking up jobs: last seen {when}. {count, plural, =0 {Is it running?} one {# job waits.} other {# jobs wait.}}",
});
const neverSeenAttention = defineMessage<{ name: string; count: number }>({
  id: "processors.pipeline.attention.neverSeen",
  defaultMessage:
    "{name} has never connected. {count, plural, =0 {Is it running?} one {# job waits.} other {# jobs wait.}}",
});
const showMessage = defineMessage({ id: "processors.pipeline.show", defaultMessage: "Show" });

/** The descriptor checks of a project's registrations: verified descriptors and each status. */
export function useDescriptorChecks(projectId: string): {
  verified: ReadonlyMap<string, ProcessorDescriptor>;
  checks: ReadonlyMap<string, CheckStatus>;
} {
  const processors = useQuery(processorsQuery(projectId));
  const results = useQueries({
    queries: (processors.data ?? []).map((processor) => descriptorCheckQuery(projectId, processor)),
  });
  const verified = new Map<string, ProcessorDescriptor>();
  const checks = new Map<string, CheckStatus>();
  (processors.data ?? []).forEach((processor, i) => {
    const check = results[i]?.data;
    if (!check) return;
    checks.set(processor.id, check.status);
    if (check.status === "verified") verified.set(processor.id, check.descriptor);
  });
  return { verified, checks };
}

/** A callback ref and the inner size of the element it holds, followed as it resizes. */
function useSize(): [(element: HTMLElement | null) => void, { width: number; height: number }] {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) return;
    const measure = () =>
      setSize((previous) =>
        previous.width === element.clientWidth && previous.height === element.clientHeight
          ? previous
          : { width: element.clientWidth, height: element.clientHeight },
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

/** The app's frame (`frame:` in the design system): the canvas has the height left to it. */
const FRAME_QUERY = "(min-width: 64rem) and (min-height: 700px)";

/** The open jobs, counted by registration. */
function useJobCounts(projectId: string): {
  counts: ReadonlyMap<string, JobCounts>;
  ready: boolean;
} {
  const open = useInfiniteQuery(jobsQuery(projectId, { status: [...OPEN_JOBS] }, 1000));
  return {
    counts: countJobs(open.data?.pages[0]?.items ?? []),
    ready: open.isSuccess,
  };
}

const ICONS: Record<PipelineNode["kind"], LucideIcon> = {
  upload: Upload,
  manual: Hand,
  interactive: Sparkles,
  task: Tag,
  series: Layers,
  processor: Cpu,
};

const STATE_DOT: Record<ProcessorState, string> = {
  ready: "bg-ok",
  checking: "bg-line-strong",
  unregistered: "bg-warn",
  untrusted: "bg-error",
  "needs-key": "bg-warn",
  silent: "bg-warn",
};

/** The graph's zoom steps; "fit" picks the largest scale up to 1 that shows every column. */
const ZOOMS = [0.4, 0.5, 0.67, 0.8, 1, 1.25, 1.5] as const;
const MIN_ZOOM = ZOOMS[0];

/** The scale that fits a graph `width` wide into `available` pixels, never above 1. */
export function fitScale(width: number, available: number): number {
  if (width <= 0 || available <= 0) return 1;
  return Math.min(1, Math.max(MIN_ZOOM, Math.floor((available / width) * 100) / 100));
}

/** The zoom step after (`+1`) or before (`-1`) `scale`. */
export function stepZoom(scale: number, step: 1 | -1): number {
  if (step > 0) return ZOOMS.find((zoom) => zoom > scale + 0.001) ?? ZOOMS[ZOOMS.length - 1] ?? 1;
  return [...ZOOMS].reverse().find((zoom) => zoom < scale - 0.001) ?? MIN_ZOOM;
}

/** Card width and column gap: as wide as fits the canvas's width, within their bounds. */
export interface Geometry {
  readonly card: number;
  readonly gap: number;
}

export function geometry(columns: number, available: number): Geometry {
  const room = available - PAD * 2;
  const wide = columns * CARD_W + (columns - 1) * COL_GAP;
  if (columns <= 1 || room >= wide) return { card: CARD_W, gap: COL_GAP };
  // Shrink the gaps and the cards together, the cards no narrower than their least.
  const share = room / wide;
  const card = Math.max(CARD_W_MIN, Math.floor(CARD_W * share));
  const gap = Math.max(COL_GAP_MIN, Math.floor((room - columns * card) / (columns - 1)));
  return { card, gap: Math.min(gap, COL_GAP) };
}

const columnStart = (geo: Geometry, column: number) => PAD + column * (geo.card + geo.gap);

function edgePath(geo: Geometry, from: PlacedNode, to: PlacedNode): string {
  const sx = columnStart(geo, from.column) + geo.card;
  const sy = HEAD + from.slot * PITCH + CARD_H / 2;
  const tx = columnStart(geo, to.column);
  const ty = HEAD + to.slot * PITCH + CARD_H / 2;
  const bend = tx > sx ? Math.max(32, (tx - sx) / 2) : 72;
  return `M ${sx} ${sy} C ${sx + bend} ${sy}, ${tx - bend} ${ty}, ${tx} ${ty}`;
}

const DASH: Record<PipelineEdge["kind"], string | undefined> = {
  trigger: undefined,
  writes: undefined,
  ready: "2 4",
  reads: "2 4",
  tool: "6 4",
};

function Edges({
  busy,
  geo,
  placed,
  edges,
  lit,
  selected,
  live,
  width,
  height,
}: {
  /** Processor cards with open jobs. */
  busy: ReadonlySet<string>;
  geo: Geometry;
  placed: ReadonlyMap<string, PlacedNode>;
  edges: readonly PipelineEdge[];
  lit: ReadonlySet<string>;
  selected: boolean;
  live: boolean;
  width: number;
  height: number;
}) {
  // Lit edges draw last, over the others.
  const ordered = [...edges].sort((a, b) => Number(lit.has(a.id)) - Number(lit.has(b.id)));
  return (
    <svg
      aria-hidden
      width={width}
      height={height}
      className="pointer-events-none absolute top-0 start-0 rtl:-scale-x-100"
    >
      <defs>
        <marker
          id="pipeline-arrow"
          viewBox="0 0 8 8"
          refX="7"
          refY="4"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M 0 0 L 8 4 L 0 8 z" className="fill-line-strong" />
        </marker>
        <marker
          id="pipeline-arrow-lit"
          viewBox="0 0 8 8"
          refX="7"
          refY="4"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M 0 0 L 8 4 L 0 8 z" className="fill-signal-600" />
        </marker>
      </defs>
      {ordered.map((edge) => {
        const from = placed.get(edge.from);
        const to = placed.get(edge.to);
        if (!from || !to) return null;
        const on = lit.has(edge.id);
        // Live: the edges of processors with open jobs flow.
        const flowing =
          live &&
          (edge.kind === "trigger" || edge.kind === "writes") &&
          (busy.has(edge.from) || busy.has(edge.to));
        return (
          <path
            key={edge.id}
            d={edgePath(geo, from, to)}
            fill="none"
            strokeWidth={on ? 2.25 : 1.5}
            strokeDasharray={DASH[edge.kind] ?? (flowing ? "6 6" : undefined)}
            markerEnd={`url(#${on ? "pipeline-arrow-lit" : "pipeline-arrow"})`}
            className={cn(
              on ? "stroke-signal-600" : "stroke-line-strong",
              selected && !on && "opacity-40",
              flowing &&
                DASH[edge.kind] === undefined &&
                "motion-safe:animate-[pipeline-flow_1s_linear_infinite]",
            )}
            data-edge={edge.kind}
          />
        );
      })}
    </svg>
  );
}

function Card({
  node,
  text,
  counts,
  live,
  states,
}: {
  node: PipelineNode;
  text: CardText;
  counts: JobCounts | undefined;
  live: boolean;
  /** Whether the registrations' states are known (`Naming.states`). */
  states: boolean;
}) {
  const intl = useIntl();
  const Icon = ICONS[node.kind];
  const isProcessor = node.kind === "processor";
  const state: ProcessorState = isProcessor && states ? node.state : "ready";
  return (
    <div className={"flex h-full min-w-0 flex-col justify-center gap-1"}>
      <span className="flex min-w-0 items-center gap-1.5 text-xs font-semibold tracking-wide text-fg-muted uppercase">
        {isProcessor ? (
          <span aria-hidden className={cn("size-2 shrink-0", STATE_DOT[state])} />
        ) : (
          <Icon aria-hidden className="size-3.5 shrink-0" />
        )}
        <span className="wrap-anywhere">{text.kind}</span>
      </span>
      <span className="text-sm leading-5 font-semibold break-words" title={text.name}>
        {text.name}
      </span>
      {isProcessor && live && counts !== undefined && state !== "silent" ? (
        <span className="wrap-break-word text-xs text-fg-muted" data-guide="pipeline-live-counts">
          {liveText(intl, counts)}
        </span>
      ) : (
        <span
          className={cn(
            "wrap-break-word text-xs",
            state !== "ready" && state !== "checking" ? "text-warn-fg" : "text-fg-muted",
          )}
          title={text.line}
        >
          {text.line}
        </span>
      )}
    </div>
  );
}

const CARD_LOOKS: Record<PipelineNode["kind"], string> = {
  upload: "bg-subtle",
  manual: "bg-subtle",
  interactive: "bg-subtle",
  task: "bg-surface border-dashed",
  series: "bg-surface border-dashed",
  processor: "bg-surface",
};

export interface PipelineViewProps {
  project: Project;
  manifest: Manifest | undefined;
  /** Opens the jobs list on one registration's jobs, failed ones only when `failed`. */
  onShowJobs: (registration: string) => void;
  /** Opens the registrations, where tokens, revoking and removing live. */
  onShowConnections: () => void;
}

export function PipelineView({
  project,
  manifest: published,
  onShowJobs,
  onShowConnections,
}: PipelineViewProps) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const me = useQuery(meQuery);
  const superadmin = !!me.data?.isSuperadmin;
  const search = route.useSearch();
  const navigate = route.useNavigate();
  // Polled: whether a processor went silent changes while the page is open.
  const processors = useQuery({ ...processorsQuery(project.id), refetchInterval: 60_000 });
  const { verified, checks } = useDescriptorChecks(project.id);
  const jobs = useJobCounts(project.id);
  const [live, setLive] = useState(false);
  // Null: fit the graph to the canvas (and follow it); else a chosen zoom.
  const [zoom, setZoom] = useState<number | null>(null);
  const [canvas, room] = useSize();
  const available = room.width;
  // In the frame the canvas's height is the window's, so the graph fits it too; elsewhere the
  // canvas grows with the graph and only its width bounds the fit.
  const framed = useMediaQuery(FRAME_QUERY);
  const { direction } = useLocale();
  const canManage =
    project.status === "active" && !!project.membership?.permissions.includes("processors.manage");

  // The editor's draft of the steps (owner decision of 29 November 2026); null while unchanged.
  const publishedSteps = stepsOf(published);
  const [draft, setDraft] = useState<PipelineStep[] | null>(null);
  const [adding, setAdding] = useState(false);
  const steps = draft ?? publishedSteps;
  const manifest = useMemo(
    () =>
      published && draft
        ? withPipeline(published, { pipelineVersion: project.pipelineVersion ?? 1, steps: draft })
        : published,
    [published, draft, project.pipelineVersion],
  );
  const offered = useQuery({ ...projectOffersQuery(project.id), enabled: canManage });
  const offers = offersFor(offered.data ?? [], published, steps, undefined, project.anonymize);
  const apply = useMutation({
    mutationFn: () => applyPipeline(queryClient, project.id, published, steps, offered.data ?? []),
    onSuccess: () => setDraft(null),
  });
  // A project whose processors are still its manifest's entries moves them to its first
  // pipeline version the first time an admin opens this page (YGG1 1.14), with the same IDs.
  const converting = useRef(false);
  useEffect(() => {
    if (
      !canManage ||
      converting.current ||
      project.pipelineVersion ||
      !published ||
      publishedSteps.length === 0
    ) {
      return;
    }
    converting.current = true;
    // Names stay out: the pipeline is plaintext, and a manifest may encrypt its names (the
    // editor names a step after its processor's descriptor, which is public).
    const steps = publishedSteps.map(({ name: _, ...step }) => step);
    void publishPipeline(queryClient, project.id, steps).catch(() => {
      converting.current = false;
    });
  }, [canManage, project.pipelineVersion, project.id, published, publishedSteps, queryClient]);
  const editing = canManage
    ? {
        superadmin,
        steps,
        offers: offered.data ?? [],
        change: (step: PipelineStep) => setDraft(steps.map((s) => (s.id === step.id ? step : s))),
        remove: (id: string) => setDraft(steps.filter((s) => s.id !== id)),
      }
    : undefined;
  const dirty = draft !== null && changed(draft, publishedSteps);

  const pipeline = buildPipeline({ manifest, processors: processors.data ?? [], verified, checks });
  const placed = new Map(pipeline.nodes.map((placed) => [placed.node.id, placed]));
  const naming: Naming = { manifest, verified, states: !isVisitor(project) };

  const firstProcessor = pipeline.nodes.find((n) => n.node.kind === "processor")?.node.id;
  const selected =
    search.node !== undefined && placed.has(search.node) ? search.node : (firstProcessor ?? null);
  const select = (id: string) =>
    void navigate({ search: (previous) => ({ ...previous, node: id }), replace: true });
  const around = neighbourhood(pipeline, selected);

  if (processors.isPending) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }

  const addDialog = adding && (
    <AddProcessorDialog
      project={project}
      offers={offers}
      steps={steps}
      manifest={published}
      naming={{ manifest: published, verified, states: false }}
      onClose={() => setAdding(false)}
      onAdd={({ step }) => {
        setDraft([...steps, step]);
        setAdding(false);
        select(nodeId.processor(step.id));
      }}
    />
  );

  // A draft to apply, also when it removed the last step (the pipeline then shows empty).
  const draftBar = dirty && (
    <DraftBar
      pending={apply.isPending}
      error={apply.isError ? errorMessage(intl, apply.error) : null}
      onApply={() => apply.mutate()}
      onDiscard={() => {
        setDraft(null);
        apply.reset();
      }}
    />
  );

  // Free-text tasks readers cannot dictate yet, while nothing else is being edited and once every
  // registered processor's descriptor is verified (one of them may dictate already).
  const registered = (processors.data ?? []).filter((p) => p.status === "active");
  const dictationHint = canManage &&
    published &&
    !dirty &&
    registered.every((p) => verified.has(p.id)) && (
      <DictationHint
        project={project}
        manifest={published}
        steps={publishedSteps}
        active={
          new Map(
            registered.flatMap((p) => {
              const descriptor = verified.get(p.id);
              return descriptor ? [[p.processor, descriptor]] : [];
            }),
          )
        }
      />
    );

  if (pipeline.nodes.length === 0) {
    return (
      <section className="flex flex-col gap-6" data-guide="pipeline">
        {draftBar}
        {dictationHint}
        <EmptyState
          icon={Workflow}
          title={<FormattedMessage {...messages.empty} />}
          description={
            <FormattedMessage {...(canManage ? messages.emptyNext : messages.emptyMember)} />
          }
          action={
            canManage && (
              <div className="flex flex-wrap justify-center gap-2">
                <AddProcessorButton onPress={() => setAdding(true)} />
              </div>
            )
          }
          data-guide="pipeline-empty"
        />
        {addDialog}
      </section>
    );
  }

  const busy = new Set(
    pipeline.nodes.flatMap(({ node }) => {
      const counts =
        node.kind === "processor" && node.registration && jobs.counts.get(node.registration);
      return counts && counts.queued + counts.running > 0 ? [node.id] : [];
    }),
  );
  const columns = pipeline.columns.length;
  const geo = geometry(columns, available);
  const width = PAD * 2 + columns * geo.card + (columns - 1) * geo.gap;
  const height = HEAD + pipeline.slots * PITCH - ROW_GAP + PAD;
  const fit = framed
    ? Math.min(fitScale(width, available), fitScale(height, room.height))
    : fitScale(width, available);
  const scale = zoom ?? fit;
  const selectedNode = selected === null ? undefined : placed.get(selected)?.node;

  // What needs an admin's or an operator's attention, worst first.
  const attention = pipeline.nodes.flatMap(({ node }) => {
    if (node.kind !== "processor" || !naming.states) return [];
    const name = entryName(naming, node);
    const items: { id: string; text: string }[] = [];
    const message = attentionMessages[node.state];
    if (message) {
      items.push({ id: node.id, text: intl.formatMessage(message, { name }) });
    }
    const registration = processors.data?.find((p) => p.id === node.registration);
    if (node.state === "silent" && registration) {
      const waiting = jobs.counts.get(registration.id)?.queued ?? 0;
      items.push({
        id: node.id,
        text: registration.lastSeenAt
          ? intl.formatMessage(silentAttention, {
              name,
              when: formatDateTime(intl, registration.lastSeenAt),
              count: waiting,
            })
          : intl.formatMessage(neverSeenAttention, { name, count: waiting }),
      });
    }
    return items;
  });

  const nameOfNode = (id: string) => {
    const node = placed.get(id)?.node;
    return node ? cardText(intl, naming, node).name : id;
  };
  const optionLabel = (node: PipelineNode, text: CardText) => {
    const from = pipeline.edges.filter((e) => e.to === node.id).map((e) => nameOfNode(e.from));
    const to = pipeline.edges.filter((e) => e.from === node.id).map((e) => nameOfNode(e.to));
    return intl.formatMessage(optionMessage, {
      kind: text.kind,
      name: text.name,
      line: text.line,
      links: [
        from.length > 0 &&
          intl.formatMessage(fromMessage, {
            names: intl.formatList(from, { type: "conjunction" }),
          }),
        to.length > 0 &&
          intl.formatMessage(toMessage, { names: intl.formatList(to, { type: "conjunction" }) }),
      ]
        .filter(Boolean)
        .join(" "),
    });
  };

  return (
    <section
      className="flex min-w-0 flex-col gap-3 frame:min-h-0 frame:flex-1"
      data-guide="pipeline"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 text-sm text-fg-muted">
          <FormattedMessage {...messages.intro} />
        </p>
        <ul
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted"
          aria-label={intl.formatMessage(messages.legend)}
          data-guide="pipeline-legend"
        >
          {(
            [
              [messages.legendWrites, undefined],
              [messages.legendWaits, DASH.ready],
              [messages.legendTool, DASH.tool],
            ] as const
          ).map(([message, dash]) => (
            <li key={message.id} className="flex items-center gap-1.5">
              <svg aria-hidden width="22" height="6" className="shrink-0">
                <path
                  d="M 1 3 L 21 3"
                  className="stroke-fg-muted"
                  strokeWidth="1.5"
                  strokeDasharray={dash}
                />
              </svg>
              <FormattedMessage {...message} />
            </li>
          ))}
        </ul>
        <div className="flex shrink-0 items-center gap-1" data-guide="pipeline-zoom">
          <IconButton
            icon={ZoomOut}
            label={intl.formatMessage(messages.zoomOut)}
            isDisabled={scale <= MIN_ZOOM}
            onPress={() => setZoom(stepZoom(scale, -1))}
          />
          <IconButton
            icon={Maximize2}
            label={intl.formatMessage(messages.fit)}
            isDisabled={zoom === null}
            onPress={() => setZoom(null)}
          />
          <IconButton
            icon={ZoomIn}
            label={intl.formatMessage(messages.zoomIn)}
            isDisabled={scale >= (ZOOMS[ZOOMS.length - 1] ?? 1)}
            onPress={() => setZoom(stepZoom(scale, 1))}
          />
        </div>
        {canManage && <AddProcessorButton onPress={() => setAdding(true)} />}
        {jobs.ready && (
          <ToggleButton
            isSelected={live}
            onChange={setLive}
            data-guide="pipeline-live"
            className="shrink-0"
          >
            <Activity aria-hidden />
            <FormattedMessage {...messages.live} />
          </ToggleButton>
        )}
      </div>

      {draftBar}
      {dictationHint}
      {addDialog}
      {/* In the app's frame the canvas takes the height left and the card panel beside it fits
          it; otherwise the page scrolls and neither panel does. */}
      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] 2xl:grid-cols-[minmax(0,1fr)_23rem] frame:min-h-0 frame:flex-1 frame:grid-rows-[minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-3 frame:min-h-0">
          <div
            className="relative min-h-80 max-h-[calc(100dvh-18rem)] overflow-auto rounded-panel border border-line bg-canvas frame:max-h-none frame:min-h-0 frame:flex-1"
            style={{
              backgroundImage: "radial-gradient(var(--ygg-line) 1px, transparent 1px)",
              backgroundSize: "18px 18px",
            }}
            ref={canvas}
            data-guide="pipeline-canvas"
          >
            {/* The graph at its zoom: laid out at full size, scaled from its start corner, in a
                box of the scaled size so the canvas scrolls as far as it reaches. */}
            <div style={{ width: width * scale, height: height * scale }}>
              {/* Up and down follow the reading order (the listbox's); left and right move to the
                card beside, along the edges first (`sideways`). */}
              <div
                className="relative"
                style={{
                  width,
                  height,
                  transform: scale === 1 ? undefined : `scale(${scale})`,
                  transformOrigin: direction === "rtl" ? "top right" : "top left", // rtl: physical
                }}
                onKeyDownCapture={(event) => {
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                  const option = (event.target as HTMLElement).closest("[data-node]");
                  const id = option?.getAttribute("data-node");
                  if (!id) return;
                  event.preventDefault();
                  event.stopPropagation();
                  const forward = (event.key === "ArrowRight") === (direction === "ltr");
                  const next = sideways(pipeline, id, forward ? 1 : -1);
                  if (!next) return;
                  select(next);
                  const element = event.currentTarget.querySelector<HTMLElement>(
                    `[data-node="${CSS.escape(next)}"]`,
                  );
                  element?.focus();
                  element?.scrollIntoView({ block: "nearest", inline: "nearest" });
                }}
              >
                {pipeline.columns.map((role: ColumnRole, col) => (
                  <span
                    key={col}
                    aria-hidden
                    className="absolute top-3.5 text-xs font-semibold tracking-wider text-fg-muted uppercase"
                    style={{ insetInlineStart: columnStart(geo, col) }}
                  >
                    {intl.formatMessage(columnMessages[role])}
                  </span>
                ))}
                <Edges
                  busy={busy}
                  geo={geo}
                  placed={placed}
                  edges={pipeline.edges}
                  lit={around.edges}
                  selected={selected !== null}
                  live={live}
                  width={width}
                  height={height}
                />
                <ListBox
                  aria-label={intl.formatMessage(messages.label)}
                  selectionMode="single"
                  selectionBehavior="replace"
                  disallowEmptySelection
                  selectedKeys={selected === null ? [] : [selected]}
                  onSelectionChange={(keys) => {
                    if (keys === "all") return;
                    const [key] = keys;
                    if (typeof key === "string") select(key);
                  }}
                  className="absolute inset-0 outline-none"
                  data-guide="pipeline-nodes"
                >
                  {pipeline.nodes.map(({ node, column, slot }) => {
                    const text = cardText(intl, naming, node);
                    const style: CSSProperties = {
                      insetInlineStart: columnStart(geo, column),
                      top: HEAD + slot * PITCH,
                      width: geo.card,
                      height: CARD_H,
                    };
                    // The selected card's neighbours keep a marked border; text keeps its contrast.
                    const related = around.nodes.has(node.id);
                    return (
                      <ListBoxItem
                        key={node.id}
                        id={node.id}
                        textValue={text.name}
                        aria-label={optionLabel(node, text)}
                        style={style}
                        className={cn(
                          "absolute cursor-pointer rounded-panel border border-line-strong px-3 py-2 outline-none transition-[border-color,box-shadow] data-hovered:border-signal-600 data-focus-visible:focus-ring data-selected:border-2 data-selected:border-signal-600 data-selected:px-[0.6875rem] data-selected:py-[0.4375rem] data-selected:shadow-[0_0_0_4px_color-mix(in_oklab,var(--ygg-signal-600)_18%,transparent)]",
                          CARD_LOOKS[node.kind],
                          related && "border-signal-600",
                        )}
                        data-guide="pipeline-node"
                        data-kind={node.kind}
                        data-node={node.id}
                      >
                        <Card
                          states={naming.states}
                          node={node}
                          text={text}
                          counts={
                            node.kind === "processor" && node.registration
                              ? (jobs.counts.get(node.registration) ?? { queued: 0, running: 0 })
                              : undefined
                          }
                          live={live}
                        />
                      </ListBoxItem>
                    );
                  })}
                </ListBox>
              </div>
            </div>
          </div>
          {attention.length > 0 && (
            <section
              className="flex flex-col gap-1 rounded-panel border border-line bg-surface px-3 py-2"
              aria-labelledby="pipeline-attention"
              data-guide="pipeline-attention"
            >
              <h3 id="pipeline-attention" className="text-xs font-semibold text-fg-muted uppercase">
                <FormattedMessage {...messages.attention} />
              </h3>
              <ul className="flex flex-col">
                {attention.map((item) => (
                  <li key={item.text} className="flex items-center gap-2 py-0.5 text-sm">
                    <AlertTriangle aria-hidden className="size-4 shrink-0 text-warn-fg" />
                    <span className="min-w-0 flex-1">{item.text}</span>
                    <Button variant="ghost" onPress={() => select(item.id)}>
                      {intl.formatMessage(showMessage)}
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
        {selectedNode && (
          <PipelineInspector
            project={project}
            manifest={manifest}
            pipeline={pipeline}
            node={selectedNode}
            naming={naming}
            checks={checks}
            onSelect={select}
            onShowJobs={onShowJobs}
            onShowConnections={onShowConnections}
            editing={editing}
          />
        )}
      </div>
    </section>
  );
}
