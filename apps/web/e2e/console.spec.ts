import { readFileSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { MAILPIT_API } from "./env.ts";
import { FreshProject } from "./fresh.ts";
import {
  accountMenu,
  addVirtualAuthenticator,
  createUser,
  fillDate,
  letters,
  NOTICE_SUBJECT,
  readMail,
  setUpKeys,
  signInAsSuperadmin,
  signInWithOtp,
  submitRequest,
  uniqueEmail,
  unlockWithDeviceKey,
} from "./helpers.ts";

// The superadmin console: a superadmin signs in with a passkey and acts on fresh projects,
// so the seed project is never touched.

const MANIFEST = readFileSync(
  new URL("../../../scripts/seed/manifest.json", import.meta.url),
  "utf8",
);

/** The projects table filtered down to `title`. */
async function findProject(page: Page, title: string) {
  await page.getByRole("searchbox", { name: "Filter by title or slug" }).fill(title);
  return page.locator('[data-guide="console-project-row"]', { hasText: title });
}

async function openProject(page: Page, title: string): Promise<void> {
  await page.goto("/admin/projects");
  const row = await findProject(page, title);
  await expect(row).toHaveCount(1);
  await row.getByRole("link", { name: title }).click();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
}

/** A member's browser, signed in and unlocked, on the project's page. */
async function memberPage(browser: Browser, project: FreshProject): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(`/projects/${project.id}`);
  await expect(page.getByRole("heading", { name: project.title })).toBeVisible();
  return page;
}

test("a superadmin sets a project read-only and its members can no longer upload", async ({
  page,
  browser,
}) => {
  test.slow();
  const { project, sites } = await FreshProject.createActive("readonly", MANIFEST, ["Modena"]);
  const site = sites.get("Modena") ?? "";
  await project.createSeries(site, "E2E-RO-1", "ct", "ygg.volume@1");

  const member = await memberPage(browser, project);
  await expect(member.locator('[data-guide="project-upload"]')).toBeVisible();

  await signInAsSuperadmin(page);
  await openProject(page, project.title);
  await expect(page.locator('[data-guide="console-counts"]')).toContainText("Patients1");
  await page.getByRole("button", { name: "Status" }).click();
  await page.getByRole("menuitem", { name: "Set read-only" }).click();
  const dialog = page.getByRole("dialog", { name: "Make read-only?" });
  await dialog.getByRole("button", { name: "Set read-only" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.locator('[data-guide="console-project"] [data-guide="project-status"]'),
  ).toHaveText("Read-only");
  await page.getByRole("button", { name: "Status" }).click();
  await expect(page.getByRole("menuitem", { name: "Make active" })).toBeVisible();
  await page.keyboard.press("Escape");

  // The server refuses data writes, and the member's app no longer offers uploads.
  await expect(project.createSeries(site, "E2E-RO-2", "ct", "ygg.volume@1")).rejects.toThrow(
    /409.*project-status/,
  );
  await member.reload();
  await expect(member.locator('[data-guide="project-status"]')).toHaveText("Read-only");
  await expect(member.locator('[data-guide="project-upload"]')).toHaveCount(0);
  await member.goto(`/projects/${project.id}/upload`);
  await expect(member.getByText("This project is read-only: uploads are closed.")).toBeVisible();

  // The change is in the project's audit chain, by the superadmin.
  await page.getByRole("tab", { name: "Audit log" }).click();
  await expect(
    page.locator('[data-guide="console-audit-row"]', { hasText: "Project made read-only" }),
  ).toHaveCount(1);
  await member.context().close();
});

test("deleting a project crypto-shreds it and removes it from the table", async ({ page }) => {
  test.slow();
  const project = await FreshProject.create("delete");
  await signInAsSuperadmin(page);
  await openProject(page, project.title);

  await page.getByRole("button", { name: "Delete", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "Delete this project?" });
  const confirm = dialog.getByRole("button", { name: "Delete project" });
  await expect(confirm).toBeDisabled();
  // FreshProject names a project `E2E <label> <suffix>` with the slug `e2e-<label>-<suffix>`.
  const slug = project.title.toLowerCase().replaceAll(" ", "-");
  await dialog.getByRole("textbox").fill(`${slug}x`);
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("textbox").fill(slug);
  await confirm.click();

  // The toast lasts 5 s from the deletion, which a loaded machine can spend navigating.
  await expect(page.getByText("Project deleted.")).toBeVisible();
  await expect(page).toHaveURL("/admin/projects");
  await expect(await findProject(page, project.title)).toHaveCount(0);
  await expect(page.getByText("No projects match.")).toBeVisible();
  await page.reload();
  await expect(await findProject(page, project.title)).toHaveCount(0);

  // The instance chain lists newest first.
  await page.goto("/admin/audit");
  await expect(
    page.locator('[data-guide="console-audit-row"]', { hasText: "Project deleted" }).first(),
  ).toBeVisible();

  // A page at a time, 10 rows unless this browser chose another size.
  const rows = page.locator('[data-guide="console-audit-row"]');
  const pager = page.getByRole("navigation", { name: "Pages of events" });
  const size = pager.getByRole("button", { name: /Rows per page/ });
  await expect(pager.getByText("Page 1", { exact: true })).toBeVisible();
  expect(await rows.count()).toBeLessThanOrEqual(10);
  await size.click();
  await page.getByRole("option", { name: "50" }).click();
  await page.reload();
  await expect(size).toContainText("50");
  const next = pager.getByRole("button", { name: "Next" });
  if (await next.isEnabled()) {
    const newest = await rows.first().textContent();
    await next.click();
    await expect(pager.getByText("Page 2", { exact: true })).toBeVisible();
    await expect(rows.first()).not.toHaveText(newest ?? "");
    await pager.getByRole("button", { name: "Previous" }).click();
    await expect(rows.first()).toHaveText(newest ?? "");
  }
});

test("console pages have no axe violations", async ({ page }) => {
  test.setTimeout(120_000);
  const { project, sites } = await FreshProject.createActive("console", MANIFEST, ["Modena"]);
  await project.createSeries(sites.get("Modena") ?? "", "E2E-A11Y-1", "ct", "ygg.volume@1");
  await signInAsSuperadmin(page);
  await expectNoViolations(page);
  await page.goto("/admin/projects");
  await expect(page.locator('[data-guide="console-project-row"]').first()).toBeVisible();
  // The E2E database holds every earlier run's projects: check a short table.
  await expect(await findProject(page, project.title)).toHaveCount(1);
  await expectNoViolations(page);

  await openProject(page, project.title);
  await expect(page.locator('[data-guide="console-chart-uploads"]')).toBeVisible();
  await expectNoViolations(page);
  await page.locator('[data-guide="console-chart-uploads"]').getByRole("slider").focus();
  await page.keyboard.press("ArrowLeft");
  await page.getByRole("button", { name: "Show as table" }).first().click();
  await expectNoViolations(page);
  for (const tab of ["Members", "Processors and jobs", "Audit log"]) {
    await page.getByRole("tab", { name: tab }).click();
    await expect(page.getByRole("tabpanel")).toBeVisible();
    await expectNoViolations(page);
  }

  await page.getByRole("button", { name: "Quotas" }).click();
  await expect(page.getByRole("dialog", { name: "Change quotas" })).toBeVisible();
  await expectNoViolations(page);
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("alertdialog", { name: "Delete this project?" })).toBeVisible();
  await expectNoViolations(page);
  await page.getByRole("button", { name: "Cancel" }).click();

  await page
    .getByRole("region", { name: "Console sections" })
    .getByRole("link", { name: "Status" })
    .click();
  await expect(page.locator('[data-guide="console-health-status"]')).toBeVisible();
  await expect(page.locator('[data-guide="console-activity-online"]')).toBeVisible();
  await expectNoViolations(page);

  await page.getByRole("button", { name: "Show the events" }).click();
  await expect(page.locator('[data-guide="console-audit-row"]').first()).toBeVisible();
  await expectNoViolations(page);
});

test("a database disk that fills up needs attention", async ({ page }) => {
  await signInAsSuperadmin(page);
  await page.route("**/v1/admin/health", async (route) => {
    const response = await route.fetch();
    const disk = { status: "low", freeBytes: 128 * 2 ** 30, totalBytes: 914 * 2 ** 30 };
    await route.fulfill({ response, json: { ...(await response.json()), disk } });
  });
  await page.goto("/admin");
  await expect(page.locator('[data-guide="console-overview-attention"]')).toContainText(
    "Database disk filling up: 14% free",
  );
  await page.goto("/admin/status");
  const disk = page.locator('[data-guide="console-health-disk"]');
  await expect(disk).toContainText("Low space");
  await expect(disk).toContainText("128 GiB free of 914 GiB (14%)");
  await expectNoViolations(page);
});

test("a superadmin creates a project for a first admin they name", async ({ page }) => {
  await signInAsSuperadmin(page);
  await page.goto("/admin/projects");
  await page.locator('[data-guide="console-new-project"]').click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  const title = `E2E created ${letters()}`;
  const admin = uniqueEmail("first-admin");
  await dialog.getByRole("textbox", { name: "Project title" }).fill(title);
  await expect(dialog.getByRole("textbox", { name: "Slug" })).toHaveValue(
    title.toLowerCase().replaceAll(" ", "-"),
  );
  await dialog.getByRole("textbox", { name: "First admin's email" }).fill(admin);
  await dialog.getByRole("textbox", { name: "Storage quota" }).fill("10");
  await expectNoViolations(page);
  await dialog.getByRole("button", { name: "Create and invite" }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("searchbox").fill(title);
  await expect(page.getByRole("link", { name: title })).toBeVisible();
  expect(await readMail(admin, /^Set up your project /)).toContain(title);
});

test("quotas change from the console", async ({ page }) => {
  const project = await FreshProject.create("quotas");
  await signInAsSuperadmin(page);
  await openProject(page, project.title);
  await page.getByRole("button", { name: "Quotas" }).click();
  const dialog = page.getByRole("dialog", { name: "Change quotas" });
  await dialog.getByRole("textbox", { name: "Members" }).fill("3");
  await dialog.getByRole("button", { name: "Apply quotas" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('[data-guide="console-quotas-usage"]')).toContainText("1 of 3");
});

test("a project's end and a terms change are announced to admins by email", async ({ page }) => {
  const project = await FreshProject.create("end-notice");
  await signInAsSuperadmin(page);
  await openProject(page, project.title);
  await page.getByRole("button", { name: "Status" }).click();
  await page.getByRole("menuitem", { name: "Announce the end" }).click();
  const dialog = page.getByRole("dialog", { name: "Announce end" });
  const ends = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
  await fillDate(dialog.getByRole("group", { name: "The project ends on" }), ends);
  await expectNoViolations(page);
  await dialog.getByRole("button", { name: "Email the admins" }).click();
  await expect(page.getByText("1 admin will get the notice.")).toBeVisible();
  await expect
    .poll(async () => (await subjectsTo(project.admin.email, "Your project ends on")).length)
    .toBeGreaterThan(0);

  await page.goto("/admin/users");
  await page.getByRole("button", { name: "Announce a terms change" }).click();
  const terms = page.getByRole("dialog", { name: "Announce terms change" });
  await expect(terms).toBeVisible();
  await expectNoViolations(page);
  await terms.getByRole("button", { name: "Cancel" }).click();
});

test("non-superadmins are told the console is not theirs", async ({ page }) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await page.goto("/admin/projects");
  await expect(page.getByRole("heading", { name: "The Console is for superadmins" })).toBeVisible();
  await expect(page.locator('[data-guide="console-projects"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="nav-console"]')).toHaveCount(0);
  await page.getByRole("link", { name: "Go to the start page" }).click();
  await expect(page).toHaveURL("/");
});

// Request notices, revocation and the paged table.

/** The emails to `email` whose subject is `subject`, from Mailpit. */
async function mailCount(email: string, subject: string): Promise<number> {
  return (await subjectsTo(email, subject)).filter((found) => found === subject).length;
}

/** The subjects of the emails to `email` matching the Mailpit search `subject`. */
async function subjectsTo(email: string, subject: string): Promise<string[]> {
  const query = new URLSearchParams({ query: `to:"${email}" subject:"${subject}"` });
  const found = (await (await fetch(`${MAILPIT_API}/search?${query}`)).json()) as {
    messages: { Subject: string }[];
  };
  return found.messages.map((m) => m.Subject);
}

const unreadBadge = (page: Page) => page.locator('[data-guide="console-unread"]');

async function unreadCount(page: Page): Promise<number> {
  if (!(await unreadBadge(page).count())) return 0;
  return Number(
    (await unreadBadge(page).locator("[aria-hidden]").textContent())?.replace(/\D/g, ""),
  );
}

/** The console page of the account `email`. */
async function openUser(page: Page, email: string): Promise<void> {
  await page.goto("/admin/users");
  await page.getByRole("searchbox", { name: "Search by name or email" }).fill(email);
  await page.locator('[data-guide="console-user-row"]').getByRole("link", { name: email }).click();
  await expect(page.getByRole("heading", { name: email })).toBeVisible();
}

test("a new request raises the unread count and emails the superadmin once", async ({ page }) => {
  const root = await signInAsSuperadmin(page);
  // Earlier tests' pending requests count as unread for a new superadmin: open the inbox first.
  await page
    .getByRole("region", { name: "Console sections" })
    .getByRole("link", {
      name: "Requests",
    })
    .click();
  await expect(page.getByRole("heading", { name: "Project requests" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Email me new requests" })).toBeChecked();
  await expect(unreadBadge(page)).toHaveCount(0);
  await page.goto("/admin/projects");
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  const before = await unreadCount(page);

  const title = `E2E notice ${letters()}`;
  await submitRequest(uniqueEmail("requester"), title);
  await page.reload();
  await expect.poll(() => unreadCount(page)).toBeGreaterThan(before);
  await expect(unreadBadge(page)).toContainText(/unread request/);

  const text = await readMail(root, new RegExp(`^${NOTICE_SUBJECT}${title}$`));
  expect(text).toContain("Ada Requester (E2E Institute");
  expect(text).toContain("/admin/requests/");
  // One email, even after the worker had time to send more.
  await page.waitForTimeout(2000);
  expect(await mailCount(root, `${NOTICE_SUBJECT}${title}`)).toBe(1);

  // Opening the inbox reads it.
  await page
    .getByRole("region", { name: "Console sections" })
    .getByRole("link", {
      name: "Requests",
    })
    .click();
  await expect(page.locator('[data-guide="console-request-row"]', { hasText: title })).toHaveCount(
    1,
  );
  await expect(unreadBadge(page)).toHaveCount(0);
  await expectNoViolations(page);

  // Opting out stops the emails.
  await page.getByText("Email me new requests").click();
  await expect(page.getByRole("checkbox", { name: "Email me new requests" })).not.toBeChecked();
  const quiet = `E2E quiet ${letters()}`;
  await submitRequest(uniqueEmail("requester"), quiet);
  await page.reload();
  await expect(page.getByRole("checkbox", { name: "Email me new requests" })).not.toBeChecked();
  await page.waitForTimeout(3000);
  expect(await mailCount(root, `${NOTICE_SUBJECT}${quiet}`)).toBe(0);
});

test("signing out all of a user's sessions ends them in their browser", async ({
  page,
  browser,
}) => {
  const email = createUser(uniqueEmail());
  const user = await (await browser.newContext()).newPage();
  await signInWithOtp(user, email);
  await setUpKeys(user);

  await signInAsSuperadmin(page);
  await openUser(page, email);
  await page.getByRole("button", { name: "Sign out all sessions" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Sign out all sessions?" });
  await expectNoViolations(page);
  await dialog.getByRole("button", { name: "Sign out all sessions" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("All sessions ended.")).toBeVisible();
  // Still active: no suspension.
  await expect(page.getByRole("button", { name: "Suspend" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out all sessions" })).toBeDisabled();

  await user.reload();
  await expect(user).toHaveURL(/\/sign-in/);
  await signInWithOtp(user, email);
  await setUpKeys(user);
  await user.context().close();
});

test("a removed passkey no longer signs in", async ({ page, browser }) => {
  const email = createUser(uniqueEmail());
  const user = await (await browser.newContext()).newPage();
  await addVirtualAuthenticator(user);
  await signInWithOtp(user, email);
  await user.goto("/passkeys");
  await user.getByLabel("Name (optional)").fill("Lost laptop");
  await user.getByRole("button", { name: "Add passkey" }).click();
  await expect(user.locator('[data-guide="passkey"]')).toContainText("Lost laptop");
  await accountMenu(user, email, "Sign out");
  await expect(user).toHaveURL("/sign-in");
  await user.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(user).not.toHaveURL(/\/sign-in/);

  await signInAsSuperadmin(page);
  await openUser(page, email);
  await page.getByRole("tab", { name: "Passkeys" }).click();
  await page.getByRole("button", { name: "Remove Lost laptop" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Remove this passkey?" });
  await expectNoViolations(page);
  await dialog.getByRole("button", { name: "Remove passkey" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("No passkeys.")).toBeVisible();

  // The session it opened ended, and it is refused at sign-in.
  await user.reload();
  await expect(user).toHaveURL(/\/sign-in/);
  await user.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(user.getByText("Passkey not accepted. Try again.")).toBeVisible();
  await expect(user).toHaveURL(/\/sign-in/);
  await user.context().close();
});

test("an account never used is deleted, one that signed in is not", async ({ page, browser }) => {
  const mistaken = createUser(uniqueEmail());
  const used = createUser(uniqueEmail());
  const user = await (await browser.newContext()).newPage();
  await signInWithOtp(user, used);
  await user.context().close();

  await signInAsSuperadmin(page);
  await openUser(page, used);
  await expect(page.getByRole("button", { name: "Delete account" })).toBeDisabled();
  await expect(page.getByText(/Suspend instead/)).toBeVisible();

  await openUser(page, mistaken);
  await page.getByRole("button", { name: "Delete account" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Delete this account?" });
  await expect(dialog).toContainText(mistaken);
  await expectNoViolations(page);
  await dialog.getByRole("button", { name: "Delete account" }).click();
  await expect(page.getByText("Account deleted.")).toBeVisible();
  await expect(page).toHaveURL("/admin/users");
  await page.getByRole("searchbox", { name: "Search by name or email" }).fill(mistaken);
  await expect(page.getByText("No accounts match.")).toBeVisible();

  // The instance chain records it.
  await page.goto("/admin/audit");
  await expect(
    page.locator('[data-guide="console-audit-row"]', { hasText: "Account deleted" }).first(),
  ).toBeVisible();
});

test("the projects table pages on the server", async ({ page }) => {
  await signInAsSuperadmin(page);
  await page.goto("/admin/projects");
  await expect(page.locator('[data-guide="console-project-row"]').first()).toBeVisible();
  const range = page.getByText(/^\d[\d,]*–\d[\d,]* of [\d,]+ projects?$/);
  await expect(range).toBeVisible();
  const total = Number((await range.textContent())?.split(" of ")[1]?.replace(/\D/g, ""));
  const rows = page.locator('[data-guide="console-project-row"]');
  await expect(rows).toHaveCount(Math.min(total, 25));
  if (total > 25) {
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText(/^26–/)).toBeVisible();
    await page.getByRole("button", { name: "Previous" }).click();
    await expect(page.getByText(/^1–/)).toBeVisible();
  }
  // Another size starts again from the first page.
  await page.getByRole("button", { name: /Rows per page/ }).click();
  await page.getByRole("option", { name: "100" }).click();
  await expect(rows).toHaveCount(Math.min(total, 100));
  // Sorting asks the server again, from the first page.
  await page.getByRole("columnheader", { name: "Storage" }).click();
  await expect(page.getByRole("columnheader", { name: "Storage" })).toHaveAttribute(
    "aria-sort",
    "ascending",
  );
  await expect(page.getByText(/^1–/)).toBeVisible();
});

test("a scheduled maintenance window shows every user a banner until it is cancelled", async ({
  page,
  browser,
}) => {
  await signInAsSuperadmin(page);
  await page.goto("/admin/maintenance");
  const form = page.locator('[data-guide="console-maintenance-schedule"]');
  await expect(form).toBeVisible();
  // Within the banner's 24 hours but far enough to be dismissible, so other tests running
  // meanwhile are not held up.
  const at = new Date(Date.now() + 23 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const local = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:00`;
  await fillDate(form.locator('[data-guide="console-maintenance-start"]'), local);
  await form.getByLabel("Reason").fill("E2E rehearsal");
  await form.getByLabel("Note for users").fill("Uploads pause.");
  await form.getByRole("button", { name: "Schedule", exact: true }).click();

  const open = page.locator('[data-guide="console-maintenance-open"]');
  await expect(open).toContainText("E2E rehearsal");
  await expect(open.locator('[data-guide="console-maintenance-state"]')).toHaveText("Scheduled");
  const banner = page.locator('[data-guide="maintenance-banner"]');
  await expect(banner).toHaveAttribute("data-state", "scheduled");
  await expect(banner).toContainText(/Maintenance (today|tomorrow|on \w+day).*~10 minutes/);
  await expect(banner).toContainText("Uploads pause.");

  // Someone signed out sees it too.
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto("/sign-in");
  const theirs = visitor.locator('[data-guide="maintenance-banner"]');
  await expect(theirs).toHaveAttribute("data-state", "scheduled");
  await expect(visitor.getByRole("heading", { name: "Sign in" })).toBeVisible();
  // Dismissed for this tab.
  await theirs.getByRole("button", { name: "Dismiss" }).click();
  await expect(theirs).toHaveAttribute("data-state", "none");

  await open.getByRole("button", { name: "Cancel window" }).click();
  const dialog = page.getByRole("dialog", { name: "Cancel this window?" });
  await dialog.getByRole("button", { name: "Cancel window" }).click();
  await expect(dialog).toBeHidden();
  await expect(form).toBeVisible();
  await expect(banner).toHaveAttribute("data-state", "none");
  await expect(
    page
      .locator(
        '[data-guide="console-maintenance-history"] [data-guide="console-maintenance-state"]',
      )
      .first(),
  ).toHaveText("Cancelled");
  await expectNoViolations(page);
});
