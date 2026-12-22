/**
 * List and detail for the wizard's long lists (tasks, modalities, clinical form fields,
 * processors): a compact list of the items, each with a short summary and the count of its
 * problems, and the one selected item's editor beside it. The selection is in the page's address
 * (`item=<list>.<index>`), so a reload and Back keep it; the step selects an item it adds, and
 * moving one keeps it selected.
 */
import { getRouteApi } from "@tanstack/react-router";
import { cn, selectedRowClasses } from "@yggdrasil/ui";
import { createContext, type ReactNode, useContext } from "react";
import { ListBox, ListBoxItem } from "react-aria-components";
import { defineMessage, useIntl } from "react-intl";

const route = getRouteApi("/app/keys/projects/$projectId/setup");

const problemsMessage = defineMessage<{ count: number }>({
  id: "wizard.itemList.problems",
  defaultMessage: "{count, plural, one {# problem} other {# problems}}",
});

/** One row of the list. */
export interface ItemRow {
  readonly title: string;
  /** A few words: the item's type, level, modality. */
  readonly summary?: string | undefined;
  /** How many problems the item has that are shown now. */
  readonly problems: number;
}

/** Selects the item at an index: what the detail's reordering uses to keep its item selected. */
const SelectionContext = createContext<((index: number) => void) | undefined>(undefined);

/** Keeps the moved item selected (`ItemCard`). */
export function useSelectItem(): ((index: number) => void) | undefined {
  return useContext(SelectionContext);
}

/**
 * The selected index of `list` (of `count` items) in the address, and a setter: a step selects
 * the item it adds.
 */
export function useSelectedItem(list: string, count: number): [number, (index: number) => void] {
  const { item } = route.useSearch();
  const navigate = route.useNavigate();
  const [name, at] = (item ?? "").split(".");
  const parsed = name === list ? Number(at) : 0;
  const index = Number.isInteger(parsed) ? Math.min(Math.max(parsed, 0), count - 1) : 0;
  const select = (next: number) =>
    void navigate({
      search: (previous) => ({ ...previous, item: `${list}.${next}` }),
      replace: true,
      resetScroll: false,
    });
  return [index, select];
}

export function ItemList({
  selection: [selected, select],
  label,
  guide,
  rows,
  detail,
}: {
  /** The selected index and its setter (`useSelectedItem`). */
  selection: [number, (index: number) => void];
  /** The list's accessible name. */
  label: string;
  /** Row `n`'s `data-guide`. */
  guide: (index: number) => string;
  rows: readonly ItemRow[];
  /** The editor of the item at `index`. */
  detail: (index: number) => ReactNode;
}) {
  const intl = useIntl();
  return (
    <div className="grid items-start gap-3 md:grid-cols-[minmax(11rem,16rem)_minmax(0,1fr)]">
      <ListBox
        aria-label={label}
        selectionMode="single"
        disallowEmptySelection
        selectedKeys={[selected]}
        onSelectionChange={(keys) => {
          if (keys === "all") return;
          const [key] = keys;
          if (key !== undefined) select(Number(key));
        }}
        className="flex max-h-[min(32rem,60dvh)] flex-col gap-0.5 overflow-y-auto rounded-panel border border-line p-1 outline-none data-focus-visible:focus-ring md:sticky md:top-0"
      >
        {rows.map((row, index) => (
          <ListBoxItem
            // Keyed by position, as the detail is: an ID being typed would change a key.
            key={index}
            id={index}
            textValue={row.title}
            className={cn(
              "flex items-center gap-2 rounded-control px-2 py-1.5 text-sm outline-none",
              "data-focus-visible:focus-ring data-hovered:bg-subtle",
              selectedRowClasses,
            )}
            data-guide={guide(index)}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="wrap-break-word font-medium">{row.title}</span>
              {row.summary && (
                <span className="wrap-break-word text-xs text-fg-muted">{row.summary}</span>
              )}
            </span>
            {row.problems > 0 && (
              <span className="shrink-0 border border-error/40 bg-error/10 px-1.5 text-xs font-medium text-error-fg">
                <span aria-hidden>{row.problems}</span>
                <span className="sr-only">
                  {intl.formatMessage(problemsMessage, { count: row.problems })}
                </span>
              </span>
            )}
          </ListBoxItem>
        ))}
      </ListBox>
      <SelectionContext.Provider value={select}>
        <div className="min-w-0">{rows.length > 0 && detail(selected)}</div>
      </SelectionContext.Provider>
    </div>
  );
}
