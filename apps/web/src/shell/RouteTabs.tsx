/**
 * Tabs whose pages are routes: one tab stop, arrow keys move between the tabs (React Aria), and
 * each move replaces the address instead of adding to the history, so Back leaves the tabs. The
 * selected tab follows the address; the routed page shows in the one panel.
 */
import { type LinkProps, useNavigate, useRouterState } from "@tanstack/react-router";
import { Tab, TabList, TabPanel, Tabs } from "@yggdrasil/ui";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export interface RouteTab {
  readonly to: NonNullable<LinkProps["to"]>;
  readonly icon: LucideIcon;
  readonly label: ReactNode;
  readonly guide: string;
}

export function RouteTabs({
  tabs,
  label,
  guide,
  children,
  className,
}: {
  tabs: readonly RouteTab[];
  /** The tab list's accessible name. */
  label: string;
  guide?: string;
  /** The routed page (an `Outlet`). */
  children: ReactNode;
  className?: string;
}) {
  const navigate = useNavigate();
  const path = useRouterState({ select: (router) => router.location.pathname });
  const selected =
    tabs.find((tab) => path === tab.to || path.startsWith(`${tab.to}/`))?.to ?? tabs[0]?.to;
  return (
    <Tabs
      {...(selected && { selectedKey: selected })}
      onSelectionChange={(key) => {
        const tab = tabs.find((each) => each.to === key);
        if (tab && tab.to !== selected) void navigate({ to: tab.to, replace: true });
      }}
      className={className}
    >
      <TabList
        aria-label={label}
        className="shrink-0 overflow-x-auto"
        {...(guide && { "data-guide": guide })}
      >
        {tabs.map(({ to, icon: Icon, label: name, guide: tabGuide }) => (
          <Tab key={to} id={to} data-guide={tabGuide} className="whitespace-nowrap">
            <Icon aria-hidden />
            {name}
          </Tab>
        ))}
      </TabList>
      {selected && (
        // In the fixed frame the page has the window's height: a longer page scrolls here, so it
        // never runs past the frame's bottom margin into the footer.
        <TabPanel id={selected} className="min-h-0 flex-1 py-0 pt-4 frame:overflow-y-auto">
          {children}
        </TabPanel>
      )}
    </Tabs>
  );
}
