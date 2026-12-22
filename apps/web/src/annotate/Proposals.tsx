/**
 * What a reader corrects, in the task panel (spec §6, §10): processors' proposals for a task on
 * the section's target and, in a task's correction stage, the readers' submitted annotations of
 * it, or on a task that derives from any annotation (`derive: "any"`) the other members'
 * submitted ones. For answers a form shows, "Use" makes one the start of the reader's own
 * annotation (its provenance names it in `derivedFrom`; kept unchanged, it confirms it); for
 * geometry tasks, a new shape of the reader's, while the proposal itself is drawn dashed in the
 * viewer until taken over.
 *
 * Every source is one card, whatever the task's kind: a labelmap field adds its Show toggle,
 * segments and "Use" to the same card (`actions`, `details`).
 *
 * A proposal opens only with its processor's output signature (YGG1 1.1 §6.2), a reader's
 * annotation with its author's signature: one that does not decrypt or verify is shown as such
 * and cannot be taken over.
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import type { Task } from "@yggdrasil/specs";
import { IconButton } from "@yggdrasil/ui";
import { ToolButton } from "@yggdrasil/viewer-shell";
import {
  Archive,
  Check,
  CopyCheck,
  Cpu,
  Crosshair,
  Eye,
  EyeOff,
  ListChecks,
  PencilLine,
  Sparkles,
  Undo2,
  X,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { FieldRenderer } from "../fields/FieldRenderer.tsx";
import { useProposerName, useRunNames } from "../processors/names.tsx";
import { AuthorBadge, PublishedBadge } from "./Authorship.tsx";
import {
  authorUnverified,
  type ItemStage,
  isGroundTruth,
  isImported,
  type OpenedAnnotation,
} from "./api.ts";
import { useDismissedProposals } from "./dismissed.ts";
import { setOthersShown, shownKey, useOthersShown } from "./othersShown.ts";
import { PanelSection, type SectionDisclosure } from "./PanelSection.tsx";
import { setProposalsHidden, useProposalsHidden } from "./proposalsHidden.ts";

const messages = defineMessages({
  title: { id: "proposals.title", defaultMessage: "Processor proposals" },
  correctTitle: { id: "proposals.correctTitle", defaultMessage: "To correct" },
  othersTitle: { id: "proposals.othersTitle", defaultMessage: "Others' work" },
  othersHelp: {
    id: "proposals.othersHelp",
    defaultMessage: "Start from one and improve it: theirs stays as it is.",
  },
  othersRowsHelp: {
    id: "proposals.othersRowsHelp",
    defaultMessage:
      "Other readers' submitted work. The eye shows it on the image; Use all makes it your starting point. Theirs stays as it is.",
  },
  viewOn: { id: "proposals.viewOn", defaultMessage: "Show on the image" },
  viewOff: { id: "proposals.viewOff", defaultMessage: "Hide from the image" },
  allTaken: { id: "proposals.allTaken", defaultMessage: "In your shapes" },
  correctHelp: {
    id: "proposals.correctHelp",
    defaultMessage: "Start from one and correct it.",
  },
  previewNote: {
    id: "proposals.previewNote",
    defaultMessage: "Shown once every reader submits.",
  },
  adopt: { id: "proposals.adopt", defaultMessage: "Use" },
  show: { id: "proposals.show", defaultMessage: "Show" },
  taken: { id: "proposals.taken", defaultMessage: "Added to your shapes." },
  dismiss: { id: "proposals.dismiss", defaultMessage: "Dismiss" },
  restore: { id: "proposals.restore", defaultMessage: "Bring back" },
  unreadable: {
    id: "proposals.unreadable",
    defaultMessage: "Cannot be verified: not usable.",
  },
});

const dismissedMessage = defineMessage<{ count: number }>({
  id: "proposals.dismissed",
  defaultMessage: "{count, plural, one {# dismissed} other {# dismissed}}: show",
});

const hideDismissedMessage = defineMessage<{ count: number }>({
  id: "proposals.hideDismissed",
  defaultMessage: "{count, plural, one {Hide the dismissed one} other {Hide the # dismissed}}",
});

const titleCount = defineMessage<{ count: number }>({
  id: "proposals.titleCount",
  defaultMessage: "Processor proposals ({count})",
});

const hideAllMessage = defineMessage({
  id: "proposals.hideAll",
  defaultMessage: "Hide all processor proposals",
});

const showAllMessage = defineMessage({
  id: "proposals.showAll",
  defaultMessage: "Show the processor proposals",
});

const adoptAllMessage = defineMessage<{ author: string; count: number }>({
  id: "proposals.adoptAll",
  defaultMessage: "Use all from {author} ({count})",
});

const readerShapes = defineMessage<{ count: number }>({
  id: "proposals.readerShapes",
  defaultMessage: "{count, plural, one {# shape} other {# shapes}}",
});

const readerLabel = defineMessage<{ n: number }>({
  id: "proposals.reader",
  defaultMessage: "Reader {n}",
});

export interface ProposalsProps {
  projectId: string;
  task: Task;
  proposals: readonly OpenedAnnotation[];
  registry: PluginRegistry;
  /** Show each source's body, read-only, with "Use". */
  withBodies: boolean;
  canWrite: boolean;
  onAdopt: (proposal: OpenedAnnotation) => void;
  /**
   * Takes over every usable source of one author at once (geometry: a processor's or a member's
   * whole outline set of the image). Given, the header offers it per author with two or more.
   */
  onAdoptAll?: (proposals: readonly OpenedAnnotation[]) => void;
  /** The readers' annotations of a correction stage, rather than processors' proposals. */
  correcting?: boolean;
  /** Proposals the reader already took over (geometry: one shape each). */
  taken?: ReadonlySet<string>;
  /** Brings a proposal on screen (geometry: its slice). */
  onShow?: (proposal: OpenedAnnotation) => void;
  /** More of a source's controls (labelmaps: Show, Use), in its card. */
  actions?: (proposal: OpenedAnnotation) => ReactNode;
  /** More of what a source holds (labelmaps: its segments), in its card. */
  details?: (proposal: OpenedAnnotation) => ReactNode;
  /** Annotation mode's panel: a section of compact cards, edge to edge with the others. */
  compact?: boolean;
  /**
   * Shape tasks: a source's label (name and colour). Given, the compact panel lists the sources
   * as one row each ("● Tooth 16 · Show · Use") under a header per author with its "Use all",
   * instead of a card each with the body drawn as a field (a shape's body is only its label).
   * Each author's rows follow `order` (the label's place in the task), unknown labels last.
   */
  shapeLabel?: (
    item: OpenedAnnotation,
  ) => { name: string; color?: string; order?: number } | undefined;
}

/**
 * Processor-written annotations of a task on one target and the imported ones (a dataset's own,
 * `ygg annotate`), proposals and ground truth alike; with `frame`, those of that video frame only
 * (a propagation writes a mask per frame). A form marks them all on its question.
 */
export function processorAnswers(
  annotations: readonly OpenedAnnotation[],
  taskId: string,
  targetId: string,
  frame?: number,
): OpenedAnnotation[] {
  return annotations.filter(
    ({ row }) =>
      row.deletedAt === null &&
      row.target.id === targetId &&
      row.task.split("@")[0] === taskId &&
      (frame === undefined || row.frame === frame) &&
      (row.provenance.actor.kind === "processor" || isImported(row)),
  );
}

/**
 * What waits for a reader's decision: processors' proposals of a task on one target (with
 * `frame`, of that video frame). Ground truth (`isGroundTruth`: imported, or a processor's output
 * its task accepts as it is) is never among them: it shows as answers made for everyone. A
 * processor's runs (each job here is another set of parameters: a run's later job replaces its
 * earlier one's proposals) come latest first, so the one a reader just started heads the list.
 */
export function processorProposals(
  annotations: readonly OpenedAnnotation[],
  taskId: string,
  targetId: string,
  frame?: number,
): OpenedAnnotation[] {
  const found = processorAnswers(annotations, taskId, targetId, frame).filter(
    ({ row }) => !isGroundTruth(row),
  );
  const processors = [...new Set(found.map(({ row }) => row.provenance.actor.id))];
  const place = ({ row }: OpenedAnnotation) => processors.indexOf(row.provenance.actor.id);
  // UUIDv7: the later ID is the later job. The sort is stable within a job.
  const job = ({ row }: OpenedAnnotation) => row.provenance.job ?? "";
  return found.sort(
    (a, b) => place(a) - place(b) || (job(a) < job(b) ? 1 : job(a) > job(b) ? -1 : 0),
  );
}

/**
 * A video frame proposal's companions: the masks the same job (one propagation) wrote of the
 * same task and target, one per frame (the newest, should a job have written two), readable
 * ones only, in frame order. `proposal` itself is among them.
 */
export function jobFrames(
  annotations: readonly OpenedAnnotation[],
  proposal: OpenedAnnotation,
): OpenedAnnotation[] {
  const { row } = proposal;
  const job = row.provenance.job;
  if (row.provenance.actor.kind !== "processor" || !job || typeof row.frame !== "number") {
    return [];
  }
  const byFrame = new Map<number, OpenedAnnotation>();
  for (const item of processorProposals(annotations, row.task.split("@")[0] ?? "", row.target.id)) {
    const frame = item.row.frame;
    if (item.row.provenance.job !== job || typeof frame !== "number") continue;
    if (item.body === undefined) continue;
    const held = byFrame.get(frame);
    // UUIDv7: the later ID is the later annotation.
    if (!held || held.row.id < item.row.id) byFrame.set(frame, item);
  }
  return [...byFrame].sort(([a], [b]) => a - b).map(([, item]) => item);
}

/**
 * The readers' submitted annotations of `task` on `targetId` that `userId` corrects (spec §6):
 * none unless the task has a correction stage, the reader holds no reading of their own there
 * (readers read, the others correct) and every reader the task asks for has submitted. A task
 * with a split asks the server (`stage`, `itemStagesQuery`): none until it answers, none when
 * its split makes the reader no corrector of the item, and the item's own readers to wait for.
 * The server shows them only then, and refuses a correction otherwise.
 */
export function correctable(
  annotations: readonly OpenedAnnotation[],
  task: Task,
  targetId: string,
  userId: string,
  frame?: number,
  stage?: ItemStage,
): OpenedAnnotation[] {
  if (derivesAny(task)) return othersWork(annotations, task, targetId, userId, frame);
  if (!task.correction) return [];
  if (task.split && (stage === undefined || !stage.corrects || stage.readers === 0)) return [];
  const here = annotations.filter(
    ({ row }) =>
      row.deletedAt === null &&
      row.target.id === targetId &&
      row.task.split("@")[0] === task.id &&
      (frame === undefined || row.frame === frame) &&
      row.provenance.actor.kind === "user" &&
      !row.consensus &&
      !isImported(row) &&
      !row.correction &&
      !row.reference,
  );
  if (here.some(({ row }) => row.provenance.actor.id === userId)) return [];
  const readings = here.filter(({ row }) => row.status === "submitted");
  const readers = new Set(readings.map(({ row }) => row.provenance.actor.id));
  const needed = task.split && stage ? stage.readers : (task.readers ?? 1);
  return readers.size >= needed ? readings : [];
}

/**
 * Whether the task's annotators start from any other member's submitted annotation (manifest
 * `derive: "any"`, specs 1.65.0): community correction, on tasks that are not independent.
 */
export function derivesAny(task: Task): boolean {
  return task.derive === "any" && task.independent === false;
}

/**
 * Other members' submitted annotations of `task` on `targetId` (on `frame`, for a video's
 * masks), to start from on a task that derives from any annotation: each a reading of theirs,
 * never a consensus, a correction or a known answer. Taking one over makes a new annotation of
 * the reader's naming it; the original stays its author's.
 */
export function othersWork(
  annotations: readonly OpenedAnnotation[],
  task: Task,
  targetId: string,
  userId: string,
  frame?: number,
): OpenedAnnotation[] {
  return annotations.filter(
    ({ row }) =>
      row.deletedAt === null &&
      row.target.id === targetId &&
      row.task.split("@")[0] === task.id &&
      (frame === undefined || row.frame === frame) &&
      row.provenance.actor.kind === "user" &&
      row.provenance.actor.id !== userId &&
      row.status === "submitted" &&
      !row.consensus &&
      !isImported(row) &&
      !row.correction &&
      !row.reference,
  );
}

/** Who wrote a source: a processor's run (its job) or a member, kind included. */
function authorOf(item: OpenedAnnotation): string {
  // A dataset's imported annotations are the dataset's, whoever imported them.
  if (isImported(item.row)) return `dataset:${item.row.dataset}`;
  const { actor, job } = item.row.provenance;
  return actor.kind === "processor" ? `processor:${actor.id}:${job ?? ""}` : `user:${actor.id}`;
}

/**
 * What "Use all" takes over, one group per author in order of appearance: the sources that open,
 * that the reader has not taken yet and (when correcting) whose author is verified. Only authors
 * with two or more such sources get a group; one is taken with its own "Use".
 */
export function adoptableByAuthor(
  sources: readonly OpenedAnnotation[],
  { correcting = false, taken }: { correcting?: boolean; taken?: ReadonlySet<string> } = {},
): OpenedAnnotation[][] {
  const groups = new Map<string, OpenedAnnotation[]>();
  for (const item of sources) {
    if (item.body === undefined || taken?.has(item.row.id)) continue;
    if (correcting && authorUnverified(item)) continue;
    const key = authorOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.values()].filter((items) => items.length >= 2);
}

export function Proposals({
  projectId,
  task,
  proposals: all,
  registry,
  withBodies,
  canWrite,
  onAdopt,
  onAdoptAll,
  correcting = false,
  taken,
  onShow,
  actions,
  details,
  compact = false,
  shapeLabel,
}: ProposalsProps) {
  const intl = useIntl();
  const proposer = useProposerName();
  const runOf = useRunNames(projectId, correcting ? [] : all);
  const dismissed = useDismissedProposals(projectId);
  const [showDismissed, setShowDismissed] = useState(false);
  const othersShown = useOthersShown();
  // A reader's corrections are never dismissed: only processors' proposals.
  const hidden = correcting ? [] : all.filter(({ row }) => dismissed.ids.has(row.id));
  const allHidden = useProposalsHidden();
  // Several processors' proposals (or every frame's): one switch hides them all, in the panel and
  // the viewer, remembered on this device (`proposalsHidden.ts`). Dismissed ones stay apart.
  const switchable = !correcting && (all.length - hidden.length > 1 || allHidden);
  const collapsed = !correcting && allHidden;
  const proposals = collapsed
    ? []
    : showDismissed
      ? all
      : all.filter((item) => !hidden.includes(item));
  if (all.length === 0) return null;
  const count = all.length - hidden.length;
  const building = correcting && derivesAny(task);
  const title = building
    ? intl.formatMessage(messages.othersTitle)
    : correcting
      ? intl.formatMessage(messages.correctTitle)
      : count > 1
        ? intl.formatMessage(titleCount, { count })
        : intl.formatMessage(messages.title);
  const hideAll = switchable && (
    <ToolButton
      icon={allHidden ? EyeOff : Eye}
      label={intl.formatMessage(allHidden ? showAllMessage : hideAllMessage)}
      isSelected={!allHidden}
      onChange={() => setProposalsHidden(!allHidden)}
      className="size-control [&_svg]:size-4"
      data-guide="proposals-hide-all"
    />
  );
  // Readers are numbered per member (a member's shapes are several annotations), in order of
  // appearance; processors are named.
  const authors = [...new Set(all.map(authorOf))];
  const authorName = (item: OpenedAnnotation) =>
    correcting
      ? intl.formatMessage(readerLabel, { n: authors.indexOf(authorOf(item)) + 1 })
      : proposer(item);
  const sourceName = (item: OpenedAnnotation) =>
    [authorName(item), runOf(item)].filter(Boolean).join(" · ");
  /** Which run of a processor with several here, under its name. */
  const runLine = (item: OpenedAnnotation) => {
    const run = runOf(item);
    return run === undefined ? null : (
      <span
        className="block wrap-break-word text-xs font-normal text-fg-muted"
        data-guide="proposal-run"
      >
        {run}
      </span>
    );
  };
  const adoptable =
    onAdoptAll && withBodies && canWrite ? adoptableByAuthor(proposals, { correcting, taken }) : [];
  const useAllOf = (items: OpenedAnnotation[]) =>
    onAdoptAll && (
      <IconButton
        key={authorOf(items[0] as OpenedAnnotation)}
        variant="primary"
        icon={ListChecks}
        label={intl.formatMessage(adoptAllMessage, {
          author: sourceName(items[0] as OpenedAnnotation),
          count: items.length,
        })}
        onPress={() => onAdoptAll(items)}
        data-guide="proposals-adopt-all"
      />
    );
  // Rows (shape tasks) put each author's "Use all" in its own header; cards, in the panel's.
  const useAll = shapeLabel ? [] : adoptable.map(useAllOf);
  const headerActions =
    (useAll && useAll.length > 0) || hideAll ? (
      <>
        {useAll}
        {hideAll}
      </>
    ) : undefined;
  // Icons, as every control of the workspace: their names are in their tooltips.
  /** Dismiss (or bring back) a processor's proposal: kept on the server, for the statistics. */
  const dismiss = (item: OpenedAnnotation) =>
    correcting ? null : dismissed.ids.has(item.row.id) ? (
      <IconButton
        icon={Undo2}
        label={intl.formatMessage(messages.restore)}
        onPress={() => dismissed.set(item.row.id, false)}
        data-guide="proposal-restore"
      />
    ) : (
      <IconButton
        icon={X}
        label={intl.formatMessage(messages.dismiss)}
        onPress={() => dismissed.set(item.row.id, true)}
        data-guide="proposal-dismiss"
      />
    );
  const show = (item: OpenedAnnotation) =>
    onShow &&
    item.body !== undefined && (
      <IconButton
        icon={Crosshair}
        label={intl.formatMessage(messages.show)}
        onPress={() => onShow(item)}
        data-guide="proposal-show"
      />
    );
  const adopt = (item: OpenedAnnotation, unusable: boolean) =>
    withBodies &&
    canWrite && (
      <IconButton
        variant="primary"
        icon={CopyCheck}
        label={intl.formatMessage(messages.adopt)}
        isDisabled={unusable || taken?.has(item.row.id)}
        onPress={() => onAdopt(item)}
        data-guide="proposal-adopt"
      />
    );
  const dismissedLine = hidden.length > 0 && !collapsed && (
    <IconButton
      icon={Archive}
      label={intl.formatMessage(showDismissed ? hideDismissedMessage : dismissedMessage, {
        count: hidden.length,
      })}
      onPress={() => setShowDismissed((shown) => !shown)}
      aria-expanded={showDismissed}
      className="self-start"
      data-guide="proposals-dismissed"
    />
  );
  // In the task panel the proposals are a row that opens in place; one not dealt with yet (not
  // dismissed, not taken) needs the reader, so the row opens itself.
  const disclosure: SectionDisclosure = {
    id: correcting ? "corrections" : "proposals",
    attention:
      canWrite &&
      !collapsed &&
      all.some(({ row }) => !dismissed.ids.has(row.id) && !taken?.has(row.id)),
    summary: intl.formatNumber(all.length - hidden.length),
  };
  if (compact && shapeLabel && building) {
    // Others' work on a shape task: one line per reader, anonymous ("Reader 1"), with an eye that
    // shows their shapes on the image and "Use all" that makes them the reader's own start.
    return (
      <PanelSection
        title={title}
        icon={PencilLine}
        className="pb-3"
        disclosure={disclosure}
        data-guide="corrections"
      >
        <div className="flex flex-col gap-1.5 px-3">
          {canWrite && (
            <p className="text-xs text-fg-muted" data-guide="others-help">
              <FormattedMessage {...messages.othersRowsHelp} />
            </p>
          )}
          <ul className="flex flex-col gap-1">
            {authors.map((author) => {
              const items = all.filter((item) => authorOf(item) === author);
              const first = items[0] as OpenedAnnotation;
              const name = authorName(first);
              const { target, provenance } = first.row;
              const on = othersShown.has(shownKey(target.id, provenance.actor.id));
              const usable = items.filter(
                (item) => item.body !== undefined && !authorUnverified(item),
              );
              const left = usable.filter((item) => !taken?.has(item.row.id));
              const allIn = usable.length > 0 && left.length === 0;
              return (
                <li
                  key={author}
                  className="flex min-h-control min-w-0 items-center gap-1.5 rounded-panel border border-line-strong/50 bg-ink-950/50 py-1 ps-2.5 pe-1.5 text-dense"
                  data-guide="others-reader"
                >
                  <span className="min-w-0 flex-1 wrap-break-word">
                    <span className="font-medium" data-guide="proposal-author">
                      {name}
                    </span>{" "}
                    <span className="text-fg-muted">
                      {intl.formatMessage(readerShapes, { count: items.length })}
                    </span>
                  </span>
                  <AuthorBadge item={first} />
                  {allIn && (
                    <Check
                      role="img"
                      aria-label={intl.formatMessage(messages.allTaken)}
                      className="size-3.5 shrink-0 text-fg-muted"
                      data-guide="proposal-taken"
                    />
                  )}
                  <ToolButton
                    icon={Eye}
                    label={intl.formatMessage(on ? messages.viewOff : messages.viewOn)}
                    isSelected={on}
                    onChange={(next) => setOthersShown(target.id, provenance.actor.id, next)}
                    className="size-control [&_svg]:size-4"
                    data-guide="others-view"
                  />
                  {withBodies && canWrite && onAdoptAll && (
                    <IconButton
                      variant="primary"
                      icon={ListChecks}
                      label={intl.formatMessage(adoptAllMessage, {
                        author: name,
                        count: left.length,
                      })}
                      isDisabled={left.length === 0}
                      onPress={() => onAdoptAll(left)}
                      data-guide="proposals-adopt-all"
                    />
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </PanelSection>
    );
  }
  if (compact && shapeLabel) {
    const groups = authors
      .map((author) =>
        proposals
          .filter((item) => authorOf(item) === author)
          .map((item, index) => ({ item, index, order: shapeLabel(item)?.order }))
          // Label order, as the Shapes list; unknown labels last; the write order breaks ties.
          .sort(
            (a, b) =>
              (a.order ?? Number.POSITIVE_INFINITY) - (b.order ?? Number.POSITIVE_INFINITY) ||
              a.index - b.index,
          )
          .map(({ item }) => item),
      )
      .filter((items) => items.length > 0);
    return (
      <PanelSection
        title={title}
        icon={correcting ? PencilLine : Sparkles}
        actions={headerActions}
        className={collapsed ? undefined : "pb-3"}
        disclosure={disclosure}
        data-guide={correcting ? "corrections" : "proposals"}
      >
        <div className="flex flex-col gap-2 px-3 empty:hidden">
          {groups.map((items) => {
            const first = items[0] as OpenedAnnotation;
            const author = authorName(first);
            const group = adoptable.find((all) => all.some((item) => item.row.id === first.row.id));
            return (
              <section
                key={authorOf(first)}
                className="flex flex-col rounded-panel border border-line-strong/50 bg-ink-950/50 py-1.5 ps-2.5 pe-1.5"
                data-guide="proposal-group"
              >
                <div className="flex min-w-0 items-center gap-2 pb-1 text-dense">
                  {correcting ? (
                    <PencilLine aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
                  ) : (
                    <Cpu aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
                  )}
                  <span className="min-w-0 flex-1 wrap-break-word">
                    <span className="font-medium" title={author} data-guide="proposal-author">
                      {author}
                    </span>
                    {runLine(first)}
                  </span>
                  {correcting && <AuthorBadge item={first} />}
                  {group && useAllOf(group)}
                </div>
                <ul className="flex flex-col">
                  {items.map((item) => {
                    const id = item.row.id;
                    const unreadable =
                      item.body === undefined || (correcting && authorUnverified(item));
                    const label = unreadable ? undefined : shapeLabel(item);
                    return (
                      <li
                        key={id}
                        className="flex min-h-control min-w-0 items-center gap-1.5 text-dense"
                        data-guide="proposal"
                        data-proposal={id}
                      >
                        {unreadable ? (
                          <span
                            className="min-w-0 flex-1 wrap-break-word text-xs text-error-fg"
                            data-guide="proposal-unverifiable"
                          >
                            <FormattedMessage {...messages.unreadable} />
                          </span>
                        ) : (
                          <>
                            <span
                              aria-hidden
                              className="inline-block size-2.5 shrink-0"
                              style={{ backgroundColor: label?.color }}
                            />
                            <span
                              className={`min-w-0 flex-1 wrap-break-word ${taken?.has(id) ? "text-fg-muted" : ""}`}
                              data-guide="field-answer"
                            >
                              {label?.name ?? "?"}
                            </span>
                          </>
                        )}
                        <PublishedBadge item={item} />
                        {taken?.has(id) && (
                          <Check
                            role="img"
                            aria-label={intl.formatMessage(messages.taken)}
                            className="size-3.5 shrink-0 text-fg-muted"
                            data-guide="proposal-taken"
                          />
                        )}
                        {show(item)}
                        {dismiss(item)}
                        {adopt(item, unreadable)}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
        {dismissedLine && <div className="flex px-3 pt-2">{dismissedLine}</div>}
      </PanelSection>
    );
  }
  if (compact) {
    return (
      <PanelSection
        title={title}
        icon={correcting ? PencilLine : Sparkles}
        actions={headerActions}
        className={collapsed ? undefined : "pb-3"}
        disclosure={disclosure}
        data-guide={correcting ? "corrections" : "proposals"}
      >
        <ul className="flex flex-col gap-2 px-3 empty:hidden">
          {proposals.map((item) => {
            const id = item.row.id;
            const unreadable = item.body === undefined || (correcting && authorUnverified(item));
            const author = authorName(item);
            return (
              <li
                key={id}
                className="flex flex-col gap-2 rounded-panel border border-line-strong/50 bg-ink-950/50 py-2 ps-2.5 pe-2"
                data-guide="proposal"
                data-proposal={id}
              >
                <div className="flex min-w-0 items-center gap-2 text-dense">
                  {correcting ? (
                    <PencilLine aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
                  ) : (
                    <Cpu aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
                  )}
                  <span className="min-w-0 flex-1 wrap-break-word">
                    <span className="font-medium" title={author} data-guide="proposal-author">
                      {author}
                    </span>
                    {runLine(item)}
                  </span>
                  {correcting && <AuthorBadge item={item} />}
                  <PublishedBadge item={item} />
                </div>
                {unreadable ? (
                  <p
                    className="wrap-break-word text-xs text-error-fg"
                    data-guide="proposal-unverifiable"
                  >
                    <FormattedMessage {...messages.unreadable} />
                  </p>
                ) : (
                  withBodies && (
                    <FieldRenderer
                      fields={[{ ...task, showIf: undefined, required: false }]}
                      values={{ [task.id]: item.body }}
                      onChange={() => {}}
                      registry={registry}
                      // One line: the proposed answer as text, not a second copy of the question.
                      asText
                      hiddenLabels
                      density="compact"
                    />
                  )
                )}
                {details?.(item)}
                {taken?.has(id) && (
                  <p className="wrap-break-word text-xs text-fg-muted" data-guide="proposal-taken">
                    <FormattedMessage {...messages.taken} />
                  </p>
                )}
                <div className="flex flex-wrap justify-end gap-1.5 empty:hidden">
                  {show(item)}
                  {actions?.(item)}
                  {dismiss(item)}
                  {adopt(item, unreadable)}
                </div>
              </li>
            );
          })}
        </ul>
        {dismissedLine && <div className="flex px-3 pt-2">{dismissedLine}</div>}
      </PanelSection>
    );
  }
  return (
    <section
      className="flex flex-col gap-1.5"
      data-guide={correcting ? "corrections" : "proposals"}
    >
      <h4 className="flex items-center gap-1 text-xs font-semibold">
        {correcting ? (
          <PencilLine aria-hidden className="size-3.5" />
        ) : (
          <Cpu aria-hidden className="size-3.5" />
        )}
        <span className="flex-1">{title}</span>
        {headerActions}
      </h4>
      {correcting && canWrite && (
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...(building ? messages.othersHelp : messages.correctHelp)} />
        </p>
      )}
      <ul className="flex flex-col gap-2 empty:hidden">
        {proposals.map((item) => {
          const id = item.row.id;
          return (
            <li
              key={id}
              className="flex flex-col gap-2 rounded-control border border-line p-2"
              data-guide="proposal"
              data-proposal={id}
            >
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="min-w-0 flex-1 wrap-break-word">
                  <span data-guide="proposal-author">{authorName(item)}</span>
                  {runLine(item)}
                </span>
                {correcting && <AuthorBadge item={item} />}
                <PublishedBadge item={item} />
              </div>
              {item.body === undefined || (correcting && authorUnverified(item)) ? (
                <p className="text-sm text-error-fg" data-guide="proposal-unverifiable">
                  <FormattedMessage {...messages.unreadable} />
                </p>
              ) : (
                withBodies && (
                  <FieldRenderer
                    fields={[{ ...task, showIf: undefined, required: false }]}
                    values={{ [task.id]: item.body }}
                    onChange={() => {}}
                    registry={registry}
                    asText
                    hiddenLabels
                    density="compact"
                  />
                )
              )}
              {details?.(item)}
              {taken?.has(id) && (
                <p className="text-xs text-fg-muted" data-guide="proposal-taken">
                  <FormattedMessage {...messages.taken} />
                </p>
              )}
              <div className="flex flex-wrap gap-2 empty:hidden">
                {show(item)}
                {actions?.(item)}
                {dismiss(item)}
                {adopt(item, item.body === undefined || (correcting && authorUnverified(item)))}
              </div>
            </li>
          );
        })}
      </ul>
      {dismissedLine}
    </section>
  );
}

/**
 * The wizard's preview of a correction stage (spec §11): the card list a corrector finds under the
 * task, with one placeholder per reader, nothing to take over.
 */
export function CorrectionPreview({ readers }: { readers: number }) {
  const intl = useIntl();
  return (
    <section className="flex flex-col gap-1.5" data-guide="corrections-preview">
      <h4 className="flex items-center gap-1 text-xs font-semibold">
        <PencilLine aria-hidden className="size-3.5" />
        <FormattedMessage {...messages.correctTitle} />
      </h4>
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.previewNote} />
      </p>
      <ul className="flex flex-col gap-2">
        {Array.from({ length: readers }, (_, index) => (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: placeholders, one per reader
            key={index}
            className="rounded-control border border-line p-2 text-sm"
          >
            {intl.formatMessage(readerLabel, { n: index + 1 })}
          </li>
        ))}
      </ul>
    </section>
  );
}
