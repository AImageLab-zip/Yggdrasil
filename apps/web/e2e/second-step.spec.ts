/**
 * The sign-in on one page (spec §9): the emailed code, an admin's second step (set up, passed, put
 * off, lost), the data password on a new browser, and the email about a new browser. With
 * `YGG_SIGN_IN_SHOTS=<folder>`, pictures of each state, on a laptop and on a phone.
 */

import { createHmac } from "node:crypto";
import { mkdirSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  accountMenu,
  addVirtualAuthenticator,
  completeWelcome,
  createUser,
  enterEmailCode,
  expectNoSidewaysScroll,
  finishSignIn,
  operatorSql,
  passedFirstTimeGuides,
  readMail,
  readOtp,
  setUpKeys,
  signInAsSuperadmin,
  signInWithDevice,
  uniqueEmail,
  unlockScreen,
  unlockWithPassword,
  yggAdmin,
} from "./helpers.ts";

const SHOTS = process.env.YGG_SIGN_IN_SHOTS;

/** The page as it is now, on a laptop and on a phone. */
async function picture(
  page: Page,
  name: string,
  /** Off for a page that a phone does not show. */
  { phone = true } = {},
): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  // The axe sweep leaves the page in the other theme.
  await page.emulateMedia({ colorScheme: "light" });
  const before = page.viewportSize();
  for (const [size, width, height] of [
    ["laptop", 1366, 768],
    ["phone", 390, 844],
  ] as const) {
    if (size === "phone" && !phone) continue;
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${SHOTS}/${name}-${size}.png` });
  }
  if (before) await page.setViewportSize(before);
}

/** The code an authenticator app shows (RFC 6238), `steps` half-minutes from now. */
function appCode(secret: string, steps = 0): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret.replace(/\s/g, "")]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(bits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + steps));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = (mac.at(-1) ?? 0) & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

const secondStep = (page: Page) => page.locator('[data-guide="second-step"]');
const setUp = (page: Page) => page.locator('[data-guide="second-step-setup"]');
const console_ = (page: Page) => page.getByRole("heading", { name: "Overview" });

async function fresh(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

/** Sets the second step up with an authenticator app, wherever the page offers it. */
async function useApp(page: Page): Promise<{ secret: string; codes: string[] }> {
  await setUp(page).locator('[data-guide="second-step-setup-app"]').click();
  const secret =
    (await page.locator('[data-guide="authenticator-secret"]').textContent())?.trim() ?? "";
  await picture(page, "setup-authenticator");
  // The step before, so the current code is still good at the next sign-in.
  await page.getByLabel("Code from the app").fill(appCode(secret, -1));
  await page.locator('[data-guide="authenticator-confirm"]').click();
  const shown = page.locator('[data-guide="recovery-codes"]');
  await expect(shown.getByRole("listitem")).toHaveCount(8);
  await picture(page, "setup-recovery-codes");
  const codes = await shown.getByRole("listitem").allTextContents();
  await page.locator('[data-guide="recovery-codes-kept"]').click();
  return { secret, codes };
}

test("an admin sets the second step up while signing in, then signs in with it", async ({
  browser,
}) => {
  const email = createUser(uniqueEmail("root"), { superadmin: true });
  passedFirstTimeGuides(email);
  const page = await fresh(browser);
  await page.goto("/sign-in");
  await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
  await picture(page, "email");
  await page.getByLabel("Email").fill(email);
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Code from the email")).toBeFocused();
  await expect(page.getByRole("checkbox", { name: "Remember this browser" })).toBeChecked();
  await picture(page, "code");
  await page.goto("/sign-in");
  await enterEmailCode(page, email);

  // Same page: the set-up, which may still wait.
  await expect(setUp(page).getByRole("heading")).toBeFocused();
  await expect(page).toHaveURL("/sign-in");
  await expect(setUp(page).getByRole("button", { name: "Later" })).toBeVisible();
  await expectNoViolations(page);
  await picture(page, "setup-choose");
  const { secret, codes } = await useApp(page);
  await completeWelcome(page);
  await expect(page).toHaveURL("/admin");
  await expect(page.locator('[data-guide="second-step-notice"]')).toHaveCount(0);

  // Another browser: the emailed code, then the app's, typed whole it goes on by itself.
  const other = await fresh(browser);
  await other.goto("/sign-in");
  await enterEmailCode(other, email);
  const field = other.getByLabel("Code from your authenticator app");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("autocomplete", "one-time-code");
  await expect(field).toHaveAttribute("inputmode", "numeric");
  await expectNoViolations(other);
  await picture(other, "second-step");
  await field.fill("000000");
  await expect(other.getByText("Wrong code, or already used.")).toBeVisible();
  await picture(other, "second-step-wrong");
  const code = appCode(secret);
  await field.fill(`${code.slice(0, 3)} ${code.slice(3)}`);
  await expect(other).toHaveURL("/admin");

  // Without the phone: a recovery code, pasted as it was shown.
  const third = await fresh(browser);
  await third.goto("/sign-in");
  await enterEmailCode(third, email);
  await third.locator('[data-guide="second-step-use-recovery"]').click();
  await expect(third.getByLabel("Recovery code")).toBeFocused();
  await expectNoViolations(third);
  await third.getByLabel("Recovery code").fill((codes[0] ?? "").toLowerCase());
  await picture(third, "second-step-recovery");
  await third.keyboard.press("Enter");
  await expect(third).toHaveURL("/admin");
  await third.goto("/account/passkeys");
  await expect(third.locator('[data-guide="second-step-card"]')).toContainText(
    "7 recovery codes left",
  );
  for (const each of [page, other, third]) await each.context().close();
});

test("a passkey made as the second step signs in by itself", async ({ page }) => {
  await addVirtualAuthenticator(page);
  const email = createUser(uniqueEmail("root"), { superadmin: true });
  passedFirstTimeGuides(email);
  await page.goto("/sign-in");
  await enterEmailCode(page, email);
  await setUp(page).locator('[data-guide="second-step-setup-passkey"]').click();
  await page.locator('[data-guide="recovery-codes-kept"]').click();
  await completeWelcome(page);
  await expect(page).toHaveURL("/admin");
  const signOut = async () => {
    // From a page that asks the server nothing more, whose late answers would end the next session.
    await page.goto("/account/profile");
    await accountMenu(page, email, "Sign out");
    await expect(page).toHaveURL("/sign-in");
  };
  await signOut();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page).toHaveURL("/admin");
  await signOut();
  // The emailed code alone no longer does: the passkey is asked for after it.
  await enterEmailCode(page, email);
  await expect(secondStep(page)).toContainText("signs in with a passkey");
  await picture(page, "second-step-passkey");
  await secondStep(page).locator('[data-guide="second-step-passkey"]').click();
  await expect(page).toHaveURL("/admin");
});

test("a new browser asks an admin the data password, then the second step, on one page", async ({
  browser,
}) => {
  const email = createUser(uniqueEmail("root"), { superadmin: true });
  passedFirstTimeGuides(email);
  const page = await fresh(browser);
  await page.goto("/sign-in");
  await enterEmailCode(page, email);
  await setUp(page).getByRole("button", { name: "Later" }).click();
  await completeWelcome(page);
  await page.goto("/");
  await setUpKeys(page);
  // Signed in for days on a browser that asked nothing: one line says by when.
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("ygg-second-step-later:")) localStorage.removeItem(key);
    }
  });
  await page.reload();
  await expect(page.locator('[data-guide="second-step-notice"]')).toContainText(
    "admins sign in with a second step",
  );
  await expectNoViolations(page);
  await picture(page, "notice");

  const other = await fresh(browser);
  await other.goto("/sign-in");
  await enterEmailCode(other, email);
  const password = other.getByRole("textbox", { name: "Data password" });
  await expect(password).toBeFocused();
  await expect(other).toHaveURL("/sign-in");
  await expect(password).toHaveAttribute("autocomplete", "current-password");
  await expectNoViolations(other);
  await picture(other, "data-password");
  await unlockWithPassword(other, "not the data password");
  await expect(other.getByText("Wrong password.")).toBeVisible();
  await unlockWithPassword(other);
  await expect(setUp(other)).toBeVisible();
  await useApp(other);
  await expect(other).toHaveURL("/admin");
  // Remembered, as the ticked box said: a reload asks nothing.
  await other.goto("/");
  await expect(other.getByRole("heading", { name: "Projects" })).toBeVisible();
  await other.reload();
  await expect(other.getByRole("heading", { name: "Projects" })).toBeVisible();
  await page.context().close();
  await other.context().close();
});

test("once the time is over the app asks for it first, on the spot", async ({ page }) => {
  const email = createUser(uniqueEmail("root"), { superadmin: true });
  passedFirstTimeGuides(email);
  await page.goto("/sign-in");
  await enterEmailCode(page, email);
  await setUp(page).getByRole("button", { name: "Later" }).click();
  await completeWelcome(page);
  await expect(console_(page)).toBeVisible();
  operatorSql("UPDATE users SET second_step_due = now() - interval '1 day' WHERE email = %s", [
    email,
  ]);
  // The page that was open is asked at its next request, not only after a reload.
  await page.getByRole("link", { name: "Users" }).first().click();
  await expect(setUp(page)).toBeVisible();
  await expect(setUp(page).getByRole("button", { name: "Later" })).toHaveCount(0);
  await expectNoViolations(page);
  await picture(page, "required");
  await page.reload();
  await expect(setUp(page)).toBeVisible();
  await useApp(page);
  await expect(setUp(page)).toHaveCount(0);
  // This account has no keys that could show it was them: somebody confirms it first.
  await page.goto("/admin");
  await expect(page.locator('[data-guide="console-waits"]')).toContainText("Ask a superadmin");
});

test("a superadmin resets a person's second step; the server's command resets a superadmin's", async ({
  page,
  browser,
}) => {
  const email = createUser(uniqueEmail("root"), { superadmin: true });
  passedFirstTimeGuides(email);
  const person = await fresh(browser);
  await person.goto("/sign-in");
  await enterEmailCode(person, email);
  await useApp(person);
  await person.context().close();

  const root = await signInAsSuperadmin(page);
  await page.goto("/admin/users");
  await page.getByRole("searchbox").fill(email);
  await page.getByRole("link", { name: email }).click();
  await expect(page.locator('[data-guide="console-user-second-step-state"]')).toHaveText("On");
  await page.locator('[data-guide="console-user-second-step"]').click();
  const dialog = page.getByRole("alertdialog", { name: "Reset their second sign-in step?" });
  await expectNoViolations(page);
  await dialog.locator('[data-guide="console-second-step-confirm"]').click();
  await expect(page.getByText("Second step reset.")).toBeVisible();
  await expect(page.locator('[data-guide="console-user-second-step-state"]')).toContainText("Off");
  const told = await readMail(email, /^Second sign-in step reset$/);
  expect(told).toContain("An operator took away");

  const again = await fresh(browser);
  await again.goto("/sign-in");
  await enterEmailCode(again, email);
  await expect(setUp(again)).toBeVisible();
  await useApp(again);
  await again.context().close();
  yggAdmin("reset-second-step", email);
  const locked = await fresh(browser);
  await locked.goto("/sign-in");
  await enterEmailCode(locked, email);
  await expect(setUp(locked)).toBeVisible();
  await locked.context().close();
  expect(root).not.toBe(email);
});

test("a new browser is told by email, whose button signs it out", async ({ browser }) => {
  const email = createUser(uniqueEmail());
  passedFirstTimeGuides(email);
  const own = await fresh(browser);
  await own.goto("/sign-in");
  await enterEmailCode(own, email);
  await finishSignIn(own);
  await completeWelcome(own);
  await setUpKeys(own);
  // Everybody else is offered a passkey, once and quietly.
  const suggestion = own.locator('[data-guide="passkey-suggestion"]');
  await expect(suggestion).toBeVisible();
  await expectNoViolations(own);
  await suggestion.getByRole("button", { name: "No thanks" }).click();
  await expect(suggestion).toHaveCount(0);
  await own.reload();
  await expect(own.getByRole("heading", { name: "Projects" })).toBeVisible();
  await expect(suggestion).toHaveCount(0);
  const other = await fresh(browser);
  await other.goto("/sign-in");
  const since = new Date(Date.now() - 1000);
  await enterEmailCode(other, email);
  await expect(other.locator('[data-guide="unlock-password"]')).toBeVisible();
  const mail = await readMail(email, /opened on a new browser$/, since);
  expect(mail).toMatch(/Chrome on \w+/);
  const link = mail.match(/https?:\/\/\S+\/new-browser#\S+/)?.[0] ?? "";
  const phone = await fresh(browser);
  await phone.goto(link);
  await expect(phone.getByRole("heading", { name: "Was it not you?" })).toBeVisible();
  await expectNoViolations(phone);
  await picture(phone, "new-browser");
  await phone.locator('[data-guide="new-browser-sign-out"]').click();
  await expect(phone.getByRole("heading", { name: "That browser is signed out" })).toBeVisible();
  await picture(phone, "new-browser-done");
  await other.reload();
  await expect(other).toHaveURL(/\/sign-in/);
  await own.reload();
  await expect(own.getByRole("heading", { name: "Projects" })).toBeVisible();
  for (const each of [own, other, phone]) await each.context().close();
});

test("the sign-in fits a phone at every step, in Italian too", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 320, height: 640 },
    locale: "it-IT",
  });
  const page = await context.newPage();
  const email = createUser(uniqueEmail("root"), { superadmin: true });
  passedFirstTimeGuides(email);
  await page.goto("/sign-in");
  await expect(page.getByRole("heading", { name: "Accedi" })).toBeVisible();
  await expectNoSidewaysScroll(page);
  const requested = new Date(Date.now() - 1000);
  await page.locator('input[type="email"]').fill(email);
  await page.getByRole("button", { name: "Continua" }).click();
  await expect(page.getByLabel("Codice ricevuto via email")).toBeVisible();
  await expectNoSidewaysScroll(page);
  await page.getByLabel("Codice ricevuto via email").fill(await readOtp(email, requested));
  await page.keyboard.press("Enter");
  await expect(setUp(page)).toContainText("Configura il secondo passaggio di accesso");
  await expectNoSidewaysScroll(page);
  await setUp(page).locator('[data-guide="second-step-setup-app"]').click();
  await expect(page.locator('[data-guide="authenticator-secret"]')).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Sei su questo telefono? Apri l'app" }),
  ).toHaveAttribute("href", /^otpauth:\/\/totp\//);
  await expectNoSidewaysScroll(page);
  await context.close();
});

/** Past the time to set the second step up. */
const overdue = (email: string) =>
  operatorSql("UPDATE users SET second_step_due = now() - interval '1 day' WHERE email = %s", [
    email,
  ]);

test("a second step set up with the keys locked is confirmed with the data password, then a code", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const account = await Account.create(uniqueEmail("root"));
  createUser(account.email, { superadmin: true });
  passedFirstTimeGuides(account.email);
  overdue(account.email);
  const page = await fresh(browser);
  await page.goto("/sign-in");
  await enterEmailCode(page, account.email);
  await expect(unlockScreen(page)).toBeVisible();
  // They leave the password for later: a mailbox is all this browser has shown.
  await page.goto("/admin");
  const { secret } = await useApp(page);
  await completeWelcome(page);
  await expect(page.locator('[data-guide="console-waits"]')).toBeVisible();
  await expect(console_(page)).toHaveCount(0);
  await expectNoViolations(page);
  await picture(page, "console-waits");
  await page.locator('[data-guide="prove-second-step-password"]').click();
  await unlockWithPassword(page);
  await page.getByRole("button", { name: "Remember this browser" }).click();
  await expect(page.getByLabel("Code from your authenticator app")).toBeVisible();
  await expect(page.getByRole("button", { name: "Use a recovery code" })).toHaveCount(0);
  await expectNoViolations(page);
  await picture(page, "prove-code");
  await page.getByLabel("Code from your authenticator app").fill(appCode(secret));
  await expect(page.locator('[data-guide="recovery-codes"]').getByRole("listitem")).toHaveCount(8);
  await page.locator('[data-guide="recovery-codes-kept"]').click();
  await expect(console_(page)).toBeVisible();
  await page.context().close();
});

test("a removed passkey that opens the data is made again only with the data open", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const account = await Account.create(uniqueEmail("root"));
  createUser(account.email, { superadmin: true });
  passedFirstTimeGuides(account.email);
  const own = await fresh(browser);
  await addVirtualAuthenticator(own);
  await own.goto("/sign-in");
  await enterEmailCode(own, account.email);
  await unlockWithPassword(own);
  await expect(setUp(own)).toBeVisible();
  await own.goto("/account/passkeys");
  await completeWelcome(own);
  await own.getByRole("button", { name: "Add passkey" }).click();
  await expect(own.locator('[data-guide="passkey-unlocks"]')).toBeVisible();
  await own.context().close();
  // As when somebody else turns the second step on, or an operator removes it.
  operatorSql("DELETE FROM passkeys WHERE user_id = (SELECT id FROM users WHERE email = %s)", [
    account.email,
  ]);
  const page = await fresh(browser);
  await addVirtualAuthenticator(page);
  await page.goto("/sign-in");
  await enterEmailCode(page, account.email);
  await expect(unlockScreen(page)).toBeVisible();
  await page.goto("/account/passkeys");
  await setUp(page).locator('[data-guide="second-step-setup-passkey"]').click();
  await expect(setUp(page)).toContainText("would replace the one that opens it");
  await expect(unlockScreen(page)).toBeVisible();
  await expectNoViolations(page);
  await picture(page, "setup-unlock-first");
  await unlockWithPassword(page);
  await page.getByRole("button", { name: "Remember this browser" }).click();
  await setUp(page).locator('[data-guide="second-step-setup-passkey"]').click();
  await page.locator('[data-guide="recovery-codes-kept"]').click();
  await expect(page.locator('[data-guide="passkey-unlocks"]')).toBeVisible();
  await page.context().close();
});

test("without keys to show, another superadmin confirms it, and the Console opens", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const email = createUser(uniqueEmail("root"), { superadmin: true });
  passedFirstTimeGuides(email);
  overdue(email);
  const page = await fresh(browser);
  await page.goto("/sign-in");
  await enterEmailCode(page, email);
  await useApp(page);
  await completeWelcome(page);
  await page.goto("/admin");
  await expect(page.locator('[data-guide="prove-second-step"]')).toContainText("Ask a superadmin");
  await expectNoViolations(page);
  await picture(page, "console-waits-ask");
  // Their projects, and everything that is not an admin's, are open all the while.
  await page.goto("/");
  await setUpKeys(page);
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await expect(page.locator('[data-guide="second-step-notice"]')).toContainText(
    "once someone confirms",
  );
  await picture(page, "notice-withheld");

  const other = await fresh(browser);
  const own = createUser(uniqueEmail("root"), { superadmin: true });
  passedFirstTimeGuides(own);
  await other.goto("/sign-in");
  await enterEmailCode(other, own);
  const { secret } = await useApp(other);
  await completeWelcome(other);
  await other.goto("/admin/users");
  await other.getByRole("searchbox").first().fill(email);
  await other.getByRole("link", { name: email }).click();
  await expect(other.locator('[data-guide="console-user-second-step-state"]')).toContainText(
    "to be confirmed",
  );
  await other.locator('[data-guide="console-user-vouch"]').click();
  await expect(other.locator('[data-guide="console-vouch-dialog"]')).toBeVisible();
  await expectNoViolations(other);
  await picture(other, "console-vouch", { phone: false });
  await other.locator('[data-guide="console-vouch-confirm"]').click();
  await other.getByLabel("Code from your authenticator app").fill(appCode(secret));
  await expect(other.getByText("Confirmed. They are emailed.")).toBeVisible();
  await expect(other.locator('[data-guide="console-user-vouch"]')).toHaveCount(0);
  await page.goto("/admin");
  await expect(console_(page)).toBeVisible();
  await page.context().close();
  await other.context().close();
});

test("in a project another admin confirms it, and they act as an admin there again", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const project = await FreshProject.create("held-back");
  const second = await Account.create(uniqueEmail("held-back"));
  await project.admit(second, "admin");
  passedFirstTimeGuides(second.email);
  overdue(second.email);
  const page = await fresh(browser);
  await page.goto("/sign-in");
  await enterEmailCode(page, second.email);
  await expect(unlockScreen(page)).toBeVisible();
  await page.goto("/account/passkeys");
  await useApp(page);
  await completeWelcome(page);

  const admin = await fresh(browser);
  await signInWithDevice(admin, project.admin.email, project.admin.device);
  await expect(admin.getByText(/Confirm it's really Erika Tester/)).toBeVisible();
  await admin.goto(`/projects/${project.id}/people`);
  const item = admin.locator('[data-guide="needs-you-item"]');
  await expect(item).toContainText("Is it really Erika Tester?");
  await expectNoViolations(admin);
  await item.getByRole("button", { name: "Confirm" }).click();
  const dialog = admin.locator('[data-guide="confirm-step-dialog"]');
  await expect(dialog).toContainText("ask them first, by phone or in person");
  await picture(admin, "people-confirm", { phone: false });
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect(item).toHaveCount(0);
  const mail = await readMail(second.email, /act as an admin of .* again$/);
  expect(mail).toContain("confirmed that your second sign-in step is yours");
  await page.context().close();
  await admin.context().close();
});
