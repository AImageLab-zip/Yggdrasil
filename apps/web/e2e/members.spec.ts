import { type Browser, expect, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { expectNoViolations } from "./axe.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  openOtherWays,
  operatorSql,
  readMail,
  setUpKeys,
  signInAsSuperadmin,
  signInWithDevice,
  signInWithOtp,
  uniqueEmail,
  unlockScreen,
  unlockWithDeviceKey,
  yggAdmin,
} from "./helpers.ts";

// Admins manage members of fresh projects (`fresh.ts`); every person has a browser context of
// their own, as on separate machines.

const SAFETY_CODE = /^\d{5}( \d{5}){5}$/;

async function newPage(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

/** The project's admin, signed in on a trusted browser so that a reload unlocks again. */
async function adminPage(browser: Browser, project: FreshProject): Promise<Page> {
  const page = await newPage(browser);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  return page;
}

async function openMembers(page: Page, project: FreshProject): Promise<void> {
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-members"]').click();
  await expect(page.getByRole("heading", { name: "People", level: 1 })).toBeVisible();
  await expect(page.getByRole("grid", { name: "People in the project" })).toBeVisible();
}

const memberRow = (page: Page, email: string) =>
  page
    .getByRole("grid", { name: "People in the project" })
    .getByRole("row")
    .filter({ hasText: email });

/**
 * Proof that a member holds the key: the app decrypts the project's protocol on the overview
 * (project secrets are for admins).
 */
async function expectKey(page: Page, project: FreshProject): Promise<void> {
  await page.getByRole("link", { name: project.title }).click();
  await expect(page.locator('[data-guide="project-protocol"]')).toContainText(project.protocol);
}

test("an invitee gets the key from the admin's app when it opens", async ({ browser }) => {
  test.slow();
  const project = await FreshProject.create("invite");
  const admin = await adminPage(browser, project);
  await openMembers(admin, project);
  // One admin holds the key of this keyed project: it is not active yet.
  await expect(admin.locator('[data-guide="two-admins"]')).toContainText("(1 now)");
  await expectNoViolations(admin);

  const email = uniqueEmail("invitee");
  await admin.getByRole("button", { name: "Invite people" }).click();
  const dialog = admin.getByRole("form", { name: "Invite people" });
  await dialog.getByRole("textbox", { name: "Emails" }).fill(email);
  await dialog.getByRole("button", { name: /Role$/ }).click();
  await admin.getByRole("option", { name: "Admin" }).click();
  await expectNoViolations(admin);
  await dialog.getByRole("button", { name: "Send invitation" }).click();
  await expect(dialog).toBeHidden();
  await expect(memberRow(admin, email)).toContainText("Invited");

  // No admin's app is open: the invitee sets up keys and waits; the admin's safety code is on
  // the invitation.
  await admin.goto("about:blank");
  const invitee = await newPage(browser);
  await signInWithOtp(invitee, email);
  await setUpKeys(invitee);
  const invitation = invitee
    .locator('[data-guide="invitation"]')
    .filter({ hasText: project.title });
  await expect(invitation).toContainText("Waiting for access");
  const code = invitation
    .locator('[data-guide="invitation-safety-code"]')
    .filter({ hasText: project.admin.email });
  await expect(code.locator(".font-mono")).toHaveText(SAFETY_CODE);

  // The emailed link says the same: invited, waiting for an admin, named here.
  await invitee.goto(`/projects/${project.id}`);
  const waiting = invitee.locator('[data-guide="project-waiting"]');
  await expect(
    waiting.getByRole("heading", { name: `Waiting for access to ${project.title}` }),
  ).toBeVisible();
  await expect(waiting).toContainText(`Admins who can let you in: ${project.admin.email}`);
  await waiting.getByText("An admin is calling you?").click();
  await expect(waiting.locator(".font-mono")).toHaveText(SAFETY_CODE);
  await expectNoViolations(invitee);

  // The admin's app opens again and shares the key: two admins hold it, the project is active.
  await admin.goto(`/projects/${project.id}/members`);
  await expect(memberRow(admin, email)).toContainText("Has access");
  await expect(admin.locator('[data-guide="project-status"]')).toHaveText("Active");
  await expect(admin.locator('[data-guide="two-admins"]')).toHaveCount(0);

  // The page the invitee waits on opens the project by itself.
  await expect(invitee.locator('[data-guide="project-protocol"]')).toContainText(project.protocol, {
    timeout: 30_000,
  });
});

test("an open admin's app lets in a person with an account, and their emailed link opens", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const project = await FreshProject.create("email-link");
  // The invitee has an account with keys already; so has a second one, invited later.
  const people = [
    await Account.create(uniqueEmail("known")),
    await Account.create(uniqueEmail("known")),
  ];
  const admin = await adminPage(browser, project);
  await openMembers(admin, project);

  for (const person of people) {
    await admin.getByRole("button", { name: "Invite people" }).click();
    const dialog = admin.getByRole("form", { name: "Invite people" });
    await dialog.getByRole("textbox", { name: "Emails" }).fill(person.email);
    await dialog.getByRole("button", { name: "Send invitation" }).click();
    await expect(dialog).toBeHidden();

    // In another browser, the link of the email they get opens the project: the admin did
    // nothing more.
    const mail = await readMail(person.email, new RegExp(project.title));
    const link = mail.match(/https?:\/\/\S+\/projects\/[0-9a-f-]{36}/)?.[0];
    expect(link).toBe(`${new URL(admin.url()).origin}/projects/${project.id}`);
    const invitee = await newPage(browser);
    await signInWithDevice(invitee, person.email, person.device);
    await invitee.goto(link ?? "");
    await expect(invitee.locator('[data-guide="project-protocol"]')).toContainText(
      project.protocol,
      { timeout: 30_000 },
    );
    await expect(memberRow(admin, person.email)).toContainText("Has access");
    await invitee.context().close();
  }

  // Someone invited from elsewhere while this app stays open gets in within a minute.
  const later = await Account.create(uniqueEmail("later"));
  await project.invite(later.email, "annotator");
  const waiting = await newPage(browser);
  await signInWithDevice(waiting, later.email, later.device);
  await waiting.goto(`/projects/${project.id}`);
  await expect(waiting.locator('[data-guide="project-protocol"]')).toContainText(project.protocol, {
    timeout: 80_000,
  });
});

/** Starts over on a new browser: the person forgot the password and has nothing else left. */
async function startOver(browser: Browser, email: string): Promise<{ page: Page; asked: string }> {
  const page = await newPage(browser);
  await signInWithOtp(page, email);
  await openOtherWays(page);
  await page.getByRole("button", { name: "I lost them: start over" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Start over?" });
  // Once the projects are read: what follows depends on them.
  await expect(confirm.getByRole("button", { name: "Start over" })).toBeEnabled();
  const asked = (await confirm.textContent()) ?? "";
  await confirm.getByRole("button", { name: "Start over" }).click();
  // An admin's second step comes before the app, which then asks for the new data password.
  const later = page.locator('[data-guide="second-step-later"]');
  const newPassword = page.locator('[data-guide="password-first"]');
  await expect(later.or(newPassword)).toBeVisible({ timeout: 30_000 });
  if (await later.isVisible()) await later.click();
  await setUpKeys(page, "a new data password");
  return { page, asked };
}

test("a server-encrypted project: once an admin opened the app, nobody waits for anyone", async ({
  browser,
}) => {
  test.slow();
  // Keyed by its admin, as every open project before YGG1 1.16: the server is no admin yet.
  const project = await FreshProject.create("server-held", { open: true, legacy: true });
  const read = async () =>
    ok(
      await project.admin.session.api.GET("/v1/projects/{project_id}", {
        params: { path: { project_id: project.id } },
      }),
      "reading the project",
    );
  const early = uniqueEmail("new-admin");
  await project.invite(early, "admin");
  const waiting = await newPage(browser);
  await signInWithOtp(waiting, early);
  await setUpKeys(waiting);
  await waiting.goto(`/projects/${project.id}`);
  const state = waiting.locator('[data-guide="project-waiting"]');
  await expect(state).toContainText("Your access is being set up");
  await expect(state).not.toContainText(/admin|numbers|your key/i);
  expect((await read()).serverAdmin).toBe(false);

  // The admin's app opens on Home, and that is all: whoever waited is in, nothing is shown.
  const admin = await adminPage(browser, project);
  await expect(waiting.locator('[data-guide="project-protocol"]')).toContainText(project.protocol, {
    timeout: 30_000,
  });
  expect((await read()).serverAdmin).toBe(true);
  await expect(admin.getByRole("alertdialog")).toHaveCount(0);

  // People speaks of no numbers, no admin's app, no second admin.
  await openMembers(admin, project);
  await expect(memberRow(admin, early)).toContainText("Has access");
  await expect(admin.getByRole("main")).not.toContainText(/numbers|has the app open|two admins/i);
  await expectNoViolations(admin);
  await memberRow(admin, early)
    .getByRole("button", { name: /^Actions for/ })
    .click();
  await expect(admin.getByRole("menuitem", { name: "Remove" })).toBeVisible();
  await expect(admin.getByRole("menuitem", { name: "Numbers to compare" })).toHaveCount(0);
  await admin.context().close();

  // With no admin's app open: a new admin signs up and is in, by one email.
  const later = uniqueEmail("later-admin");
  await project.invite(later, "admin");
  const mail = await readMail(later, new RegExp(project.title));
  expect(mail).toContain("with this email address and it opens");
  expect(mail).not.toMatch(/let you in|numbers/);
  const person = await newPage(browser);
  await signInWithOtp(person, later);
  await setUpKeys(person);
  await expectKey(person, project);

  // An annotator forgets the password and has nothing else left: in again at once.
  const reader = uniqueEmail("reader");
  await project.invite(reader, "annotator");
  const annotator = await newPage(browser);
  await signInWithOtp(annotator, reader);
  await setUpKeys(annotator);
  await expectKey(annotator, project);
  const { page: phone, asked } = await startOver(browser, reader);
  expect(asked).toContain("your projects open again");
  expect(asked).not.toMatch(/admin|call/i);
  await expectKey(phone, project);
});

test("an admin of a server-encrypted project who starts over waits for a person, never for good", async ({
  browser,
}) => {
  test.slow();
  const project = await FreshProject.create("sole-admin", { open: true });
  const admin = await adminPage(browser, project);
  await openMembers(admin, project);
  await expect(admin.locator('[data-guide="people-sole-admin"]')).toHaveCount(0);
  await admin.context().close();

  // The email code alone does not make anyone an admin again: one plain line says who can.
  const { page, asked } = await startOver(browser, project.admin.email);
  expect(asked).toContain(`You are an admin of ${project.title}`);
  await page.goto(`/projects/${project.id}`);
  const waiting = page.locator('[data-guide="project-waiting"]');
  await expect(waiting).toContainText("has to let you back in");
  await expect(waiting).not.toContainText(/number|key/i);
  await expectNoViolations(page);

  // The project has no other admin: a superadmin lets them in, with one press.
  operatorSql(
    "UPDATE users SET second_step_at = now(), second_step_proven = false WHERE email = %s",
    [project.admin.email],
  );
  const operator = await newPage(browser);
  await signInAsSuperadmin(operator);
  await operator.goto(`/admin/projects/${project.id}?tab=members`);
  const row = operator.locator('[data-guide="console-started-over"]');
  await expect(row).toContainText("Make sure it was them");
  // A second step turned on meanwhile is shown, and is not confirmed with it.
  const step = operator.locator('[data-guide="console-step-unproven"]');
  await expect(step).toContainText(/Second sign-in step on since .+, to be confirmed/);
  await expectNoViolations(operator);
  await row.getByRole("button", { name: "Let back in" }).click();
  await expect(row).toHaveCount(0);
  await expect(step).toBeVisible();
  const mail = await readMail(project.admin.email, /^You can open .* again$/);
  expect(mail).toContain("An operator let you back in");
  // The page they wait on opens by itself.
  await expect(page.locator('[data-guide="project-protocol"]')).toContainText(project.protocol, {
    timeout: 30_000,
  });
  await page.locator('[data-guide="project-members"]').click();
  const invitee = uniqueEmail("invitee");
  await page.getByRole("button", { name: "Invite people" }).click();
  const dialog = page.getByRole("form", { name: "Invite people" });
  await expect(dialog).toContainText("They sign in with this address and the project opens.");
  await dialog.getByRole("textbox", { name: "Emails" }).fill(invitee);
  await dialog.getByRole("button", { name: "Send invitation" }).click();
  await expect(dialog).toBeHidden();
  await expect(memberRow(page, invitee)).toContainText("Invited");
});

test("the page of a project one is not in says nothing about it, but with which account", async ({
  browser,
}) => {
  const project = await FreshProject.create("not-in");
  const stranger = await Account.create(uniqueEmail("stranger"));
  const page = await newPage(browser);
  await signInWithDevice(page, stranger.email, stranger.device);
  await page.goto(`/projects/${project.id}`);
  const state = page.locator('[data-guide="project-not-found"]');
  await expect(state).toContainText("It does not exist, or you are not in it.");
  await expect(state).toContainText(`You are signed in as ${stranger.email}.`);
  await expect(page.getByText(project.title)).toHaveCount(0);
  await expectNoViolations(page);
});

test("another admin lets an admin who started over back in, with nothing to compare", async ({
  browser,
}) => {
  test.slow();
  const project = await FreshProject.create("two-admins", { open: true });
  const admin = await adminPage(browser, project);
  await openMembers(admin, project);
  const email = uniqueEmail("second");
  await project.invite(email, "admin");
  const second = await newPage(browser);
  await signInWithOtp(second, email);
  await setUpKeys(second);
  await expectKey(second, project);
  const { page } = await startOver(browser, email);

  await admin.reload();
  const item = admin.locator('[data-guide="needs-you-item"]');
  await expect(item).toContainText("Let them back in if you know it was them.");
  await expectNoViolations(admin);
  await item.getByRole("button", { name: "Let back in" }).click();
  const dialog = admin.getByRole("dialog", { name: /back in\?$/ });
  await expect(dialog).not.toContainText(/number|digit|key/i);
  await dialog.getByRole("button", { name: "Let back in" }).click();
  await expect(dialog).toBeHidden();
  await expect(memberRow(admin, email)).toContainText("Has access");
  await page.goto("/");
  await expectKey(page, project);
});

test("a changed key waits for the admin to confirm the safety code", async ({ browser }) => {
  // Two people, a reset and three accessibility scans: over a minute on a loaded CI runner.
  test.slow();
  const project = await FreshProject.create("reset");
  const email = uniqueEmail("member");
  await project.invite(email, "annotator");
  const member = await newPage(browser);
  await signInWithOtp(member, email);
  await setUpKeys(member);

  // The admin's app admits the never-seen keys on open.
  const admin = await adminPage(browser, project);
  await openMembers(admin, project);
  await expect(memberRow(admin, email)).toContainText("Has access");

  // A superadmin resets the member's identity, which ends their sessions; signed in again,
  // they set up new keys.
  yggAdmin("reset-identity", email);
  await member.reload();
  await expect(member).toHaveURL(/\/sign-in/);
  await signInWithOtp(member, email);
  await setUpKeys(member);
  const invitation = member.locator('[data-guide="invitation"]').filter({ hasText: project.title });
  await expect(invitation).toContainText("Waiting for access");
  // The project safety code, once the browser verified and pinned the project's log.
  const shown = invitation.locator('[data-guide="invitation-safety-code"] .font-mono');
  await expect(shown).toHaveText(SAFETY_CODE);
  const theirCode = await shown.textContent();

  // Opening the app again shares nothing: the new key needs a confirmation.
  await admin.reload();
  const row = memberRow(admin, email);
  await expect(row.locator('[data-guide="member-needs-confirmation"]')).toBeVisible();
  await member.reload();
  await expect(invitation).toContainText("Waiting for access");

  // Home lists it for the admin as the one thing to confirm, and leads to People.
  await admin.goto("/");
  const need = admin.locator(`[data-guide="needs-keys"][data-project="${project.id}"]`);
  await expect(need).toContainText("Confirm it's really");
  await need.getByRole("link", { name: "Confirm" }).click();
  await expect(row.locator('[data-guide="member-needs-confirmation"]')).toBeVisible();

  await row.getByRole("button", { name: "Confirm it's them" }).click();
  const dialog = admin.getByRole("dialog", { name: /^Confirm it's really / });
  await expect(dialog.locator('[data-guide="safety-code"]')).toHaveText(theirCode ?? "");
  await expectNoViolations(admin);
  await dialog.getByRole("button", { name: "Numbers match: let them in" }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toContainText("Has access");
  // The old keys still open the current project key: the app offers a rotation (R1-L3).
  const rotate = admin.getByRole("dialog", { name: "Lock out their old devices?" });
  await expect(rotate).toContainText("If they lost a device, lock it out now.");
  await expectNoViolations(admin);
  const epochs = async () =>
    (
      (await (await admin.request.get(`/v1/projects/${project.id}/audit`)).json()) as {
        action: string;
      }[]
    ).filter((event) => event.action === "project.epoch").length;
  const epochsBefore = await epochs();
  await rotate.getByRole("button", { name: "Lock out old devices" }).click();
  await expect(rotate).toBeHidden();
  await expect(admin.getByText("Old devices locked out")).toBeVisible();
  // The renewal is in the audit chain (the API's; no history view in the app).
  expect(await epochs()).toBe(epochsBefore + 1);

  // The same code stays at hand (Actions → Numbers to compare), to read to the member, for instance
  // when their browser asks for it before resetting its trust in the project.
  await row.getByRole("button", { name: /^Actions for/ }).click();
  await admin.getByRole("menuitem", { name: "Numbers to compare" }).click();
  const codeDialog = admin.getByRole("dialog", { name: "Numbers to compare" });
  await expect(codeDialog.locator('[data-guide="safety-code"]')).toHaveText(theirCode ?? "");
  await expectNoViolations(admin);
  await codeDialog.getByRole("button", { name: "Close" }).click();
  // No key history in the app: neither a row action nor a page.
  await row.getByRole("button", { name: /^Actions for/ }).click();
  await expect(admin.getByRole("menuitem", { name: "Key history" })).toHaveCount(0);
  await admin.keyboard.press("Escape");
  await expect(admin.getByRole("link", { name: "Key changes", exact: true })).toHaveCount(0);

  await member.reload();
  await expectKey(member, project);
});

test("a member who starts over waits for the safety code; the other session and the mailbox are told", async ({
  browser,
}) => {
  test.slow();
  const project = await FreshProject.create("start-over");
  const email = uniqueEmail("member");
  await project.invite(email, "annotator");
  const laptop = await newPage(browser);
  await signInWithOtp(laptop, email);
  await setUpKeys(laptop);
  const admin = await adminPage(browser, project);
  await openMembers(admin, project);
  await expect(memberRow(admin, email)).toContainText("Has access");

  // On another browser, with no way to unlock, the member starts over with the email code alone.
  const phone = await newPage(browser);
  await signInWithOtp(phone, email);
  await expect(unlockScreen(phone)).toBeVisible();
  const asked = new Date(Date.now() - 1000);
  await openOtherWays(phone);
  await phone.getByRole("button", { name: "I lost them: start over" }).click();
  const confirm = phone.getByRole("alertdialog", { name: "Start over?" });
  await expect(confirm).toContainText("until one of its admins lets you back in");
  await confirm.getByRole("button", { name: "Start over" }).click();
  // The new keys come with a new data password, then the app opens.
  await setUpKeys(phone, "a new data password");
  // A receipt says what happened and what follows.
  await expect(phone.getByRole("alertdialog").filter({ hasText: "Started over" })).toBeVisible();
  const invitation = phone.locator('[data-guide="invitation"]').filter({ hasText: project.title });
  await expect(invitation).toContainText("Waiting for access");
  const shown = invitation.locator('[data-guide="invitation-safety-code"] .font-mono');
  await expect(shown).toHaveText(SAFETY_CODE);
  const theirCode = await shown.textContent();

  // The other session, still signed in, is told and locked; so is the mailbox.
  await laptop.reload();
  await expect(laptop.locator('[data-guide="keys-replaced"]')).toContainText(
    "This account started over on",
  );
  await expect(unlockScreen(laptop)).toBeVisible();
  await expectNoViolations(laptop);
  const mail = await readMail(email, /^Your Yggdrasil account started over$/, asked);
  expect(mail).toContain("chose to start over");

  // Nothing is shared until the admin compares the safety code.
  await admin.reload();
  const row = memberRow(admin, email);
  await expect(row.locator('[data-guide="member-needs-confirmation"]')).toBeVisible();
  await row.getByRole("button", { name: "Confirm it's them" }).click();
  const dialog = admin.getByRole("dialog", { name: /^Confirm it's really / });
  await expect(dialog.locator('[data-guide="safety-code"]')).toHaveText(theirCode ?? "");
  await dialog.getByRole("button", { name: "Numbers match: let them in" }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toContainText("Has access");
  const rotate = admin.getByRole("dialog", { name: "Lock out their old devices?" });
  await rotate.getByRole("button", { name: "Lock out old devices" }).click();
  await expect(rotate).toBeHidden();

  await phone.reload();
  await expectKey(phone, project);
});

test("a removal rotates the key; the others still decrypt", async ({ browser }) => {
  const project = await FreshProject.create("removal");
  const stayingEmail = uniqueEmail("staying");
  await project.invite(stayingEmail, "viewer");
  const staying = await newPage(browser);
  await signInWithOtp(staying, stayingEmail);
  await setUpKeys(staying);
  // The member who leaves never opens a browser.
  const leaving = await Account.create(uniqueEmail("leaving"));
  await project.invite(leaving.email, "viewer");

  const admin = await adminPage(browser, project);
  await openMembers(admin, project);
  await expect(memberRow(admin, stayingEmail)).toContainText("Has access");
  await expect(memberRow(admin, leaving.email)).toContainText("Has access");
  const wrapOf = () =>
    leaving.session.api.GET("/v1/projects/{project_id}/wrap", {
      params: { path: { project_id: project.id } },
    });
  expect((await wrapOf()).response.status).toBe(200);

  // The other dialogs of a row: role, then flags and site (unsigned).
  const actions = (email: string) =>
    memberRow(admin, email).getByRole("button", { name: /^Actions for/ });
  await actions(stayingEmail).click();
  await admin.getByRole("menuitem", { name: "Change role" }).click();
  const role = admin.getByRole("dialog", { name: "Change role" });
  await expect(role.getByRole("button", { name: /Role$/ })).toContainText("Viewer");
  await expectNoViolations(admin);
  await role.getByRole("button", { name: "Done" }).click();
  await actions(stayingEmail).click();
  await admin.getByRole("menuitem", { name: "Permissions and site" }).click();
  const access = admin.getByRole("dialog", { name: "Permissions and site" });
  // Exporting is for admins only: no member flag grants it; a viewer's flags would add nothing.
  await expect(access.getByText("Can export")).toHaveCount(0);
  await expect(access.getByText("Can upload")).toHaveCount(0);
  await expectNoViolations(admin);
  await access.getByRole("button", { name: "Done" }).click();
  await expect(access).toBeHidden();
  await expect(memberRow(admin, stayingEmail)).toContainText("Read only");

  await memberRow(admin, leaving.email)
    .getByRole("button", { name: /^Actions for/ })
    .click();
  await admin.getByRole("menuitem", { name: "Remove" }).click();
  const dialog = admin.getByRole("alertdialog", { name: "Remove from project" });
  await expectNoViolations(admin);
  await dialog.getByRole("button", { name: "Remove" }).click();
  await expect(dialog).toBeHidden();
  await expect(memberRow(admin, leaving.email)).toHaveCount(0);

  // The removed member has no wrap of any epoch; the project is at epoch 2.
  expect((await wrapOf()).response.status).toBe(404);
  // The admin and the remaining member hold epoch 2 with the chain back to epoch 1 (the API's
  // word; the app shows no key versions).
  const wrapEpoch = async (page: Page) => {
    const response = await page.request.get(`/v1/projects/${project.id}/wrap`);
    expect(response.status()).toBe(200);
    const wrap = (await response.json()) as { epoch: number; chain: unknown[] };
    return { epoch: wrap.epoch, chain: wrap.chain.length };
  };
  expect(await wrapEpoch(admin)).toEqual({ epoch: 2, chain: 1 });

  // The remaining member opens epoch 2 and, through the chain, the secret of epoch 1.
  await staying.reload();
  await expectKey(staying, project);
  expect(await wrapEpoch(staying)).toEqual({ epoch: 2, chain: 1 });
});

test("flags and site apply as they change and survive a reload; roles follow the signed-change rule", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const project = await FreshProject.create("inline-access");
  const member = await Account.create(uniqueEmail("inline-member"));
  // Flags are an annotator's: an admin may do everything, a viewer only reads.
  await project.admit(member, "annotator");
  ok(
    await project.admin.session.api.POST("/v1/projects/{project_id}/sites", {
      params: { path: { project_id: project.id } },
      body: { name: "Parma" },
    }),
    "creating a site",
  );
  const admin = await adminPage(browser, project);
  await openMembers(admin, project);
  const row = () => memberRow(admin, member.email);
  const actions = () => row().getByRole("button", { name: /^Actions for/ });

  // Flags and site: each change applies at once; there is nothing to save.
  await actions().click();
  await admin.getByRole("menuitem", { name: "Permissions and site" }).click();
  const access = admin.getByRole("dialog", { name: "Permissions and site" });
  await expect(access.getByRole("button", { name: "Save" })).toHaveCount(0);
  await access.getByText("Can upload").click();
  await expect(row()).toContainText("Can upload");
  await access.getByRole("button", { name: /Site$/ }).click();
  await admin.getByRole("option", { name: "Parma" }).click();
  await expect(row()).toContainText("Parma");
  await access.getByText("Can run processors").click();
  await expect(row()).toContainText("Can run processors");
  // Undo takes the last change back.
  // One Undo toast at a time: the latest change's.
  const undo = admin.getByRole("button", { name: "Undo" });
  await expect(undo).toHaveCount(1);
  await undo.click();
  await expect(row()).not.toContainText("Can run processors");
  await access.getByRole("button", { name: "Done" }).click();
  await expect(access).toBeHidden();
  await admin.reload();
  await expect(row()).toContainText("Can upload");
  await expect(row()).toContainText("Parma");
  await expect(row()).not.toContainText("Can run processors");

  // A role change among non-admin roles applies at once (a signed record, no confirmation).
  // Enter on a row opens its actions menu.
  await row().focus();
  await admin.keyboard.press("Enter");
  await admin.getByRole("menuitem", { name: "Change role" }).click();
  const role = admin.getByRole("dialog", { name: "Change role" });
  await expect(role.getByRole("button", { name: "Save" })).toHaveCount(0);
  await role.getByRole("button", { name: /Role$/ }).click();
  await admin.getByRole("option", { name: "Viewer" }).click();
  await expect(row()).toContainText("Viewer");
  await expect(row()).toContainText("Read only");
  // A promotion to admin is confirmed in place first.
  await role.getByRole("button", { name: /Role$/ }).click();
  await admin.getByRole("option", { name: "Admin" }).click();
  const confirm = role.locator('[data-guide="role-confirm"]');
  await expect(confirm).toBeVisible();
  await expect(row()).toContainText("Viewer");
  await expectNoViolations(admin);
  await confirm.getByRole("button", { name: "Make admin" }).click();
  await expect(row()).toContainText("Admin");
  await role.getByRole("button", { name: "Done" }).click();
  await admin.reload();
  await expect(row()).toContainText("Admin");
});
