/**
 * The public sign-up (spec §9): one page and an emailed code, then the demo. The suite's database
 * holds the demo projects of other specs too, so what `GET /v1/projects` answers is cut down to the
 * seed's where a test needs exactly one.
 */
import { devices, expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { createUser, PROFILE, signUp, uniqueEmail } from "./helpers.ts";
import { OPEN_SEED_TITLE } from "./seeded.ts";

// A visitor's own browser: nothing set in it yet.
test.use({ storageState: { cookies: [], origins: [] } });

/** As on an installation with one demo project. */
async function oneDemo(page: Page): Promise<void> {
  await page.route(/\/v1\/projects(\?|$)/, async (route) => {
    const response = await route.fetch();
    const projects = (await response.json()) as { title: string }[];
    await route.fulfill({ response, json: projects.filter((p) => p.title === OPEN_SEED_TITLE) });
  });
}

const account = (page: Page) =>
  page.evaluate(async () => (await fetch("/v1/me")).json() as Promise<Record<string, unknown>>);

/** From the sign-up page to the images of the demo, with nothing asked on the way. */
async function expectInTheDemo(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/projects\/[^/]+\/workspace/);
  await expect(page.locator('[data-guide="demo-banner"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-guide="welcome"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="password-first"]')).toHaveCount(0);
  // The workspace's tour is offered in its menu, not started over the images.
  await expect(page.locator("canvas").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(".driver-popover")).toHaveCount(0);
}

test("on a laptop: one page, the code, and the demo opens", async ({ page }) => {
  test.slow();
  await oneDemo(page);
  const email = uniqueEmail("demo");
  await page.goto("/sign-in");
  await page.locator('[data-guide="sign-in-sign-up"]').click();
  await expect(page).toHaveURL("/sign-up");
  await expect(page.getByRole("heading", { name: "Try the demo" })).toBeVisible();
  await expect(page.locator('[data-guide="terms-text"]')).toContainText("Not for commercial use.");
  // The kind of affiliation is not asked, and nobody gets emails they did not ask for.
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(page.locator('[data-guide="sign-up-updates"] input')).not.toBeChecked();
  await expectNoViolations(page);

  // A press with something missing says what, and sends nothing.
  const asked: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") asked.push(new URL(request.url()).pathname);
  });
  await page.getByRole("textbox", { name: "Email", exact: true }).fill(email);
  await page.getByRole("button", { name: "Send code" }).click();
  await expect(page.locator('[data-guide="terms-accept-required"]')).toBeVisible();
  await expect(page.getByText("Required.", { exact: true })).toHaveCount(3);
  expect(asked).toEqual([]);
  await expectNoViolations(page);

  // What is typed stays when the person looks elsewhere and comes back.
  await page.getByRole("textbox", { name: "Given name", exact: true }).fill(PROFILE.givenName);
  await page.locator('[data-guide="sign-up-sign-in"]').click();
  await expect(page).toHaveURL("/sign-in");
  await page.goBack();
  await expect(page.getByRole("textbox", { name: "Given name", exact: true })).toHaveValue(
    PROFILE.givenName,
  );

  await signUp(page, email);
  await expectInTheDemo(page);
  // Until the code was right, the server got the address alone.
  expect(asked.slice(0, 3)).toEqual(["/v1/auth/otp", "/v1/auth/otp/verify", "/v1/me/sign-up"]);
  expect(await account(page)).toMatchObject({
    email,
    tier: "demo",
    profile: { ...PROFILE, affiliation: null },
    updates: { wanted: false, consentedAt: null },
  });
});

test("on a phone: the same, with the box about updates ticked", async ({ browser }) => {
  test.slow();
  const phone = await browser.newContext({
    ...devices["Pixel 7"],
    storageState: { cookies: [], origins: [] },
  });
  const page = await phone.newPage();
  await oneDemo(page);
  await page.goto("/sign-up");
  await expect(page.getByRole("heading", { name: "Try the demo" })).toBeVisible();
  await expectNoViolations(page);
  const email = uniqueEmail("demo-phone");

  // Another address: the page still holds the rest.
  await page.getByRole("textbox", { name: "Email", exact: true }).fill(uniqueEmail("typo"));
  await page.getByRole("textbox", { name: "Given name", exact: true }).fill(PROFILE.givenName);
  await page.getByRole("textbox", { name: "Family name", exact: true }).fill(PROFILE.familyName);
  await page.getByRole("textbox", { name: "Institution", exact: true }).fill(PROFILE.institution);
  await page.locator('[data-guide="terms-accept"]').click();
  await page.locator('[data-guide="sign-up-updates"]').click();
  await page.getByRole("button", { name: "Send code" }).click();
  await expect(page.getByLabel("8-digit code")).toBeVisible();
  await expectNoViolations(page);
  await page.getByRole("button", { name: "Use a different email" }).click();
  await expect(page.getByRole("textbox", { name: "Institution", exact: true })).toHaveValue(
    PROFILE.institution,
  );
  await expect(page.locator('[data-guide="sign-up-updates"] input')).toBeChecked();
  // Both boxes as they were: the helper would press them again.
  await page.locator('[data-guide="terms-accept"]').click();
  await page.locator('[data-guide="sign-up-updates"]').click();
  await signUp(page, email, { updates: true });

  await expectInTheDemo(page);
  expect(await account(page)).toMatchObject({ email, updates: { wanted: true } });
  await phone.close();
});

test("with several demos it opens the list; an account that existed keeps its profile", async ({
  page,
}) => {
  await page.route(/\/v1\/projects(\?|$)/, async (route) => {
    const response = await route.fetch();
    const [first, ...rest] = (await response.json()) as { id: string; title: string }[];
    const second = { ...first, id: "00000000-0000-7000-8000-000000000002", title: "Second demo" };
    await route.fulfill({ response, json: [first, second, ...rest] });
  });
  await page.goto("/sign-up");
  const email = uniqueEmail("demos");
  await signUp(page, email);
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  await expect(page.getByText("Second demo")).toBeVisible();

  // The same address again, with another name: it signs in, and nothing is overwritten.
  await page.context().clearCookies();
  await page.goto("/sign-up");
  await signUp(page, email, { givenName: "Somebody" });
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  expect(await account(page)).toMatchObject({ profile: PROFILE });
});

test("somebody with a standard account is asked for what it lacks", async ({ page }) => {
  const email = createUser(uniqueEmail("standard"));
  await page.goto("/sign-up");
  await signUp(page, email);
  // The name came with them; the kind of affiliation is still theirs to say.
  const form = page.locator('[data-guide="welcome"]');
  await expect(form).toBeVisible();
  await expect(form.getByRole("textbox", { name: "Given name" })).toHaveValue(PROFILE.givenName);
  await expect(form.locator('[data-guide="terms-accept"]')).toHaveCount(0);
  await expectNoViolations(page);
  await form.getByText("Clinical", { exact: true }).click();
  await form.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(form).toHaveCount(0);
  expect(await account(page)).toMatchObject({
    tier: "standard",
    profile: { affiliation: "clinical" },
  });
});

test("an instance that takes no sign-ups says so and hides the link", async ({ page }) => {
  // The server answers `publicSignUp: false` unless YGG_PUBLIC_SIGN_UP is set (pytest covers the
  // server side); here the app's reaction to it.
  await page.route("**/v1/instance", (route) =>
    route.fulfill({
      json: { projectRequests: true, publicSignUp: false, termsUrl: null, privacyUrl: null },
    }),
  );
  await page.goto("/sign-in");
  await expect(page.getByRole("button", { name: "Email me a code", exact: true })).toBeVisible();
  await expect(page.locator('[data-guide="sign-in-sign-up"]')).toHaveCount(0);
  await page.goto("/sign-up");
  await expect(page.locator('[data-guide="sign-up-closed"]')).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Email", exact: true })).toHaveCount(0);
  await expectNoViolations(page);
});
