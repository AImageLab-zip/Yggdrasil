import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import {
  Tab as RACTab,
  TabList as RACTabList,
  type TabListProps as RACTabListProps,
  TabPanel as RACTabPanel,
  type TabPanelProps as RACTabPanelProps,
  type TabProps as RACTabProps,
  Tabs as RACTabs,
  type TabsProps as RACTabsProps,
} from "react-aria-components";
import { type GuideProps, withClassName } from "../cn.ts";

export interface TabsProps extends RACTabsProps, GuideProps {}

export function Tabs({ className, ...props }: TabsProps) {
  return (
    <RACTabs
      {...props}
      className={withClassName(className, "flex flex-col data-[orientation=vertical]:flex-row")}
    />
  );
}

export interface TabListProps<T> extends RACTabListProps<T>, GuideProps {}

/**
 * A tab list. Horizontal, it scrolls sideways when its tabs do not fit (a tablet, a long
 * translation), fading out at an edge with more tabs behind it.
 */
export function TabList<T extends object>({ className, ...props }: TabListProps<T>) {
  const { ref, fade } = useScrollFade();
  return (
    <ScrollFade scroller={ref} fade={fade}>
      <RACTabList
        {...props}
        className={withClassName(
          className,
          "flex gap-1 border-line data-[orientation=horizontal]:border-b data-[orientation=vertical]:flex-col data-[orientation=vertical]:border-e [&>*]:shrink-0 [&>*]:whitespace-nowrap",
        )}
      />
    </ScrollFade>
  );
}

/** Which edges of a sideways scroller have more content behind them. */
function useScrollFade() {
  const ref = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState({ start: false, end: false, rtl: false });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => {
      const max = element.scrollWidth - element.clientWidth;
      // Logical: in a right-to-left page scrollLeft runs from 0 to -max.
      const at = Math.abs(element.scrollLeft);
      const rtl = getComputedStyle(element).direction === "rtl";
      setFade((previous) => {
        const next = { start: at > 1, end: max - at > 1, rtl };
        return previous.start === next.start && previous.end === next.end && previous.rtl === rtl
          ? previous
          : next;
      });
    };
    update();
    element.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(element);
    for (const child of element.children) observer?.observe(child);
    return () => {
      element.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, []);
  return { ref, fade };
}

function ScrollFade({
  scroller,
  fade,
  children,
}: {
  scroller: RefObject<HTMLDivElement | null>;
  fade: { start: boolean; end: boolean; rtl: boolean };
  children: ReactNode;
}) {
  const start = fade.start ? "transparent, black 2rem" : "black";
  const end = fade.end ? "black calc(100% - 2rem), transparent" : "black";
  return (
    <div
      ref={scroller}
      className="min-w-0 overflow-x-auto [scrollbar-width:none]"
      style={
        fade.start || fade.end
          ? { maskImage: `linear-gradient(to ${fade.rtl ? "left" : "right"}, ${start}, ${end})` }
          : undefined
      }
    >
      {children}
    </div>
  );
}

export interface TabProps extends RACTabProps, GuideProps {}

export function Tab({ className, ...props }: TabProps) {
  return (
    <RACTab
      {...props}
      className={withClassName(
        className,
        "-mb-px flex h-control items-center gap-1.5 border-b-2 border-transparent px-control-x text-sm font-medium text-fg-muted outline-none data-hovered:text-fg data-selected:border-signal-600 data-selected:text-fg data-focus-visible:focus-ring data-disabled:opacity-50 [&_svg]:size-4",
      )}
    />
  );
}

export interface TabPanelProps extends RACTabPanelProps, GuideProps {}

export function TabPanel({ className, ...props }: TabPanelProps) {
  return (
    <RACTabPanel
      {...props}
      className={withClassName(className, "py-3 outline-none data-focus-visible:focus-ring")}
    />
  );
}
