import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import {
  Button,
  ListLayout,
  Tree as RACTree,
  TreeItem as RACTreeItem,
  type TreeItemProps as RACTreeItemProps,
  type TreeProps as RACTreeProps,
  TreeItemContent,
  Virtualizer,
} from "react-aria-components";
import { type GuideProps, withClassName } from "../cn.ts";

export interface TreeProps<T> extends RACTreeProps<T>, GuideProps {
  /**
   * Height of every row in pixels. Rows are virtualized: only those in view (and the focused one)
   * are in the DOM, so a tree of any size stays cheap. Give the tree a bounded height.
   */
  rowHeight?: number;
}

/**
 * A hierarchy with keyboard navigation, expansion and selection (React Aria's tree), virtualized
 * with fixed-height rows.
 */
export function Tree<T extends object>({ rowHeight = 32, className, ...props }: TreeProps<T>) {
  return (
    <Virtualizer layout={ListLayout} layoutOptions={{ rowHeight }}>
      <RACTree
        {...props}
        className={withClassName(
          className,
          "relative overflow-auto text-sm outline-none data-focus-visible:focus-ring data-empty:flex data-empty:items-center data-empty:justify-center data-empty:text-fg-muted",
        )}
      />
    </Virtualizer>
  );
}

export interface TreeItemProps<T> extends Omit<RACTreeItemProps<T>, "children">, GuideProps {
  /** What the row shows after its expand button. */
  content: ReactNode;
  /** Nested items: `TreeItem`s, or a `Collection` of them. */
  children?: ReactNode;
}

export function TreeItem<T extends object>({
  content,
  children,
  className,
  ...props
}: TreeItemProps<T>) {
  return (
    <RACTreeItem
      {...props}
      className={withClassName(
        className,
        "group flex cursor-pointer items-center rounded-control text-fg outline-none data-hovered:bg-subtle data-selected:bg-signal-50 data-selected:text-signal-900 data-focus-visible:focus-ring data-disabled:opacity-50",
      )}
    >
      <TreeItemContent>
        {({ hasChildItems, isExpanded }) => (
          <div className="flex min-w-0 flex-1 items-center gap-1 ps-[calc((var(--tree-item-level)_-_1)_*_1rem)] pe-1 [&_svg]:size-4 [&_svg]:shrink-0">
            {hasChildItems ? (
              <Button
                slot="chevron"
                className="flex size-6 shrink-0 items-center justify-center rounded-control text-fg-muted outline-none data-hovered:text-fg data-focus-visible:focus-ring"
              >
                <ChevronRight
                  aria-hidden
                  className={isExpanded ? "rotate-90 transition-transform" : "transition-transform"}
                />
              </Button>
            ) : (
              <span aria-hidden className="size-6 shrink-0" />
            )}
            {content}
          </div>
        )}
      </TreeItemContent>
      {children}
    </RACTreeItem>
  );
}
