/**
 * Routes are declared in code: the tree is small, explicit and needs no generator or generated
 * file. Every page is a lazily imported chunk (`lazyRouteComponent`); the shell stays in the
 * entry chunk.
 */

import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  redirect,
} from "@tanstack/react-router";
import { type ComponentType, lazy, Suspense } from "react";
import type { RepeatReading } from "./annotate/tasks.ts";
import { safeRedirect } from "./auth/redirect.ts";
import { meQuery } from "./auth/session.ts";
import { parseDataSearch } from "./folders/search.ts";
import { GuideProvider } from "./guides/GuideContext.tsx";
import { parsePeopleSearch } from "./people/search.ts";
import { pluginsReady } from "./pluginsReady.ts";
import { parseJobsSearch } from "./processors/search.ts";
import { parseProjectsSearch } from "./projects/home.ts";
import type { GatedPage } from "./projects/SetupFirst.tsx";
import { parseReleasesSearch } from "./releases/search.ts";
import { MaintenanceBanner } from "./shell/MaintenanceBanner.tsx";
import type { PhoneScope } from "./shell/phone.tsx";
import { ConsoleRestricted, NotFound, RouteError } from "./shell/RouteStates.tsx";
import { RouteTitle } from "./shell/RouteTitle.tsx";
import type { TitleKey } from "./shell/titles.ts";
import { parseStatsSearch } from "./stats/tabs.ts";
import { isStep, type StepId } from "./wizard/steps.ts";
import { parseUrlFormFilters, type UrlFormFilters } from "./workspace/formFilters.ts";
import { STATUS_FILTERS, type StatusFilter } from "./workspace/statusFilter.ts";
import { type CellView, parseCells, parseView } from "./workspace/viewAddress.ts";

/**
 * A project page that needs an active project: while the project is still set up (spec §8), the
 * page shows "Finish setup first" instead (`setupGated`).
 */
function gatedPage<K extends string>(
  load: () => Promise<Record<K, ComponentType>>,
  name: K,
  page: GatedPage,
) {
  return lazyRouteComponent(async () => {
    // The gate imports the project data module, which the entry chunk must not load eagerly.
    const [{ setupGated }, loaded] = await Promise.all([
      import("./projects/SetupFirst.tsx"),
      load(),
    ]);
    return { [name]: setupGated(loaded[name], page) } as Record<K, ComponentType>;
  }, name);
}

export interface RouterContext {
  queryClient: QueryClient;
}

/** The Feedback dialog, one for the tab (`feedback/store.ts`); loaded apart from the first page. */
const FeedbackHost = lazy(() =>
  import("./feedback/FeedbackDialog.tsx").then((module) => ({ default: module.FeedbackHost })),
);

/**
 * Every page, signed in or not, has a guide (spec §12) and the maintenance banner above it
 * (architecture §42); a signed-in account has the Feedback dialog its entries open.
 */
function Root() {
  return (
    <GuideProvider>
      <RouteTitle />
      <MaintenanceBanner />
      <Outlet />
      <Suspense fallback={null}>
        <FeedbackHost />
      </Suspense>
    </GuideProvider>
  );
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: Root,
});

const signInRoute = createRoute({
  staticData: { title: "signIn" },
  getParentRoute: () => rootRoute,
  path: "sign-in",
  // The key is always returned: the router merges the validated search over the raw query, so a
  // key left out would let the raw (refused) value through.
  validateSearch: (search: Record<string, unknown>): { redirect?: string | undefined } => ({
    redirect: safeRedirect(search.redirect),
  }),
  beforeLoad: async ({ context, search }) => {
    if (await context.queryClient.ensureQueryData(meQuery)) {
      throw redirect({ href: safeRedirect(search.redirect) ?? "/" });
    }
  },
  component: lazyRouteComponent(() => import("./pages/SignIn.tsx"), "SignInPage"),
});

/** Public sign-up of demo accounts (spec §9), when the instance takes them. */
const signUpRoute = createRoute({
  staticData: { title: "signUp" },
  getParentRoute: () => rootRoute,
  path: "sign-up",
  beforeLoad: async ({ context }) => {
    if (await context.queryClient.ensureQueryData(meQuery)) throw redirect({ href: "/" });
  },
  component: lazyRouteComponent(() => import("./pages/SignUp.tsx"), "SignUpPage"),
});

/**
 * The public "Request a project" form (spec §16): outside the signed-in guard, for people who may
 * have no account yet (architecture §15, deviation 6).
 */
const requestRoute = createRoute({
  staticData: { title: "request" },
  getParentRoute: () => rootRoute,
  path: "request",
  component: lazyRouteComponent(() => import("./pages/RequestProject.tsx"), "RequestProjectPage"),
});

/** What the email about a new browser links to: sign that browser out, signed in here or not. */
const newBrowserRoute = createRoute({
  staticData: { title: "newBrowser" },
  getParentRoute: () => rootRoute,
  path: "new-browser",
  component: lazyRouteComponent(() => import("./pages/NewBrowser.tsx"), "NewBrowserPage"),
});

/** What the email about a new admin of a project links to: take them back, signed in or not. */
const removeAdminRoute = createRoute({
  staticData: { title: "removeAdmin" },
  getParentRoute: () => rootRoute,
  path: "remove-admin",
  component: lazyRouteComponent(() => import("./pages/RemoveAdmin.tsx"), "RemoveAdminPage"),
});

/** What every email about updates links to: stop them, signed in or not. */
const unsubscribeRoute = createRoute({
  staticData: { title: "unsubscribe" },
  getParentRoute: () => rootRoute,
  path: "unsubscribe",
  component: lazyRouteComponent(() => import("./pages/Unsubscribe.tsx"), "UnsubscribePage"),
});

/**
 * An export link's page (spec §14): signed out, for anyone with the link. The API sends a
 * browser following `/x/<token>` here, with the token in the fragment.
 */
const downloadRoute = createRoute({
  staticData: { title: "download" },
  getParentRoute: () => rootRoute,
  path: "download",
  component: lazyRouteComponent(() => import("./pages/Download.tsx"), "DownloadPage"),
});

/**
 * Everything behind sign-in. An account without a profile or the terms in force accepted gets
 * the layout's welcome form first.
 */
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "app",
  beforeLoad: async ({ context, location }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me) {
      throw redirect({ to: "/sign-in", search: { redirect: location.href } });
    }
    // The installation's catalog plugins join the registry before any signed-in page reads it.
    await pluginsReady();
  },
  // The signed-in shell (rail, menus, dialogs) is its own chunk: the public pages (sign-in,
  // request, download) do not load it (audit X-49).
  component: lazyRouteComponent(() => import("./shell/Layout.tsx"), "Layout"),
});

const KeyGateRoute = lazyRouteComponent(() => import("./keys/KeyGate.tsx"), "KeyGate");

/** Pages that need the user's keys: setup or unlock first (`KeyGate`). */
const keysRoute = createRoute({
  getParentRoute: () => appRoute,
  id: "keys",
  component: KeyGateRoute,
});

const projectsRoute = createRoute({
  staticData: { title: "projects", phone: "full" },
  getParentRoute: () => keysRoute,
  path: "/",
  validateSearch: parseProjectsSearch,
  component: lazyRouteComponent(() => import("./pages/Projects.tsx"), "ProjectsPage"),
});

const projectRoute = createRoute({
  staticData: { title: "overview", phone: "read" },
  getParentRoute: () => keysRoute,
  path: "projects/$projectId",
  component: lazyRouteComponent(() => import("./pages/Project.tsx"), "ProjectPage"),
});

/** A project's people (spec §8), for its admins; `view` picks the tab. */
const peopleRoute = createRoute({
  staticData: { title: "people" },
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/people",
  validateSearch: parsePeopleSearch,
  component: lazyRouteComponent(() => import("./pages/People.tsx"), "PeoplePage"),
});

/** The People page's former address. */
const membersRoute = createRoute({
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/members",
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/projects/$projectId/people", params });
  },
});

/** A project's processors and jobs (spec §10). */
const processorsRoute = createRoute({
  staticData: { title: "processors" },
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/processors",
  validateSearch: parseJobsSearch,

  component: gatedPage(() => import("./pages/Processors.tsx"), "ProcessorsPage", "processors"),
});

/**
 * A project's releases (spec §14): new exports and their list, the export workers, the dataset
 * snapshots and the archive, in views kept in the URL (`view`); `snapshot` opens a new release
 * of one.
 */
const releasesRoute = createRoute({
  staticData: { title: "releases", phone: "read" },
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/releases",
  validateSearch: parseReleasesSearch,
  component: gatedPage(() => import("./pages/Releases.tsx"), "ReleasesPage", "releases"),
});

/** The former Export page's address: the Releases page. */
const exportRoute = createRoute({
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/export",
  beforeLoad: ({ params, search }) => {
    const { snapshot } = parseReleasesSearch(search as Record<string, unknown>);
    throw redirect({
      to: "/projects/$projectId/releases",
      params,
      search: snapshot ? { snapshot } : {},
      replace: true,
    });
  },
});

/** The former Snapshots page's address: the Releases page's snapshots. */
const snapshotsRoute = createRoute({
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/snapshots",
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/projects/$projectId/releases",
      params,
      search: { view: "snapshots" },
      replace: true,
    });
  },
});

/** A project's statistics, computed in the browser. */
const statisticsRoute = createRoute({
  staticData: { title: "statistics" },
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/statistics",
  validateSearch: parseStatsSearch,
  component: gatedPage(() => import("./pages/Statistics.tsx"), "StatisticsPage", "statistics"),
});

/**
 * A project's data: its patients in the worklist, inside the project's pages, and the picked
 * patient's studies and series (`item`, kept in the address for the way back from the workspace),
 * and its folders (`view`).
 */
const dataRoute = createRoute({
  staticData: { title: "data" },
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/data",
  validateSearch: parseDataSearch,
  component: gatedPage(() => import("./pages/Data.tsx"), "DataPage", "data"),
});

/** The former Archive page's address: the Releases page's archive. */
const archiveRoute = createRoute({
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/archive",
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/projects/$projectId/releases",
      params,
      search: { view: "archive" },
      replace: true,
    });
  },
});

/**
 * The annotation workspace: immersive (no app chrome), with the selected worklist item, for
 * asset-level tasks the image of its series, and the volume shown of a series that holds several
 * (`volume`, from 0; volume-v1.md §7), the worklist's clinical-form filters (`form`: choices and
 * number ranges), annotation mode (`mode=annotate`, spec §12) or the Anonymize mode (`mode=anonymize`, §7), a
 * release being looked through (`look=release`), a second reading the queue
 * brought back (`repeat`: its target and tasks, manifest `repeat`), and the video frame to show
 * on opening (`frame`, from 1 as the player counts: the statistics' hard examples link a video's
 * frame), the
 * worklist's status filter and site (`status`, `site`; never its search text, which names
 * pseudonyms), the view (`slice`, from 1, of the main view; the window `w` and level `l`; the
 * zoom `z` and pan `x`, `y`; the viewer `layout`), a study's hanging protocol (`protocol`) and its
 * cells' views (`cells`, `workspace/viewAddress.ts`), the modality entry a study is laid out by
 * (`entry`: the worklist's modality row pressed; absent, the first with series) and, in
 * annotation mode, the task page open (`task`).
 */
const workspaceRoute = createRoute({
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/workspace",
  staticData: { immersive: true, title: "workspace", phone: "full" },
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    item?: string;
    asset?: string;
    volume?: number;
    form?: UrlFormFilters;
    mode?: "annotate" | "anonymize";
    look?: "release";
    repeat?: RepeatReading;
    frame?: number;
    status?: StatusFilter;
    site?: string;
    slice?: number;
    w?: number;
    l?: number;
    z?: number;
    x?: number;
    y?: number;
    layout?: string;
    protocol?: string;
    cells?: (CellView | null)[];
    task?: string;
    entry?: string;
  } => {
    const volume = Number(search.volume);
    const frame = Number(search.frame);
    const cells = parseCells(search.cells);
    const form = parseUrlFormFilters(search.form);
    const repeat = parseRepeat(search.repeat);
    return {
      ...(repeat && { repeat }),
      ...((search.mode === "annotate" || search.mode === "anonymize") && { mode: search.mode }),
      ...(search.look === "release" && { look: "release" as const }),
      ...(typeof search.item === "string" && { item: search.item }),
      ...(typeof search.asset === "string" && { asset: search.asset }),
      ...(search.volume !== undefined && Number.isSafeInteger(volume) && volume > 0 && { volume }),
      ...(search.frame !== undefined && Number.isSafeInteger(frame) && frame >= 1 && { frame }),
      ...(form && { form }),
      ...(STATUS_FILTERS.includes(search.status as StatusFilter) && {
        status: search.status as StatusFilter,
      }),
      ...(typeof search.site === "string" && search.site !== "" && { site: search.site }),
      ...parseView(search),
      ...(typeof search.layout === "string" &&
        /^[a-z0-9-]{1,32}$/.test(search.layout) && { layout: search.layout }),
      ...(typeof search.protocol === "string" &&
        /^[A-Za-z0-9._-]{1,64}$/.test(search.protocol) && { protocol: search.protocol }),
      ...(cells && { cells }),
      ...(typeof search.entry === "string" &&
        /^[A-Za-z0-9._-]{1,64}$/.test(search.entry) && { entry: search.entry }),
      ...(typeof search.task === "string" &&
        search.task !== "" &&
        search.task.length <= 200 && { task: search.task }),
    };
  },
  component: gatedPage(() => import("./pages/Workspace.tsx"), "WorkspacePage", "workspace"),
});

/** A second reading in the address: its target and the tasks (IDs) that read it again. */
function parseRepeat(value: unknown): RepeatReading | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { target, tasks } = value as Record<string, unknown>;
  if (typeof target !== "string" || !Array.isArray(tasks) || tasks.length === 0) return undefined;
  if (tasks.length > 100 || !tasks.every((task) => typeof task === "string")) return undefined;
  return { target, tasks: tasks as string[] };
}

/** Uploading data to a project (spec §7). */
const uploadRoute = createRoute({
  staticData: { title: "upload" },
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/upload",
  component: gatedPage(() => import("./pages/Upload.tsx"), "UploadPage", "upload"),
});

const projectSetupRoute = createRoute({
  staticData: { title: "settings" },
  getParentRoute: () => keysRoute,
  path: "projects/$projectId/setup",
  // `item`: the selected item of a step's list (`wizard/ItemList.tsx`), `<list>.<index>`.
  // `change`: a published project's conversation (`wizard/guided/`), instead of a step.
  validateSearch: (
    search: Record<string, unknown>,
  ): { step?: StepId; item?: string; change?: true } => ({
    // `keys`: the Encryption step of links from before 28 December 2026.
    ...(search.step === "keys"
      ? { step: "basics" as const }
      : isStep(search.step)
        ? { step: search.step }
        : search.change === true && { change: true as const }),
    ...(typeof search.item === "string" &&
      /^[a-z-]+\.[0-9]{1,4}$/.test(search.item) && { item: search.item }),
  }),
  component: lazyRouteComponent(() => import("./pages/ProjectSetup.tsx"), "ProjectSetupPage"),
});

/**
 * The account: profile and preferences, signed-in devices, the second sign-in step and, with the keys unlocked,
 * the ways to unlock them and the approval of a new device (spec §9).
 */
const accountRoute = createRoute({
  staticData: { title: "account", phone: "full" },
  getParentRoute: () => appRoute,
  path: "account",
  component: lazyRouteComponent(() => import("./account/AccountLayout.tsx"), "AccountLayout"),
});

const accountIndexRoute = createRoute({
  getParentRoute: () => accountRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/account/profile" });
  },
});

/** The account's profile, the research-use terms it accepted, language and theme. */
const profileRoute = createRoute({
  staticData: { title: "profile" },
  getParentRoute: () => accountRoute,
  path: "profile",
  component: lazyRouteComponent(() => import("./pages/Profile.tsx"), "ProfilePage"),
});

/** The former address of the second sign-in step. */
const oldAccountPasskeysRoute = createRoute({
  getParentRoute: () => accountRoute,
  path: "passkeys",
  beforeLoad: () => {
    throw redirect({ to: "/account/security" });
  },
});

const devicesRoute = createRoute({
  staticData: { title: "devices" },
  getParentRoute: () => accountRoute,
  path: "devices",
  component: lazyRouteComponent(() => import("./pages/Devices.tsx"), "DevicesPage"),
});

/** The account's tabs that need the keys: setup or unlock first, inside the account's frame. */
const accountKeysRoute = createRoute({
  getParentRoute: () => accountRoute,
  id: "account-keys",
  component: lazyRouteComponent(() => import("./account/SecurityFrame.tsx"), "SecurityFrame"),
});

/** `approve`: the code of a device approval, from the new device's QR code (specs/ygg1 §11.6). */
function parseApprove(search: Record<string, unknown>): { approve?: string | undefined } {
  // Always the key: a missing one would let the raw value through (see the sign-in route).
  return { approve: typeof search.approve === "string" ? search.approve.slice(0, 32) : undefined };
}

const securityRoute = createRoute({
  staticData: { title: "security" },
  getParentRoute: () => accountKeysRoute,
  path: "security",
  validateSearch: parseApprove,
  component: lazyRouteComponent(() => import("./pages/Security.tsx"), "SecurityPage"),
});

/** The account pages' former addresses (a device approval's link among them). */
const oldProfileRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "profile",
  beforeLoad: () => {
    throw redirect({ to: "/account/profile" });
  },
});

const oldPasskeysRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "passkeys",
  beforeLoad: () => {
    throw redirect({ to: "/account/security" });
  },
});

const oldDevicesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "devices",
  beforeLoad: () => {
    throw redirect({ to: "/account/devices" });
  },
});

const oldSecurityRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "security",
  validateSearch: parseApprove,
  beforeLoad: ({ search }) => {
    throw redirect({ to: "/account/security", search });
  },
});

/**
 * The superadmin console (spec §13): plaintext metadata only, so it needs no keys. Others see
 * that it is for superadmins (a console link someone was sent), and nothing of it loads.
 */
const adminRoute = createRoute({
  staticData: { title: "console" },
  getParentRoute: () => appRoute,
  path: "admin",
  beforeLoad: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    return { superadmin: !!me?.isSuperadmin };
  },
  component: AdminGate,
});

const AdminLayout = lazyRouteComponent(() => import("./admin/AdminLayout.tsx"), "AdminLayout");

function AdminGate() {
  const { superadmin } = adminRoute.useRouteContext();
  return superadmin ? <AdminLayout /> : <ConsoleRestricted />;
}

/** The console's start page: what needs a superadmin now. */
const adminIndexRoute = createRoute({
  staticData: { title: "consoleOverview" },
  getParentRoute: () => adminRoute,
  path: "/",
  component: lazyRouteComponent(() => import("./admin/OverviewPage.tsx"), "AdminOverviewPage"),
});

/**
 * Validates a console list's search parameters: the named text values (at most 200 characters),
 * so a reload, a link or Back from a detail page keeps the filter, order and tab.
 */
function textSearch<K extends string>(...keys: K[]) {
  return (search: Record<string, unknown>): Partial<Record<K, string>> => {
    const kept: Partial<Record<K, string>> = {};
    for (const key of keys) {
      const value = search[key];
      if (typeof value === "string" && value) kept[key] = value.slice(0, 200);
    }
    return kept;
  };
}

const adminProjectsRoute = createRoute({
  staticData: { title: "consoleProjects" },
  getParentRoute: () => adminRoute,
  path: "projects",
  validateSearch: textSearch("q", "status", "sort", "dir"),
  component: lazyRouteComponent(() => import("./admin/ProjectsPage.tsx"), "AdminProjectsPage"),
});

const adminProjectRoute = createRoute({
  staticData: { title: "consoleProject" },
  getParentRoute: () => adminRoute,
  path: "projects/$projectId",
  validateSearch: textSearch("tab"),
  component: lazyRouteComponent(() => import("./admin/ProjectPage.tsx"), "AdminProjectPage"),
});

/** What the Status page opens with: a proposed maintenance start, the audit log unfolded. */
export interface StatusSearch {
  at?: string;
  audit?: boolean;
}

function statusSearch(search: Record<string, unknown>): StatusSearch {
  return {
    ...(typeof search.at === "string" &&
      !Number.isNaN(Date.parse(search.at)) && { at: search.at.slice(0, 40) }),
    ...(search.audit === true && { audit: true }),
  };
}

/** Health, live users, maintenance windows and the instance audit chain, on one page. */
const adminStatusRoute = createRoute({
  staticData: { title: "status" },
  getParentRoute: () => adminRoute,
  path: "status",
  validateSearch: statusSearch,
  component: lazyRouteComponent(() => import("./admin/StatusPage.tsx"), "AdminStatusPage"),
});

// The pages the Status page replaced keep their addresses (links in emails and bookmarks).
const adminHealthRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "health",
  beforeLoad: () => {
    throw redirect({ to: "/admin/status" });
  },
});

const adminMaintenanceRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "maintenance",
  validateSearch: statusSearch,
  beforeLoad: ({ search }) => {
    throw redirect({ to: "/admin/status", search: search.at ? { at: search.at } : {} });
  },
});

const adminActivityRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "activity",
  beforeLoad: () => {
    throw redirect({ to: "/admin/status" });
  },
});

const adminRequestsRoute = createRoute({
  staticData: { title: "requests" },
  getParentRoute: () => adminRoute,
  path: "requests",
  component: lazyRouteComponent(() => import("./admin/RequestsPage.tsx"), "AdminRequestsPage"),
});

const adminRequestRoute = createRoute({
  staticData: { title: "requestDetail" },
  getParentRoute: () => adminRoute,
  path: "requests/$requestId",
  component: lazyRouteComponent(() => import("./admin/RequestPage.tsx"), "AdminRequestPage"),
});

/** The feedback inbox's filter and selected item, so a reload or a link keeps them. */
export interface FeedbackSearch {
  show?: "open" | "closed" | "all";
  item?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function feedbackSearch(search: Record<string, unknown>): FeedbackSearch {
  const show = search.show;
  return {
    ...((show === "closed" || show === "all") && { show }),
    ...(typeof search.item === "string" && UUID.test(search.item) && { item: search.item }),
  };
}

const adminFeedbackRoute = createRoute({
  staticData: { title: "feedback" },
  getParentRoute: () => adminRoute,
  path: "feedback",
  validateSearch: feedbackSearch,
  component: lazyRouteComponent(() => import("./admin/FeedbackPage.tsx"), "AdminFeedbackPage"),
});

const adminUsersRoute = createRoute({
  staticData: { title: "users" },
  getParentRoute: () => adminRoute,
  path: "users",
  validateSearch: textSearch("q", "status", "tier"),
  component: lazyRouteComponent(() => import("./admin/UsersPage.tsx"), "AdminUsersPage"),
});

const adminUserRoute = createRoute({
  staticData: { title: "user" },
  getParentRoute: () => adminRoute,
  path: "users/$userId",
  component: lazyRouteComponent(() => import("./admin/UserPage.tsx"), "AdminUserPage"),
});

/** Emails about updates, for the people a superadmin picks: the one Console page a phone shows. */
const adminUpdatesRoute = createRoute({
  staticData: { title: "updateEmails", phone: "full" },
  getParentRoute: () => adminRoute,
  path: "updates",
  component: lazyRouteComponent(() => import("./admin/UpdatesPage.tsx"), "AdminUpdatesPage"),
});

const adminAuditRoute = createRoute({
  getParentRoute: () => adminRoute,
  path: "audit",
  beforeLoad: () => {
    throw redirect({ to: "/admin/status", search: { audit: true } });
  },
});

/** The installation's processor catalog. */
const adminProcessorsRoute = createRoute({
  staticData: { title: "catalogProcessors" },
  getParentRoute: () => adminRoute,
  path: "processors",
  validateSearch: textSearch("q", "show"),
  component: lazyRouteComponent(() => import("./admin/ProcessorsPage.tsx"), "AdminProcessorsPage"),
});

/** The installation's settings: the LLM and speech-to-text endpoints. */
const adminSettingsRoute = createRoute({
  staticData: { title: "settings" },
  getParentRoute: () => adminRoute,
  path: "settings",
  component: lazyRouteComponent(() => import("./admin/SettingsPage.tsx"), "AdminSettingsPage"),
});

/** The installation's plugin catalog. */
const adminPluginsRoute = createRoute({
  staticData: { title: "plugins" },
  getParentRoute: () => adminRoute,
  path: "plugins",
  component: lazyRouteComponent(() => import("./admin/PluginsPage.tsx"), "AdminPluginsPage"),
});

const routeTree = rootRoute.addChildren([
  signInRoute,
  signUpRoute,
  requestRoute,
  newBrowserRoute,
  removeAdminRoute,
  unsubscribeRoute,
  downloadRoute,
  appRoute.addChildren([
    keysRoute.addChildren([
      projectsRoute,
      projectRoute,
      peopleRoute,
      membersRoute,
      processorsRoute,
      releasesRoute,
      exportRoute,
      snapshotsRoute,
      statisticsRoute,
      dataRoute,
      archiveRoute,
      workspaceRoute,
      uploadRoute,
      projectSetupRoute,
    ]),
    accountRoute.addChildren([
      accountIndexRoute,
      profileRoute,
      oldAccountPasskeysRoute,
      devicesRoute,
      accountKeysRoute.addChildren([securityRoute]),
    ]),
    oldProfileRoute,
    oldPasskeysRoute,
    oldDevicesRoute,
    oldSecurityRoute,
    adminRoute.addChildren([
      adminIndexRoute,
      adminProjectsRoute,
      adminProjectRoute,
      adminRequestsRoute,
      adminRequestRoute,
      adminFeedbackRoute,
      adminUsersRoute,
      adminUserRoute,
      adminUpdatesRoute,
      adminProcessorsRoute,
      adminPluginsRoute,
      adminSettingsRoute,
      adminStatusRoute,
      adminHealthRoute,
      adminActivityRoute,
      adminMaintenanceRoute,
      adminAuditRoute,
    ]),
  ]),
]);

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultNotFoundComponent: NotFound,
    defaultErrorComponent: RouteError,
    defaultPreload: "intent",
    // Route data comes from TanStack Query, which has its own cache.
    defaultPreloadStaleTime: 0,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
  interface StaticDataRouteOption {
    /** The page brings its own chrome: the layout renders only the page (once keys are unlocked). */
    immersive?: boolean;
    /** The page's name in the document title (`shell/RouteTitle.tsx`). */
    title?: TitleKey;
    /**
     * What the page does on a phone, for it and its children (`shell/phone.tsx`): everything,
     * reading only, or (unset) "Open on a wider screen".
     */
    phone?: PhoneScope;
  }
}
