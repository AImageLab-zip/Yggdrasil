/**
 * The sign-in on one page (spec §9): with the emailed code or the authenticator app's, an admin's
 * second step (set up, put off, lost, asked for by what only an admin may do), the data password on
 * a new browser, and the email about a new browser. With
 * `YGG_SIGN_IN_SHOTS=<folder>`, pictures of each state, on a laptop and on a phone.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { SEED_PASSWORD } from "../../../scripts/seed/project.ts";
import { expectNoViolations } from "./axe.ts";
import { WEB_URL } from "./env.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  appCode,
  completeWelcome,
  createUser,
  enterEmailCode,
  expectNoSidewaysScroll,
  finishSignIn,
  mailsSince,
  openOtherWays,
  operatorSql,
  passedFirstTimeGuides,
  readMail,
  readOtp,
  setUpKeys,
  setUpSecondStep,
  uniqueEmail,
  unlockScreen,
  unlockWithPassword,
  yggAdmin,
} from "./helpers.ts";
import { Ygg } from "./ygg.ts";

const SHOTS = process.env.YGG_SIGN_IN_SHOTS;

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      name: "Photo",
      formats: ["png"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "note",
      name: "Note",
      type: "ygg.value.text@1",
      level: "series",
      modality: "photo",
      required: true,
      config: { maxLength: 200 },
    },
  ],
});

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

const setUp = (page: Page) => page.locator('[data-guide="second-step-setup"]');
const console_ = (page: Page) => page.getByRole("heading", { name: "Overview" });

async function fresh(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

/** Sets the second step up with an authenticator app, wherever the page offers it. */
const useApp = (page: Page) =>
  setUpSecondStep(page, (what) => picture(page, what === "key" ? "setup" : "setup-recovery-codes"));

test("an admin sets the app up while signing in, then signs in with either code", async ({
  browser,
}) => {
  const email = createUser(uniqueEmail("root"), { superadmin: true });
  passedFirstTimeGuides(email);
  const page = await fresh(browser);
  await page.goto("/sign-in");
  await picture(page, "email");
  await page.getByLabel("Email").fill(email);
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("8-digit code")).toBeFocused();
  await expect(page.getByRole("checkbox", { name: "Remember this browser" })).toBeChecked();
  await picture(page, "code");
  await page.goto("/sign-in");
  await enterEmailCode(page, email);

  // Same page: the set-up, which may still wait.
  await expect(setUp(page).getByRole("heading")).toBeFocused();
  await expect(page).toHaveURL("/sign-in");
  await expect(setUp(page).getByRole("button", { name: "Later" })).toBeVisible();
  await expectNoViolations(page);
  // The key goes into any app or password manager as it is.
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.locator('[data-guide="authenticator-copy"]').click();
  await expect(page.getByText("Key copied")).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toMatch(/^[A-Z2-7]{32}$/);
  await page.locator('[data-guide="authenticator-code"] input').fill("000000");
  await expect(setUp(page)).toContainText("Wrong code.");
  await picture(page, "setup-wrong");
  const { secret, codes } = await useApp(page);
  expect(secret.replaceAll(" ", "")).toBe(copied);
  await completeWelcome(page);
  await expect(page).toHaveURL("/admin");
  await expect(page.locator('[data-guide="second-step-notice"]')).toHaveCount(0);

  // Another browser: the app's code in place of the email, with nothing sent.
  const other = await fresh(browser);
  await other.goto("/sign-in");
  await other.getByLabel("Email").fill(email);
  const before = new Date();
  await other.getByRole("button", { name: "Use my authenticator app" }).click();
  const field = other.getByLabel("6-digit code from your authenticator app");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("autocomplete", "one-time-code");
  await expect(field).toHaveAttribute("inputmode", "numeric");
  await expect(other.getByRole("checkbox", { name: "Remember this browser" })).toBeChecked();
  await expectNoViolations(other);
  await picture(other, "app-code");
  await field.fill("000000");
  await other.keyboard.press("Enter");
  await expect(other.getByText("Wrong code, or already used.")).toBeVisible();
  await expectNoViolations(other);
  await picture(other, "app-code-wrong");
  const code = appCode(secret);
  await field.fill(`${code.slice(0, 3)} ${code.slice(3)}`);
  await other.keyboard.press("Enter");
  await expect(other).toHaveURL("/admin");
  await expect(console_(other)).toBeVisible();
  await expect(other.locator('[data-guide="step-up"]')).toHaveCount(0);
  expect(await mailsSince(email, before, /sign-in code/i)).toBe(0);
  // By email, without the phone: the projects open at once, the console asks, and a recovery code,
  // pasted as it was shown, does.
  const third = await fresh(browser);
  await third.goto("/sign-in");
  await enterEmailCode(third, email);
  await expect(third).toHaveURL("/");
  await expect(third.locator('[data-guide="step-up"]')).toHaveCount(0);
  await third.goto("/admin/users");
  const asks = third.locator('[data-guide="step-up"]');
  await expect(asks).toContainText("this needs a code from your authenticator app too.");
  await expectNoViolations(third);
  await picture(third, "asked-in-console");
  // Closed, the page says what it needs and does not insist.
  await third.keyboard.press("Escape");
  await expect(third.getByText("Reload the page to type it.").first()).toBeVisible();
  await expect(asks).toHaveCount(0);
  await third.reload();
  await asks.locator('[data-guide="second-step-use-recovery"]').click();
  await expect(third.getByLabel("Recovery code")).toBeFocused();
  await expectNoViolations(third);
  await third.getByLabel("Recovery code").fill((codes[0] ?? "").toLowerCase());
  await picture(third, "asked-recovery");
  await third.keyboard.press("Enter");
  await expect(asks).toHaveCount(0);
  await expect(third.getByRole("searchbox")).toBeVisible();
  // Once per session.
  await third.goto("/admin");
  await expect(console_(third)).toBeVisible();
  // What decides whose account it is takes the emailed code too.
  await other.goto("/account/security");
  await expect(other.locator('[data-guide="emailed-code-needed"]')).toBeVisible();
  await expect(other.locator('[data-guide="second-step-new-codes"]')).toHaveCount(0);
  await picture(other, "app-only-security");
  await other.getByRole("button", { name: "Sign in again" }).click();
  await expect(other).toHaveURL(/\/sign-in/);

  // The address the second step had before.
  await third.goto("/account/passkeys");
  await expect(third).toHaveURL("/account/security");
  await expect(third.locator('[data-guide="second-step-card"]')).toContainText(
    "7 recovery codes left",
  );
  for (const each of [page, other, third]) await each.context().close();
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
    "admins need an authenticator app",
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
  await page.goto("/admin");
  await expect(console_(page)).toBeVisible();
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

  const root = createUser(uniqueEmail("root"), { superadmin: true });
  passedFirstTimeGuides(root);
  await page.goto("/sign-in");
  await enterEmailCode(page, root);
  const { secret } = await useApp(page);
  await completeWelcome(page);
  await expect(console_(page)).toBeVisible();
  await page.goto("/admin/users");
  await page.getByRole("searchbox").fill(email);
  await page.getByRole("link", { name: email }).click();
  await expect(page.locator('[data-guide="console-user-second-step-state"]')).toHaveText("On");
  await page.locator('[data-guide="console-user-second-step"]').click();
  const dialog = page.getByRole("alertdialog", { name: "Reset their second sign-in step?" });
  await expectNoViolations(page);
  await dialog.locator('[data-guide="console-second-step-confirm"]').click();
  // Their own app's code first.
  await page.locator('[data-guide="step-up"] input').fill(appCode(secret));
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
  await page.getByRole("button", { name: "Mandami un codice via email", exact: true }).click();
  await expect(page.getByLabel("Codice di 8 cifre")).toBeVisible();
  await expectNoSidewaysScroll(page);
  await page.getByLabel("Codice di 8 cifre").fill(await readOtp(email, requested));
  await page.keyboard.press("Enter");
  await expect(setUp(page)).toContainText("Configura il secondo passaggio di accesso");
  await expectNoSidewaysScroll(page);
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

test("a second step set up with the data locked counts at once, and the data still asks its password", async ({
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
  // They leave the password for later.
  await page.goto("/admin");
  await useApp(page);
  await completeWelcome(page);
  await expect(console_(page)).toBeVisible();
  await expect(page.locator('[data-guide="second-step-notice"]')).toHaveCount(0);
  await page.goto("/account/security");
  const card = page.locator('[data-guide="second-step-card"]');
  await expect(card).toContainText("8 recovery codes left");
  await expect(card).not.toContainText(/confirm/i);
  await expectNoViolations(page);
  await picture(page, "card-on");
  await page.goto("/");
  await expect(unlockScreen(page)).toBeVisible();
  await page.context().close();
});

test("whoever had a passkey is told why it is gone, on the pages they meet", async ({
  browser,
}) => {
  const email = createUser(uniqueEmail("root"), { superadmin: true });
  passedFirstTimeGuides(email);
  const page = await fresh(browser);
  await page.goto("/sign-in");
  await enterEmailCode(page, email);
  await setUp(page).getByRole("button", { name: "Later" }).click();
  await completeWelcome(page);
  await expect(console_(page)).toBeVisible();
  // As the upgrade that ended passkeys (migration 0091) leaves an admin whose second step was one.
  const mine = "(SELECT id FROM users WHERE email = %s)";
  overdue(email);
  operatorSql(
    `DELETE FROM access_tokens WHERE session_id IN (SELECT id FROM sessions WHERE user_id = ${mine})`,
    [email],
  );
  operatorSql(
    `UPDATE sessions SET method = 'passkey', revoked_at = now() WHERE user_id = ${mine}`,
    [email],
  );
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/sign-in/);
  await expect(page.locator('[data-guide="sign-in-ended"]')).toHaveText(
    "Passkeys no longer work here. We email you a code instead.",
  );
  await expectNoViolations(page);
  await picture(page, "passkey-ended");
  await enterEmailCode(page, email);
  await expect(setUp(page)).toContainText("Your passkey no longer works.");
  await expect(setUp(page).getByRole("button", { name: "Later" })).toHaveCount(0);
  await picture(page, "passkey-setup");
  await useApp(page);
  await expect(console_(page)).toBeVisible();
  await page.context().close();
});

test("the command line takes either code, and asks an admin for the app's when it is needed", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const account = await Account.create(uniqueEmail("root"));
  createUser(account.email, { superadmin: true });
  passedFirstTimeGuides(account.email);
  overdue(account.email);
  const configDir = mkdtempSync(join(tmpdir(), "ygg-second-step-"));
  const login = async (code: string) => {
    const ygg = new Ygg(["login", "--server", WEB_URL, "--email", account.email], configDir);
    await ygg.waitFor(/Code from your authenticator app, or Enter to get one by email: /);
    const asked = new Date(Date.now() - 1000);
    ygg.write(code);
    if (code) return ygg;
    await ygg.waitFor(/Code from the email: /);
    ygg.write(await readOtp(account.email, asked));
    return ygg;
  };
  // Not set up yet: it says where, and stops.
  const early = await login("");
  expect(await early.code()).toBe(1);
  expect(early.text).toContain(`sign in at ${WEB_URL} in a browser`);

  const page = await fresh(browser);
  await page.goto("/sign-in");
  await enterEmailCode(page, account.email);
  await unlockWithPassword(page);
  const { secret } = await useApp(page);
  await page.context().close();

  const ygg = await login("000000");
  await ygg.waitFor(/That code is wrong or was already used\./);
  ygg.write(appCode(secret));
  await ygg.waitFor(/Data password: /);
  ygg.write(SEED_PASSWORD);
  expect(await ygg.code()).toBe(0);
  // This machine is remembered: by email now, and no password.
  const again = await login("");
  expect(await again.code()).toBe(0);
  expect(again.text).toContain(`Signed in to ${WEB_URL} as ${account.email}.`);
  rmSync(configDir, { recursive: true });
});

test("an admin signed in by email reads and works, and is asked once before an admin's act", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const { project, sites } = await FreshProject.createActive("either-code", MANIFEST, ["Modena"]);
  await project.createSeries(sites.get("Modena") ?? "", "CODE-001", "photo", "ygg.image2d@1");
  const { email } = project.admin;
  passedFirstTimeGuides(email);
  const own = await fresh(browser);
  await own.goto("/sign-in");
  await enterEmailCode(own, email);
  await unlockWithPassword(own);
  await expect(setUp(own)).toBeVisible();
  const { secret } = await useApp(own);
  await own.context().close();

  const page = await fresh(browser);
  await page.goto("/sign-in");
  await enterEmailCode(page, email);
  await unlockWithPassword(page);
  await completeWelcome(page);
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  const asks = page.locator('[data-guide="step-up"]');
  // What an admin opens every day asks nothing.
  const base = `/projects/${project.id}`;
  for (const path of [
    base,
    `${base}/data`,
    `${base}/workspace`,
    `${base}/people`,
    `${base}/export`,
    "/account",
  ]) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
    await expect(asks, path).toHaveCount(0);
  }
  // An invitation does: once, and it goes on from there.
  await page.goto(`${base}/people`);
  const invitee = uniqueEmail("either-code-invitee");
  await page.getByRole("button", { name: "Invite people" }).click();
  const dialog = page.getByRole("form", { name: "Invite people" });
  await dialog.getByRole("textbox", { name: "Emails" }).fill(invitee);
  await dialog.getByRole("button", { name: "Send invitation" }).click();
  await expect(asks).toBeVisible();
  await expectNoViolations(page);
  await picture(page, "asked-in-project");
  await asks.locator("input").first().fill(appCode(secret));
  await expect(asks).toHaveCount(0);
  await expect(dialog).toBeHidden();
  await expect(page.getByText(invitee).first()).toBeVisible();
  await page.context().close();
});

test("starting over takes both codes", async ({ browser }) => {
  test.setTimeout(120_000);
  const account = await Account.create(uniqueEmail("root"));
  createUser(account.email, { superadmin: true });
  passedFirstTimeGuides(account.email);
  const own = await fresh(browser);
  await own.goto("/sign-in");
  await enterEmailCode(own, account.email);
  await unlockWithPassword(own);
  const { secret } = await useApp(own);
  await own.context().close();

  // With the app alone the page says what else it takes.
  const page = await fresh(browser);
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(account.email);
  await page.getByRole("button", { name: "Use my authenticator app" }).click();
  await page.getByLabel("6-digit code from your authenticator app").fill(appCode(secret));
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-guide="unlock-password"]')).toBeVisible();
  await openOtherWays(page);
  await expect(page.locator('[data-guide="start-over-button"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="emailed-code-needed"]')).toBeVisible();
  await picture(page, "start-over-app-only");
  await page.getByRole("button", { name: "Sign in again" }).click();

  await enterEmailCode(page, account.email);
  await expect(page.locator('[data-guide="unlock-password"]')).toBeVisible();
  await openOtherWays(page);
  await page.locator('[data-guide="start-over-button"]').click();
  await page.locator('[data-guide="start-over-confirm"]').click();
  const asks = page.locator('[data-guide="step-up"]');
  await expect(asks).toBeVisible();
  await picture(page, "start-over-asked");
  await asks.locator("input").first().fill(appCode(secret, 1));
  await expect(page.getByText("Started over").first()).toBeVisible();
  await page.context().close();
});
