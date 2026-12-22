/**
 * The consensus of one task on one target (spec §6), under the readers' opinions in opinions
 * mode: the consensus recorded (its rule, its inputs, whether an opinion changed since) and the one
 * the opinions give now by the task's rule, which an admin records. The opinions stay as they
 * are; an admin may also pick one of them (`OpinionPick`).
 */
import { useQueryClient } from "@tanstack/react-query";
import { uuidv7 } from "@yggdrasil/crypto";
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import type { ConsensusRule, Task } from "@yggdrasil/specs";
import { Badge, Button, Dialog, Modal, ToggleButton } from "@yggdrasil/ui";
import { type ReactNode, useEffect, useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { errorMessage } from "../errors.ts";
import { FieldRenderer } from "../fields/FieldRenderer.tsx";
import { AuthorBadge, AuthorProblem } from "./Authorship.tsx";
import { deleteAnnotation, type OpenedAnnotation } from "./api.ts";
import {
  answerConsensus,
  inputsOf,
  maskConsensus,
  type RecordConsensus,
  readerKey,
  recordConsensus,
  upToDate,
} from "./consensus.ts";
import { isPick } from "./consensusCurrent.ts";
import { apiIo, labelmapSelector, type WorkspaceLabelmaps } from "./labelmaps.ts";
import { statusMessages, statusTones } from "./status.ts";

export const ruleMessages: Readonly<Record<ConsensusRule, MessageDescriptor>> = defineMessages({
  "majority-vote": { id: "consensus.rule.majority", defaultMessage: "Majority vote" },
  median: { id: "consensus.rule.median", defaultMessage: "Median" },
  mean: { id: "consensus.rule.mean", defaultMessage: "Mean" },
  staple: { id: "consensus.rule.staple", defaultMessage: "STAPLE" },
  adjudicator: { id: "consensus.rule.adjudicator", defaultMessage: "Adjudicator's pick" },
});

const messages = defineMessages({
  none: {
    id: "consensus.none",
    defaultMessage: "No consensus yet",
  },
  computed: { id: "consensus.preview", defaultMessage: "Preview" },
  tie: {
    id: "consensus.tieNext",
    defaultMessage: "Tie: pick one opinion.",
  },
  adjudicate: {
    id: "consensus.adjudicate",
    defaultMessage: "An admin picks one opinion.",
  },

  record: { id: "consensus.record", defaultMessage: "Record consensus" },
  update: { id: "consensus.update", defaultMessage: "Update consensus" },
  outdated: {
    id: "consensus.outdated",
    defaultMessage: "Opinions changed since recorded.",
  },
  showMask: { id: "consensus.showMask", defaultMessage: "Show" },
  noGeometry: {
    id: "consensus.noGeometry",
    defaultMessage: "Open the series to combine masks.",
  },
  pick: { id: "consensus.pick", defaultMessage: "Use as consensus" },
  replaceTitle: { id: "consensus.replaceTitle", defaultMessage: "Replace the recorded consensus?" },
  replaceText: {
    id: "consensus.replaceText",
    defaultMessage:
      "The recorded consensus is the item's result in statistics and releases. The opinions stay as they are.",
  },
  replace: { id: "consensus.replace", defaultMessage: "Replace" },
  keep: { id: "consensus.keep", defaultMessage: "Keep" },
  recorded: { id: "consensus.recorded", defaultMessage: "Consensus recorded." },
  undo: { id: "consensus.undo", defaultMessage: "Undo" },
  undone: { id: "consensus.undone", defaultMessage: "Undone." },
});

/** How long "Consensus recorded · Undo" stays after a write. */
const UNDO_MS = 15_000;

const fromMessage = defineMessage<{ readers: string }>({
  id: "consensus.from",
  defaultMessage: "From {readers}",
});
const frameLine = defineMessage<{ frame: number }>({
  id: "consensus.frame",
  defaultMessage: "Frame {frame}",
});
const titleMessage = defineMessage<{ task: string }>({
  id: "consensus.taskTitle",
  defaultMessage: "{task} · consensus",
});
const readingsMessage = defineMessage<{ submitted: number; readers: number }>({
  id: "consensus.readings",
  defaultMessage: "{submitted} of {readers, plural, one {# reading} other {# readings}} submitted.",
});
const ruleLine = defineMessage<{ rule: string }>({
  id: "consensus.ruleLine",
  defaultMessage: "Rule: {rule}",
});

export interface ConsensusCardProps {
  projectId: string;
  task: Task;
  /** `task@manifestVersion` of the manifest on screen. */
  taskRef: string;
  target: OpenedAnnotation["row"]["target"];
  rule: ConsensusRule;
  opinions: readonly OpenedAnnotation[];
  consensus: OpenedAnnotation | undefined;
  registry: PluginRegistry;
  /** The member records a consensus (`annotations.consensus`: admins). */
  canDecide: boolean;
  /** Who wrote an annotation, as the opinions list names them. */
  authorOf: (id: string) => string;
  labelmaps?: WorkspaceLabelmaps;
  onRecorded: () => void;
  /** For masks of video frames: the frame this consensus combines. */
  frame?: number;
  /** The task's name, which titles the card. */
  taskName: string;
}

/**
 * Writes a consensus, replacing one recorded by another rule (a rule cannot change). Returns how
 * to take the write back: delete what it created, or write the replaced consensus again as a new
 * revision; none when it replaced one of another rule (deleted: the write asked first).
 */
async function write(
  queryClient: ReturnType<typeof useQueryClient>,
  input: RecordConsensus,
): Promise<(() => Promise<void>) | null> {
  const { existing } = input;
  if (existing && existing.row.consensus !== input.rule) {
    await deleteAnnotation(input.projectId, existing.row.id);
    await recordConsensus(queryClient, { ...input, existing: undefined });
    return null;
  }
  const made = await recordConsensus(queryClient, input);
  if (!existing) return () => deleteAnnotation(input.projectId, made.row.id);
  const before = existing;
  if (before.body === undefined || !before.row.consensus) return null;
  return async () => {
    await recordConsensus(queryClient, {
      projectId: input.projectId,
      task: before.row.task,
      type: before.row.type,
      target: before.row.target,
      rule: before.row.consensus as ConsensusRule,
      body: before.body as object,
      ...(before.payload?.selector && { selector: before.payload.selector }),
      inputs: inputsOf(before),
      assets: before.row.assets,
      existing: made,
      ...(typeof before.row.frame === "number" && { frame: before.row.frame }),
    });
  };
}

/**
 * A button that writes a consensus: it asks first when one is recorded already (it replaces
 * it), and once written offers "Undo" for a few seconds.
 */
function ConsensusWrite({
  label,
  primary = false,
  existing,
  isDisabled = false,
  shown = true,
  input,
  onRecorded,
  "data-guide": guide,
}: {
  label: ReactNode;
  primary?: boolean;
  existing: OpenedAnnotation | undefined;
  isDisabled?: boolean;
  /** Whether the button shows (its "Undo" stays after it goes). */
  shown?: boolean;
  /** What to write (computing a mask's consensus first); null for nothing. */
  input: () => Promise<RecordConsensus | null>;
  onRecorded: () => void;
  "data-guide": string;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [done, setDone] = useState<{ undo: (() => Promise<void>) | null } | null>(null);
  const [undone, setUndone] = useState(false);
  useEffect(() => {
    if (!done && !undone) return;
    const timer = setTimeout(() => {
      setDone(null);
      setUndone(false);
    }, UNDO_MS);
    return () => clearTimeout(timer);
  }, [done, undone]);
  const run = async () => {
    setBusy(true);
    setError(null);
    setUndone(false);
    try {
      const made = await input();
      if (!made) return;
      setDone({ undo: await write(queryClient, made) });
      onRecorded();
    } catch (failure) {
      setError(errorMessage(intl, failure));
    } finally {
      setBusy(false);
    }
  };
  const undo = async () => {
    const back = done?.undo;
    if (!back) return;
    setBusy(true);
    setError(null);
    try {
      await back();
      setDone(null);
      setUndone(true);
      onRecorded();
    } catch (failure) {
      setError(errorMessage(intl, failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {shown && (
        <Button
          variant={primary ? "primary" : "secondary"}
          className="self-start"
          isDisabled={busy || isDisabled}
          onPress={() => (existing ? setAsking(true) : void run())}
          data-guide={guide}
        >
          {label}
        </Button>
      )}
      {(done || undone) && (
        <p role="status" className="flex items-center gap-2 text-xs text-fg-muted">
          <FormattedMessage {...(undone ? messages.undone : messages.recorded)} />
          {done?.undo && (
            <Button
              variant="ghost"
              className="h-6 px-2 text-xs"
              isDisabled={busy}
              onPress={() => void undo()}
              data-guide="consensus-undo"
            >
              <FormattedMessage {...messages.undo} />
            </Button>
          )}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-error-fg">
          {error}
        </p>
      )}
      {asking && (
        <Modal isOpen onOpenChange={(open) => !open && setAsking(false)}>
          <Dialog title={intl.formatMessage(messages.replaceTitle)} role="alertdialog">
            <p className="text-sm">
              <FormattedMessage {...messages.replaceText} />
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onPress={() => setAsking(false)}>
                <FormattedMessage {...messages.keep} />
              </Button>
              <Button
                variant="primary"
                autoFocus
                onPress={() => {
                  setAsking(false);
                  void run();
                }}
                data-guide="consensus-replace"
              >
                <FormattedMessage {...messages.replace} />
              </Button>
            </div>
          </Dialog>
        </Modal>
      )}
    </>
  );
}

export function ConsensusCard({
  projectId,
  task,
  taskRef,
  target,
  rule,
  opinions,
  consensus,
  registry,
  canDecide,
  authorOf,
  labelmaps,
  onRecorded,
  frame,
  taskName,
}: ConsensusCardProps) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const type = registry.annotationType(task.type);
  const mask = labelmaps?.tasks.get(task.id);
  const computed = mask ? undefined : answerConsensus(type, task, rule, opinions);
  const geometry = mask ? labelmaps?.geometryOf(target) : undefined;
  const fresh = consensus !== undefined && upToDate(consensus, opinions);
  const sameAnswer =
    consensus?.body !== undefined &&
    computed !== undefined &&
    JSON.stringify(consensus.body) === JSON.stringify(computed);
  // Nothing to record again. A picked mask holds, but the rule's own may still replace it.
  const settled =
    fresh &&
    (sameAnswer || (mask !== undefined && consensus !== undefined && !isPick(consensus.row)));
  const computable =
    rule !== "adjudicator" &&
    opinions.length > 0 &&
    (mask ? geometry != null && (rule === "staple" || rule === "majority-vote") : !!computed);

  const record = async (): Promise<RecordConsensus | null> => {
    const inputs = opinions.map(({ row }) => row.id);
    if (mask && geometry) {
      const io = apiIo(queryClient, projectId);
      const { plaintext, segments } = await maskConsensus(io, mask, geometry, rule, opinions);
      const seriesId = opinions[0]?.row.seriesId;
      if (!seriesId) return null;
      const stored = await io.write(seriesId, uuidv7(), plaintext);
      return {
        projectId,
        task: taskRef,
        type: task.type,
        target,
        rule,
        body: mask.type.labelmap.body(stored, segments) as object,
        selector: labelmapSelector(task, frame),
        inputs,
        assets: [stored],
        existing: consensus,
        ...(frame !== undefined && { frame }),
      };
    }
    if (!computed) return null;
    return {
      projectId,
      task: taskRef,
      type: task.type,
      target,
      rule,
      body: computed,
      inputs,
      existing: consensus,
    };
  };

  const shown = (body: object | undefined) =>
    body !== undefined && !mask ? (
      <FieldRenderer
        fields={[{ ...task, showIf: undefined, required: false }]}
        values={{ [task.id]: body }}
        onChange={() => {}}
        registry={registry}
        asText
        hiddenLabels
        density="compact"
      />
    ) : null;

  // Readings the task asks for, and the readers who submitted one.
  const readers = Math.max(task.readers ?? 1, 1);
  const submittedReaders = new Set(
    opinions.filter(({ row }) => row.status === "submitted").map(({ row }) => readerKey(row)),
  ).size;
  let now: ReactNode;
  if (rule === "adjudicator") now = <FormattedMessage {...messages.adjudicate} />;
  else if (opinions.length === 0 || submittedReaders < readers)
    now = intl.formatMessage(readingsMessage, { submitted: submittedReaders, readers });
  else if (mask && geometry == null) now = <FormattedMessage {...messages.noGeometry} />;
  else if (!mask && computed === undefined) now = <FormattedMessage {...messages.tie} />;

  return (
    <section
      className="flex flex-col gap-2 rounded-control border border-dashed border-line p-2"
      aria-label={intl.formatMessage(titleMessage, { task: taskName })}
      data-guide="consensus"
      data-task={task.id}
      data-frame={frame}
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <h4 className="font-medium">{intl.formatMessage(titleMessage, { task: taskName })}</h4>
        {frame !== undefined && (
          <span className="text-xs" data-guide="consensus-frame">
            {intl.formatMessage(frameLine, { frame: frame + 1 })}
          </span>
        )}
        <span className="text-xs text-fg-muted">
          {intl.formatMessage(ruleLine, { rule: intl.formatMessage(ruleMessages[rule]) })}
        </span>
      </div>
      {consensus ? (
        <div
          className="flex flex-col gap-2"
          data-guide="consensus-recorded"
          data-annotation={consensus.row.id}
        >
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge tone={statusTones[consensus.row.status]} data-guide="annotation-status">
              {intl.formatMessage(statusMessages[consensus.row.status])}
            </Badge>
            <AuthorBadge item={consensus} />
            {consensus.row.consensus && (
              <span className="text-xs text-fg-muted">
                {intl.formatMessage(
                  ruleMessages[isPick(consensus.row) ? "adjudicator" : consensus.row.consensus],
                )}
              </span>
            )}
          </div>
          <AuthorProblem item={consensus} />
          {shown(consensus.body)}
          {mask && consensus.body !== undefined && labelmaps && (
            <ToggleButton
              isSelected={labelmaps.shown.has(consensus.row.id)}
              onChange={() => labelmaps.toggle(consensus.row.id)}
              isDisabled={!labelmaps.geometryOf(consensus.row.target)}
              className="self-start px-2 text-xs"
              data-guide="consensus-show-mask"
            >
              <FormattedMessage {...messages.showMask} />
            </ToggleButton>
          )}
          <p className="text-xs text-fg-muted" data-guide="consensus-inputs">
            {intl.formatMessage(fromMessage, {
              readers: intl.formatList(inputsOf(consensus).map(authorOf), { type: "conjunction" }),
            })}
          </p>
          {!fresh && (
            <p className="text-xs text-warn-fg" data-guide="consensus-outdated">
              <FormattedMessage {...messages.outdated} />
            </p>
          )}
        </div>
      ) : (
        <p className="text-sm text-fg-muted" data-guide="consensus-none">
          <FormattedMessage {...messages.none} />
        </p>
      )}
      {rule !== "adjudicator" && (computed !== undefined || now) && !settled && (
        <div
          className="flex flex-col gap-1 border-t border-line pt-2"
          data-guide="consensus-computed"
        >
          <span className="text-xs font-medium">
            <FormattedMessage {...messages.computed} />
          </span>
          {now ? <p className="text-sm text-fg-muted">{now}</p> : shown(computed)}
        </div>
      )}
      {rule === "adjudicator" && !consensus && <p className="text-sm text-fg-muted">{now}</p>}
      {canDecide && (
        // Kept mounted once recorded, for its "Undo".
        <ConsensusWrite
          label={<FormattedMessage {...(consensus ? messages.update : messages.record)} />}
          primary
          existing={consensus}
          shown={computable && !settled}
          input={record}
          onRecorded={onRecorded}
          data-guide="consensus-record"
        />
      )}
    </section>
  );
}

/** "Use as consensus" on one opinion: an admin's pick (`adjudicator`), replacing any other. */
export function OpinionPick({
  projectId,
  task,
  taskRef,
  item,
  consensus,
  labelmaps,
  onRecorded,
}: {
  projectId: string;
  task: Task;
  taskRef: string;
  item: OpenedAnnotation;
  consensus: OpenedAnnotation | undefined;
  labelmaps?: WorkspaceLabelmaps;
  onRecorded: () => void;
}) {
  const picked =
    consensus !== undefined &&
    isPick(consensus.row) &&
    inputsOf(consensus).length === 1 &&
    inputsOf(consensus)[0] === item.row.id &&
    consensus.row.modified >= item.row.modified;
  if (item.body === undefined) return null;
  const pick = async (): Promise<RecordConsensus> => {
    const body = item.body as object;
    const mask = labelmaps?.tasks.get(task.id);
    const assets = mask ? [mask.type.labelmap.mask(body as never)] : undefined;
    return {
      projectId,
      task: taskRef,
      type: task.type,
      target: item.row.target,
      rule: "adjudicator",
      body,
      ...(item.payload?.selector && { selector: item.payload.selector }),
      inputs: [item.row.id],
      assets,
      existing: consensus,
      ...(typeof item.row.frame === "number" && { frame: item.row.frame }),
    };
  };
  return (
    <ConsensusWrite
      label={<FormattedMessage {...messages.pick} />}
      existing={consensus}
      isDisabled={picked}
      input={pick}
      onRecorded={onRecorded}
      data-guide="consensus-pick"
    />
  );
}
