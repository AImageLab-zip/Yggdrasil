/**
 * The work column's header (spec §12), the same in view and annotation mode: the open item's
 * tasks as cells, one per task (filled when done, outlined when not, an alert when an answer on it
 * has to be fixed, the current one ringed).
 * Annotation mode shows one task at a time, each drawn task (shapes, masks) on its own and a
 * section's form questions together, picked here. The footer shows how many are done and moves to
 * the next task, then, after the last, to the next item.
 */
import { Button, cn, selectedRowClasses } from "@yggdrasil/ui";
import { ToolAction } from "@yggdrasil/viewer-shell";
import { ArrowRight, ChevronDown, ChevronLeft, ChevronRight, CircleAlert } from "lucide-react";
import type { ReactNode } from "react";
import {
  ListBox,
  ListBoxItem,
  ProgressBar,
  Button as RACButton,
  Popover as RACPopover,
  Select as RACSelect,
} from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { TaskStatus } from "./AnnotateSection.tsx";
import { giveKeysBack } from "./focus.ts";
import type { SectionLevel } from "./tasks.ts";

/** The names of the moves between task pages (their keys' too, in the task panel). */
export const taskPageMessages = defineMessages({
  previousTask: { id: "tasks.page.previous", defaultMessage: "Previous task" },
  nextTask: { id: "tasks.page.next", defaultMessage: "Next task" },
});

const messages = defineMessages({
  tasks: { id: "tasks.page.tasks", defaultMessage: "Tasks" },
  questions: { id: "tasks.page.questions", defaultMessage: "Questions" },
  done: { id: "tasks.page.done", defaultMessage: "Tasks done" },
  required: { id: "tasks.page.required", defaultMessage: "required" },
  doneOne: { id: "tasks.page.doneOne", defaultMessage: "done" },
  toFix: { id: "tasks.page.toFix", defaultMessage: "To fix" },
});
const doneCount = defineMessage<{ done: number; total: number }>({
  id: "tasks.page.doneCount",
  defaultMessage: "{done} / {total} done",
});
const pageOf = defineMessage<{ n: number; total: number }>({
  id: "tasks.page.of",
  defaultMessage: "Task {n} of {total}",
});
const questionsOf = defineMessage<{ level: string }>({
  id: "tasks.page.questionsOf",
  defaultMessage: "Questions · {level}",
});
const doneOf = defineMessage<{ done: number; total: number }>({
  id: "tasks.page.doneOf",
  defaultMessage: "{done} of {total}",
});
const doneTasks = defineMessage<{ done: number; total: number }>({
  id: "tasks.page.doneTasks",
  defaultMessage: "{done} of {total, plural, one {# task} other {# tasks}} done",
});
const doneToFix = defineMessage<{ done: number; total: number; invalid: number }>({
  id: "tasks.page.doneToFix",
  defaultMessage: "{done} of {total, plural, one {# task} other {# tasks}} done, {invalid} to fix",
});
const countOf = defineMessage<{ done: number; total: number }>({
  id: "tasks.page.count",
  defaultMessage: "{done} / {total}",
});

/** One page of the switcher: a drawn task, or a section's questions. */
export interface TaskPage {
  readonly id: string;
  /**
   * What the page is whatever image is open: its task, or its level's questions. The panel keeps
   * this while the reader moves between a series' images.
   */
  readonly kind: string;
  /** The keys of the tasks it shows. */
  readonly keys: readonly string[];
  /** The task of a drawn task's page. */
  readonly taskId?: string;
  readonly name: string;
  readonly required: boolean;
  readonly done: boolean;
  /** An answer on it is invalid, required or not: it is not done until the reader fixes it. */
  readonly invalid: boolean;
  /** Only other people annotate what is on it: last in the list, and never counted. */
  readonly others?: boolean;
}

/** A section of the open item, in panel order, with what it reported (`AnnotateSection`). */
export interface ReportedSection {
  readonly key: string;
  readonly level: SectionLevel;
  readonly tasks: readonly TaskStatus[] | undefined;
}

/**
 * The switcher's pages, in panel order: each drawn task alone, then each section's questions
 * together. A page is done when its required tasks are, or, with none required, any one is, and
 * none of its answers is invalid. Pages of other people's tasks alone come after the reader's.
 */
export function taskPages(
  sections: readonly ReportedSection[],
  name: (task: TaskStatus) => string,
  questions: (level: SectionLevel | null) => string,
): TaskPage[] {
  const pages: TaskPage[] = [];
  const asked = sections.filter(({ tasks }) => tasks?.some(({ drawing }) => !drawing));
  for (const section of sections) {
    const tasks = section.tasks ?? [];
    for (const task of tasks.filter(({ drawing }) => drawing)) {
      pages.push({
        id: task.key,
        kind: task.task.id,
        keys: [task.key],
        taskId: task.task.id,
        name: name(task),
        required: task.required,
        done: task.done && !task.invalid,
        invalid: task.invalid,
        others: task.others === true,
      });
    }
    const form = tasks.filter(({ drawing }) => !drawing);
    if (form.length === 0) continue;
    const own = form.filter((task) => !task.others);
    const required = own.filter((task) => task.required);
    const invalid = form.some((task) => task.invalid);
    pages.push({
      id: `questions|${section.key}`,
      kind: `questions|${section.level}`,
      keys: form.map(({ key }) => key),
      name: questions(asked.length > 1 ? section.level : null),
      required: required.length > 0,
      done:
        !invalid &&
        (required.length > 0 ? required.every(({ done }) => done) : own.some(({ done }) => done)),
      invalid,
      others: own.length === 0,
    });
  }
  return [...ownPages(pages), ...pages.filter((page) => page.others)];
}

/** The pages the reader has something to do on: what the counts and "Next task" are about. */
const ownPages = (pages: readonly TaskPage[]) => pages.filter((page) => !page.others);

/** The questions page's name: with the level when several sections have questions. */
export function useQuestionsName(): (level: SectionLevel | null, levelName: string) => string {
  const intl = useIntl();
  return (level, levelName) =>
    level === null
      ? intl.formatMessage(messages.questions)
      : intl.formatMessage(questionsOf, { level: levelName });
}

/**
 * Where a page stands, as one cell: filled when done, outlined when not, an alert, another shape
 * in the same place, when an answer on it has to be fixed.
 */
function PageCell({ page, current = false }: { page: TaskPage; current?: boolean }) {
  return (
    <i
      aria-hidden
      className={cn(
        "flex size-2.5 shrink-0 items-center justify-center",
        !page.invalid && "border",
        !page.invalid && (page.done ? "border-fg bg-fg" : "border-line-strong"),
        current && "outline-1 outline-offset-2 outline-signal-600",
      )}
      data-guide="task-cell"
      data-done={page.done || undefined}
      data-invalid={page.invalid || undefined}
      data-current={current || undefined}
    >
      {page.invalid && <CircleAlert strokeWidth={2.5} className="size-3 shrink-0 text-error-fg" />}
    </i>
  );
}

/**
 * The tasks as cells, one each in the panel's order (`PageCell`), the current one ringed. A picture
 * of the count; its sentence is its name for assistive technology.
 */
function TaskCells({
  pages,
  current,
}: {
  pages: readonly TaskPage[];
  current: TaskPage | undefined;
}) {
  const intl = useIntl();
  const done = pages.filter((page) => page.done).length;
  const invalid = pages.filter((page) => page.invalid).length;
  const values = { done, total: pages.length };
  return (
    <div
      role="img"
      aria-label={
        invalid > 0
          ? intl.formatMessage(doneToFix, { ...values, invalid })
          : intl.formatMessage(doneTasks, values)
      }
      className="flex flex-wrap gap-1.5 px-2.5 pb-2.5"
      data-guide="task-steps"
    >
      {pages.map((page) => (
        <PageCell key={page.id} page={page} current={page === current} />
      ))}
    </div>
  );
}

export function TaskSwitcher({
  pages,
  current,
  onChange,
}: {
  pages: readonly TaskPage[];
  /** The task shown, in annotation mode; none outside it, where every task shows, read-only. */
  current: TaskPage | undefined;
  onChange: (id: string) => void;
}) {
  const intl = useIntl();
  const index = current ? pages.indexOf(current) : -1;
  const n = index + 1;
  const before = pages[index - 1];
  const after = pages[index + 1];
  const turn = (id: string) => {
    onChange(id);
    // Give the workspace its keys back (the slices' arrows, the tools', the number keys), once
    // the list has closed and put the focus back on its button.
    giveKeysBack();
  };
  const required = current?.required && (
    <span className="shrink-0 text-error-fg">
      <span aria-hidden>*</span>
      <span className="sr-only">{intl.formatMessage(messages.required)}</span>
    </span>
  );
  // Outside annotation mode: the column's name and how many tasks are done.
  if (!current) {
    const own = ownPages(pages);
    const done = own.filter((page) => page.done).length;
    return (
      <div className="shrink-0 border-b border-line" data-guide="task-overview">
        <div className="flex h-11 items-center gap-2 px-2.5">
          <h2 className="min-w-0 flex-1 wrap-break-word text-xs font-semibold tracking-wider text-fg-muted uppercase">
            {intl.formatMessage(messages.tasks)}
          </h2>
          {own.length > 0 && (
            <span
              aria-hidden
              className="shrink-0 font-pixel text-sm whitespace-nowrap text-fg-muted tabular-nums"
              data-guide="task-count"
            >
              {intl.formatMessage(countOf, { done, total: own.length })}
            </span>
          )}
        </div>
        {own.length > 0 && <TaskCells pages={own} current={undefined} />}
      </div>
    );
  }
  return (
    <div className="shrink-0 border-b border-line">
      {/* One line is 44 px, as the toolbar beside it; a longer name makes it taller. */}
      <div className="flex min-h-11 items-center gap-1 py-1.75 ps-2.5 pe-1.5">
        {pages.length < 2 ? (
          // One task: its name, and nothing to switch.
          <>
            <h2
              className="min-w-0 flex-1 wrap-anywhere text-dense font-semibold"
              title={current.name}
              data-guide="task-switcher"
            >
              {current.name}
            </h2>
            {required}
          </>
        ) : (
          <>
            <RACSelect
              aria-label={intl.formatMessage(pageOf, { n, total: pages.length })}
              selectedKey={current.id}
              onSelectionChange={(key) => key !== null && turn(String(key))}
              className="min-w-0 flex-1"
              data-guide="task-switcher"
            >
              <RACButton className="flex min-h-7.5 w-full min-w-0 items-center gap-2 rounded-control border border-line-strong/50 bg-ink-950/50 px-2 py-1 text-start outline-none data-focus-visible:focus-ring data-hovered:border-line-strong">
                <span className="shrink-0 font-pixel text-sm whitespace-nowrap text-signal-600 tabular-nums">
                  {intl.formatMessage(countOf, { done: n, total: pages.length })}
                </span>
                <span
                  className="min-w-0 flex-1 wrap-anywhere text-dense font-semibold"
                  title={current.name}
                >
                  {current.name}
                </span>
                {required}
                <ChevronDown aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
              </RACButton>
              <RACPopover className="min-w-(--trigger-width) rounded-panel border border-line bg-surface text-fg shadow-overlay outline-none">
                <ListBox className="max-h-80 overflow-auto p-1 outline-none">
                  {pages.map((page, i) => (
                    <ListBoxItem
                      key={page.id}
                      id={page.id}
                      textValue={page.name}
                      className={cn(
                        "flex min-h-8.5 items-center gap-2.5 rounded-control px-2 py-1 text-dense text-fg outline-none data-focused:bg-subtle",
                        selectedRowClasses,
                      )}
                      data-guide="task-page"
                    >
                      <span
                        aria-hidden
                        className="w-4 shrink-0 font-mono text-xs text-fg-muted tabular-nums"
                      >
                        {i + 1}
                      </span>
                      <span className="min-w-0 flex-1 wrap-anywhere">{page.name}</span>
                      {page.required && (
                        <span className="shrink-0 text-error-fg">
                          <span aria-hidden>*</span>
                          <span className="sr-only">{intl.formatMessage(messages.required)}</span>
                        </span>
                      )}
                      {page.invalid && (
                        <span className="shrink-0 text-xs text-error-fg">
                          {intl.formatMessage(messages.toFix)}
                        </span>
                      )}
                      <PageCell page={page} />
                      {page.done && (
                        <span className="sr-only">{intl.formatMessage(messages.doneOne)}</span>
                      )}
                    </ListBoxItem>
                  ))}
                </ListBox>
              </RACPopover>
            </RACSelect>
            <ToolAction
              icon={ChevronLeft}
              label={intl.formatMessage(taskPageMessages.previousTask)}
              className="size-6.5 rtl:[&_svg]:rotate-180"
              shortcut="tasks.previous-page"
              isDisabled={!before}
              onPress={() => before && turn(before.id)}
              data-guide="task-previous"
            />
            <ToolAction
              icon={ChevronRight}
              label={intl.formatMessage(taskPageMessages.nextTask)}
              className="size-6.5 rtl:[&_svg]:rotate-180"
              shortcut="tasks.next-page"
              isDisabled={!after}
              onPress={() => after && turn(after.id)}
              data-guide="task-next"
            />
          </>
        )}
      </div>
      {pages.some((page) => !page.others) && (
        <TaskCells pages={ownPages(pages)} current={current} />
      )}
    </div>
  );
}

/**
 * The panel's foot: where the work stands (`status`), how many tasks are done, and the way on: the
 * next task, or, on the last one, the next item (`nextItem`, mounted throughout for its key).
 */
export function TaskFooter({
  pages,
  current,
  onNext,
  nextItem,
  status,
}: {
  pages: readonly TaskPage[];
  current: TaskPage | undefined;
  onNext: (id: string) => void;
  /** `missing`: the required tasks on screen not done yet. */
  nextItem: (hidden: boolean, missing: number) => ReactNode;
  /** One line on the work's state (saved, kept on this device…), if any. */
  status?: ReactNode;
}) {
  const intl = useIntl();
  const own = ownPages(pages);
  const done = own.filter((page) => page.done).length;
  const next = current ? pages[pages.indexOf(current) + 1] : undefined;
  const after = next?.others ? undefined : next;
  return (
    <footer
      className="sticky bottom-0 mt-auto flex shrink-0 flex-col gap-2.5 border-t border-line bg-canvas px-3 pt-2.5 pb-3"
      data-guide="task-footer"
    >
      <div className="flex min-h-5 min-w-0 items-center gap-2 text-xs text-fg-muted">
        <span className="flex min-w-0 flex-1 items-center gap-2">{status}</span>
        {own.length > 0 && (
          <ProgressBar
            aria-label={intl.formatMessage(messages.done)}
            value={done}
            maxValue={own.length}
            valueLabel={intl.formatMessage(doneOf, { done, total: own.length })}
            className="shrink-0 font-mono tabular-nums"
            data-guide="task-progress"
          >
            {intl.formatMessage(doneCount, { done, total: own.length })}
          </ProgressBar>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-1.5 [&>button]:h-9 [&>button]:w-full">
        {after && (
          <Button variant="primary" onPress={() => onNext(after.id)} data-guide="next-task">
            <FormattedMessage {...taskPageMessages.nextTask} />
            <ArrowRight aria-hidden className="rtl:rotate-180" />
          </Button>
        )}
        {nextItem(after !== undefined, pages.filter((page) => page.required && !page.done).length)}
      </div>
    </footer>
  );
}
