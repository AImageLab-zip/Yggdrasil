import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import {
  Badge,
  Button,
  buttonClasses,
  cn,
  EmptyState,
  Meter,
  PageHeader,
  TextField,
} from "@yggdrasil/ui";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  CircleCheck,
  FolderOpen,
  Hourglass,
  Settings2,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Button as AriaButton } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { Schemas } from "../api/client.ts";
import { KEYED, keyWorker } from "../crypto/keys.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import {
  invitationLogQuery,
  invitationsQuery,
  type Project,
  projectsQuery,
} from "../projects/data.ts";
import { DemoBadge } from "../projects/demo.tsx";
import {
  filterProjects,
  hasData,
  LIST_PAGE,
  nextSort,
  type ProjectSort,
  SEARCH_FROM,
  sortOf,
  sortParam,
  sortProjects,
} from "../projects/home.ts";
import { NeedItem } from "../projects/NeedItem.tsx";
import { NewProjectAction, useProjectCreation } from "../projects/NewProject.tsx";
import { canSetUp, NEEDS_SHOWN, sortNeeds, useNeeds } from "../projects/needs.ts";
import { RoleName, StatusBadge } from "../projects/ProjectBadges.tsx";
import { ProjectBanner } from "../projects/ProjectBanner.tsx";
import { progressQuery } from "../projects/progress.ts";

const route = getRouteApi("/app/keys/");

const messages = defineMessages({
  title: { id: "projects.title", defaultMessage: "Projects" },
  loading: { id: "projects.loading", defaultMessage: "Loading projects…" },
  empty: {
    id: "projects.empty",
    defaultMessage: "No projects yet",
  },
  emptyNext: {
    id: "projects.emptyNext",
    defaultMessage: "Invitations appear here. Or request a project.",
  },
  emptyCreate: {
    id: "projects.emptyCreate",
    defaultMessage: "Invitations appear here. Or create a project and set it up.",
  },
  request: { id: "projects.request", defaultMessage: "Request a project" },
  listLabel: { id: "projects.listLabel", defaultMessage: "Your projects" },
  search: { id: "projects.search", defaultMessage: "Search projects" },
  searchPlaceholder: { id: "projects.searchPlaceholder", defaultMessage: "Title, slug or summary" },
  clearSearch: { id: "projects.clearSearch", defaultMessage: "Clear the search" },
  setUp: { id: "projects.setUp", defaultMessage: "Set up" },
  invitationsTitle: { id: "projects.invitationsTitle", defaultMessage: "Invitations" },
  needsYou: { id: "projects.needsYou", defaultMessage: "Needs you" },
  nothing: { id: "projects.nothing", defaultMessage: "Nothing waiting" },
  needsList: { id: "projects.need.list", defaultMessage: "Waiting items" },
  columnProject: { id: "projects.column.project", defaultMessage: "Project" },
  columnStatus: { id: "projects.column.status", defaultMessage: "Status" },
  columnRole: { id: "projects.column.role", defaultMessage: "Role" },
  columnProgress: { id: "projects.column.progress", defaultMessage: "Required tasks" },
  columnAction: { id: "projects.column.action", defaultMessage: "Next step" },
  invited: { id: "projects.invited", defaultMessage: "Invited" },
  awaitingKey: { id: "projects.awaitingKey", defaultMessage: "Waiting for access" },
  invitedText: {
    id: "projects.invitedText",
    defaultMessage: "Sign in to accept.",
  },
  awaitingKeyText: {
    id: "projects.awaitingKeyShort",
    defaultMessage:
      "Waiting for an admin to let you in: it happens when an admin next opens Yggdrasil. This page updates by itself.",
  },
  safetyCodes: {
    id: "projects.safetyCodes",
    defaultMessage: "If an admin calls, these numbers must match:",
  },
  verifyByPhone: { id: "projects.verifyByPhone", defaultMessage: "An admin is calling you?" },
  waiting: { id: "projects.waiting", defaultMessage: "Waiting" },
});

const matching = defineMessage<{ count: number; total: number }>({
  id: "projects.matching",
  defaultMessage:
    "{count, plural, one {# project of {total, number} matches} other {# projects of {total, number} match}}",
});

const noMatch = defineMessage<{ query: string }>({
  id: "projects.noMatchQuery",
  defaultMessage: "No project matches “{query}”",
});

const progressMessage = defineMessage<{ done: number; total: number }>({
  id: "projects.progress",
  defaultMessage: "{done, number} of {total, number}",
});

const moreNeeds = defineMessage<{ count: number }>({
  id: "projects.need.more",
  defaultMessage: "+{count, number} more",
});

const showMore = defineMessage<{ count: number }>({
  id: "projects.showMore",
  defaultMessage: "Show {count, number} more",
});

const showingOf = defineMessage<{ shown: number; total: number }>({
  id: "projects.showingOf",
  defaultMessage: "Showing {shown, number} of {total, number}",
});

type ProjectAdmin = Schemas["ProjectAdmin"];

/**
 * The project safety code of this user's keys and an admin's (specs/ygg1 §15.1): over the root
 * of the project's log, which this browser verifies and pins first, and with the admin's keys as
 * that log names them. A forged history, even one listing the real admin's real keys, gives
 * another code than the admin's app shows (review finding G2-H1).
 */
function SafetyCode({ projectId, admin }: { projectId: string; admin: ProjectAdmin }) {
  const code = useQuery({
    queryKey: [...KEYED, projectId, "safety-code", admin.keys.userId, admin.keys.fingerprint],
    queryFn: async ({ client }) => {
      // A log alert, or a log that does not name this admin, fails here: no code is shown.
      await client.ensureQueryData(invitationLogQuery(projectId));
      return keyWorker().memberSafetyCode(projectId, admin.keys.userId, { admin: true });
    },
    retry: false,
  });
  const intl = useIntl();
  return (
    <li
      className="flex flex-wrap items-baseline gap-x-2 text-xs"
      data-guide="invitation-safety-code"
    >
      <span>{admin.email}</span>
      {code.isError ? (
        <span role="alert" className="text-error-fg">
          {errorMessage(intl, code.error)}
        </span>
      ) : (
        <span className="font-mono" translate="no">
          {code.data ?? "…"}
        </span>
      )}
    </li>
  );
}

/** While a key is awaited, how often the invitations are read again (the admins' app shares it). */
const WAITING_POLL_MS = 15_000;

type Invitation = Schemas["PendingMembership"];

function useInvitations() {
  const queryClient = useQueryClient();
  const invitations = useQuery({
    ...invitationsQuery,
    refetchInterval: (query) =>
      query.state.data?.some((invitation) => invitation.state === "awaiting_key")
        ? WAITING_POLL_MS
        : false,
  });
  // A key shared meanwhile: the invitation leaves the list and the project joins the user's.
  const pending = invitations.data?.map((invitation) => invitation.projectId).join(",");
  useEffect(() => {
    if (pending !== undefined)
      void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
  }, [pending, queryClient]);
  return invitations;
}

function InvitationItem({ invitation, card = false }: { invitation: Invitation; card?: boolean }) {
  const awaiting = invitation.state === "awaiting_key";
  return (
    <li
      className={cn(
        "flex flex-col gap-1.5",
        card
          ? "rounded-panel border border-line bg-surface p-4"
          : "border-b border-line py-2.5 first:pt-0 last:border-0",
      )}
      data-guide="invitation"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="me-auto text-sm font-medium">{invitation.title}</span>
        <Badge tone="signal">
          <RoleName role={invitation.role} />
        </Badge>
        <Badge tone="warn">
          <Hourglass aria-hidden />
          <FormattedMessage {...(awaiting ? messages.awaitingKey : messages.invited)} />
        </Badge>
      </div>
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...(awaiting ? messages.awaitingKeyText : messages.invitedText)} />
      </p>
      {awaiting && invitation.admins.length > 0 && (
        // The codes matter only when an admin calls: folded until then.
        <details className="text-xs" data-guide="invitation-codes">
          <summary className="cursor-pointer rounded-control text-fg-muted outline-none select-none hover:text-fg focus-visible:focus-ring">
            <FormattedMessage {...messages.verifyByPhone} />
          </summary>
          <p className="mt-1 text-fg-muted">
            <FormattedMessage {...messages.safetyCodes} />
          </p>
          <ul className="flex flex-col gap-0.5">
            {invitation.admins.map((admin) => (
              <SafetyCode key={admin.keys.userId} projectId={invitation.projectId} admin={admin} />
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}

/**
 * What waits for the user: invitations (with the admins' safety codes while a key is awaited),
 * then one line per project and kind (`projects/needs.ts`), the first {@link NEEDS_SHOWN} until
 * "+N more".
 */
function NeedsYou({
  projects,
  invitations,
  showInvitations,
  className,
}: {
  projects: readonly Project[];
  invitations: ReturnType<typeof useInvitations>;
  /** False when the main area lists them (no projects yet). */
  showInvitations: boolean;
  className?: string;
}) {
  const intl = useIntl();
  const found = useNeeds(projects);
  const needs = useMemo(() => sortNeeds(found.needs, intl.locale), [found.needs, intl.locale]);
  const [all, setAll] = useState(false);
  const shown = all ? needs : needs.slice(0, NEEDS_SHOWN);
  const rest = needs.length - shown.length;
  const listed = showInvitations ? (invitations.data ?? []) : [];
  // Only what the person can act on counts: an invitation awaiting its key waits for an admin.
  const actionable = listed.filter((invitation) => invitation.state !== "awaiting_key");
  const waiting = listed.filter((invitation) => invitation.state === "awaiting_key");
  const count = actionable.length + needs.length;
  return (
    <section
      aria-labelledby="needs-you-title"
      className={cn(
        "flex min-h-0 flex-col gap-3 rounded-panel border border-line bg-surface p-4",
        className,
      )}
      data-guide="needs-you"
    >
      <h2 id="needs-you-title" className="flex items-center gap-2 text-sm font-semibold">
        <FormattedMessage {...messages.needsYou} />
        {count > 0 && (
          <span
            className="inline-flex min-w-5 items-center justify-center rounded-full bg-signal-600 px-1.5 text-xs font-medium text-on-fill tabular-nums"
            data-guide="needs-you-count"
          >
            {count}
          </span>
        )}
      </h2>
      {invitations.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, invitations.error)}
        </p>
      )}
      {count === 0 && (invitations.isPending || found.loading) && (
        <div aria-hidden className="flex flex-col gap-2" data-guide="needs-you-loading">
          <span className="h-4 w-3/4 animate-pulse rounded-control bg-subtle motion-reduce:animate-none" />
          <span className="h-4 w-1/2 animate-pulse rounded-control bg-subtle motion-reduce:animate-none" />
        </div>
      )}
      {count === 0 && waiting.length === 0 && !invitations.isPending && !found.loading && (
        <p className="flex items-center gap-2 text-sm text-fg-muted" data-guide="needs-you-nothing">
          <CircleCheck aria-hidden className="size-4 shrink-0 text-ok-fg" />
          <FormattedMessage {...messages.nothing} />
        </p>
      )}
      {count + waiting.length > 0 && (
        <div className="-me-2 flex min-h-0 flex-col overflow-y-auto pe-2">
          {actionable.length > 0 && (
            <ul aria-label={intl.formatMessage(messages.invitationsTitle)} data-guide="invitations">
              {actionable.map((invitation) => (
                <InvitationItem key={invitation.projectId} invitation={invitation} />
              ))}
            </ul>
          )}
          {shown.length > 0 && (
            <ul aria-label={intl.formatMessage(messages.needsList)} data-guide="needs-list">
              {shown.map((need) => (
                <NeedItem key={`${need.kind}:${need.project.id}`} need={need} />
              ))}
            </ul>
          )}
          {rest > 0 && (
            <Button
              variant="ghost"
              onPress={() => setAll(true)}
              className="self-start"
              data-guide="needs-more"
            >
              <FormattedMessage {...moreNeeds} values={{ count: rest }} />
            </Button>
          )}
          {waiting.length > 0 && (
            <>
              <h3 className="mt-2 text-xs font-semibold text-fg-muted">
                <FormattedMessage {...messages.waiting} />
              </h3>
              <ul
                aria-label={intl.formatMessage(messages.waiting)}
                data-guide="invitations-waiting"
              >
                {waiting.map((invitation) => (
                  <InvitationItem key={invitation.projectId} invitation={invitation} />
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </section>
  );
}

/** The start page: what needs the user, and their projects. */
export function ProjectsPage() {
  usePageGuide(TOURS.projects, "projects");
  const intl = useIntl();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const listState: ListState = {
    query: search.q ?? "",
    sort: sortOf(search.sort),
    // Typing replaces the entry: Back leaves the page rather than undoing letters.
    setQuery: (q) =>
      void navigate({
        search: (previous) => ({ ...previous, q: q || undefined }),
        replace: true,
      }),
    setSort: (sort) =>
      void navigate({
        search: (previous) => ({ ...previous, sort: sort ? sortParam(sort) : undefined }),
        replace: true,
      }),
  };
  const projects = useQuery(projectsQuery);
  const invitations = useInvitations();
  // An account a superadmin let create projects gets the page's one primary action.
  const creation = useProjectCreation();
  // With no project yet, invitations are the page's main content, not a side note.
  const invitedOnly = projects.data?.length === 0 && !!invitations.data?.length;
  // Projects that left the list without being opened again forget their kept index here.
  const listed = projects.data?.map((project) => project.id).join(",");
  useEffect(() => {
    if (listed === undefined) return;
    keyWorker()
      .forgetUnlisted(listed ? listed.split(",") : [])
      .catch(() => undefined);
  }, [listed]);
  return (
    <div className="mx-auto flex w-full frame:h-full max-w-[120rem] flex-col gap-4">
      {/* With no project yet, the empty state holds the action instead. */}
      <PageHeader
        title={<FormattedMessage {...messages.title} />}
        actions={creation && !!projects.data?.length && <NewProjectAction />}
      />
      {/* The list comes first in the DOM, as on screen from `lg` (keyboard order); narrower, Needs
          you is shown above it. One column that never grows wider than the screen. */}
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] gap-4 lg:grid-cols-[minmax(0,1fr)_22rem] lg:grid-rows-1">
        <div className="flex min-h-0 min-w-0 flex-col gap-3">
          {projects.isPending && (
            <p role="status" className="text-sm text-fg-muted">
              <FormattedMessage {...messages.loading} />
            </p>
          )}
          {projects.isError && (
            <p role="alert" className="text-sm text-error-fg">
              {errorMessage(intl, projects.error)}
            </p>
          )}
          {invitedOnly && (
            <section className="flex flex-col gap-3" aria-labelledby="invitations-title">
              <h2 id="invitations-title" className="text-sm font-semibold">
                <FormattedMessage {...messages.invitationsTitle} />
              </h2>
              <ul className="flex flex-col gap-3" data-guide="invitations">
                {invitations.data?.map((invitation) => (
                  <InvitationItem key={invitation.projectId} invitation={invitation} card />
                ))}
              </ul>
            </section>
          )}
          {projects.data?.length === 0 && !invitedOnly && !invitations.isPending && (
            <EmptyState
              icon={FolderOpen}
              title={<FormattedMessage {...messages.empty} />}
              description={
                <FormattedMessage {...(creation ? messages.emptyCreate : messages.emptyNext)} />
              }
              action={
                creation ? (
                  <NewProjectAction />
                ) : (
                  <Link
                    to="/request"
                    className={`${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`}
                    data-guide="projects-request"
                  >
                    <FormattedMessage {...messages.request} />
                  </Link>
                )
              }
              data-guide="projects-empty"
            />
          )}
          {!!projects.data?.length && <ProjectList projects={projects.data} state={listState} />}
        </div>
        <NeedsYou
          projects={projects.data ?? []}
          invitations={invitations}
          showInvitations={!invitedOnly}
          className="min-w-0 max-lg:order-first lg:max-h-full lg:self-start"
        />
      </div>
    </div>
  );
}

/**
 * The required tasks' completed targets of all their targets (every task's when none is
 * required), from the server's counts; tasks whose targets the server cannot count are left out.
 */
function ProjectProgress({ project }: { project: Project }) {
  const intl = useIntl();
  const enabled = hasData(project) && !!project.membership?.permissions.includes("data.read");
  const progress = useQuery({ ...progressQuery(project.id), enabled });
  if (!enabled) return <span className="text-fg-muted">—</span>;
  if (!progress.data) return <span className="text-fg-muted">…</span>;
  const required = progress.data.tasks.filter((task) => task.required);
  const counted = (required.length > 0 ? required : progress.data.tasks).filter(
    (task) => task.targets !== null,
  );
  const total = counted.reduce((sum, task) => sum + (task.targets ?? 0), 0);
  if (total === 0) return <span className="text-fg-muted">—</span>;
  const done = counted.reduce((sum, task) => sum + Math.min(task.completed, task.targets ?? 0), 0);
  const label = intl.formatMessage(progressMessage, { done, total });
  return (
    <span
      className="flex min-w-28 flex-wrap items-center gap-x-2"
      data-guide="project-card-progress"
    >
      <Meter
        value={done}
        maxValue={total}
        aria-label={label}
        valueLabel={label}
        warnAt={2}
        errorAt={2}
        className="min-w-20 flex-1"
      />
      <span className="text-xs text-fg-muted tabular-nums">{label}</span>
    </span>
  );
}

function SortHeader({
  column,
  sort,
  onSort,
  children,
  className,
}: {
  column: ProjectSort["column"];
  sort: ProjectSort | null;
  onSort: (column: ProjectSort["column"]) => void;
  children: ReactNode;
  className?: string;
}) {
  const direction = sort?.column === column ? sort.direction : null;
  const Icon =
    direction === "ascending" ? ArrowUp : direction === "descending" ? ArrowDown : ArrowUpDown;
  return (
    <th
      scope="col"
      aria-sort={direction ?? "none"}
      className={cn("px-3 py-2 text-start font-medium", className)}
    >
      <AriaButton
        onPress={() => onSort(column)}
        className="inline-flex items-center gap-1 rounded-control outline-none hover:text-fg data-focus-visible:focus-ring"
      >
        {children}
        <Icon aria-hidden className={cn("size-3", direction ? "text-fg" : "text-fg-muted")} />
      </AriaButton>
    </th>
  );
}

/** The table's search and sort: in the URL on Home (`q`, `sort`), else held here. */
export interface ListState {
  readonly query: string;
  readonly sort: ProjectSort | null;
  readonly setQuery: (query: string) => void;
  readonly setSort: (sort: ProjectSort | null) => void;
}

function useLocalListState(): ListState {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ProjectSort | null>(null);
  return { query, sort, setQuery, setSort };
}

/**
 * The user's projects as a table, sortable by title, status and role (a third click goes back
 * to the server's order): a search over title, slug and summary once the list is long enough to
 * need one, and the first {@link LIST_PAGE} matches with a "Show more" for the rest.
 */
export function ProjectList({
  projects,
  state,
}: {
  projects: readonly Project[];
  state?: ListState;
}) {
  const intl = useIntl();
  const local = useLocalListState();
  const { query, sort, setQuery, setSort } = state ?? local;
  const [shown, setShown] = useState(LIST_PAGE);
  const searchable = projects.length >= SEARCH_FROM || query !== "";
  const found = useMemo(() => {
    const matched = searchable ? filterProjects(projects, query) : [...projects];
    return sort ? sortProjects(matched, sort, intl.locale) : matched;
  }, [projects, query, searchable, sort, intl.locale]);
  const visible = found.slice(0, shown);
  const rest = found.length - visible.length;
  const onSort = (column: ProjectSort["column"]) => setSort(nextSort(sort, column));
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3">
      {searchable && (
        <div className="flex flex-wrap items-end gap-x-3 gap-y-1" data-guide="projects-search">
          <TextField
            type="search"
            label={intl.formatMessage(messages.search)}
            placeholder={intl.formatMessage(messages.searchPlaceholder)}
            value={query}
            onChange={(value) => {
              setQuery(value);
              setShown(LIST_PAGE);
            }}
            className="w-full sm:max-w-sm"
          />
          <p role="status" className="pb-2 text-xs text-fg-muted">
            {query.trim() &&
              found.length > 0 &&
              intl.formatMessage(matching, { count: found.length, total: projects.length })}
          </p>
        </div>
      )}
      {found.length === 0 && (
        <div className="flex flex-wrap items-center gap-3" data-guide="projects-no-match">
          <p className="text-sm text-fg-muted">
            {intl.formatMessage(noMatch, { query: query.trim() })}
          </p>
          <Button variant="ghost" onPress={() => setQuery("")}>
            <FormattedMessage {...messages.clearSearch} />
          </Button>
        </div>
      )}
      {found.length > 0 && (
        <div className="min-h-0 overflow-auto rounded-panel border border-line bg-surface">
          <table
            aria-label={intl.formatMessage(messages.listLabel)}
            className="w-full text-sm"
            data-guide="project-list"
          >
            <thead className="sticky top-0 z-10 border-b border-line-strong bg-surface text-xs text-fg-muted">
              <tr>
                <SortHeader column="title" sort={sort} onSort={onSort}>
                  <FormattedMessage {...messages.columnProject} />
                </SortHeader>
                <SortHeader column="status" sort={sort} onSort={onSort}>
                  <FormattedMessage {...messages.columnStatus} />
                </SortHeader>
                <SortHeader column="role" sort={sort} onSort={onSort} className="max-md:hidden">
                  <FormattedMessage {...messages.columnRole} />
                </SortHeader>
                <th scope="col" className="px-3 py-2 text-start font-medium max-xl:hidden">
                  <FormattedMessage {...messages.columnProgress} />
                </th>
                <th scope="col" className="px-3 py-2 text-end font-medium">
                  <span className="sr-only">
                    <FormattedMessage {...messages.columnAction} />
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              {visible.map((project) => (
                <ProjectRow key={project.id} project={project} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rest > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <Button onPress={() => setShown((count) => count + LIST_PAGE)} data-guide="projects-more">
            <ChevronDown aria-hidden />
            <FormattedMessage {...showMore} values={{ count: Math.min(rest, LIST_PAGE) }} />
          </Button>
          <span className="text-xs text-fg-muted">
            <FormattedMessage
              {...showingOf}
              values={{ shown: visible.length, total: found.length }}
            />
          </span>
        </div>
      )}
    </section>
  );
}

function ProjectRow({ project }: { project: Project }) {
  const { membership } = project;
  return (
    <tr
      // The title's link covers the row (its ::after); the Set up link sits above it.
      className="relative cursor-pointer border-b border-line align-middle last:border-0 hover:bg-subtle"
      data-guide="project-card"
    >
      <td className="px-3 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <ProjectBanner
            project={project}
            className="w-16 shrink-0 max-2xl:hidden"
            guide="project-card-banner"
          />
          <div className="flex min-w-32 flex-col gap-0.5 break-words">
            <Link
              to="/projects/$projectId"
              params={{ projectId: project.id }}
              className="self-start rounded-control font-medium underline-offset-2 outline-none after:absolute after:inset-0 hover:underline focus-visible:focus-ring"
            >
              {project.title}
            </Link>
            {project.summary && <span className="text-xs text-fg-muted">{project.summary}</span>}
          </div>
        </div>
      </td>
      <td className="px-3 py-2">
        <div className="flex flex-wrap gap-1">
          <StatusBadge status={project.status} />
          <DemoBadge project={project} />
        </div>
      </td>
      <td className="px-3 py-2 max-md:hidden">
        {membership && (
          <Badge tone="signal" data-guide="project-role">
            <RoleName role={membership.role} />
          </Badge>
        )}
      </td>
      <td className="px-3 py-2 max-xl:hidden">
        <ProjectProgress project={project} />
      </td>
      <td className="w-px px-3 py-2 text-end whitespace-nowrap">
        {canSetUp(project) && (
          <Link
            to="/projects/$projectId/setup"
            params={{ projectId: project.id }}
            className={`${buttonClasses("secondary")} relative z-10 whitespace-nowrap hover:bg-subtle focus-visible:focus-ring`}
            data-guide="project-setup"
          >
            <Settings2 aria-hidden />
            <FormattedMessage {...messages.setUp} />
          </Link>
        )}
      </td>
    </tr>
  );
}
