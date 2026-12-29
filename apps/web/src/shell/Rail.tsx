/**
 * The signed-in app's navigation rail: home, the pages of the project on screen (only those the
 * member's role may open), the console for superadmins, and at the bottom the guide offer, the
 * Feedback button (every signed-in account, always in view), the Help menu and the account menu. It folds to icons (`collapsed`); on a phone it opens as a
 * drawer from the layout's top bar.
 */
import { useQuery } from "@tanstack/react-query";
import { Link, type LinkProps, useParams, useRouterState } from "@tanstack/react-router";
import { Count, cn, IconButton, Lockup, Logo, Tooltip } from "@yggdrasil/ui";
import {
  Activity,
  Archive,
  BarChart3,
  Cog,
  Cpu,
  FolderKanban,
  FolderOpen,
  Inbox,
  LayoutDashboard,
  type LucideIcon,
  MessageSquarePlus,
  PackageOpen,
  PanelLeftClose,
  PanelLeftOpen,
  PanelsTopLeft,
  Puzzle,
  Settings2,
  SlidersHorizontal,
  UserRound,
  Users,
} from "lucide-react";
import type { ReactNode } from "react";
import { Focusable } from "react-aria-components";
import { defineMessage, defineMessages, type MessageDescriptor, useIntl } from "react-intl";
import { consoleSettingsQuery } from "../admin/settings.ts";
import { meQuery } from "../auth/session.ts";
import { openFeedbackQuery } from "../feedback/data.ts";
import { FeedbackButton } from "../feedback/FeedbackDialog.tsx";
import { GuideOffer } from "../guides/GuideContext.tsx";
import { isVisitor, type Project, projectQuery } from "../projects/data.ts";
import { hasData, type ProjectPageKey, primaryAction, projectPages } from "../projects/home.ts";
import { StatusBadge } from "../projects/ProjectBadges.tsx";
import { AccountMenu } from "./AccountMenu.tsx";
import { DevelopedBy, InstitutionName } from "./Credit.tsx";
import { HelpMenu } from "./HelpMenu.tsx";

const messages = defineMessages({
  home: { id: "shell.home", defaultMessage: "Yggdrasil home" },
  main: { id: "shell.nav.main", defaultMessage: "Main" },
  projects: { id: "shell.nav.projects", defaultMessage: "Projects" },
  console: { id: "shell.console", defaultMessage: "Console" },
  project: { id: "shell.nav.project", defaultMessage: "Project" },
  overview: { id: "shell.nav.overview", defaultMessage: "Overview" },
  workspace: { id: "shell.nav.workspace", defaultMessage: "Workspace" },
  setUp: { id: "shell.nav.setUp", defaultMessage: "Set up" },
  data: { id: "shell.nav.data", defaultMessage: "Data" },
  members: { id: "shell.nav.members", defaultMessage: "People" },
  processors: { id: "shell.nav.processors", defaultMessage: "Processors" },
  releases: { id: "shell.nav.releases", defaultMessage: "Releases" },
  statistics: { id: "shell.nav.statistics", defaultMessage: "Statistics" },
  archive: { id: "shell.nav.archive", defaultMessage: "Archive" },
  settings: { id: "shell.nav.settings", defaultMessage: "Settings" },
  consoleSections: { id: "shell.console.sections", defaultMessage: "Console sections" },
  consoleOverview: { id: "shell.console.overview", defaultMessage: "Overview" },
  consoleRequests: { id: "shell.console.requests", defaultMessage: "Requests" },
  consoleProjects: { id: "shell.console.projects", defaultMessage: "All projects" },
  consoleFeedback: { id: "shell.console.feedback", defaultMessage: "Feedback" },
  consoleUsers: { id: "shell.console.users", defaultMessage: "Users" },
  consoleProcessors: { id: "shell.console.processors", defaultMessage: "Processors" },
  consolePlugins: { id: "shell.console.plugins", defaultMessage: "Plugins" },
  consoleStatus: { id: "shell.console.status", defaultMessage: "Status" },
  consoleSettings: { id: "shell.console.settings", defaultMessage: "Settings" },
  collapse: { id: "shell.rail.collapse", defaultMessage: "Collapse the menu" },
  expand: { id: "shell.rail.expand", defaultMessage: "Expand the menu" },
});

const unreadMessage = defineMessage<{ count: number }>({
  id: "shell.console.unread",
  defaultMessage: "{count, plural, one {# unread request} other {# unread requests}}",
});

/**
 * The workspace's entry: an ink-outlined cell, since it leaves the project's pages for the
 * full-screen workspace. Outlined, not filled: the page's own main action is the one ink fill.
 */
const accentClasses =
  "flex h-9 items-center gap-2.5 rounded-control border border-fg px-2.5 text-sm font-medium text-fg outline-none transition-colors hover:bg-subtle focus-visible:focus-ring [&_svg]:size-4 [&_svg]:shrink-0";

/** The current page carries a start bar too: its background alone is under 3:1 (light and dark). */
const itemClasses =
  "flex h-9 items-center gap-2.5 rounded-control px-2.5 text-sm text-fg-muted outline-none transition-colors hover:bg-subtle hover:text-fg focus-visible:focus-ring aria-[current=page]:bg-selected aria-[current=page]:font-semibold aria-[current=page]:text-selected-fg before:absolute before:inset-y-1.5 before:start-0 before:w-0.5 aria-[current=page]:before:bg-signal-600 [&_svg]:size-4 [&_svg]:shrink-0";

function Item({
  to,
  params,
  search,
  exact = false,
  icon: Icon,
  label,
  guide,
  collapsed,
  badge,
  context,
  accent = false,
  current = false,
}: {
  to: LinkProps["to"];
  params?: LinkProps["params"];
  search?: LinkProps["search"];
  exact?: boolean;
  icon: LucideIcon;
  label: MessageDescriptor;
  guide: string;
  collapsed: boolean;
  /** A count after the name (a dot on the icon when folded). */
  badge?: ReactNode;
  /** What the folded rail's tooltip adds after the name (the project, on its overview). */
  context?: string;
  /** Filled with the primary colour: an entry that leads out of the project's pages. */
  accent?: boolean;
  /** On screen is a page this one leads to, which has no entry of its own. */
  current?: boolean;
}) {
  const intl = useIntl();
  const name = intl.formatMessage(label);
  return (
    <li>
      {/* Folded, the icon alone names the page: the tooltip says it on hover and focus. */}
      <Tooltip
        content={context ? `${name} · ${context}` : name}
        placement="end"
        isDisabled={!collapsed}
      >
        <Focusable>
          <Link
            to={to}
            params={params}
            search={search}
            activeOptions={{ exact, includeSearch: false }}
            className={cn(
              accent ? accentClasses : itemClasses,
              "relative",
              collapsed && "justify-center px-0",
            )}
            {...(current && { "aria-current": "page" })}
            data-guide={guide}
          >
            <Icon aria-hidden />
            <span className={collapsed ? "sr-only" : "wrap-break-word"}>{name}</span>
            {badge}
          </Link>
        </Focusable>
      </Tooltip>
    </li>
  );
}

/**
 * A project's rail entry: one of its pages, or Releases, which holds the export, snapshots and
 * archive pages (the archive alone, as Archive, for members who may not export). Uploading is a
 * button of the Data page.
 */
type RailKey = Exclude<ProjectPageKey, "export" | "snapshots" | "upload"> | "releases";

/** Each entry of a project's rail: where it goes, its icon, its name and its anchor. */
const PAGES: Record<
  RailKey,
  { to: LinkProps["to"]; icon: LucideIcon; label: MessageDescriptor; "data-guide": string }
> = {
  members: {
    to: "/projects/$projectId/people",
    icon: Users,
    label: messages.members,
    "data-guide": "project-members",
  },
  processors: {
    to: "/projects/$projectId/processors",
    icon: Cpu,
    label: messages.processors,
    "data-guide": "project-processors",
  },
  releases: {
    to: "/projects/$projectId/releases",
    icon: PackageOpen,
    label: messages.releases,
    "data-guide": "project-releases",
  },
  archive: {
    to: "/projects/$projectId/releases",
    icon: Archive,
    label: messages.archive,
    "data-guide": "project-archive",
  },
  statistics: {
    to: "/projects/$projectId/statistics",
    icon: BarChart3,
    label: messages.statistics,
    "data-guide": "project-statistics",
  },
  manifest: {
    to: "/projects/$projectId/setup",
    icon: Settings2,
    label: messages.settings,
    "data-guide": "project-manifest",
  },
};

/** The rail's order of a project's pages. */
const ORDER: readonly RailKey[] = [
  "members",
  "processors",
  "releases",
  "statistics",
  "archive",
  "manifest",
];

/** The rail's entries for the pages the member may open. */
function railKeys(allowed: readonly ProjectPageKey[]): RailKey[] {
  const releases = allowed.includes("export");
  return ORDER.filter((key) => {
    if (key === "releases") return releases;
    if (key === "archive") return !releases && allowed.includes("archive");
    return allowed.includes(key);
  });
}

function ProjectNav({ project, collapsed }: { project: Project; collapsed: boolean }) {
  const intl = useIntl();
  const params = { projectId: project.id };
  const uploading = useRouterState({
    select: (router) => router.location.pathname.endsWith("/upload"),
  });
  const visitor = isVisitor(project);
  const allowed = visitor ? [] : projectPages(project);
  const pages = railKeys(allowed);
  const setUp = !visitor && primaryAction(project) === "setup";
  return (
    <section
      aria-label={intl.formatMessage(messages.project)}
      className="flex flex-col gap-1 border-t border-line pt-3"
      data-guide="project-pages"
    >
      {!collapsed && (
        <div className="flex min-w-0 flex-col gap-1 px-2.5 pb-1">
          <span className="wrap-break-word text-sm font-semibold" title={project.title}>
            {project.title}
          </span>
          <span className="flex">
            <StatusBadge status={project.status} guide="nav-project-status" />
          </span>
        </div>
      )}
      <ul className="flex flex-col gap-0.5">
        <Item
          to="/projects/$projectId"
          params={params}
          exact
          icon={LayoutDashboard}
          label={messages.overview}
          guide="nav-overview"
          collapsed={collapsed}
          context={project.title}
        />
        {hasData(project) && (
          <Item
            to="/projects/$projectId/workspace"
            params={params}
            icon={PanelsTopLeft}
            label={messages.workspace}
            guide="nav-workspace"
            collapsed={collapsed}
            accent
          />
        )}
        {hasData(project) && (
          <Item
            to="/projects/$projectId/data"
            params={params}
            icon={FolderOpen}
            label={messages.data}
            guide="project-data"
            collapsed={collapsed}
            current={uploading}
          />
        )}
        {setUp && (
          <Item
            to="/projects/$projectId/setup"
            params={params}
            icon={Settings2}
            label={messages.setUp}
            guide="nav-setup"
            collapsed={collapsed}
          />
        )}
        {pages.map((page) => {
          const { to, icon, label, "data-guide": guide } = PAGES[page];
          return (
            <Item
              key={page}
              to={to}
              params={params}
              search={page === "archive" ? { view: "archive" } : undefined}
              icon={icon}
              label={label}
              guide={guide}
              collapsed={collapsed}
            />
          );
        })}
      </ul>
    </section>
  );
}

/**
 * Requests waiting for a decision (pending or details requested), polled every minute; filled
 * while some arrived since this superadmin last opened the inbox.
 */
function UnreadCount({ collapsed }: { collapsed: boolean }) {
  const intl = useIntl();
  const settings = useQuery(consoleSettingsQuery);
  const unread = settings.data?.unreadRequests ?? 0;
  const count = Math.max(settings.data?.openRequests ?? 0, unread);
  if (!count) return null;
  return (
    <Count
      quiet={!unread}
      small={collapsed}
      className={collapsed ? "absolute end-0.5 top-0.5" : "ms-auto"}
      data-guide={unread ? "console-unread" : "console-open-requests"}
    >
      <span aria-hidden>{intl.formatNumber(count)}</span>
      <span className="sr-only">
        {intl.formatMessage(waitingMessage, { count })}
        {unread > 0 && `, ${intl.formatMessage(unreadMessage, { count: unread })}`}
      </span>
    </Count>
  );
}

const waitingMessage = defineMessage<{ count: number }>({
  id: "shell.console.waiting",
  defaultMessage: "{count, plural, one {# request waiting} other {# requests waiting}}",
});

const openFeedbackMessage = defineMessage<{ count: number }>({
  id: "shell.console.openFeedback",
  defaultMessage: "{count, plural, one {# open item} other {# open items}}",
});

/** Feedback still open, polled every minute. */
function OpenFeedbackCount({ collapsed }: { collapsed: boolean }) {
  const intl = useIntl();
  const { data: count = 0 } = useQuery(openFeedbackQuery);
  if (!count) return null;
  return (
    <Count
      small={collapsed}
      className={collapsed ? "absolute end-0.5 top-0.5" : "ms-auto"}
      data-guide="console-feedback-count"
    >
      <span aria-hidden>{intl.formatNumber(count)}</span>
      <span className="sr-only">{intl.formatMessage(openFeedbackMessage, { count })}</span>
    </Count>
  );
}

/** The console's sections, under the Console item while a console page is on screen. */
function ConsoleNav({ collapsed }: { collapsed: boolean }) {
  const intl = useIntl();
  const items = [
    {
      to: "/admin",
      icon: LayoutDashboard,
      label: messages.consoleOverview,
      guide: "console-nav-overview",
      exact: true,
    },
    {
      to: "/admin/requests",
      icon: Inbox,
      label: messages.consoleRequests,
      guide: "console-nav-requests",
    },
    {
      to: "/admin/feedback",
      icon: MessageSquarePlus,
      label: messages.consoleFeedback,
      guide: "console-nav-feedback",
    },
    {
      to: "/admin/projects",
      icon: FolderKanban,
      label: messages.consoleProjects,
      guide: "console-nav-projects",
    },
    {
      to: "/admin/users",
      icon: UserRound,
      label: messages.consoleUsers,
      guide: "console-nav-users",
    },
    {
      to: "/admin/processors",
      icon: Cpu,
      label: messages.consoleProcessors,
      guide: "console-nav-processors",
    },
    {
      to: "/admin/plugins",
      icon: Puzzle,
      label: messages.consolePlugins,
      guide: "console-nav-plugins",
    },
    {
      to: "/admin/status",
      icon: Activity,
      label: messages.consoleStatus,
      guide: "console-nav-status",
    },
    {
      to: "/admin/settings",
      icon: Cog,
      label: messages.consoleSettings,
      guide: "console-nav-settings",
    },
  ] as const;
  return (
    <section
      aria-label={intl.formatMessage(messages.consoleSections)}
      className="flex flex-col gap-1 border-t border-line pt-3"
      data-guide="console-sections"
    >
      <ul className="flex flex-col gap-0.5">
        {items.map((item) => (
          <Item
            key={item.to}
            to={item.to}
            exact={"exact" in item}
            icon={item.icon}
            label={item.label}
            guide={item.guide}
            collapsed={collapsed}
            badge={
              item.to === "/admin/requests" ? (
                <UnreadCount collapsed={collapsed} />
              ) : item.to === "/admin/feedback" ? (
                <OpenFeedbackCount collapsed={collapsed} />
              ) : undefined
            }
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * The project of the page on screen, once it is known. Not in the console: its project pages
 * read the console's own API, and a superadmin is rarely a member (the members' API answers 404).
 */
function useCurrentProject(inConsole: boolean): Project | undefined {
  const { projectId } = useParams({ strict: false });
  const enabled = !!projectId && !inConsole;
  const project = useQuery({ ...projectQuery(projectId ?? ""), enabled });
  return enabled ? project.data : undefined;
}

export function Rail({
  collapsed = false,
  onToggle,
  footer,
  offer = true,
}: {
  /** Shows the guide offer (one place at a time holds it: the rail, or the phone's top bar). */
  offer?: boolean;
  collapsed?: boolean;
  /** Folds or unfolds the rail; absent in the phone drawer, which is always unfolded. */
  onToggle?: () => void;
  /** Shown above the Help menu (the drawer's close button, for one). */
  footer?: ReactNode;
}) {
  const intl = useIntl();
  const { data: me } = useQuery(meQuery);
  const inConsole = useRouterState({
    select: (router) => /^\/admin(\/|$)/.test(router.location.pathname),
  });
  const project = useCurrentProject(inConsole);
  const showConsole = inConsole && !!me?.isSuperadmin;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 px-2 py-3">
      <div className={cn("flex min-w-0 flex-col gap-0.5 px-1.5", collapsed && "items-center px-0")}>
        <Link
          to="/"
          aria-label={intl.formatMessage(messages.home)}
          className="inline-flex min-h-6 min-w-6 items-center justify-center self-start rounded-control outline-none focus-visible:focus-ring"
        >
          {/* The rail's foot credits AImageLab: the maker is named once. */}
          {collapsed ? <Logo size={22} /> : <Lockup size="sm" byline={false} />}
        </Link>
        {!collapsed && <InstitutionName className="text-xs" />}
      </div>
      <nav
        aria-label={intl.formatMessage(messages.main)}
        className="-mx-2 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2"
      >
        <ul className="flex flex-col gap-0.5">
          <Item
            to="/"
            exact
            icon={FolderKanban}
            label={messages.projects}
            guide="nav-projects"
            collapsed={collapsed}
          />
          {me?.isSuperadmin && (
            <Item
              to="/admin"
              icon={SlidersHorizontal}
              label={messages.console}
              guide="nav-console"
              collapsed={collapsed}
            />
          )}
        </ul>
        {showConsole && <ConsoleNav collapsed={collapsed} />}
        {project && <ProjectNav project={project} collapsed={collapsed} />}
      </nav>
      <div className="flex flex-col gap-1 border-t border-line pt-2">
        {offer && !collapsed && <GuideOffer stacked />}
        {footer}
        <FeedbackButton collapsed={collapsed} />
        <HelpMenu collapsed={collapsed} />
        <AccountMenu rail collapsed={collapsed} />
        <div
          className={cn(
            "flex items-center justify-between gap-2 ps-2.5",
            collapsed && "justify-center ps-0",
          )}
        >
          {!collapsed && <DevelopedBy className="text-xs" />}
          {onToggle && (
            <IconButton
              icon={collapsed ? PanelLeftOpen : PanelLeftClose}
              label={intl.formatMessage(collapsed ? messages.expand : messages.collapse)}
              onPress={onToggle}
              className="rtl:-scale-x-100"
              data-guide="rail-toggle"
            />
          )}
        </div>
      </div>
    </div>
  );
}
