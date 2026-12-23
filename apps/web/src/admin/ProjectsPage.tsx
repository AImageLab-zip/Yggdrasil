import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate, useRouter } from "@tanstack/react-router";
import {
  Cell,
  Column,
  Meter,
  Row,
  Select,
  SelectItem,
  Table,
  TableBody,
  TableHeader,
  TextField,
} from "@yggdrasil/ui";
import { useEffect, useState } from "react";
import type { SortDescriptor } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { StatusBadge, statusMessages } from "../projects/ProjectBadges.tsx";
import { ConsolePage, Panel, STICKY_HEADER, Toolbar } from "./ConsolePage.tsx";
import {
  type AdminProject,
  adminProjectsQuery,
  type ProjectSort,
  type ProjectStatus,
} from "./data.ts";
import { formatBytes } from "./format.ts";
import { Pager, usePageSize } from "./Pager.tsx";
import { NewProjectButton } from "./RequestPage.tsx";
import { useSettled } from "./UsersPage.tsx";

const route = getRouteApi("/app/admin/projects");

const messages = defineMessages({
  heading: { id: "admin.projects.heading", defaultMessage: "Projects" },
  help: {
    id: "admin.projects.help",
    defaultMessage: "All projects and their usage.",
  },
  loading: { id: "admin.projects.loading", defaultMessage: "Loading projects…" },
  filter: { id: "admin.projects.filter", defaultMessage: "Filter by title or slug" },
  status: { id: "admin.projects.status", defaultMessage: "Status" },
  allStatuses: { id: "admin.projects.allStatuses", defaultMessage: "All statuses" },
  tableLabel: { id: "admin.projects.tableLabel", defaultMessage: "Projects of this instance" },
  project: { id: "admin.projects.project", defaultMessage: "Project" },
  storage: { id: "admin.projects.storage", defaultMessage: "Storage" },
  patients: { id: "admin.projects.patients", defaultMessage: "Patients" },
  studies: { id: "admin.projects.studies", defaultMessage: "Studies" },
  annotations: { id: "admin.projects.annotations", defaultMessage: "Annotations" },
  members: { id: "admin.projects.members", defaultMessage: "Members" },
  lastActivity: { id: "admin.projects.lastActivity", defaultMessage: "Last activity" },
  none: { id: "admin.projects.none", defaultMessage: "No projects match." },
  notConverted: {
    id: "admin.projects.notConverted",
    defaultMessage: "An admin has to open Yggdrasil once",
  },
  never: { id: "admin.projects.never", defaultMessage: "Never" },
  pages: { id: "admin.projects.pages", defaultMessage: "Pages of projects" },
});

const storageOf = defineMessage<{ used: string; quota: string }>({
  id: "admin.projects.storageOf",
  defaultMessage: "{used} of {quota}",
});

const pendingMembers = defineMessage<{ count: number }>({
  id: "admin.projects.pendingMembers",
  defaultMessage: "+{count, number} pending",
});

const rangeShown = defineMessage<{ first: number; last: number; total: number }>({
  id: "admin.projects.rangeShown",
  defaultMessage:
    "{first, number}–{last, number} of {total, plural, one {# project} other {# projects}}",
});

const STATUSES: readonly ProjectStatus[] = [
  "shell",
  "keyed",
  "active",
  "read-only",
  "archived",
  "suspended",
];

const SEARCH_DELAY_MS = 300;

/** Every column sorts on the server, by the key of the same name. */
type SortKey = ProjectSort;

/** Usage bars turn to warning from 80 % of a quota and to error at the quota. */
function StorageCell({ project }: { project: AdminProject }) {
  const intl = useIntl();
  const used = project.usage.storageBytes;
  const quota = project.quotas.storageBytes;
  const text = intl.formatMessage(storageOf, {
    used: formatBytes(intl, used),
    quota: formatBytes(intl, quota),
  });
  return (
    <div className="flex w-36 flex-col gap-1">
      <span className="text-xs whitespace-nowrap">{text}</span>
      <Meter
        aria-label={intl.formatMessage(messages.storage)}
        value={used}
        maxValue={Math.max(quota, 1)}
        valueLabel={text}
      />
    </div>
  );
}

/**
 * Every project with its usage, sortable and filterable (spec §13). The server filters, sorts
 * and pages, so the table stays fast with thousands of projects.
 */
export function AdminProjectsPage() {
  usePageGuide(TOURS["console.projects"], "console");
  const intl = useIntl();
  // Filter and order live in the address, so Back from a project keeps them.
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/admin/projects" });
  const [text, setText] = useState(search.q ?? "");
  const status = (search.status ?? "all") as ProjectStatus | "all";
  const sort: SortDescriptor = {
    column: search.sort ?? "title",
    direction: search.dir === "desc" ? "descending" : "ascending",
  };
  const setSearch = (next: Partial<Record<"q" | "status" | "sort" | "dir", string>>) =>
    void navigate({ search: (prev) => ({ ...prev, ...next }), replace: true });
  const setStatus = (value: ProjectStatus | "all") =>
    setSearch({ status: value === "all" ? undefined : value });
  const setSort = (value: SortDescriptor) =>
    setSearch({
      sort: value.column === "title" ? undefined : String(value.column),
      dir: value.direction === "descending" ? "desc" : undefined,
    });
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = usePageSize("projects");
  const settled = useSettled(text, SEARCH_DELAY_MS);
  const shownQuery = search.q ?? "";
  const router = useRouter();
  // The settled text goes into the address once it changes, and only while this page is still
  // the one shown: a row opened before the text settled must not be navigated back here.
  useEffect(() => {
    if (router.latestLocation.pathname !== "/admin/projects") return;
    if (settled !== shownQuery) setSearch({ q: settled || undefined });
  }, [settled]);
  // A new filter, order or page size starts again from the first page.
  const view = {
    pageSize,
    text: settled,
    status,
    sort: sort.column as SortKey,
    order: sort.direction === "descending" ? "desc" : "asc",
  } as const;
  const key = JSON.stringify(view);
  const [shownKey, setShownKey] = useState(key);
  if (key !== shownKey) {
    setShownKey(key);
    setPage(0);
  }
  const projects = useQuery(adminProjectsQuery({ ...view, page }));
  const rows = projects.data?.items ?? [];
  const total = projects.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const number = (value: number) => intl.formatNumber(value);

  return (
    <ConsolePage
      title={<FormattedMessage {...messages.heading} />}
      help={<FormattedMessage {...messages.help} />}
      actions={<NewProjectButton />}
    >
      <Toolbar>
        <TextField
          label={intl.formatMessage(messages.filter)}
          value={text}
          onChange={setText}
          type="search"
          className="w-64"
          data-guide="console-project-filter"
        />
        <Select
          label={intl.formatMessage(messages.status)}
          value={status}
          onChange={(key) => setStatus((key ?? "all") as ProjectStatus | "all")}
          className="w-44"
          data-guide="console-status-filter"
        >
          <SelectItem id="all">{intl.formatMessage(messages.allStatuses)}</SelectItem>
          {STATUSES.map((value) => (
            <SelectItem key={value} id={value}>
              {intl.formatMessage(statusMessages[value])}
            </SelectItem>
          ))}
        </Select>
        {projects.data && (
          <p className="ms-auto pb-2 text-xs text-fg-muted" aria-live="polite">
            <FormattedMessage
              {...rangeShown}
              values={{
                first: total ? page * pageSize + 1 : 0,
                last: page * pageSize + rows.length,
                total,
              }}
            />
          </p>
        )}
      </Toolbar>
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
      {projects.data && (
        <Panel className="flex-1" bodyClassName="px-3 pb-2">
          <Table
            aria-label={intl.formatMessage(messages.tableLabel)}
            sortDescriptor={sort}
            onSortChange={setSort}
            data-guide="console-projects"
          >
            <TableHeader className={STICKY_HEADER}>
              <Column id="title" isRowHeader allowsSorting>
                {intl.formatMessage(messages.project)}
              </Column>
              <Column id="status" allowsSorting>
                {intl.formatMessage(messages.status)}
              </Column>
              <Column id="storage" allowsSorting>
                {intl.formatMessage(messages.storage)}
              </Column>
              <Column id="patients" allowsSorting className="text-end">
                {intl.formatMessage(messages.patients)}
              </Column>
              <Column id="studies" allowsSorting className="text-end">
                {intl.formatMessage(messages.studies)}
              </Column>
              <Column id="annotations" allowsSorting className="text-end">
                {intl.formatMessage(messages.annotations)}
              </Column>
              <Column id="members" allowsSorting className="text-end">
                {intl.formatMessage(messages.members)}
              </Column>
              <Column id="lastActivity" allowsSorting>
                {intl.formatMessage(messages.lastActivity)}
              </Column>
            </TableHeader>
            <TableBody items={rows} renderEmptyState={() => intl.formatMessage(messages.none)}>
              {(project) => (
                <Row id={project.id} data-guide="console-project-row">
                  <Cell>
                    <div className="flex min-w-44 flex-col">
                      <Link
                        to="/admin/projects/$projectId"
                        params={{ projectId: project.id }}
                        className="self-start rounded-control font-medium underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
                      >
                        {project.title}
                      </Link>
                      <span className="font-mono text-xs whitespace-nowrap text-fg-muted">
                        {project.slug}
                      </span>
                      {project.open && !project.serverAdmin && (
                        <span
                          className="text-xs text-fg-muted"
                          data-guide="console-project-not-converted"
                        >
                          <FormattedMessage {...messages.notConverted} />
                        </span>
                      )}
                    </div>
                  </Cell>
                  <Cell>
                    <StatusBadge status={project.status} />
                  </Cell>
                  <Cell>
                    <StorageCell project={project} />
                  </Cell>
                  <Cell className="text-end font-mono tabular-nums">
                    {number(project.usage.patients)}
                  </Cell>
                  <Cell className="text-end font-mono tabular-nums">
                    {number(project.usage.studies)}
                  </Cell>
                  <Cell className="text-end font-mono tabular-nums">
                    {number(project.usage.annotations)}
                  </Cell>
                  <Cell className="text-end font-mono tabular-nums">
                    <div className="flex flex-col items-end">
                      {number(project.usage.members)}
                      {project.usage.pendingMembers > 0 && (
                        <span className="text-xs text-fg-muted">
                          <FormattedMessage
                            {...pendingMembers}
                            values={{ count: project.usage.pendingMembers }}
                          />
                        </span>
                      )}
                    </div>
                  </Cell>
                  <Cell className="whitespace-nowrap">
                    {project.usage.lastActivityAt
                      ? formatDateTime(intl, project.usage.lastActivityAt)
                      : intl.formatMessage(messages.never)}
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </Panel>
      )}
      {projects.data && (
        <Pager
          label={intl.formatMessage(messages.pages)}
          page={page}
          pages={pages}
          hasNext={page + 1 < pages}
          onPage={setPage}
          size={pageSize}
          onSize={setPageSize}
          guide="console-projects-pages"
        />
      )}
    </ConsolePage>
  );
}
