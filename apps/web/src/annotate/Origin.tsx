/**
 * Imported annotations on screen (spec §6, contracts 1.79.0): who made each one, when and in
 * which system (the payload's `origin`), and beneath it who imported it. The importing member
 * signed both statements; the author signed nothing here, and that is said in as many words, so
 * an imported answer never reads as its author's own. The origin of an annotation whose
 * importer's signature does not verify is not shown at all (`originOf`).
 */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import type { AnnotationOrigin, Task } from "@yggdrasil/specs";
import { IconButton } from "@yggdrasil/ui";
import { CopyCheck, Import } from "lucide-react";
import { defineMessage, defineMessages, type IntlShape, useIntl } from "react-intl";
import { FieldRenderer } from "../fields/FieldRenderer.tsx";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { useProposerName } from "../processors/names.tsx";
import { AuthorBadge } from "./Authorship.tsx";
import { isImported, type OpenedAnnotation, originOf, taskIdOf } from "./api.ts";
import { PanelSection } from "./PanelSection.tsx";

const messages = defineMessages({
  title: { id: "imported.title", defaultMessage: "Imported" },
  use: { id: "proposals.adopt", defaultMessage: "Use" },
  unreadable: {
    id: "proposals.unreadable",
    defaultMessage: "Cannot be verified: not usable.",
  },
});

const editedMessage = defineMessage<{ names: string; dated: "yes" | "no"; date: string }>({
  id: "imported.edited",
  defaultMessage: "Edited by {names}{dated, select, yes {, {date}} other {}}.",
});

const byMessage = defineMessage<{
  importer: "known" | "unknown";
  name: string;
  date: string;
  kind: AnnotationOrigin["authorKind"] | "none";
}>({
  id: "imported.by",
  defaultMessage:
    "{importer, select, known {Imported by {name} on {date}.} other {Imported on {date}.}}{kind, select, person { The author did not sign it here.} algorithm { Made by an algorithm, not by a person.} none {} other { Who read the item is not known.}}",
});

const countMessage = defineMessage<{ label: string; count: number }>({
  id: "imported.count",
  defaultMessage: "{label} ({count, plural, one {# shape} other {# shapes}})",
});

/** Who else changed it before it was imported, and what the importer noted. */
function detailsOf(intl: IntlShape, origin: AnnotationOrigin): string {
  const { editedBy, modified, note } = origin;
  const edited =
    editedBy &&
    intl.formatMessage(editedMessage, {
      names: intl.formatList(editedBy, { type: "conjunction" }),
      dated: modified ? "yes" : "no",
      date: modified ? formatDateTime(intl, modified, "long") : "",
    });
  return [edited, note].filter(Boolean).join(" ");
}

/** What stands beneath an imported annotation's name: its edits, its importer, no signature. */
export function ImportedBy({
  item,
  names,
}: {
  item: OpenedAnnotation;
  /** Members by their name, by ID. */
  names: ReadonlyMap<string, string>;
}) {
  const intl = useIntl();
  if (!isImported(item.row)) return null;
  const origin = originOf(item);
  const name = names.get(item.row.provenance.actor.id);
  const details = origin && detailsOf(intl, origin);
  return (
    <p className="wrap-break-word text-xs text-fg-muted" data-guide="imported-by">
      {details && (
        <span className="block" data-guide="imported-details">
          {details}
        </span>
      )}
      {intl.formatMessage(byMessage, {
        importer: name === undefined ? "unknown" : "known",
        name: name ?? "",
        date: formatDateTime(intl, item.row.created, "long"),
        kind: origin?.authorKind ?? "none",
      })}
    </p>
  );
}

/** The imported annotations of a task on one target. */
export function importedAnswers(
  annotations: readonly OpenedAnnotation[],
  taskId: string,
  targetId: string,
  frame?: number,
): OpenedAnnotation[] {
  return annotations.filter(
    ({ row }) =>
      isImported(row) &&
      row.deletedAt === null &&
      row.target.id === targetId &&
      taskIdOf(row.task) === taskId &&
      (frame === undefined || row.frame === frame),
  );
}

/**
 * The imported answers of a task on the item, in its card. A question's are listed one by one,
 * each with its answer and "Use" (`onUse`), which starts the reader's own from it. Shapes and
 * masks are on the image already: here they are only named, one line for each origin.
 */
export function ImportedAnswers({
  task,
  items,
  registry,
  names,
  onUse,
}: {
  task: Task;
  items: readonly OpenedAnnotation[];
  registry: PluginRegistry;
  names: ReadonlyMap<string, string>;
  /** Given, the answers show, each with "Use" while the reader may write. */
  onUse?: { readonly enabled: boolean; readonly use: (item: OpenedAnnotation) => void };
}) {
  const intl = useIntl();
  const author = useProposerName();
  // Drawn answers without an origin say nothing the image does not (their dataset is the task's).
  const listed = onUse ? items : items.filter((item) => originOf(item) !== undefined);
  if (listed.length === 0) return null;
  const groups = new Map<string, OpenedAnnotation[]>();
  for (const item of listed) {
    const origin = originOf(item);
    const key = onUse
      ? item.row.id
      : JSON.stringify([
          author(item),
          origin && detailsOf(intl, origin),
          item.row.provenance.actor.id,
        ]);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const section = (
    <PanelSection
      title={intl.formatMessage(messages.title)}
      icon={Import}
      className={onUse ? "border-b-0" : "pb-3"}
      disclosure={{
        id: "imported",
        defaultOpen: true,
        summary: intl.formatNumber(listed.length),
      }}
      data-guide="imported"
    >
      <ul className="flex flex-col gap-2 px-3">
        {[...groups.values()].map((group) => {
          const item = group[0] as OpenedAnnotation;
          const name = author(item);
          return (
            <li
              key={item.row.id}
              className="flex flex-col gap-1.5 rounded-panel border border-line-strong/50 bg-ink-950/50 py-2 ps-2.5 pe-2"
              data-guide="imported-answer"
              data-annotation={item.row.id}
            >
              <div className="flex min-w-0 items-start gap-2 text-dense">
                <span
                  className="min-w-0 flex-1 wrap-break-word font-medium"
                  data-guide="imported-origin"
                >
                  {task.type.startsWith("ygg.geometry.")
                    ? intl.formatMessage(countMessage, { label: name, count: group.length })
                    : name}
                </span>
                <AuthorBadge item={item} />
                {onUse?.enabled && item.body !== undefined && (
                  <IconButton
                    variant="primary"
                    icon={CopyCheck}
                    label={intl.formatMessage(messages.use)}
                    onPress={() => onUse.use(item)}
                    data-guide="imported-use"
                  />
                )}
              </div>
              {onUse &&
                (item.body === undefined ? (
                  <p className="wrap-break-word text-xs text-error-fg">
                    {intl.formatMessage(messages.unreadable)}
                  </p>
                ) : (
                  <FieldRenderer
                    fields={[{ ...task, showIf: undefined, required: false }]}
                    values={{ [task.id]: item.body }}
                    onChange={() => {}}
                    registry={registry}
                    asText
                    hiddenLabels
                    density="compact"
                  />
                ))}
              <ImportedBy item={item} names={names} />
            </li>
          );
        })}
      </ul>
    </PanelSection>
  );
  // A question's card is padded: the section goes to its edges, as every section of the panel.
  return onUse ? <div className="-mx-3">{section}</div> : section;
}
