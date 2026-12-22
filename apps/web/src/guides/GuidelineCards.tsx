/**
 * A task's written guidance (spec §12): the task's guideline and a card per option, level or label
 * that has a guideline or example images, with the label's colour. Example images are
 * encrypted assets of the project, decrypted and drawn in page memory.
 */
import type { GuidelineItem, PluginRegistry, TextLookup } from "@yggdrasil/plugin-api";
import type { Task, Text } from "@yggdrasil/specs";
import { Button } from "@yggdrasil/ui";
import { BookOpen, ChevronDown, ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { defineMessage, FormattedMessage, useIntl } from "react-intl";
import { logProcess } from "../annotate/processLog.ts";
import { ExampleImage } from "./ExampleImage.tsx";

const toggleMessage = defineMessage<{ count: number }>({
  id: "guidelines.toggle",
  defaultMessage: "{count, plural, one {Guideline} other {Guidelines ({count})}}",
});

const taskMessage = defineMessage({ id: "guidelines.task", defaultMessage: "This task" });

const exampleMessage = defineMessage<{ name: string; number: number }>({
  id: "guidelines.example",
  defaultMessage: "Example {number} of {name}",
});

/** The items of a task's config that carry a guideline or example images. */
export function guidelineItems(
  task: Pick<Task, "type" | "config">,
  registry: PluginRegistry,
): readonly GuidelineItem[] {
  const type = registry.annotationType(task.type);
  let items: readonly GuidelineItem[] = [];
  try {
    items = type?.guidelines?.items(task.config) ?? [];
  } catch {
    // A config the type cannot read (a draft in the wizard) has no cards yet.
  }
  return items.filter((item) => !!item.guideline || (item.examples?.length ?? 0) > 0);
}

export interface GuidelineCardsProps {
  task: Pick<Task, "id" | "type" | "config">;
  registry: PluginRegistry;
  /** The task's own guideline (`guides.tasks[id]`). */
  guideline?: Text;
  text: TextLookup;
  /** Shown from the start, as in the wizard's preview; collapsed by default. */
  defaultOpen?: boolean;
  /** The project, whose example images the cards show; none, none are shown. */
  projectId?: string;
  /** The cards alone, without the toggle that folds them (the workspace's Guidelines panel). */
  bare?: boolean;
}

export function GuidelineCards({
  task,
  registry,
  guideline,
  text,
  defaultOpen = false,
  projectId,
  bare = false,
}: GuidelineCardsProps) {
  const intl = useIntl();
  const id = useId();
  const [folded, setOpen] = useState(defaultOpen);
  const open = bare || folded;
  const items = guidelineItems(task, registry);
  const own = guideline === undefined ? "" : text(guideline).trim();
  const count = items.length + (own ? 1 : 0);
  if (count === 0) return null;
  return (
    <div className="flex flex-col gap-1.5" data-guide="guidelines">
      {!bare && (
        <Button
          variant="ghost"
          className="self-start"
          aria-expanded={open}
          aria-controls={id}
          onPress={() => {
            // The process log counts guidelines opened while annotating.
            if (!open) logProcess({ type: "guideline", task: task.id });
            setOpen(!open);
          }}
          data-guide="guidelines-toggle"
        >
          {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
          <BookOpen aria-hidden />
          {intl.formatMessage(toggleMessage, { count })}
        </Button>
      )}
      {open && (
        <ul id={id} className="flex flex-col gap-1.5" data-guide="guideline-cards">
          {own && (
            <li
              className="rounded-control border border-line bg-subtle p-2 text-sm"
              data-guide="guideline-task"
            >
              <p className="text-xs font-medium text-fg-muted">
                <FormattedMessage {...taskMessage} />
              </p>
              <p className="whitespace-pre-line">{own}</p>
            </li>
          )}
          {items.map((item) => (
            <li
              key={item.id}
              className="flex flex-col gap-0.5 rounded-control border border-line bg-subtle p-2 text-sm"
              data-guide={`guideline-${item.id}`}
            >
              <p className="flex items-center gap-1.5 text-xs font-medium">
                {item.color && (
                  <span
                    aria-hidden
                    className="size-3 shrink-0 border border-line-strong"
                    style={{ backgroundColor: item.color }}
                  />
                )}
                {text(item.name) || item.id}
              </p>
              {item.guideline && <p className="whitespace-pre-line">{text(item.guideline)}</p>}
              {projectId && item.examples && item.examples.length > 0 && (
                <ul className="mt-1 flex flex-wrap gap-2" data-guide="guideline-examples">
                  {item.examples.map((example, index) => (
                    <li key={example.asset}>
                      <ExampleImage
                        projectId={projectId}
                        assetId={example.asset}
                        label={intl.formatMessage(exampleMessage, {
                          name: text(item.name) || item.id,
                          number: index + 1,
                        })}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
