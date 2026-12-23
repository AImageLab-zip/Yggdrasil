import { expect, type Page, test } from "@playwright/test";
import { projectSafetyCode } from "@yggdrasil/crypto";
import { expectNoViolations } from "./axe.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  accountMenu,
  addVirtualAuthenticator,
  approveDevice,
  choosePassword,
  createUser,
  openOtherWays,
  setUpKeys,
  signInWithOtp,
  uniqueEmail,
  unlockScreen,
  unlockWithDeviceKey,
  unlockWithPassword,
} from "./helpers.ts";

const projects = (page: Page) => page.getByRole("heading", { name: "Projects" });

/** The account's public identity keys as the server holds them. */
function publicKeys(page: Page): Promise<{ x25519: string; ed25519: string }> {
  return page.evaluate(async () => {
    const { x25519, ed25519 } = await (await fetch("/v1/me/keys")).json();
    return { x25519, ed25519 };
  });
}

/** Calls a key operation in the page's own crypto worker; resolves to its error code or "ok". */
function tryKeyOperation(page: Page): Promise<string> {
  return page.evaluate(async () => {
    // The dev server serves the module the app already loaded, so this is the same worker.
    const keys = await import(/* @vite-ignore */ `${"/src/crypto/keys.ts"}`);
    const me = await (await fetch("/v1/me")).json();
    const bundle = await keys.latestBundle(
      { fetchQuery: (options: { queryFn: () => unknown }) => options.queryFn() },
      me.id,
    );
    try {
      // Signing a change needs the identity, and stores nothing.
      await keys.keyWorker().signBundleChange(bundle, bundle);
      return "ok";
    } catch (error) {
      return (error as { code: string }).code;
    }
  });
}

test("the first sign-in makes the keys, then asks for the data password; a reload unlocks by itself", async ({
  page,
}) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  // The keys are made and this browser trusted without a prompt; the data password comes next,
  // with its warning, and the app does not open without it, even after a reload.
  const form = page.locator('[data-guide="password-first"]');
  await expect(form).toBeVisible();
  await expect(form.locator('[data-guide="password-warning"]')).toHaveText(
    "Never forget this password",
  );
  await expect(projects(page)).toHaveCount(0);
  await form.locator('[data-guide="password-new"] input').fill("twelve chars");
  await form.locator('[data-guide="password-repeat"] input').fill("twelve charz");
  await form.locator('[data-guide="password-save"]').click();
  await expect(form.locator('[data-guide="password-repeat"]')).toContainText(
    "The two passwords differ.",
  );
  await page.reload();
  await expect(form).toBeVisible();
  await setUpKeys(page);
  await accountMenu(page, email, "Security");
  // The password is a second way in: nothing asks for one.
  await expect(page.locator('[data-guide="security-one-way"]')).toHaveCount(0);

  // Your devices: this browser once, signed in and holding the one device slot.
  await accountMenu(page, email, "Devices");
  const slots = page.locator('[data-guide="device"][data-slot]');
  await expect(slots).toHaveCount(1);
  await expect(slots).toHaveAttribute("data-slot", "device");
  await expect(slots).toHaveAttribute("data-session", "");
  await expect(slots).toContainText("This device");
  await expect(slots).toContainText(/Chrome on \w+/);

  await page.goto("/");
  await expect(projects(page)).toBeVisible();
  // Home's "Needs you" never lists the second way in: Account → Security keeps it.
  await expect(page.locator('[data-guide="needs-second-way"]')).toHaveCount(0);
  await page.reload();
  await expect(projects(page)).toBeVisible();
  await expect(unlockScreen(page)).not.toBeVisible();
  expect(await tryKeyOperation(page)).toBe("ok");
});

test("a new browser is approved by QR code from a trusted one", async ({ browser, page }) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);

  const context = await browser.newContext();
  const other = await context.newPage();
  await signInWithOtp(other, email);
  await expect(unlockScreen(other)).toBeVisible();
  // No device key and no passkey here: another device, or starting over.
  await expect(other.getByRole("button", { name: "Continue on this browser" })).toHaveCount(0);
  await expect(other.getByRole("button", { name: "Continue with a passkey" })).toHaveCount(0);

  await approveDevice(page, other);
  await expect(projects(other)).toBeVisible();
  // The approved browser added its own device key, a change its identity signed.
  await other.reload();
  await expect(projects(other)).toBeVisible();
  expect(await tryKeyOperation(other)).toBe("ok");
  // Both browsers listed once each, signed in and holding their device slots.
  await page.goto("/account/devices");
  await expect(page.locator('[data-guide="device"][data-slot="device"]')).toHaveCount(2);
  await expect(page.locator('[data-guide="device"]')).toHaveCount(2);
  await context.close();
});

test("codes that differ approve nothing", async ({ browser, page }) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);
  const context = await browser.newContext();
  const other = await context.newPage();
  await signInWithOtp(other, email);
  await openOtherWays(other);
  await other.getByRole("button", { name: "Approve from another device" }).click();
  const code = (await other.locator('[data-guide="approval-code"]').textContent()) ?? "";

  // Typed on the Security page, in lower case.
  await accountMenu(page, email, "Security");
  const panel = page.locator('[data-guide="approve-device"]');
  await panel.getByRole("textbox", { name: "Code on new device" }).fill(code.toLowerCase());
  await panel.getByRole("button", { name: "Continue" }).click();
  await expect(other.locator('[data-guide="approval-verification"]')).toHaveText(/^\d{6}$/);
  await expect(panel.locator('[data-guide="approve-device-verification"]')).toHaveText(/^\d{6}$/);
  await expectNoViolations(page);
  await panel.getByRole("button", { name: "They differ" }).click();
  await expect(panel.getByText("Request cancelled.")).toBeVisible();
  await expect(other.getByText("Request expired or cancelled.")).toBeVisible();
  await expect(unlockScreen(other)).toBeVisible();
  await context.close();
});

test("after Lock, key operations fail until the keys are unlocked again", async ({ page }) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);
  expect(await tryKeyOperation(page)).toBe("ok");

  await accountMenu(page, email, "Lock");
  await expect(unlockScreen(page)).toBeVisible();
  expect(await tryKeyOperation(page)).toBe("locked");

  // The Lock holds through a reload and in a new tab (owner answer 37).
  await page.reload();
  await expect(unlockScreen(page)).toBeVisible();
  const tab = await page.context().newPage();
  await tab.goto("/");
  await expect(unlockScreen(tab)).toBeVisible();
  await tab.close();

  // A trusted device still unlocks, but only when asked to; then a reload stays unlocked.
  await page.getByRole("button", { name: "Continue on this browser" }).click();
  await expect(projects(page)).toBeVisible();
  expect(await tryKeyOperation(page)).toBe("ok");
  await page.reload();
  await expect(projects(page)).toBeVisible();
});

test("a new browser opens with the data password; changing it keeps the keys", async ({
  browser,
  page,
}) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page, "first data password");

  const context = await browser.newContext();
  const other = await context.newPage();
  await signInWithOtp(other, email);
  await expect(unlockScreen(other)).toBeVisible();
  await unlockWithPassword(other, "not the data password");
  await expect(other.getByText("Wrong password.")).toBeVisible();
  await unlockWithPassword(other, "first data password");
  // Remembered, as the box ticked at sign-in said: nothing asks again.
  await expect(projects(other)).toBeVisible();
  expect(await tryKeyOperation(other)).toBe("ok");

  // Changed on the first browser: the same keys under a new password, so the old one no longer
  // opens them on a third browser, and the new one does.
  await accountMenu(page, email, "Security");
  const identity = await publicKeys(page);
  await choosePassword(page, "second data password", "change");
  await expect(page.getByText("Password changed")).toBeVisible();
  const third = await (await browser.newContext()).newPage();
  await signInWithOtp(third, email);
  await unlockWithPassword(third, "first data password");
  await expect(third.getByText("Wrong password.")).toBeVisible();
  await unlockWithPassword(third, "second data password");
  await expect(projects(third)).toBeVisible();
  // The same identity, opened by the new password: it signs a change of the stored bundle.
  expect(await publicKeys(third)).toEqual(identity);
  expect(await tryKeyOperation(third)).toBe("ok");
  await context.close();
  await third.context().close();
});

test("a shared computer is forgotten at sign-out; the data password opens it again", async ({
  page,
}) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email, { remember: false });
  await setUpKeys(page);
  await accountMenu(page, email, "Sign out");
  await expect(page).toHaveURL("/sign-in");
  await signInWithOtp(page, email, { remember: false });
  await expect(unlockScreen(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue on this browser" })).toHaveCount(0);
  await unlockWithPassword(page);
  // Not offered to be remembered: the person said it is shared.
  await expect(projects(page)).toBeVisible();
  await accountMenu(page, email, "Devices");
  await expect(page.locator('[data-guide="device"][data-slot="device"]')).toHaveCount(0);
});

test("a passkey unlocks an untrusted browser, from sign-in or from the unlock screen", async ({
  page,
}) => {
  // A key of the computer itself remembers the browser unasked; one carried around does not.
  await addVirtualAuthenticator(page, { roaming: true });
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);
  await accountMenu(page, email, "Security");
  // Passkeys are added in one place, the Passkeys page.
  await page.locator('[data-guide="security-add-passkey"]').click();
  await page.locator('[data-guide="passkey-add"]').click();
  await expect(page.getByText("Passkey added. It signs in and opens your data.")).toBeVisible();
  // And renamed there.
  await page.locator('[data-guide="passkey-rename"]').click();
  await page.locator('[data-guide="passkey-rename-name"] input').fill("Work laptop");
  await page.locator('[data-guide="passkey-rename-confirm"]').click();
  await expect(page.locator('[data-guide="passkey"]')).toContainText("Work laptop");
  await accountMenu(page, email, "Security");
  // This browser stops being a trusted device: only the passkey unlocks here.
  await page.locator('[data-guide="security-remove-device"]').click();
  await page.locator('[data-guide="key-slot-remove-confirm"]').click();
  await expect(page.locator('[data-guide="security-trust-device"]')).toBeVisible();

  // The sign-in ceremony also evaluates PRF: no second prompt.
  await accountMenu(page, email, "Sign out");
  await expect(page).toHaveURL("/sign-in");
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page.getByRole("heading", { name: "Remember this browser?" })).toBeVisible();
  await page.getByRole("button", { name: "Not now" }).click();
  await expect(projects(page)).toBeVisible();

  await accountMenu(page, email, "Lock");
  await expect(unlockScreen(page)).toBeVisible();
  await page.getByRole("button", { name: "Continue with a passkey" }).click();
  await page.getByRole("button", { name: "Remember this browser" }).click();
  await expect(projects(page)).toBeVisible();

  await page.reload();
  await expect(projects(page)).toBeVisible();
});

test("a session from an email code cannot replace the keys; the trusted browser still unlocks", async ({
  browser,
  page,
}) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);

  // A mailbox thief signs in elsewhere and sends junk under the same public keys.
  const context = await browser.newContext();
  const thief = await context.newPage();
  await signInWithOtp(thief, email);
  await expect(unlockScreen(thief)).toBeVisible();
  const statuses = await thief.evaluate(async () => {
    const { keyGeneration: _, updatedAt, ...keys } = await (await fetch("/v1/me/keys")).json();
    const junk = (length: number) =>
      btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(length))));
    const body = {
      ...keys,
      bundle: junk(105),
      slots: keys.slots.map((slot: { kind: string }) => ({
        ...slot,
        wrapped: junk(slot.kind === "device" ? 61 : 73),
      })),
      previous: updatedAt,
    };
    const put = async (extra: object) => {
      const response = await fetch("/v1/me/keys", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, ...extra }),
      });
      return `${response.status} ${(await response.json()).type}`;
    };
    return [await put({}), await put({ signature: junk(64) })];
  });
  expect(statuses).toEqual([
    "422 urn:ygg:problem:keys-proof-required",
    "403 urn:ygg:problem:keys-proof-invalid",
  ]);
  await context.close();

  await page.reload();
  await expect(projects(page)).toBeVisible();
  expect(await tryKeyOperation(page)).toBe("ok");
});

test("a device key whose slot is gone is kept until the user forgets it", async ({
  browser,
  page,
}) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);

  // Another browser, approved by this one, removes this one: signed out, its slot gone.
  const context = await browser.newContext();
  const other = await context.newPage();
  await signInWithOtp(other, email);
  await approveDevice(page, other);
  await accountMenu(other, email, "Devices");
  // Both browsers' device slots, and which is the other's own (read after the list renders, so
  // until then neither says "This device" and the filter below would match both).
  const deviceSlots = other.locator('[data-guide="device"][data-slot="device"]');
  await expect(deviceSlots).toHaveCount(2);
  await expect(deviceSlots.filter({ hasText: "This device" })).toHaveCount(1);
  await deviceSlots
    .filter({ hasNotText: "This device" })
    .getByRole("button", { name: "Remove" })
    .click();
  await other
    .getByRole("alertdialog", { name: "Remove this device?" })
    .getByRole("button", { name: "Remove" })
    .click();
  await expect(other.locator('[data-guide="device"]')).toHaveCount(1);
  await context.close();

  // This browser was signed out. Back in, it no longer unlocks by itself; it says why and
  // offers to forget its key.
  await page.reload();
  await expect(page).toHaveURL(/\/sign-in/);
  await signInWithOtp(page, email);
  await expect(unlockScreen(page)).toBeVisible();
  await openOtherWays(page);
  await expect(
    page.getByText("This browser is no longer one of your devices", { exact: false }),
  ).toBeVisible();
  await page.locator('[data-guide="unlock-forget-device"]').click();
  await expect(page.locator('[data-guide="unlock-forget-device"]')).toHaveCount(0);
  // Without a device key, this browser asks another device again.
  await expect(page.getByRole("button", { name: "Approve from another device" })).toBeVisible();
});

test("sign out everywhere else ends the other sessions only", async ({ browser, page }) => {
  const email = createUser(uniqueEmail());
  await signInWithOtp(page, email);
  await setUpKeys(page);
  const context = await browser.newContext();
  const other = await context.newPage();
  await signInWithOtp(other, email);
  await expect(unlockScreen(other)).toBeVisible();

  await accountMenu(page, email, "Devices");
  await page.locator('[data-guide="security-sign-out-others"]').click();
  await expect(page.getByText("Other sessions signed out")).toBeVisible();

  await other.reload();
  await expect(other).toHaveURL(/\/sign-in/);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Devices" })).toBeVisible();
  await expect(page.locator('[data-guide="device"]')).toHaveCount(1);
  await context.close();
});

/**
 * Proof that a member holds the key: the app decrypts the project's protocol on the overview
 * (project secrets are for admins).
 */
async function expectKey(page: Page, project: FreshProject): Promise<void> {
  await expect(page.locator('[data-guide="project-protocol"]')).toContainText(project.protocol);
}

test("a rewritten history stays blocked whatever the code; the whole history clears it", async ({
  page,
}) => {
  const project = await FreshProject.create("reset");
  const member = await Account.create(uniqueEmail("reset-member"));
  await project.admit(member, "viewer");
  // The head the member's browser pins: an invitation the operator will rewrite.
  await project.invite(uniqueEmail("pending"));
  await signInWithOtp(page, member.email);
  await unlockWithDeviceKey(page, member.device);
  await page.getByRole("link", { name: project.title }).click();
  await expectKey(page, project);

  // The operator rewrites the pinned head in the database: the browser stops the project.
  await project.forkHead();
  await page.reload();
  const alert = page.locator('[data-guide="log-alert"]');
  await expect(alert).toContainText("The server changed the project's history.");
  await expectNoViolations(page);

  await alert.getByRole("button", { name: "Confirm with an admin" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Confirm with an admin" });
  await dialog.getByRole("button", { name: /Admin$/ }).click();
  await page.getByRole("option", { name: project.admin.email }).click();
  await expectNoViolations(page);
  // What the admin's app shows for this member (Members → Numbers to compare), computed the same way:
  // the project safety code over the root the admin pinned (YGG1 §15.1).
  const { x25519, ed25519 } = project.admin.identity;
  const root = Uint8Array.from(Buffer.from(await project.root(), "hex"));
  const code = await projectSafetyCode(
    root,
    { x25519: x25519.publicKey, ed25519: ed25519.publicKey },
    { x25519: member.identity.x25519.publicKey, ed25519: member.identity.ed25519.publicKey },
  );
  const field = dialog.getByRole("textbox", { name: /Numbers the admin reads you/ });
  const error = dialog.locator('[data-guide="reset-trust-error"]');
  // The code binds the project's first record only: the same genesis with another head is no
  // code's to clear (YGG1 1.3 §14.2, review finding R1-M1).
  await field.fill(code);
  await dialog.getByRole("button", { name: "Numbers match" }).click();
  await expect(error).toContainText("Numbers can't fix this");
  await expectNoViolations(page);

  // The operator stops rewriting: the whole history holds the pinned head again.
  await project.restoreHead();
  const wrong = code.replace(/\d$/, (d) => String((Number(d) + 1) % 10));
  await field.fill(wrong);
  await dialog.getByRole("button", { name: "Numbers match" }).click();
  await expect(error).toContainText("The numbers differ");
  await field.fill(code);
  await dialog.getByRole("button", { name: "Numbers match" }).click();
  await expect(dialog).toBeHidden();

  // Trusted again: the alert is gone and the secret decrypts. The reset is kept in this browser,
  // not shown: no history view for members (owner, 21 Nov 2026).
  await expect(alert).toHaveCount(0);
  await expectKey(page, project);
  await expect(page.locator('[data-guide="trust-resets"]')).toHaveCount(0);
  await page.reload();
  await expectKey(page, project);
});

/** How many index-cache parts this browser keeps for `projectId`. */
function cachedParts(page: Page, projectId: string): Promise<number> {
  return page.evaluate(
    (id) =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("ygg-index");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("parts")) {
            db.close();
            resolve(0);
            return;
          }
          const all = db.transaction("parts").objectStore("parts").getAll();
          all.onsuccess = () => {
            resolve(
              all.result.filter((part: { projectId: string }) => part.projectId === id).length,
            );
            db.close();
          };
          all.onerror = () => reject(all.error);
        };
      }),
    projectId,
  );
}

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic" },
      layout: "stack",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [],
});

test("a project the member was removed from keeps only revision floors in the index cache", async ({
  page,
}) => {
  const { project, sites } = await FreshProject.createActive("left", MANIFEST, ["Modena"]);
  await project.createSeries(sites.get("Modena") ?? "", "LEFT-001", "ct", "ygg.volume@1");
  const member = await Account.create(uniqueEmail("leaving"));
  await project.admit(member, "viewer");
  await signInWithOtp(page, member.email);
  await unlockWithDeviceKey(page, member.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-workspace"]').click();
  await expect(page.locator('[data-guide="worklist-patient"]')).toHaveCount(1);
  await expect.poll(() => cachedParts(page, project.id)).toBeGreaterThan(0);

  await project.remove(member);
  // The next visit answers 404: the browser says it forgot the project, and the cache is one
  // snapshot of the revision floors alone (review finding G2-M4).
  await page.goto(`/projects/${project.id}`);
  await expect(page.locator('[data-guide="project-not-found"]')).toBeVisible();
  await expect(page.locator('[data-guide="project-forgotten"]')).toBeVisible();
  expect(await cachedParts(page, project.id)).toBe(1);
});
