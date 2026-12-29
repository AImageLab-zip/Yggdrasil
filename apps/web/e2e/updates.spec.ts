/**
 * Emails about updates (spec §9, §13): a superadmin writes one, sees it, picks the people and sends
 * it to them; its link stops them without signing in. And the Console's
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

const picker = (page: Page) => ({
  search: page.locator('[data-guide="console-update-people-search"]').getByRole("searchbox"),
  count: page.locator('[data-guide="console-update-people-count"]'),
  all: page.locator('[data-guide="console-update-people-all"]'),
  unasked: page.locator('[data-guide="console-update-people-unasked"]'),
  clear: page.locator('[data-guide="console-update-people-clear"]'),
  row: (email: string) =>
    page.locator('[data-guide="console-update-person"]', { hasText: email }).first(),
});

test("a superadmin writes an email, picks people and sends it, and its link stops them", async ({
  page,
  browser,
}) => {
  test.slow();
  // One word in all their addresses, and in nobody else's: the search shows them alone.
  const group = letters();
  const reader = createUser(uniqueEmail(`${group}-reader`));
  const italian = createUser(uniqueEmail(`${group}-lettrice`));
  const never = createUser(uniqueEmail(`${group}-never`));
  const demo = createUser(uniqueEmail(`${group}-demo`));
  const stopped = createUser(uniqueEmail(`${group}-stopped`));
  operatorSql("UPDATE users SET updates_consented_at = now() WHERE email = ANY(%s)", [
    `{${reader},${italian},${stopped}}`,
  ]);
  operatorSql("UPDATE users SET updates_withdrawn_at = now() WHERE email = %s", [stopped]);
  operatorSql("UPDATE users SET locale = 'it' WHERE email = %s", [italian]);
  operatorSql("UPDATE users SET tier = 'demo' WHERE email = %s", [demo]);

  await signInAsSuperadmin(page);
  const me = await page.evaluate(
    async () => ((await (await fetch("/v1/me")).json()) as { email: string }).email,
  );
  await page.goto("/admin/users");
  await page.locator('[data-guide="console-update-emails"]').click();
  await expect(page.getByRole("heading", { name: "Emails about updates" })).toBeVisible();
  const { test: testButton, send, state } = composer(page);
  const { search, count, all, unasked, clear, row } = picker(page);
  await expect(testButton).toBeDisabled();
  await expect(send).toBeDisabled();

  const subject = `News ${letters()}`;
  const field = (name: string) => page.getByRole("textbox", { name, exact: true });
  await field("Subject").fill(subject);
  await field("Text").fill("Hello,\nsee https://example.org/news.\n\n<b>Not bold</b>");
  await page.locator('[data-guide="console-update-italian"]').click();
  await expect(testButton).toBeDisabled();
  await field("Subject in Italian").fill(`Novità ${subject}`);
  await field("Text in Italian").fill("Ciao");
  const preview = page.locator('[data-guide="console-update-preview-en"]');
  await expect(preview.getByRole("heading", { name: subject })).toBeVisible();
  await expect(preview.getByRole("link", { name: "https://example.org/news" })).toBeVisible();
  await expect(preview).toContainText("<b>Not bold</b>");
  await expect(state).toHaveText("Pick at least one person.");
  await expect(send).toBeDisabled();

  // The filter shows them; only who asked is picked with what is shown.
  await search.fill(group);
  await expect(page.locator('[data-guide="console-update-person"]')).toHaveCount(5);
  await expect(row(stopped)).toContainText("Unsubscribed");
  await expect(row(stopped).getByRole("checkbox")).toBeDisabled();
  await expect(row(never)).toContainText("Did not ask for updates");
  await expect(row(demo)).toContainText("Demo account");
  await expect(all).toHaveText("Select all shown (2)");
  await all.click();
  await expect(count).toHaveText("2 selected");
  await expect(row(never).getByRole("checkbox")).not.toBeChecked();
  await expect(unasked).toHaveText("Also select 2 who did not ask");
  await unasked.click();
  await expect(count).toHaveText("4 selected");
  await expect(unasked).toHaveCount(0);
  await row(demo).locator("label").click();
  await expect(count).toHaveText("3 selected");
  await expect(preview).toContainText("because you asked");
  await expect(preview).toContainText("because you have an account");
  await expectNoViolations(page);

  // Another filter, and a reload, keep who is picked.
  await page.locator('[data-guide="console-update-people-kind"]').getByRole("button").click();
  await page.getByRole("option", { name: "Demo accounts" }).click();
  await expect(page.locator('[data-guide="console-update-person"]')).toHaveCount(1);
  await expect(count).toHaveText("3 selected");
  await page.reload();
  await expect(field("Subject")).toHaveValue(subject);
  await expect(count).toHaveText("3 selected");
  await expect(send).toHaveText("Send to 3 people");
  await expect(send).toBeEnabled();

  // A test is there for who wants it.
  const started = new Date(Date.now() - 1000);
  await testButton.click();
  await expect(state).toHaveText(`Test sent to ${me}.`);
  expect(await readMail(me, new RegExp(`^\\[Test\\] ${subject}$`), started)).toContain("Hello,");
  await readMail(me, new RegExp(`^\\[Prova\\] Novità ${subject}$`), started);

  await send.click();
  const dialog = page.locator('[data-guide="console-update-confirm"]');
  for (const email of [reader, italian, never]) await expect(dialog).toContainText(email);
  await expect(dialog).not.toContainText(demo);
  await expect(dialog).toContainText("1 of them did not ask for updates.");
  await expectNoViolations(page);
  await dialog.locator('[data-guide="console-update-confirm-send"]').click();
  await expect(dialog).toHaveCount(0);
  const sentRow = page.locator('[data-guide="console-update-sent-row"]', { hasText: subject });
  await expect(sentRow).toContainText(me);
  await expect(field("Subject")).toHaveValue("");
  await expect(count).toHaveText("0 selected");
  await expect(clear).toBeDisabled();

  // One each, in their language, with the true reason; nobody else.
  // They go out 2 seconds apart, and others may be before them.
  const patience = 90_000;
  const text = await readMail(never, new RegExp(`^${subject}$`), started, patience);
  expect(text).toContain("because you have an account on Yggdrasil");
  expect(await readMail(reader, new RegExp(`^${subject}$`), started, patience)).toContain(
    "because you asked to be told",
  );
  await readMail(italian, new RegExp(`^Novità ${subject}$`), started, patience);
  expect(await mailsSince(reader, started, /./)).toBe(1);
  for (const email of [demo, stopped]) expect(await mailsSince(email, started, /./)).toBe(0);

  // The link, on a browser nobody is signed in on, for a person who never asked.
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

  // The same text for another person: who has it, or said no meanwhile, cannot be picked.
  await page.reload();
  await sentRow.locator('[data-guide="console-update-sent-open"]').click();
  const who = page.locator('[data-guide="console-update-sent-people"]');
  await expect(who).toContainText(never);
  await expectNoViolations(page);
  await who.locator('[data-guide="console-update-sent-again"]').click();
  await expect(field("Subject")).toHaveValue(subject);
  await search.fill(group);
  await expect(row(reader)).toContainText("Already got this email");
  await expect(row(reader).getByRole("checkbox")).toBeDisabled();
  await expect(row(never).getByRole("checkbox")).toBeDisabled();
  await expect(all).toBeDisabled();
  await row(demo).locator("label").click();
  await expect(send).toHaveText("Send to 1 person");

  // The page works on a phone, without scrolling sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(row(demo).getByRole("checkbox")).toBeChecked();
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(wide).toBeLessThanOrEqual(390);
  await expectNoViolations(page);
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
