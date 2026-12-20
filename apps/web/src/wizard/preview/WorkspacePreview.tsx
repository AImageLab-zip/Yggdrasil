/**
 * The live workspace preview of the setup wizard (spec §11): the workspace a draft manifest
 * generates — the viewer of each modality entry, with its layout and hanging protocol, on
 * synthetic sample images made in the page (`sample.ts`), and the task panel members will see —
 * updated as the draft changes. It reads no project data. Shown on request (it loads the viewers);
 * whether it is open is a per-device preference.
 */
import type { ModalityPlugin } from "@yggdrasil/plugin-api";
import { Button, EmptyState, Radio, RadioGroup } from "@yggdrasil/ui";
import {
  type HangingSeries,
  HangingView,
  hangingProtocols,
  type SequenceName,
  ViewerSlot,
  WorkspaceShell,
} from "@yggdrasil/viewer-shell";
import { Eye, EyeOff } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { registry } from "../../plugins.ts";
import { modalityName } from "../../pluginText.ts";
import { useText } from "../items.tsx";
import type { Draft, DraftModality } from "../model.ts";
import { Section } from "../parts.tsx";
import { sampleSeries } from "./sample.ts";
import { TaskPanelPreview } from "./TaskPanelPreview.tsx";

const messages = defineMessages({
  title: { id: "wizard.preview.title", defaultMessage: "Workspace preview" },
  text: {
    id: "wizard.preview.text",
    defaultMessage: "Synthetic sample images; answers are not kept.",
  },
  show: { id: "wizard.preview.show", defaultMessage: "Show the preview" },
  hide: { id: "wizard.preview.hide", defaultMessage: "Hide the preview" },
  patient: { id: "wizard.preview.patient", defaultMessage: "Sample patient" },
  entries: { id: "wizard.preview.entries", defaultMessage: "Modality entry" },
  noEntries: { id: "wizard.preview.noEntries", defaultMessage: "No modality entry yet." },
  noEntriesNext: {
    id: "wizard.preview.noEntriesNext",
    defaultMessage: "Add one in the modalities step to see its viewer here.",
  },
  noEntriesGuided: {
    id: "wizard.preview.noEntriesGuided",
    defaultMessage: "Choose the images to see their viewer here.",
  },
});

const noSample = defineMessage<{ plugin: string }>({
  id: "wizard.preview.noSample",
  defaultMessage:
    "No sample images for {plugin}. Readers see their own here; the work column shows their tasks.",
});
const unknownPlugin = defineMessage<{ plugin: string }>({
  id: "wizard.preview.unknownPlugin",
  defaultMessage: "This app has no modality plugin {plugin}.",
});

const PREFERENCE = "ygg-wizard-preview";

function readOpen(): boolean {
  try {
    return localStorage.getItem(PREFERENCE) === "open";
  } catch {
    return false;
  }
}

function writeOpen(open: boolean): void {
  try {
    localStorage.setItem(PREFERENCE, open ? "open" : "closed");
  } catch {
    // Private mode or blocked storage: the preference lasts for the page only.
  }
}

function CanvasNote({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center p-6 text-center">
      <p role="status" className="max-w-sm text-sm text-fg-muted">
        {children}
      </p>
    </div>
  );
}

/** The viewer of one entry: its hanging protocol (or layout) on the entry's sample series. */
function EntryViewer({ entry, plugin }: { entry: DraftModality; plugin: ModalityPlugin }) {
  const text = useText();
  const sequences = useMemo(
    (): SequenceName[] =>
      (entry.sequences ?? []).map(({ id, name }) => ({ id, name: text(name) || id })),
    [entry.sequences, text],
  );
  const key = sequences.map(({ id, name }) => `${id}:${name}`).join("|");
  const samples = useMemo(
    () => sampleSeries(entry.plugin, plugin, sequences),
    [entry.plugin, plugin, key],
  );
  const series = useMemo(
    (): HangingSeries[] =>
      samples.map(({ id, sequence }) => ({
        id,
        ...(sequence !== undefined && { sequence }),
        label:
          sequences.find((candidate) => candidate.id === sequence)?.name ??
          (text(entry.name ?? "") || entry.id),
      })),
    [samples, sequences, entry.name, entry.id, text],
  );
  const intl = useIntl();
  const none = (
    <CanvasNote>{intl.formatMessage(noSample, { plugin: modalityName(intl, plugin) })}</CanvasNote>
  );
  const [first] = samples;
  if (!first) return none;
  const render = (id: string, layout: string | undefined, volume?: number) => {
    const sample = samples.find((candidate) => candidate.id === id) ?? first;
    return (
      <ViewerSlot
        plugin={plugin}
        target={{ kind: "series", id: sample.id }}
        data={sample.data}
        layout={layout ?? entry.layout}
        {...(volume === undefined ? {} : { volume })}
        fallback={none}
      />
    );
  };
  if (hangingProtocols(plugin).length === 0) return render(first.id, undefined);
  return (
    <HangingView
      plugin={plugin}
      {...(entry.hangingProtocol !== undefined && { protocol: entry.hangingProtocol })}
      series={series}
      sequences={sequences}
      renderSeries={(item, layout, volume) => render(item.id, layout, volume)}
      fallback={none}
    />
  );
}

/**
 * The form readers fill in, where an image would be: the tasks of an entry without images (forms
 * only), answerable as in the work column, which stays closed so they show once.
 */
function FormSheet({
  draft,
  entry,
  changed,
}: {
  draft: Draft;
  entry: string;
  changed: ReadonlySet<string> | undefined;
}) {
  return (
    <div className="h-full overflow-y-auto p-4 sm:p-8" data-guide="preview-form">
      <div className="mx-auto max-w-md border border-line bg-surface p-4">
        <TaskPanelPreview
          draft={draft}
          entry={entry}
          {...(changed && { changed })}
          guide="preview-tasks"
        />
      </div>
    </div>
  );
}

/**
 * The embedded workspace a draft generates. `changed`: tasks to mark as just changed (guided
 * creation outlines them briefly).
 */
export function PreviewWorkspace({
  draft,
  className = "h-[36rem]",
  changed,
  compact = false,
}: {
  draft: Draft;
  className?: string;
  changed?: ReadonlySet<string>;
  /** Leave the entry list out unless there are several entries, so the image keeps the width. */
  compact?: boolean;
}) {
  const intl = useIntl();
  const text = useText();
  const entries = draft.modalities;
  const [chosen, setChosen] = useState<string>();
  const entry = entries.find(({ id }) => id === chosen) ?? entries[0];
  const plugin = entry && registry.modality(entry.plugin);
  // A modality without a viewer has no images (forms only): its tasks take the canvas.
  const formOnly = entry !== undefined && plugin !== undefined && !plugin.viewers;
  let viewer: ReactNode;
  if (!entry) {
    viewer = (
      <div className="flex h-full items-center justify-center p-6">
        <EmptyState
          size="compact"
          title={intl.formatMessage(messages.noEntries)}
          description={intl.formatMessage(
            compact ? messages.noEntriesGuided : messages.noEntriesNext,
          )}
          data-guide="preview-no-entries"
        />
      </div>
    );
  } else if (!plugin) {
    viewer = <CanvasNote>{intl.formatMessage(unknownPlugin, { plugin: entry.plugin })}</CanvasNote>;
  } else if (formOnly) {
    viewer = <FormSheet draft={draft} entry={entry.id} changed={changed} />;
  } else {
    // A new viewer per entry and plugin; layouts and protocols switch inside it.
    viewer = <EntryViewer key={`${entry.id}:${entry.plugin}`} entry={entry} plugin={plugin} />;
  }
  return (
    <div
      className={`${className} overflow-hidden rounded-panel border border-line`}
      data-guide="workspace-preview-shell"
    >
      <WorkspaceShell
        embedded
        work={!formOnly}
        header={
          <span className="wrap-break-word text-sm font-medium">
            <FormattedMessage {...messages.patient} />
          </span>
        }
        worklist={
          entries.length > (compact ? 1 : 0) && (
            <RadioGroup
              label={intl.formatMessage(messages.entries)}
              value={entry?.id ?? null}
              onChange={setChosen}
              className="p-3"
              data-guide="preview-entries"
            >
              {entries.map((candidate) => {
                // An entry without a name of its own (guided setup adds them so) by its kind.
                const kind = registry.modality(candidate.plugin);
                return (
                  <Radio key={candidate.id} value={candidate.id}>
                    {text(candidate.name ?? "") || (kind ? modalityName(intl, kind) : candidate.id)}
                  </Radio>
                );
              })}
            </RadioGroup>
          )
        }
        taskPanel={
          !formOnly && (
            <div className="p-3">
              <TaskPanelPreview
                draft={draft}
                {...(entry && { entry: entry.id })}
                {...(changed && { changed })}
                guide="preview-tasks"
              />
            </div>
          )
        }
        undoScope={entry?.id ?? ""}
      >
        {viewer}
      </WorkspaceShell>
    </div>
  );
}

/** The preview's section: what it shows, the toggle and, when open, the workspace. */
export function WorkspacePreview({ draft }: { draft: Draft }) {
  const intl = useIntl();
  const [open, setOpen] = useState(readOpen);
  const toggle = () => {
    writeOpen(!open);
    setOpen(!open);
  };
  return (
    <Section title={intl.formatMessage(messages.title)} guide="workspace-preview">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.text} />
        </p>
        <Button onPress={toggle} aria-expanded={open} data-guide="workspace-preview-toggle">
          {open ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
          <FormattedMessage {...(open ? messages.hide : messages.show)} />
        </Button>
      </div>
      {open && <PreviewWorkspace draft={draft} />}
    </Section>
  );
}
