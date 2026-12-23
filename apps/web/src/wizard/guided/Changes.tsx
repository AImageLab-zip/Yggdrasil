/**
 * What the draft changes in the published version, always in view: each change in plain words with
 * "Take back", what happens to the saved annotations it concerns, and "Take back all". The review
 * lists the same rows.
 */
import { Button, cn } from "@yggdrasil/ui";
import { Minus, Pencil, Plus, Undo2 } from "lucide-react";
import { defineMessage, defineMessages, type IntlShape, useIntl } from "react-intl";
import type { DraftChange } from "../changes.ts";
import { type Decisions, type Group, undecidedGroups } from "../migration.ts";
import { changesBehind, holderName, itemName } from "./change.ts";
import { formatValues } from "./say.ts";

const messages = defineMessages({
  none: { id: "guided.changes.none", defaultMessage: "Nothing changed yet." },
  takeBack: { id: "guided.changes.takeBack", defaultMessage: "Take back" },
  takeBackAll: { id: "guided.changes.takeBackAll", defaultMessage: "Take back all" },
});

const titleMessage = defineMessage<{ count: number; version: number }>({
  id: "guided.changes.title",
  defaultMessage:
    "{count, plural, =0 {Changes from version {version}} one {# change from version {version}} other {# changes from version {version}}}",
});

const takeBackName = defineMessage<{ change: string }>({
  id: "guided.changes.takeBackName",
  defaultMessage: "Take back: {change}",
});

const existingMessage = defineMessage<{
  count: number;
  holder: string;
  outcome: string;
  to: string;
}>({
  id: "guided.changes.existing",
  defaultMessage:
    "{holder, select, field {{count, plural, one {# patient’s answer} other {# patients’ answers}}} other {{count, plural, one {# saved annotation} other {# saved annotations}}}}: {outcome, select, archive {archived} map {changed to “{to}”} other {to decide}}",
});

/** What happens to one group of saved annotations: archived, changed to another, or undecided. */
export function existingText(
  intl: IntlShape,
  group: Group,
  decisions: Decisions,
  text: string,
): { text: string; undecided: boolean } {
  const undecided = undecidedGroups([group], decisions).length > 0;
  const to = decisions.get(group.key);
  return {
    undecided,
    text: formatValues(intl, existingMessage, {
      count: group.count,
      holder: group.holder,
      outcome: undecided ? "open" : to ? "map" : "archive",
      to: to ? itemName(text, group, to) : "",
    }),
  };
}

/** What a group of saved annotations uses, as the published version names it. */
export function existingName(base: string, group: Group): string {
  const name = holderName(base, group);
  return group.id === undefined ? name : `${itemName(base, group, group.id)} · ${name}`;
}

const markOf = (change: DraftChange) =>
  change.kind === "setting" || change.kind === "part"
    ? "changed"
    : change.what === "added" || change.what === "removed"
      ? change.what
      : "changed";

const icons = { added: Plus, removed: Minus, changed: Pencil } as const;

/** The changes as rows, each with "Take back". */
export function ChangeList({
  changes,
  describe,
  groups,
  decisions,
  text,
  onTakeBack,
  disabled,
}: {
  changes: readonly DraftChange[];
  describe: (change: DraftChange) => string;
  /** The saved annotations the changes concern, once counted. */
  groups: readonly Group[];
  decisions: Decisions;
  text: string;
  onTakeBack: (change: DraftChange) => void;
  disabled: boolean;
}) {
  const intl = useIntl();
  return (
    <ul className="flex flex-col divide-y divide-line" data-guide="guided-change-list">
      {changes.map((change) => {
        const mark = markOf(change);
        const Icon = icons[mark];
        const words = describe(change);
        const uses = groups.filter((group) => changesBehind(group, [change]).length > 0);
        return (
          <li
            key={change.key}
            className="flex items-start gap-2 py-0.5"
            data-guide="guided-change"
            data-change={change.key}
          >
            <span className="flex h-7 items-center text-fg-muted">
              <Icon aria-hidden className="size-3.5 shrink-0" />
            </span>
            <span className="min-w-0 flex-1 py-1 text-sm break-words">
              {words}
              {uses.map((group) => {
                const line = existingText(intl, group, decisions, text);
                return (
                  <span
                    key={group.key}
                    className={cn(
                      "block text-xs",
                      line.undecided ? "font-medium text-warn-fg" : "text-fg-muted",
                    )}
                    data-guide="guided-change-existing"
                  >
                    {line.text}
                  </span>
                );
              })}
            </span>
            <Button
              variant="ghost"
              isDisabled={disabled}
              onPress={() => onTakeBack(change)}
              aria-label={intl.formatMessage(takeBackName, { change: words })}
              data-guide="guided-take-back"
            >
              <Undo2 aria-hidden />
              {intl.formatMessage(messages.takeBack)}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

/** The panel beside the conversation: how many changes, each of them, and "Take back all". */
export function ChangesPanel({
  version,
  onTakeBackAll,
  className,
  ...list
}: Parameters<typeof ChangeList>[0] & {
  version: number;
  onTakeBackAll: () => void;
  className?: string;
}) {
  const intl = useIntl();
  const { changes, disabled } = list;
  return (
    <section
      aria-labelledby="guided-changes-title"
      className={cn("flex min-h-0 flex-col border-b border-line bg-surface px-4 py-2", className)}
      data-guide="guided-changes"
    >
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3">
        <h2 id="guided-changes-title" className="text-sm font-semibold">
          {intl.formatMessage(titleMessage, { count: changes.length, version })}
        </h2>
        {changes.length > 1 && (
          <Button
            variant="ghost"
            isDisabled={disabled}
            onPress={onTakeBackAll}
            data-guide="guided-take-back-all"
          >
            {intl.formatMessage(messages.takeBackAll)}
          </Button>
        )}
      </div>
      {changes.length === 0 ? (
        <p className="text-sm text-fg-muted">{intl.formatMessage(messages.none)}</p>
      ) : (
        // `relative`: screen-reader text stays in this pane (see the log).
        <div className="relative max-h-44 min-h-0 overflow-y-auto">
          <ChangeList {...list} />
        </div>
      )}
    </section>
  );
}
