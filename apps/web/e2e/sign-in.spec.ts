import { expect, test } from "@playwright/test";
import {
  completeWelcome,
  createUser,
  expectLegalLinks,
  readOtp,
  setUpKeys,
  signInWithOtp,
  uniqueEmail,
} from "./helpers.ts";

test("email code sign-in and sign-out", async ({ page }) => {
  const email = createUser(uniqueEmail());

  await signInWithOtp(page, email);
  await setUpKeys(page);
  await expect(page).toHaveURL("/");
  // The signed-in app's About dialog (in the Help menu) links the terms of use and the privacy
  // notice.
  await page.getByRole("button", { name: "Help" }).click();
  await page.getByRole("menuitem", { name: "About Yggdrasil" }).click();
  await expectLegalLinks(page.getByRole("dialog", { name: "About Yggdrasil" }));
  await page.getByRole("button", { name: "Close" }).click();

  await page.getByRole("button", { name: email }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");

  // The session is gone: protected pages send the user back to sign-in.
  await page.goto("/devices");
  await expect(page).toHaveURL("/sign-in?redirect=%2Fdevices");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});

test("the sign-in page links the terms of use and the privacy notice", async ({ page }) => {
  await page.goto("/sign-in");
  const legal = page.getByRole("navigation", { name: "Legal" });
  await expect(legal.getByRole("link", { name: /^Terms of use/ })).toBeVisible();
  await expect(legal.getByRole("link", { name: /^Privacy notice/ })).toBeVisible();
  await expectLegalLinks(legal);
  // Following one opens the landing site's page in a new tab; the sign-in page stays.
  const opened = page.context().waitForEvent("page");
  await legal.getByRole("link", { name: /^Terms of use/ }).click();
  const terms = await opened;
  await expect(terms.getByRole("heading", { name: "Terms of use", level: 1 })).toBeVisible();
  await expect(terms.getByText("Version 1.0", { exact: false })).toBeVisible();
  await terms.close();
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeVisible();
});

test("sign-in returns to the page that asked for it", async ({ page }) => {
  const email = createUser(uniqueEmail());

  await page.goto("/devices");
  await expect(page).toHaveURL(/\/sign-in\?redirect=%2Fdevices$/);
  const requested = new Date(Date.now() - 1000);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  // Pasted codes may carry spaces; the field keeps the digits, and Enter goes on.
  const code = await readOtp(email, requested);
  await page.getByLabel("Code").fill(`${code.slice(0, 3)} ${code.slice(3)}`);
  await expect(page.getByLabel("Code")).toHaveValue(code);
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL("/account/devices");
  await completeWelcome(page);
  await expect(page.getByRole("heading", { name: "Devices" })).toBeVisible();
});

test("a wrong code gets a plain error", async ({ page }) => {
  const email = createUser(uniqueEmail());

  await page.goto("/sign-in");
  const requested = new Date(Date.now() - 1000);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const code = await readOtp(email, requested);
  const wrong = code === "00000000" ? "11111111" : "00000000";
  await page.getByLabel("Code").fill(wrong);
  await page.getByRole("button", { name: "Continue", exact: true }).click();

  await expect(page.getByText(/^Wrong or expired code\./)).toBeVisible();
  await expect(page).toHaveURL("/sign-in");
});

test("an expired access token is refreshed without leaving the page", async ({ page, context }) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);

  // `__Host-` cookies (Secure, Path=/, no Domain) must survive on http://localhost (Chrome
  // treats it as a secure context).
  const cookies = await context.cookies();
  expect(cookies.map((c) => c.name).sort()).toEqual([
    "__Host-ygg_access",
    "__Host-ygg_browser",
    "__Host-ygg_refresh",
  ]);
  for (const cookie of cookies) {
    expect(cookie).toMatchObject({ path: "/", secure: true, httpOnly: true, sameSite: "Strict" });
  }

  await context.clearCookies({ name: "__Host-ygg_access" });
  const refreshes: string[] = [];
  page.on("request", (r) => r.url().endsWith("/v1/auth/refresh") && refreshes.push(r.url()));
  await page.getByRole("button", { name: email }).click();
  await page.getByRole("menuitem", { name: "Devices" }).click();

  await expect(page.getByRole("heading", { name: "Devices" })).toBeVisible();
  await expect(page.getByText("This device")).toBeVisible();
  expect(refreshes).toHaveLength(1);
});
