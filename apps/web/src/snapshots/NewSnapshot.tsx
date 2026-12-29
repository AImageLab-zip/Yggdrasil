/**
 * A new dataset snapshot: its name and notes, whether the recorded consensus replaces
 * the readers' annotations it combines, and which statuses it takes. The form autosaves to the
 * device draft (`form.ts`); making the snapshot works out every object of the project, seals the
 * name and notes, posts the entries and signs the statement (`api.ts`).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Checkbox, ProgressBar, TextArea, TextField } from "@yggdrasil/ui";
import { Camera } from "lucide-react";
import { useEffect, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { projectIndexQuery } from "../data/sync.ts";
import { errorMessage } from "../errors.ts";
import { type Project, projectKeysQuery } from "../projects/data.ts";
import { createSnapshot, EmptySnapshot, type MadeSnapshot, type SnapshotProgress } from "./api.ts";
import {
  clearSnapshotForm,
  EMPTY_SNAPSHOT_FORM,
  loadSnapshotForm,
  type SnapshotForm,
  useSnapshotFormAutosave,
} from "./form.ts";

const messages = defineMessages({
  title: { id: "snapshots.new.title", defaultMessage: "New snapshot" },
  name: { id: "snapshots.new.name", defaultMessage: "Name" },
  nameHelp: {
    id: "snapshots.new.nameHelp",
    defaultMessage: "e.g. v1.0",
  },
  notes: { id: "snapshots.new.notes", defaultMessage: "Notes" },
  consensus: {
    id: "snapshots.new.consensus",
    defaultMessage: "Apply consensus and corrections",
  },
  scope: {
    id: "snapshots.new.scope",
    defaultMessage: "Freezes the whole project as it is now.",
  },
  loadingIndex: {
    id: "snapshots.new.loadingIndex",
    defaultMessage: "Decrypting index…",
  },
  make: { id: "snapshots.new.make", defaultMessage: "Make the snapshot" },
  empty: {
    id: "snapshots.new.empty",
    defaultMessage: "Nothing to snapshot yet.",
  },
  noName: { id: "snapshots.new.noName", defaultMessage: "Name required." },
});

const madeMessage = defineMessage<{ name: string; patients: number; annotations: number }>({
  id: "snapshots.new.made",
  defaultMessage:
    "Snapshot {name} sealed: {patients, plural, one {# patient} other {# patients}}, {annotations, plural, one {# annotation} other {# annotations}}.",
});
const leftOutMessage = defineMessage<{ count: number }>({
  id: "snapshots.new.leftOut",
  defaultMessage:
    "{count, plural, one {# item could not be checked and was left out.} other {# items could not be checked and were left out.}}",
});
const phaseMessages = defineMessages({
  collect: { id: "snapshots.phase.collect", defaultMessage: "Checking the data" },
  entries: { id: "snapshots.phase.entries", defaultMessage: "Listing the data" },
  seal: { id: "snapshots.phase.seal", defaultMessage: "Signing the snapshot" },
});

export function NewSnapshot({ project }: { project: Project }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const index = useQuery(projectIndexQuery(project.id));
  const [form, setForm] = useState<SnapshotForm>(EMPTY_SNAPSHOT_FORM);
  const [loaded, setLoaded] = useState(false);
  const [progress, setProgress] = useState<SnapshotProgress | null>(null);
  const [made, setMade] = useState<{ name: string; result: MadeSnapshot } | null>(null);
  useSnapshotFormAutosave(project.id, form, loaded);

  // The device draft, once: restored as it was left.
  useEffect(() => {
    let live = true;
    void queryClient
      .ensureQueryData(projectKeysQuery(project.id))
      .then(() => loadSnapshotForm(project.id))
      .then((stored) => {
        if (!live) return;
        if (stored) setForm(stored);
        setLoaded(true);
      })
      .catch(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [project.id, queryClient]);

  const update = (change: Partial<SnapshotForm>) =>
    setForm((current) => ({ ...current, ...change }));
  // "Name required." only once the field was left empty, not on first paint.
  const [touched, setTouched] = useState(false);
  const make = useMutation({
    mutationFn: async () => {
      if (!index.data) throw new Error("the index is not loaded");
      const name = form.name.trim();
      const result = await createSnapshot(
        queryClient,
        project.id,
        project.manifestVersion ?? 0,
        index.data,
        {
          name,
          notes: form.notes.trim(),
          consensus: form.consensus,
        },
        setProgress,
      );
      return { name, result };
    },
    onSuccess: (result) => {
      setMade(result);
      // The cleared field is ready for the next snapshot, not an error.
      setTouched(false);
      setForm(EMPTY_SNAPSHOT_FORM);
      void clearSnapshotForm(project.id).catch(() => undefined);
    },
    onSettled: () => setProgress(null),
  });

  if (!loaded) return null;
  const named = form.name.trim().length > 0;
  return (
    <section
      className="flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto rounded-panel border border-line bg-surface p-4"
      data-guide="snapshots-new"
    >
      <h2 className="text-sm font-semibold">
        <FormattedMessage {...messages.title} />
      </h2>
      <p className="text-xs text-fg-muted" data-guide="snapshots-scope">
        <FormattedMessage {...messages.scope} />
      </p>
      <TextField
        label={intl.formatMessage(messages.name)}
        description={intl.formatMessage(messages.nameHelp)}
        value={form.name}
        onChange={(name) => update({ name })}
        onBlur={() => setTouched(true)}
        maxLength={200}
        data-guide="snapshots-name"
      />
      <TextArea
        label={intl.formatMessage(messages.notes)}
        value={form.notes}
        onChange={(notes) => update({ notes })}
        rows={2}
      />
      <div className="flex flex-col gap-1" data-guide="snapshots-options">
        <Checkbox isSelected={form.consensus} onChange={(consensus) => update({ consensus })}>
          <FormattedMessage {...messages.consensus} />
        </Checkbox>
      </div>
      {!index.data && (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loadingIndex} />
        </p>
      )}
      {progress && (
        <ProgressBar
          label={intl.formatMessage(phaseMessages[progress.phase])}
          value={progress.total > 0 ? progress.done : undefined}
          maxValue={progress.total > 0 ? progress.total : undefined}
          isIndeterminate={progress.total === 0}
        />
      )}
      {make.error && (
        <p role="alert" className="text-sm text-error-fg">
          {make.error instanceof EmptySnapshot
            ? intl.formatMessage(messages.empty)
            : errorMessage(intl, make.error)}
        </p>
      )}
      {made && !make.isPending && (
        <div role="status" className="flex flex-col gap-1 text-sm" data-guide="snapshots-made">
          <p className="font-semibold text-ok-fg">
            {intl.formatMessage(madeMessage, {
              name: made.name,
              patients: made.result.scope.counts.patient,
              annotations: made.result.scope.counts.annotation,
            })}
          </p>
          {made.result.scope.leftOut.length > 0 && (
            <p className="text-warn-fg">
              {intl.formatMessage(leftOutMessage, { count: made.result.scope.leftOut.length })}
            </p>
          )}
        </div>
      )}
      {!named && touched && (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.noName} />
        </p>
      )}
      <Button
        variant="primary"
        className="self-start"
        isDisabled={!named || !index.data || make.isPending}
        isPending={make.isPending}
        onPress={() => {
          setMade(null);
          make.mutate();
        }}
        data-guide="snapshots-make"
      >
        <Camera aria-hidden />
        <FormattedMessage {...messages.make} />
      </Button>
    </section>
  );
}
