/**
 * The account's profile and the research-use terms (spec §9): a new account answers the welcome
 * form before any page, the profile page keeps changes as they are typed, and a new version of
 * the terms asks again with the profile filled in.
 */
import { expect, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import {
  createUser,
  operatorSql,
  readOtp,
  setUpKeys,
  signInWithOtp,
  uniqueEmail,
} from "./helpers.ts";

test("a new account gives its profile and accepts the terms first", async ({ page }) => {
  const email = createUser(uniqueEmail("welcome"));
  await page.goto("/devices");
  const requested = new Date(Date.now() - 1000);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Email me a code", exact: true }).click();
  await page.getByLabel("Code").fill(await readOtp(email, requested));
  await page.getByRole("button", { name: "Continue", exact: true }).click();

  // Whatever the address, the welcome form comes first.
  await expect(page).toHaveURL("/account/devices");
  const form = page.locator('[data-guide="welcome"]');
  await expect(form.getByRole("heading", { name: "About you" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Devices" })).toHaveCount(0);
  const terms = form.locator('[data-guide="terms-text"]');
  await expect(terms).not.toContainText("Draft");
  await expect(terms).toContainText("Not for commercial use.");
  await expect(terms).toContainText("Annotation activity is recorded for research.");
  await expect(terms).toContainText("The platform is not a medical device.");
  await expectNoViolations(page);

  const accept = form.getByRole("button", { name: "Accept and continue" });
  await form.getByRole("textbox", { name: "Given name" }).fill("Grace");
  await form.getByRole("textbox", { name: "Family name" }).fill("Hopper");
  await form.getByText("Clinical", { exact: true }).click();
  await form.getByRole("textbox", { name: "Institution" }).fill("Policlinico di Modena");
  // Nothing goes without the terms accepted, and the form says so.
  await accept.click();
  await expect(form.locator('[data-guide="terms-accept-required"]')).toHaveText(
    "Accept the terms to continue.",
  );
  await form.getByText("I accept the terms", { exact: true }).click();
  await accept.click();

  await expect(page.getByRole("heading", { name: "Devices" })).toBeVisible();
  await expect(form).toHaveCount(0);

  // The profile page: changes go to the server as they are typed.
  await page.getByRole("button", { name: email }).click();
  await page.getByRole("menuitem", { name: "Profile" }).click();
  await expect(page).toHaveURL("/account/profile");
  await expect(page.locator('[data-guide="terms-accepted"]')).toContainText("Accepted ");
  const sent = page.waitForResponse(
    (response) => response.url().endsWith("/v1/me/profile") && response.status() === 200,
  );
  await page.getByRole("textbox", { name: "Institution" }).fill("University of Modena");
  await sent;
  await expect(page.locator('[data-guide="profile-state"]')).toHaveText("Up to date");
  await page.getByRole("textbox", { name: "Institution" }).fill("");
  await expect(page.locator('[data-guide="profile-state"]')).toHaveText("All fields required.");
  await expect(page.getByText("Required.", { exact: true })).toBeVisible();
  // The incomplete edit is not sent, and this tab keeps it across a reload.
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Institution" })).toHaveValue("");
  await page.getByRole("textbox", { name: "Institution" }).fill("University of Modena");
  await expect(page.locator('[data-guide="profile-state"]')).toHaveText("Up to date");
  await expect(page.getByRole("radio", { name: "Clinical" })).toBeChecked();
  await expectNoViolations(page);
});

test("a new version of the terms asks again, the profile kept", async ({ page }) => {
  const email = createUser(uniqueEmail("new-terms"));
  await signInWithOtp(page, email);
  await setUpKeys(page);

  // As if the account had accepted an earlier version only.
  operatorSql("UPDATE users SET terms_version = %s WHERE email = %s", ["2020-01", email]);
  await page.reload();

  const form = page.locator('[data-guide="welcome"]');
  await expect(form.getByText("The terms changed.")).toBeVisible();
  await expect(form.getByRole("textbox", { name: "Given name" })).toHaveValue("Erika");
  await form.getByText("I accept the terms", { exact: true }).click();
  await form.getByRole("button", { name: "Accept and continue" }).click();
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
});
