import { expect, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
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
  await expect(page.getByRole("button", { name: "Email me a code", exact: true })).toBeVisible();
});

test("sign-in returns to the page that asked for it", async ({ page }) => {
  const email = createUser(uniqueEmail());

  await page.goto("/devices");
  await expect(page).toHaveURL(/\/sign-in\?redirect=%2Fdevices$/);
  const requested = new Date(Date.now() - 1000);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Email me a code", exact: true }).click();
  // Pasted codes may carry spaces; the field keeps the digits, and Enter goes on.
  const code = await readOtp(email, requested);
  await page.getByLabel("Code").fill(`${code.slice(0, 3)} ${code.slice(3)}`);
  await expect(page.getByLabel("Code")).toHaveValue(code);
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL("/account/devices");
  await completeWelcome(page);
  await expect(page.getByRole("heading", { name: "Devices" })).toBeVisible();
});

test("the code has a box for each digit, and is one field", async ({ page }) => {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(uniqueEmail("boxes"));
  await page.keyboard.press("Enter");
  const code = page.locator('[data-guide="sign-in-code"]');
  const field = code.getByRole("textbox", { name: "8-digit code" });
  await expect(field).toBeFocused();
  const boxes = code.locator("[data-code-boxes] > span");
  await expect(boxes).toHaveCount(8);
  await page.keyboard.type("12a34 5");
  await expect(boxes).toHaveText(["1", "2", "3", "4", "5", "", "", ""]);
  // A click on a digit puts that one right, and the caret stays among the digits.
  const second = await boxes.nth(1).boundingBox();
  if (!second) throw new Error("no second box");
  await page.mouse.click(second.x + second.width / 2, second.y + second.height / 2);
  await page.keyboard.type("9");
  await expect(field).toHaveValue("19345");
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await expect(field).toHaveValue("1934");
  // Pasted over the middle, a whole code takes the place of what was there.
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText("Your code: 8765 4321 (10 min)"));
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ControlOrMeta+v");
  await expect(field).toHaveValue("87654321");
  // Narrow, as a phone or a page at 400%: the boxes share the row.
  await page.setViewportSize({ width: 320, height: 640 });
  const last = await boxes.last().boundingBox();
  expect((last?.x ?? 0) + (last?.width ?? 0)).toBeLessThanOrEqual(320 - 8);
  await expectNoViolations(page);
});

test("a wrong code gets a plain error", async ({ page }) => {
  const email = createUser(uniqueEmail());

  await page.goto("/sign-in");
  const requested = new Date(Date.now() - 1000);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Email me a code", exact: true }).click();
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
