import { type Browser, expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  appCode,
  expectLegalLinks,
  letters,
  readMail,
  readOtp,
  setUpKeys,
  setUpSecondStep,
  signInAsSuperadmin,
  signInWithOtp,
  submitRequest,
  uniqueEmail,
} from "./helpers.ts";

// The public request form, the console's requests inbox and its users pages. Every
// person has a browser context of their own; requests and accounts are fresh per test.

async function newPage(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

/** A link of the console's section nav (pages also link back to their section), by the start of
 * its name: "Users" is not "Live users", and "Requests" may carry its unread count. */
const consoleNav = (page: Page, name: string) =>
  page
    .getByRole("region", { name: "Console sections" })
    .getByRole("link", { name: new RegExp(`^${name}\\b`) });

/** The inbox filtered down to `title`, then that request's page. */
async function openRequest(page: Page, title: string): Promise<void> {
  await consoleNav(page, "Requests").click();
  await page.getByRole("searchbox", { name: "Filter by title, name or email" }).fill(title);
  const row = page.locator('[data-guide="console-request-row"]', { hasText: title });
  await expect(row).toHaveCount(1);
  await row.getByRole("link", { name: title }).click();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
}

const requestStatus = (page: Page) =>
  page.locator('[data-guide="console-request"] [data-guide="request-status"]');

test("a request is approved and its requester sets the project up", async ({ browser, page }) => {
  test.setTimeout(150_000);
  const email = uniqueEmail("requester");
  const title = `E2E request ${letters()}`;

  // The public form, signed out.
  const requester = await newPage(browser);
  await requester.goto("/sign-in");
  await requester.getByRole("link", { name: "Request a project" }).click();
  await expect(requester).toHaveURL("/request");
  await expect(requester.getByRole("heading", { name: "Request a project" })).toBeVisible();
  await expectNoViolations(requester);

  await requester.getByRole("textbox", { name: "Your name" }).fill("Ada Requester");
  await requester.getByRole("textbox", { name: "Institution" }).fill("E2E Institute");
  await requester.getByRole("textbox", { name: "Email" }).fill(email);
  await requester.getByRole("textbox", { name: "Project title" }).fill(title);
  await requester
    .getByRole("textbox", { name: "Project summary" })
    .fill("Segment liver lesions on synthetic CT.");
  const modalities = requester.locator('[data-guide="request-modalities"]');
  // React Aria checkboxes and radios: the label takes the click for the hidden input.
  await modalities.getByText("CT", { exact: true }).click();
  await modalities.getByText("MR", { exact: true }).click();
  await expect(requester.getByRole("checkbox", { name: "MR" })).toBeChecked();
  await requester.getByRole("textbox", { name: "Other modalities or formats" }).fill("Ultrasound");
  await requester.getByRole("textbox", { name: "Estimated data volume" }).fill("40 patients");
  await requester.getByRole("textbox", { name: "Number of readers" }).fill("3");
  await requester.locator('[data-guide="request-ethics"]').getByText("Under review").click();
  await requester.getByRole("textbox", { name: "Expected duration" }).fill("18 months");
  await requester
    .locator('[data-guide="request-support"]')
    .getByText("A project hosted on this instance")
    .click();
  await expect(requester.locator('[data-guide="request-responsibility"]')).toContainText(
    "responsible for their data",
  );
  // Next to it: sending accepts the terms of use; both legal texts are linked.
  const terms = requester.locator('[data-guide="request-terms"]');
  await expect(terms).toContainText("Sending accepts the terms of use");
  await expectLegalLinks(terms);
  await expectLegalLinks(requester.locator("footer"));
  await expectNoViolations(requester);

  const asked = new Date(Date.now() - 1000);
  await requester.getByRole("button", { name: "Verify email and send" }).click();
  await expect(requester.getByText(`Code sent to ${email}`)).toBeVisible();
  await expectNoViolations(requester);
  await requester.getByRole("textbox", { name: "Code" }).fill(await readOtp(email, asked));
  await expect(requester.getByRole("heading", { name: "Request sent" })).toBeVisible();
  await expect(requester.locator('[data-guide="request-sent"]')).toContainText(email);
  await expectNoViolations(requester);
  // The receipt survives a reload; the requester also gets a copy by email.
  await requester.reload();
  await expect(requester.getByRole("heading", { name: "Request sent" })).toBeVisible();
  expect(await readMail(email, /^Request received: /, asked)).toContain(title);

  // The superadmin finds it in the inbox and approves it.
  await signInAsSuperadmin(page);
  await consoleNav(page, "Requests").click();
  await expect(page.getByRole("heading", { name: "Project requests" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Filter by title, name or email" }).fill(title);
  await expect(page.locator('[data-guide="console-request-row"]')).toHaveCount(1);
  await expectNoViolations(page);
  await openRequest(page, title);
  await expect(requestStatus(page)).toHaveText("Pending");
  await expect(page.locator('[data-guide="console-request-email"]')).toHaveText(email);
  await expect(page.locator('[data-guide="console-request"]')).toContainText("CT, MR, Ultrasound");
  await expectNoViolations(page);

  await page.getByRole("button", { name: "Approve" }).click();
  const dialog = page.getByRole("dialog", { name: "Approve this request?" });
  const slug = title.toLowerCase().replaceAll(" ", "-");
  await expect(dialog.getByRole("textbox", { name: "Slug" })).toHaveValue(slug);
  await expect(dialog.getByRole("textbox", { name: "Project title" })).toHaveValue(title);
  // No storage default: the operator sets what was agreed.
  await dialog.getByRole("textbox", { name: "Storage quota" }).fill("100");
  await expectNoViolations(page);
  await dialog.getByRole("button", { name: "Approve and invite" }).click();
  await expect(dialog).toBeHidden();
  await expect(requestStatus(page)).toHaveText("Approved");
  await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await page.getByRole("link", { name: "Open in the console" }).click();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await expect(
    page.locator('[data-guide="console-project"] [data-guide="project-status"]'),
  ).toHaveText("Active");
  // Nobody asked the superadmin to change it: server-encrypted, so set up by the server already.
  await expect(
    page.locator('[data-guide="console-project"] [data-guide="project-encryption"]'),
  ).toHaveText("Server encrypted");

  // The requester is invited, signs in, sets up keys and opens the wizard.
  const invitation = await readMail(email, /^Set up your project /, asked);
  expect(invitation).toContain(title);
  await signInWithOtp(requester, email);
  await setUpKeys(requester);
  const card = requester.locator('[data-guide="project-card"]').filter({ hasText: title });
  await card.locator('[data-guide="project-setup"]').click();
  await expect(requester.getByRole("heading", { name: `Set up ${title}` })).toBeVisible();
  await requester.context().close();
});

test("asking for details and declining email the requester", async ({ page }) => {
  test.setTimeout(120_000);
  const email = uniqueEmail("requester");
  const title = `E2E decline ${letters()}`;
  await submitRequest(email, title);
  await signInAsSuperadmin(page);
  await openRequest(page, title);

  const before = new Date(Date.now() - 1000);
  await page.getByRole("button", { name: "Ask for details" }).click();
  const ask = page.getByRole("dialog", { name: "Ask for details" });
  await expect(ask.getByRole("button", { name: "Send message" })).toBeDisabled();
  await ask.getByRole("textbox", { name: "Message" }).fill("How many sites take part?");
  await expectNoViolations(page);
  await ask.getByRole("button", { name: "Send message" }).click();
  await expect(ask).toBeHidden();
  await expect(requestStatus(page)).toHaveText("Details requested");
  await expect(page.locator('[data-guide="console-request"]')).toContainText(
    "How many sites take part?",
  );
  expect(await readMail(email, /^More details needed: /, before)).toContain(
    "How many sites take part?",
  );

  await page.getByRole("button", { name: "Decline" }).click();
  const decline = page.getByRole("alertdialog", { name: "Decline this request?" });
  await decline.getByRole("textbox", { name: "Message (optional)" }).fill("Out of scope.");
  await expectNoViolations(page);
  await decline.getByRole("button", { name: "Decline request" }).click();
  await expect(decline).toBeHidden();
  await expect(requestStatus(page)).toHaveText("Declined");
  await expect(page.locator('[data-guide="console-request-actions"]')).toHaveCount(0);
  expect(await readMail(email, /^Project request declined: /, before)).toContain("Out of scope.");

  // Closed requests leave the default (open) view.
  await consoleNav(page, "Requests").click();
  await page.getByRole("searchbox", { name: "Filter by title, name or email" }).fill(title);
  await expect(page.getByText("No requests match.")).toBeVisible();
  await page.getByRole("button", { name: /Show$/ }).click();
  await page.getByRole("option", { name: "Declined" }).click();
  await expect(page.locator('[data-guide="console-request-row"]', { hasText: title })).toHaveCount(
    1,
  );
});

test("a superadmin suspends, reinstates and resets an account", async ({ page }) => {
  test.setTimeout(150_000);
  const project = await FreshProject.create("users");
  const { email, session } = project.admin;
  const superadmin = await signInAsSuperadmin(page);
  await page.goto("/account/security");
  await page.locator('[data-guide="second-step-set-up"]').click();
  const { secret } = await setUpSecondStep(page);

  await page.goto("/admin");
  await consoleNav(page, "Users").click();
  await expect(page.getByRole("heading", { name: "Users" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search by name or email" }).fill(email);
  const row = page.locator('[data-guide="console-user-row"]');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Set up");
  await expectNoViolations(page);
  await row.getByRole("link", { name: email }).click();
  await expect(page.getByRole("heading", { name: email })).toBeVisible();
  // Which identity the keys are on stays behind Details, for verification.
  await page.locator('[data-guide="console-user-details"] summary').click();
  await expect(page.locator('[data-guide="console-user-details"]')).toContainText("Identity 1");
  const status = page.locator('[data-guide="console-user"] [data-guide="user-status"]');
  await expect(status).toHaveText("Active");
  await expect(page.locator('[data-guide="console-user-project"]')).toContainText(project.title);
  await expectNoViolations(page);
  await page.getByRole("tab", { name: "Sign-in history" }).click();
  await expect(page.locator('[data-guide="console-user-session"]').first()).toBeVisible();
  await expectNoViolations(page);

  // Suspension ends the account's sessions; reinstating lets it sign in again.
  await page.getByRole("button", { name: "Suspend" }).click();
  const suspend = page.getByRole("alertdialog", { name: "Suspend this account?" });
  await expectNoViolations(page);
  await suspend.getByRole("button", { name: "Suspend account" }).click();
  await expect(suspend).toBeHidden();
  await expect(status).toHaveText("Suspended");
  expect((await session.api.GET("/v1/me")).response.status).toBe(401);
  await page.getByRole("button", { name: "Reinstate" }).click();
  await page
    .getByRole("dialog", { name: "Reinstate this account?" })
    .getByRole("button", { name: "Reinstate account" })
    .click();
  await expect(status).toHaveText("Active");

  // Another superadmin, then not: the account's email-code session is one at once, and the
  // console names both changes.
  await session.signIn(email); // the suspension ended its session
  const role = page.locator('[data-guide="console-user-superadmin"]');
  await role.click();
  const grant = page.getByRole("alertdialog", { name: "Make superadmin?" });
  await expectNoViolations(page);
  // The email typed, then a code from the superadmin's own authenticator app confirms.
  await expect(grant.getByRole("button", { name: "Make superadmin" })).toBeDisabled();
  await grant.getByRole("textbox", { name: "Type the account's email" }).fill(email);
  await grant.getByRole("button", { name: "Make superadmin" }).click();
  await page.locator('[data-guide="step-up"] input').fill(appCode(secret));
  await expect(grant).toBeHidden();
  await expect(role).toHaveText("Remove superadmin");
  expect((await session.api.GET("/v1/me")).data?.isSuperadmin).toBe(true);
  await role.click();
  await page
    .getByRole("alertdialog", { name: "Remove superadmin?" })
    .getByRole("button", { name: "Remove superadmin" })
    .click();
  await expect(role).toHaveText("Make superadmin");

  // The identity reset explains the re-share, then the membership waits for the key.
  await page.getByRole("button", { name: "Reset identity" }).click();
  const reset = page.getByRole("alertdialog", { name: "Reset identity?" });
  await expect(reset.locator('[data-guide="console-reset-reshare"]')).toContainText(
    "1 end-to-end encrypted project waits for one of its admins to let them back in.",
  );
  await expectNoViolations(page);
  // The project's only admin: nobody could confirm the new keys, so the reset is refused.
  await reset.getByRole("button", { name: "Reset identity" }).click();
  await expect(reset.getByRole("alert")).toContainText("Sole admin of a project");
  await project.admit(await Account.create(uniqueEmail("users-admin2")), "admin");
  await reset.getByRole("button", { name: "Reset identity" }).click();
  await expect(reset).toBeHidden();
  await expect(page.locator('[data-guide="console-user-keys"]')).toHaveText("Not set up");
  await page.getByRole("tab", { name: "Projects" }).click();
  await expect(page.locator('[data-guide="console-user-project"]')).toContainText(
    "Waiting for the key",
  );
  await expect(page.getByRole("button", { name: "Reset identity" })).toBeDisabled();

  // A superadmin cannot act on their own account here.
  await consoleNav(page, "Users").click();
  await page.getByRole("searchbox", { name: "Search by name or email" }).fill(superadmin);
  await page
    .locator('[data-guide="console-user-row"]')
    .getByRole("link", { name: superadmin })
    .click();
  await expect(page.locator('[data-guide="console-user-own"]')).toBeVisible();
  await expect(page.locator('[data-guide="console-user-actions"]')).toHaveCount(0);
});

test("an instance that takes no requests hides the form", async ({ page }) => {
  // The server answers `projectRequests: false` when YGG_PROJECT_REQUESTS is off (pytest covers
  // the server side); here the app's reaction to it.
  await page.route("**/v1/instance", (route) =>
    route.fulfill({ json: { projectRequests: false, termsUrl: null, privacyUrl: null } }),
  );
  await page.goto("/sign-in");
  await expect(page.getByRole("button", { name: "Email me a code", exact: true })).toBeVisible();
  await expect(page.locator('[data-guide="sign-in-request"]')).toHaveCount(0);
  // Without a landing site (YGG_SITE_URL unset) there are no legal texts to link.
  await expect(page.locator('[data-guide="legal-links"]')).toHaveCount(0);
  await page.goto("/request");
  await expect(page.getByRole("heading", { name: "No project requests here" })).toBeVisible();
  await expect(page.locator('[data-guide="request-form"]')).toHaveCount(0);
  await expectNoViolations(page);
});
