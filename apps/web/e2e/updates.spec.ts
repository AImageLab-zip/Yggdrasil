/**
 * Emails about updates (spec §9, §13): a superadmin writes one, sees it, tests it on themselves and
 * sends it to the people who asked; its link stops them without signing in. And the Console's
 * figures of demo accounts. Every address is a fake one, whose mail Mailpit keeps.
 */
import { expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import {
  createUser,
  letters,
  mailsSince,
  operatorSql,
  readMail,
  signInAsSuperadmin,
  uniqueEmail,
} from "./helpers.ts";

const composer = (page: Page) => ({
  test: page.locator('[data-guide="console-update-test"]'),
  send: page.locator('[data-guide="console-update-send"]'),
  state: page.locator('[data-guide="console-update-state"]'),
});

test("a superadmin writes, tests and sends an email, and its link stops them", async ({
  page,
  browser,
}) => {
  test.slow();
  const reader = createUser(uniqueEmail("reader"));
  const italian = createUser(uniqueEmail("lettrice"));
  const never = createUser(uniqueEmail("never"));
  operatorSql("UPDATE users SET updates_consented_at = now() WHERE email = ANY(%s)", [
    `{${reader},${italian}}`,
  ]);
  operatorSql("UPDATE users SET locale = 'it' WHERE email = %s", [italian]);

  await signInAsSuperadmin(page);
  const me = await page.evaluate(
    async () => ((await (await fetch("/v1/me")).json()) as { email: string }).email,
  );
  await page.goto("/admin/users");
  await page.locator('[data-guide="console-update-emails"]').click();
  await expect(page.getByRole("heading", { name: "Emails about updates" })).toBeVisible();
  const { test: testButton, send, state } = composer(page);
  await expect(testButton).toBeDisabled();
  await expect(send).toBeDisabled();

  const subject = `News ${letters()}`;
  await page.getByRole("textbox", { name: "Subject", exact: true }).fill(subject);
  await page
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("Hello,\nsee https://example.org/news.\n\n<b>Not bold</b>");
  await page.locator('[data-guide="console-update-italian"]').click();
  await expect(testButton).toBeDisabled();
  await page
    .getByRole("textbox", { name: "Subject in Italian", exact: true })
    .fill(`Novità ${subject}`);
  await page.getByRole("textbox", { name: "Text in Italian", exact: true }).fill("Ciao");
  const preview = page.locator('[data-guide="console-update-preview-en"]');
  await expect(preview.getByRole("heading", { name: subject })).toBeVisible();
  await expect(preview.getByRole("link", { name: "https://example.org/news" })).toBeVisible();
  await expect(preview).toContainText("<b>Not bold</b>");
  await expect(state).toHaveText("Send yourself a test of this text first.");
  await expect(send).toBeDisabled();
  await expectNoViolations(page);

  const started = new Date(Date.now() - 1000);
  await testButton.click();
  await expect(state).toContainText(`Test sent to ${me}`);
  expect(await readMail(me, new RegExp(`^\\[Test\\] ${subject}$`), started)).toContain("Hello,");
  await readMail(me, new RegExp(`^\\[Prova\\] Novità ${subject}$`), started);
  await expect(send).toBeEnabled();

  // Another text is another email: it needs its own test. The tested one may go again.
  await page.getByRole("textbox", { name: "Text in Italian", exact: true }).fill("Ciao!");
  await expect(send).toBeDisabled();
  await page.getByRole("textbox", { name: "Text in Italian", exact: true }).fill("Ciao");
  await expect(send).toBeEnabled();
  // A reload keeps the draft and its test.
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Subject", exact: true })).toHaveValue(subject);
  await expect(send).toBeEnabled();

  await send.click();
  const dialog = page.locator('[data-guide="console-update-confirm"]');
  await expect(dialog).toContainText(/goes to \d+ people who asked for updates/);
  await expectNoViolations(page);
  // Other specs' accounts ask for updates meanwhile, and the number must be the one shown.
  await expect(async () => {
    if (await dialog.isVisible()) {
      await dialog.locator('[data-guide="console-update-confirm-send"]').click();
    }
    await expect(dialog).toHaveCount(0, { timeout: 2000 });
  }).toPass();
  const row = page.locator('[data-guide="console-update-sent-row"]', { hasText: subject });
  await expect(row).toContainText(me);
  await expect(page.getByRole("textbox", { name: "Subject", exact: true })).toHaveValue("");

  // One each, in their language; nobody else.
  // They go out 2 seconds apart, and others may be before them.
  const patience = 90_000;
  const text = await readMail(reader, new RegExp(`^${subject}$`), started, patience);
  await readMail(italian, new RegExp(`^Novità ${subject}$`), started, patience);
  expect(await mailsSince(reader, started, /./)).toBe(1);
  expect(await mailsSince(never, started, /./)).toBe(0);

  // The link, on a browser nobody is signed in on.
  const link = /Stop these emails: (\S+)/.exec(text)?.[1] ?? "";
  expect(link).toContain("/unsubscribe#");
  const stranger = await (await browser.newContext()).newPage();
  await stranger.goto(link);
  await expect(stranger.getByRole("heading", { name: "Stop emails about updates" })).toBeVisible();
  await expectNoViolations(stranger);
  await stranger.locator('[data-guide="unsubscribe-act"]').click();
  await expect(stranger.getByRole("heading", { name: "Stopped" })).toBeVisible();
  await stranger.goto("/unsubscribe#nothing");
  await stranger.reload();
  await stranger.locator('[data-guide="unsubscribe-act"]').click();
  await expect(stranger.getByRole("alert").filter({ hasText: "not valid" })).toBeVisible();
  await stranger.context().close();
});

test("the Console counts demo accounts, and lists them", async ({ page }) => {
  const visitor = createUser(uniqueEmail("counted"));
  operatorSql("UPDATE users SET tier = 'demo' WHERE email = %s", [visitor]);
  await signInAsSuperadmin(page);
  await page.goto("/admin");
  const line = page.locator('[data-guide="console-overview-demo"]');
  await expect(line).toContainText(/\d+ in all · \d+ new this week · \d+ opened a demo/);
  await expectNoViolations(page);
  await line.getByRole("link", { name: "See demo accounts" }).click();

  await expect(page).toHaveURL("/admin/users?tier=demo");
  const figures = page.locator('[data-guide="console-demo-figures"]');
  await expect(figures.locator('[data-guide="console-demo-total"]')).toContainText(/[1-9]/);
  await expect(figures.locator('[data-guide="console-demo-note"]')).toContainText(
    /Visits are counted since .+ Deleted accounts and projects are not counted\./,
  );
  await expect(figures.getByText("New accounts, last 12 weeks")).toBeVisible();
  await figures.getByRole("radio", { name: "Month" }).click();
  await expect(figures.getByText("New accounts, last 12 months")).toBeVisible();
  await expect(page.locator('[data-guide="user-status"]').first()).toBeVisible();
  // Demo accounts alone are listed: the superadmin is not among them.
  await page.getByRole("searchbox", { name: "Search by name or email" }).fill(visitor);
  await expect(page.locator('[data-guide="console-user-row"]')).toHaveCount(1);
  await expect(page.locator('[data-guide="console-user-row"]')).toContainText(visitor);
  await expectNoViolations(page);
});
