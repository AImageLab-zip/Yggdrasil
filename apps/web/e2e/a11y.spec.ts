import { expect, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import {
  accountMenu,
  addVirtualAuthenticator,
  createUser,
  setUpKeys,
  signInWithOtp,
  uniqueEmail,
  unlockScreen,
} from "./helpers.ts";

test("sign-in page has no axe violations", async ({ page }) => {
  await page.goto("/sign-in");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expectNoViolations(page);

  await page.getByLabel("Email").fill(uniqueEmail());
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByLabel("Code")).toBeVisible();
  await expectNoViolations(page);
});

test("devices page and About dialog have no axe violations", async ({ page }) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);
  await page.goto("/devices");
  await expect(page.getByText("This device")).toBeVisible();
  await expectNoViolations(page);

  await page.getByRole("button", { name: "Help" }).click();
  await page.getByRole("menuitem", { name: "About Yggdrasil" }).click();
  const about = page.getByRole("dialog", { name: "About Yggdrasil" });
  await expect(about.getByRole("link", { name: /^[0-9a-f]{12}$/ })).toHaveAttribute(
    "href",
    /\/tree\/[0-9a-f]{40}$/,
  );
  await expectNoViolations(page);
});

test("the theme chosen in the account menu overrides the system's and survives a reload", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);
  const html = page.locator("html");
  await expect(html).not.toHaveAttribute("data-theme", /./);
  const canvas = () =>
    page.evaluate(() =>
      getComputedStyle(document.documentElement).backgroundColor.replace(/\s/g, ""),
    );
  const light = await canvas();

  await page.getByRole("button", { name: email }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitemradio", { name: "System" })).toBeChecked();
  await menu.getByRole("menuitemradio", { name: "Dark" }).click();
  await expect(html).toHaveAttribute("data-theme", "dark");
  expect(await canvas()).not.toBe(light);
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await expectNoViolations(page);
  // The sweep left the system in dark: back to light, which the dark choice still overrides.
  await page.emulateMedia({ colorScheme: "light" });
  expect(await canvas()).not.toBe(light);

  await page.getByRole("button", { name: email }).click();
  await expect(menu.getByRole("menuitemradio", { name: "Dark" })).toBeChecked();
  await menu.getByRole("menuitemradio", { name: "System" }).click();
  await expect(html).not.toHaveAttribute("data-theme", /./);
  expect(await canvas()).toBe(light);
});

test("key setup, unlock and security pages have no axe violations", async ({ page }) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);
  await accountMenu(page, email, "Security");
  await expect(page.locator('[data-guide="password-change"]')).toBeVisible();
  await expect(page.locator('[data-guide="approve-device"]')).toBeVisible();
  await expectNoViolations(page);
  // The password form's errors.
  await page.locator('[data-guide="password-new"] input').fill("short");
  await page.locator('[data-guide="password-save"]').click();
  await expect(page.locator('[data-guide="password-new"]')).toContainText("Too short.");
  await expectNoViolations(page);

  await accountMenu(page, email, "Lock");
  await expect(unlockScreen(page)).toBeVisible();
  await expect(page.locator('[data-guide="unlock-password"]')).toBeVisible();
  await expectNoViolations(page);
  // The new device's side of an approval: its QR code and code.
  await page.getByRole("button", { name: "Approve from another device" }).click();
  await expect(page.locator('[data-guide="approval-code"]')).toBeVisible();
  await expectNoViolations(page);
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "I lost them: start over" }).click();
  await expect(page.getByRole("alertdialog", { name: "Start over?" })).toBeVisible();
  await expectNoViolations(page);
});

// Audit ONB-20: axe reported unnamed role="img" elements while toasts or a failed key setup were
// on screen.
test("a failed key setup and toasts on the Passkeys page have no axe violations", async ({
  page,
}) => {
  await addVirtualAuthenticator(page);
  const email = createUser(uniqueEmail());
  // The first save of the new keys fails: the setup page says so and offers Try again.
  let failed = false;
  await page.route("**/v1/me/keys", async (route) => {
    if (route.request().method() !== "PUT" || failed) return route.fallback();
    failed = true;
    await route.fulfill({
      status: 503,
      contentType: "application/problem+json",
      body: JSON.stringify({ type: "about:blank", title: "Unavailable", status: 503 }),
    });
  });
  await signInWithOtp(page, email);
  const setup = page.locator('[data-guide="key-setup"]');
  await expect(setup.getByRole("alert")).toBeVisible();
  await expectNoViolations(page);
  await setup.getByRole("button", { name: "Try again" }).click();

  // The data password comes next; then adding and renaming a passkey add toasts.
  await expect(page.locator('[data-guide="password-first"]')).toBeVisible();
  await expectNoViolations(page);
  await setUpKeys(page);
  await accountMenu(page, email, "Passkeys");
  await page.getByLabel("Name (optional)").fill("First");
  await page.getByRole("button", { name: "Add passkey" }).click();
  const passkey = page.locator('[data-guide="passkey"]');
  await expect(passkey).toContainText("First");
  await passkey.locator('[data-guide="passkey-rename"]').click();
  const dialog = page.getByRole("dialog", { name: "Rename this passkey" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("Renamed");
  await dialog.locator('[data-guide="passkey-rename-confirm"]').click();
  await expect(passkey).toContainText("Renamed");
  expect(await page.locator('[role="alertdialog"]').count()).toBeGreaterThanOrEqual(1);
  await expectNoViolations(page);
});
