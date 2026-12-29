import { expect, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { completeWelcome, readOtp, setUpKeys, uniqueEmail } from "./helpers.ts";

test("anyone signs up for a demo account: browser check, code, profile and terms", async ({
  page,
}) => {
  const email = uniqueEmail("demo");
  await page.goto("/sign-in");
  await page.locator('[data-guide="sign-in-sign-up"]').click();
  await expect(page).toHaveURL("/sign-up");
  await expect(page.getByRole("heading", { name: "Try the demo" })).toBeVisible();
  await expectNoViolations(page);

  const requested = new Date(Date.now() - 1000);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Send code" }).click();
  // The browser solves the proof of work before the code is sent.
  await expect(page.getByLabel("Code")).toBeVisible();
  await expectNoViolations(page);
  await page.getByLabel("Code").fill(await readOtp(email, requested));
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page).not.toHaveURL(/\/sign-up/);

  // The welcome form asks for the profile and the research-use terms before anything else.
  await expect(page.locator('[data-guide="welcome"]')).toBeVisible();
  await completeWelcome(page);
  await setUpKeys(page);
  const me = await page.evaluate(async () => (await fetch("/v1/me")).json());
  expect(me).toMatchObject({ email, tier: "demo" });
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
  await expect(page.getByLabel("Email")).toHaveCount(0);
  await expectNoViolations(page);
});
