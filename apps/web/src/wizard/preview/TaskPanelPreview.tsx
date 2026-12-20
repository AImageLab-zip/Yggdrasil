/**
 * The task panel a draft manifest generates (spec §11, §12), as the wizard previews it: a section
 * per level, series and image ones per modality entry, form tasks answerable (the answers are not
 * kept), drawn tasks with their labels and key, a correction stage's list of the readers'
 * annotations, guideline cards.
 */
import { shapeKind } from "@yggdrasil/plugin-api";
import type { Task } from "@yggdrasil/specs";
import { Badge } from "@yggdrasil/ui";
import { useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { MODE_KEYS, TOOL_KEYS } from "../../annotate/keys.ts";
import { CorrectionPreview } from "../../annotate/Proposals.tsx";
import type { FieldContext } from "../../fields/check.ts";
import { FieldRenderer } from "../../fields/FieldRenderer.tsx";
import { GuidelineCards, guidelineItems } from "../../guides/GuidelineCards.tsx";
import { registry } from "../../plugins.ts";
import { useText } from "../items.tsx";
import type { Draft, DraftTask } from "../model.ts";

const messages = defineMessages({
  noTasks: { id: "wizard.guides.noTasks", defaultMessage: "No task yet." },
  patient: { id: "wizard.guides.patient", defaultMessage: "Patient" },
  study: { id: "wizard.guides.study", defaultMessage: "Study" },
  required: { id: "wizard.guides.required", defaultMessage: "Required" },
});

const seriesSection = defineMessage<{ entry: string }>({
  id: "wizard.guides.seriesSection",
  defaultMessage: "Series of {entry}",
});
const assetSection = defineMessage<{ entry: string }>({
  id: "wizard.guides.assetSection",
  defaultMessage: "Image of {entry}",
});
const regionSection = defineMessage<{ task: string }>({
  id: "wizard.guides.regionSection",
  defaultMessage: "Region drawn by {task}",
});
const toolMessage = defineMessage<{ key: string }>({
  id: "wizard.guides.tool",
  defaultMessage: "Drawn on the image. {key} arms the tool.",
});

/**
 * The task panel's sections for a draft: one per level, series and image ones per modality entry
 * (only `entry`'s when given, as the workspace shows a series of that entry).
 */
function previewSections(
  draft: Draft,
  intl: ReturnType<typeof useIntl>,
  text: ReturnType<typeof useText>,
  entry?: string,
) {
  const name = (value: DraftTask["name"] | undefined, fallback: string) =>
    (value === undefined ? "" : text(value)) || fallback;
  const sections: { key: string; heading: string; tasks: DraftTask[] }[] = [];
  const add = (key: string, heading: string, tasks: DraftTask[]) => {
    if (tasks.length > 0) sections.push({ key, heading, tasks });
  };
  add(
    "patient",
    intl.formatMessage(messages.patient),
    draft.tasks.filter((t) => t.level === "patient"),
  );
  add(
    "study",
    intl.formatMessage(messages.study),
    draft.tasks.filter((t) => t.level === "study"),
  );
  for (const modality of draft.modalities) {
    if (entry !== undefined && modality.id !== entry) continue;
    const entryName = name(modality.name, modality.id);
    add(
      `series-${modality.id}`,
      intl.formatMessage(seriesSection, { entry: entryName }),
      draft.tasks.filter((t) => t.level === "series" && t.modality === modality.id),
    );
    add(
      `asset-${modality.id}`,
      intl.formatMessage(assetSection, { entry: entryName }),
      draft.tasks.filter((t) => t.level === "asset" && t.modality === modality.id),
    );
  }
  const shown = new Set(sections.flatMap((section) => section.tasks.map((task) => task.id)));
  for (const task of draft.tasks) {
    if (entry !== undefined && !shown.has(task.id)) continue;
    add(
      `region-${task.id}`,
      intl.formatMessage(regionSection, { task: name(task.name, task.id) }),
      draft.tasks.filter((t) => t.level === "region" && t.regionOf === task.id),
    );
  }
  return sections;
}

function DrawnTask({ task }: { task: DraftTask }) {
  const intl = useIntl();
  const text = useText();
  const type = registry.annotationType(task.type);
  let labels: readonly { id: string; name: DraftTask["name"]; color: string }[] = [];
  try {
    labels = type?.shape?.labels(task.config) ?? type?.labelmap?.labels(task.config) ?? [];
  } catch {
    labels = [];
  }
  const key = type?.shape ? TOOL_KEYS[shapeKind(type.shape)] : MODE_KEYS.brush;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="flex items-center gap-2 text-sm font-medium">
        {text(task.name) || task.id}
        {task.required && <Badge>{intl.formatMessage(messages.required)}</Badge>}
      </p>
      <ul className="flex flex-wrap gap-1.5">
        {labels.map((label) => (
          <li
            key={label.id}
            className="flex items-center gap-1.5 rounded-control border border-line px-2 py-1 text-sm"
          >
            <span
              aria-hidden
              className="size-3 rounded-full border border-line-strong"
              style={{ backgroundColor: label.color }}
            />
            {text(label.name) || label.id}
          </li>
        ))}
      </ul>
      <p className="text-xs text-fg-muted">
        {intl.formatMessage(toolMessage, { key: key.toUpperCase() })}
      </p>
    </div>
  );
}

const PREVIEW_PATH = {
  patient: "preview",
  study: "preview",
  series: "preview",
  asset: "preview",
  annotation: "preview",
};

/** The task panel of `draft`; with `entry`, as it shows for a series of that modality entry. */
export function TaskPanelPreview({
  draft,
  entry,
  guide = "guides-preview-tasks",
  projectId,
  changed,
}: {
  draft: Draft;
  entry?: string;
  guide?: string;
  /** Tasks just changed: outlined in guide amber until the set empties. */
  changed?: ReadonlySet<string>;
  /** The project, whose example images the guideline cards show. */
  projectId?: string;
}) {
  const intl = useIntl();
  const text = useText();
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const sections = previewSections(draft, intl, text, entry);
  const guidelines = draft.guides?.tasks;
  // Show-if reads the preview's answers, whatever level they were given at.
  const context: FieldContext = {
    items: draft.tasks,
    path: PREVIEW_PATH,
    answer: (id) => {
      const task = draft.tasks.find((candidate) => candidate.id === id);
      const value = answers[id];
      if (!task || value === undefined) return undefined;
      return registry.annotationType(task.type)?.conditionValue?.(value);
    },
  };
  if (sections.length === 0) {
    return (
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...messages.noTasks} />
      </p>
    );
  }
  return (
    <div className="flex max-w-md flex-col gap-4" data-guide={guide}>
      {sections.map((section) => (
        <section key={section.key} className="flex flex-col gap-3" aria-label={section.heading}>
          <h4 className="text-xs font-medium text-fg-muted uppercase">{section.heading}</h4>
          {section.tasks.map((task) => {
            const type = registry.annotationType(task.type);
            return (
              <div
                key={task.id}
                className={
                  changed?.has(task.id)
                    ? "flex flex-col gap-1.5 outline-2 outline-offset-4 outline-guide-amber outline-solid"
                    : "flex flex-col gap-1.5"
                }
                data-guide={`preview-task-${task.id}`}
                data-changed={changed?.has(task.id) ? "" : undefined}
              >
                {type?.shape || type?.labelmap ? (
                  <DrawnTask task={task} />
                ) : (
                  <FieldRenderer
                    fields={[task]}
                    values={answers}
                    onChange={(id, value) => setAnswers((current) => ({ ...current, [id]: value }))}
                    registry={registry}
                    context={context}
                    density="compact"
                  />
                )}
                {task.correction === true && (
                  <CorrectionPreview
                    readers={task.split?.design === "overlap" ? 1 : Math.min(task.readers ?? 1, 20)}
                  />
                )}
                <GuidelineCards
                  task={task as unknown as Task}
                  registry={registry}
                  guideline={guidelines?.[task.id]}
                  text={text}
                  defaultOpen={guidelineItems(task as unknown as Task, registry).length > 0}
                  {...(projectId && { projectId })}
                />
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}
