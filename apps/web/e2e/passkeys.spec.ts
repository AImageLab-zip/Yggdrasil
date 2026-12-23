import { expect, type Page, test } from "@playwright/test";
import {
  accountMenu,
  addVirtualAuthenticator,
  createUser,
  setUpKeys,
  signInWithOtp,
  uniqueEmail,
} from "./helpers.ts";

const passkeySlots = (page: Page) => page.locator('[data-guide="device"][data-slot="passkey-prf"]');

test("register a passkey, then sign in with it", async ({ page }) => {
  await addVirtualAuthenticator(page);
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);

  await page.getByRole("button", { name: email }).click();
  await page.getByRole("menuitem", { name: "Passkeys" }).click();
  await expect(page.getByText("No passkeys yet.")).toBeVisible();
  await page.getByLabel("Name (optional)").fill("E2E authenticator");
  await page.getByRole("button", { name: "Add passkey" }).click();

  const passkey = page.locator('[data-guide="passkey"]');
  await expect(passkey).toHaveCount(1);
  await expect(passkey).toContainText("E2E authenticator");
  await expect(passkey).toContainText("Signs in and opens data");

  await page.getByRole("button", { name: email }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");

  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();

  await page.goto("/devices");
  await expect(page.locator('[data-guide="device"][data-current]')).toContainText("Passkey");
});

test("delete a passkey", async ({ page }) => {
  await addVirtualAuthenticator(page);
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);
  await page.goto("/passkeys");
  await page.getByRole("button", { name: "Add passkey" }).click();
  await expect(page.locator('[data-guide="passkey"]')).toContainText("Unnamed passkey");

  // Review finding G2-L5: an email-code session cannot delete passkeys.
  await expect(page.getByRole("button", { name: "Delete" })).toHaveCount(0);
  await expect(
    page.getByText("Passkeys can be deleted only after signing in with one that opens data.", {
      exact: false,
    }),
  ).toBeVisible();

  await accountMenu(page, email, "Sign out");
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page).toHaveURL("/");
  await page.goto("/passkeys");
  await page.getByRole("button", { name: "Delete" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Delete this passkey?" });
  await dialog.getByRole("button", { name: "Delete" }).click();

  // The passkey opened this session, which ends with it.
  await expect(page).toHaveURL(/\/sign-in/);
  await signInWithOtp(page, email);
  await page.goto("/passkeys");
  await expect(page.getByText("No passkeys yet.")).toBeVisible();
});

// Owner decision, 27 November 2026: a passkey is optional for superadmins too (the command line
// cannot use one).
test("a superadmin signs in with an email code and reaches the console", async ({ page }) => {
  const email = createUser(uniqueEmail("root"), { superadmin: true });
  await signInWithOtp(page, email);

  // A superadmin's start page is the console.
  await expect(page).toHaveURL("/admin");
  await page.goto("/devices");
  await expect(page.getByRole("heading", { name: "Devices" })).toBeVisible();
  await expect(page.locator('[data-guide="device"][data-current]')).toBeVisible();
});

// The Passkeys page used to register sign-in credentials only, while users believed the
// passkey also unlocked their keys.
test("a passkey added on the Passkeys page unlocks the keys after a Lock", async ({ page }) => {
  await addVirtualAuthenticator(page);
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);

  // In-app navigation: this tab's keys stay unlocked.
  await accountMenu(page, email, "Passkeys");
  await expect(page.locator('[data-guide="passkeys-locked"]')).toHaveCount(0);
  await page.getByLabel("Name (optional)").fill("Laptop");
  await page.getByRole("button", { name: "Add passkey" }).click();
  await expect(page.getByText("Passkey added. It signs in and opens your data.")).toBeVisible();
  await accountMenu(page, email, "Devices");
  await expect(passkeySlots(page)).toHaveCount(1);
  await expect(passkeySlots(page)).toContainText("Passkey · Laptop");
  // This browser stops being a trusted device, so only the passkey unlocks here.
  await accountMenu(page, email, "Security");
  await page.locator('[data-guide="security-remove-device"]').click();
  await page.locator('[data-guide="key-slot-remove-confirm"]').click();
  await expect(page.locator('[data-guide="security-trust-device"]')).toBeVisible();
  await accountMenu(page, email, "Devices");
  await expect(page.locator('[data-guide="device"][data-slot="device"]')).toHaveCount(0);

  await accountMenu(page, email, "Lock");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
  await page.getByRole("button", { name: "Continue with a passkey" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
});

test("a passkey without PRF added on the Passkeys page says it does not unlock", async ({
  page,
}) => {
  await addVirtualAuthenticator(page, { prf: false });
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);

  await accountMenu(page, email, "Passkeys");
  await page.getByRole("button", { name: "Add passkey" }).click();
  await expect(
    page.getByText("It can sign in but cannot open data", { exact: false }),
  ).toBeVisible();
  await expect(page.locator('[data-guide="passkey"]')).not.toContainText("Signs in and opens data");
  await accountMenu(page, email, "Devices");
  await expect(page.locator('[data-guide="device"][data-slot="device"]')).toHaveCount(1);
  await expect(passkeySlots(page)).toHaveCount(0);
});

test("with the keys locked, the Passkeys page says a new passkey will not unlock them", async ({
  page,
}) => {
  await addVirtualAuthenticator(page);
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);

  // Locked by hand, the keys stay locked on the Passkeys page, which does not unlock them.
  await accountMenu(page, email, "Lock");
  await accountMenu(page, email, "Passkeys");
  const notice = page.locator('[data-guide="passkeys-locked"]');
  await expect(notice).toContainText("will only sign in");
  await page.getByRole("button", { name: "Add passkey" }).click();
  await expect(page.getByText("your data was locked", { exact: false })).toBeVisible();
  await notice.getByRole("link", { name: "Unlock" }).click();
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();

  // Once the keys are unlocked, that passkey gains its key slot from the Passkeys page.
  await page.getByRole("button", { name: "Continue on this browser" }).click();
  await accountMenu(page, email, "Passkeys");
  const passkey = page.locator('[data-guide="passkey"]');
  await expect(passkey).toContainText("Signs in only");
  await passkey.getByRole("button", { name: "Open my data with it" }).click();
  await expect(page.getByText("This passkey now opens your data.")).toBeVisible();
  await expect(passkey).toContainText("Signs in and opens data");
  await accountMenu(page, email, "Devices");
  await expect(passkeySlots(page)).toHaveCount(1);
});
