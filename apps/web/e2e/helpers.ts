import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type BrowserContext, expect, type Locator, type Page } from "@playwright/test";
import { ok, Session } from "../../../scripts/seed/client.ts";
import { SEED_PASSWORD } from "../../../scripts/seed/project.ts";
import { ADMIN_COMMAND, API_PORT, apiEnv, MAILPIT_API, SITE_URL, WEB_URL } from "./env.ts";

const root = new URL("../../..", import.meta.url).pathname;

/** A fresh address per test, so tests never read each other's mail. */
export function uniqueEmail(label = "user"): string {
  return `${label}-${randomUUID()}@e2e.example.org`;
}

/** Letters only, so a title never holds the eight digits that `readOtp` takes for a code. */
export function letters(n = 10): string {
  return Array.from({ length: n }, () =>
    String.fromCharCode(97 + Math.floor(Math.random() * 26)),
  ).join("");
}

/** Submits a request from Node as the form does: a verify-email code, then the request. */
export async function submitRequest(email: string, title: string): Promise<string> {
  const session = new Session(`http://127.0.0.1:${API_PORT}`, WEB_URL);
  const asked = new Date(Date.now() - 1000);
  const sent = await session.api.POST("/v1/auth/otp", { body: { email, purpose: "verify-email" } });
  expect(sent.response.status).toBe(202);
  const code = await readOtp(email, asked);
  const verified = ok(
    await session.api.POST("/v1/auth/otp/verify", {
      body: { email, code, purpose: "verify-email" },
    }),
    "verifying the requester's address",
  );
  if (verified.purpose !== "verify-email") throw new Error("unexpected verification purpose");
  const receipt = ok(
    await session.api.POST("/v1/project-requests", {
      body: {
        verificationToken: verified.verificationToken,
        requesterName: "Ada Requester",
        institution: "E2E Institute",
        projectTitle: title,
        summary: "Annotate synthetic scans.",
        modalities: ["CT"],
        dataVolume: "10 patients",
        annotators: 2,
        ethics: "pending",
        duration: "6 months",
        support: "hosted",
      },
    }),
    "submitting a project request",
  );
  return receipt.id;
}

/** Runs `ygg-admin` against the E2E database (or `ADMIN_COMMAND`'s); returns what it prints. */
export function yggAdmin(...args: string[]): string {
  const [command = "uv", ...prefix] = ADMIN_COMMAND;
  return execFileSync(command, [...prefix, ...args], {
    cwd: root,
    // An overridden command reaches its own server's settings (`docker compose exec`).
    env: process.env.YGG_E2E_ADMIN ? process.env : { ...process.env, ...apiEnv },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

/** Runs one SQL statement on the E2E database, as an operator with database access could. */
export function operatorSql(statement: string, params: readonly string[]): void {
  const script =
    "import json, sys, psycopg\n" +
    "with psycopg.connect(sys.argv[1]) as db:\n" +
    "    db.execute(sys.argv[2], json.loads(sys.argv[3]))\n";
  const url = apiEnv.YGG_DATABASE_URL ?? "";
  execFileSync("uv", ["run", "python", "-c", script, url, statement, JSON.stringify(params)], {
    cwd: root,
    stdio: ["ignore", "ignore", "inherit"],
  });
}

/**
 * Runs `command` without blocking the event loop, unlike `spawnSync`: a long synchronous run
 * leaves keep-alive sockets the server closed meanwhile unnoticed, and the next request on one
 * fails ("other side closed"). Resolves with the exit status and what it printed.
 */
export function run(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeout,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** Creates an account in the E2E database (`ygg-admin create-user` / `create-superadmin`). */
export function createUser(email: string, { superadmin = false } = {}): string {
  yggAdmin(superadmin ? "create-superadmin" : "create-user", email);
  return email;
}

/** The subject of a superadmin's notice of a new project request, before the title. */
export const NOTICE_SUBJECT = "New project request: ";

/** The subjects of the emails that carry a code (sign-in, sign-up, verification). */
const OTP_SUBJECT = /^Yggdrasil (sign-in|sign-up|verification) code$|^Codic/;

interface MailpitSearch {
  messages: { ID: string; Created: string; Subject: string }[];
}

/** How many emails to `email` with this subject arrived since `after`. */
export async function mailsSince(email: string, after: Date, subject: RegExp): Promise<number> {
  const query = new URLSearchParams({ query: `to:"${email}"` });
  const found = (await (await fetch(`${MAILPIT_API}/search?${query}`)).json()) as MailpitSearch;
  return found.messages.filter((m) => new Date(m.Created) >= after && subject.test(m.Subject))
    .length;
}

/**
 * The text of the newest email to `email` whose subject matches `subject`, sent at or after
 * `after`, read through the Mailpit API (CRLF line endings become LF).
 */
export async function readMail(
  email: string,
  subject: RegExp,
  after = new Date(0),
  timeout = 20_000,
): Promise<string> {
  let text: string | undefined;
  await expect
    .poll(
      async () => {
        const query = new URLSearchParams({ query: `to:"${email}"` });
        const found = (await (
          await fetch(`${MAILPIT_API}/search?${query}`)
        ).json()) as MailpitSearch;
        const newest = found.messages.find(
          (m) => new Date(m.Created) >= after && subject.test(m.Subject),
        );
        if (!newest) return undefined;
        const message = (await (await fetch(`${MAILPIT_API}/message/${newest.ID}`)).json()) as {
          Text: string;
        };
        text = message.Text.replaceAll("\r\n", "\n");
        return text;
      },
      { message: `email "${subject.source}" to ${email}`, timeout },
    )
    .toBeDefined();
  return text as string;
}

/**
 * The newest sign-in code sent to `email`, read through the Mailpit API. Codes sent before
 * `after` are skipped, so a resent code is not confused with the first one.
 */
export async function readOtp(email: string, after = new Date(0)): Promise<string> {
  let code: string | undefined;
  await expect
    .poll(
      async () => {
        const query = new URLSearchParams({ query: `to:"${email}"` });
        const found = (await (
          await fetch(`${MAILPIT_API}/search?${query}`)
        ).json()) as MailpitSearch;
        // Only the code emails: superadmins also get notices of new project requests, and
        // members notices of access and settings, which hold no code.
        const newest = found.messages.find(
          (m) => new Date(m.Created) >= after && OTP_SUBJECT.test(m.Subject),
        );
        if (!newest) return undefined;
        const message = (await (await fetch(`${MAILPIT_API}/message/${newest.ID}`)).json()) as {
          Text: string;
        };
        code = /\b(\d{8})\b/.exec(message.Text)?.[1];
        return code;
      },
      { message: `sign-in code for ${email}`, timeout: 20_000 },
    )
    .toBeDefined();
  return code as string;
}

/** The code an authenticator app shows (RFC 6238), `steps` half-minutes from now. */
export function appCode(secret: string, steps = 0): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret.replace(/\s/g, "")]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(bits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + steps));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = (mac.at(-1) ?? 0) & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/**
 * Sets the second step up with an authenticator app, wherever the page offers it. `shown` runs
 * once the key, then once the recovery codes are on screen.
 */
export async function setUpSecondStep(
  page: Page,
  shown: (what: "key" | "recovery-codes") => Promise<void> = async () => {},
): Promise<{ secret: string; codes: string[] }> {
  const secret =
    (await page.locator('[data-guide="authenticator-secret"]').textContent())?.trim() ?? "";
  await shown("key");
  // The step before, so the current code is still good at the next sign-in. Whole, it goes on by
  // itself.
  await page.locator('[data-guide="authenticator-code"] input').fill(appCode(secret, -1));
  const kept = page.locator('[data-guide="recovery-codes"]');
  await expect(kept.getByRole("listitem")).toHaveCount(8);
  await shown("recovery-codes");
  const codes = await kept.getByRole("listitem").allTextContents();
  await page.locator('[data-guide="recovery-codes-kept"]').click();
  return { secret, codes };
}

/** The sign-in page's step, or the app's screen, that asks for the data password. */
export const unlockScreen = (page: Page): Locator => page.locator('[data-guide="unlock"]');

/**
 * Signs in through the email-code form. Resolves once the app has left the sign-in page, or that
 * page asks for the data password (a new browser of an account with keys: `unlockScreen`). An
 * admin's second step is put off ("Later"), here and in the app's notice: second-step.spec.ts
 * covers it. `remember: false`: a shared computer.
 */
export async function signInWithOtp(
  page: Page,
  email: string,
  { remember = true } = {},
): Promise<void> {
  await keepLooseFilesTogether(page);
  passedFirstTimeGuides(email);
  await page.goto("/sign-in");
  await enterEmailCode(page, email, { remember });
  await expect.poll(() => secondStepLater(page)).toBe(true);
  await finishSignIn(page);
  if (!page.url().includes("/sign-in")) await completeWelcome(page);
}

/** On the sign-in page: the email, then the code it is sent. */
export async function enterEmailCode(
  page: Page,
  email: string,
  { remember = true } = {},
): Promise<void> {
  const requested = new Date(Date.now() - 1000);
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Email me a code", exact: true }).click();
  const code = page.getByLabel("8-digit code");
  await expect(code).toBeVisible();
  if (!remember) await page.locator('[data-guide="remember-browser"]').click();
  await code.fill(await readOtp(email, requested));
  await page.getByRole("button", { name: "Continue", exact: true }).click();
}

/**
 * Hides the app's notice about the second step for this account, as its "Later" does; false while
 * nobody is signed in yet.
 */
async function secondStepLater(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const response = await fetch("/v1/me", { credentials: "same-origin" });
    if (!response.ok) return false;
    const { id } = (await response.json()) as { id: string };
    localStorage.setItem(`ygg-second-step-later:${id}`, String(Date.now() + 7 * 24 * 3600_000));
    return true;
  });
}

/**
 * Waits until the sign-in page is over, putting an admin's second step off, or asks for the data
 * password.
 */
export async function finishSignIn(page: Page): Promise<void> {
  const later = page.locator('[data-guide="second-step-later"]');
  await expect
    .poll(async () => {
      if (await later.isVisible()) await later.click({ timeout: 1000 }).catch(() => undefined);
      return !page.url().includes("/sign-in") || (await unlockScreen(page).isVisible());
    })
    .toBe(true);
}

/**
 * The guides an account goes through once in the workspace (its tour, which starts by itself the
 * first time, and `AnnotationPrimer` before the first polygon task), recorded as done for `email`
 * on the server, as for an account that went through them: they open over the workspace, and
 * specs about something else would have to leave them first. Nothing for an account not created
 * yet. annotation-primer.spec.ts and workspace-entry.spec.ts show the guides themselves.
 * Nothing on the production smoke test's stack (`YGG_E2E_ADMIN`): its database is out of the
 * suite's reach, and its specs open no polygon task.
 */
export function passedFirstTimeGuides(email: string): void {
  if (process.env.YGG_E2E_ADMIN) return;
  for (const guide of FIRST_TIME_GUIDES) {
    operatorSql(
      `UPDATE users SET guide_tours = array_append(guide_tours, '${guide}')` +
        ` WHERE email = %s AND NOT '${guide}' = ANY(guide_tours)`,
      [email],
    );
  }
}

/**
 * The first-time guides of the workspace: the polygon primer, and the workspace tour's first run
 * for each role a member may have in a project (a tour offered is one "seen": it no longer starts
 * by itself, and its Guide entry keeps its dot).
 */
const FIRST_TIME_GUIDES = [
  "primer.polygon",
  "workspace.admin",
  "workspace.annotator",
  "workspace.viewer",
  "workspace.visitor",
  "workspace.member",
] as const;

const answering = new WeakSet<Page>();

/**
 * Answers "Are these files from one patient?" (and the same about a folder) with yes whenever the
 * upload page asks, for specs about something else.
 */
export async function keepLooseFilesTogether(page: Page): Promise<void> {
  if (answering.has(page)) return;
  answering.add(page);
  const question = page.locator(
    '[data-guide="upload-question"][data-kind="loose"], [data-guide="upload-question"][data-kind="folders"]',
  );
  await page.addLocatorHandler(question.first(), async () => {
    await question.first().locator('[data-guide="upload-ask-one"]').click();
  });
}

/** For specs about those questions: called before signing in, nothing answers them. */
export function leaveUploadQuestions(page: Page): void {
  answering.add(page);
}

/**
 * Ticks "Check patients before uploading" on the upload page, which otherwise uploads the files
 * at once: the patients then show, to change, until `upload-start` is pressed.
 */
export async function checkPatientsFirst(page: Page): Promise<void> {
  const box = page.locator('[data-guide="upload-check-first"]');
  if (!(await box.isVisible())) {
    await page.locator('[data-guide="upload-options"] > summary').click();
  }
  if ((await box.getAttribute("data-selected")) === null) await box.click();
}

/** What `completeWelcome` fills in. */
export const PROFILE = {
  givenName: "Erika",
  familyName: "Tester",
  institution: "E2E Institute",
} as const;

/**
 * Fills the sign-up page in (spec §9) and answers the emailed code: what a visitor does before the
 * demo opens. `updates` ticks the box about emails.
 */
export async function signUp(
  page: Page,
  email: string,
  { updates = false, givenName = PROFILE.givenName as string } = {},
): Promise<void> {
  await page.getByRole("textbox", { name: "Email", exact: true }).fill(email);
  await page.getByRole("textbox", { name: "Given name", exact: true }).fill(givenName);
  await page.getByRole("textbox", { name: "Family name", exact: true }).fill(PROFILE.familyName);
  await page.getByRole("textbox", { name: "Institution", exact: true }).fill(PROFILE.institution);
  await page.locator('[data-guide="terms-accept"]').click();
  if (updates) await page.locator('[data-guide="sign-up-updates"]').click();
  const requested = new Date(Date.now() - 1000);
  await page.getByRole("button", { name: "Send code" }).click();
  // The browser solves the proof of work before the code is sent.
  const code = page.getByLabel("8-digit code");
  await expect(code).toBeVisible();
  await code.fill(await readOtp(email, requested));
  await page.getByRole("button", { name: "Continue", exact: true }).click();
}

/**
 * Answers the welcome form (spec §9) when the signed-in account still needs it: a profile and the
 * research-use terms in force. Works in any interface language. Does nothing otherwise.
 */
export async function completeWelcome(page: Page): Promise<void> {
  const needed = await page.evaluate(async () => {
    const response = await fetch("/v1/me", { credentials: "same-origin" });
    if (!response.ok) return false;
    const me = (await response.json()) as {
      profile: unknown;
      termsAcceptedAt: string | null;
    };
    return !me.profile || !me.termsAcceptedAt;
  });
  if (!needed) return;
  const form = page.locator('[data-guide="welcome"]');
  await expect(form).toBeVisible();
  await form.locator('input[autocomplete="given-name"]').fill(PROFILE.givenName);
  await form.locator('input[autocomplete="family-name"]').fill(PROFILE.familyName);
  // Demo accounts in no project are not asked for it.
  const affiliation = form.locator('[data-guide="profile-affiliation"] label').first();
  if (await affiliation.isVisible()) await affiliation.click();
  await form.locator('input[autocomplete="organization"]').fill(PROFILE.institution);
  await form.locator('[data-guide="terms-accept"]').click();
  await form.locator('button[type="submit"]').click();
  await expect(form).toHaveCount(0);
}

/**
 * A device key as `.seed/users.json` and `Account` keep it: the account, its device slot and the
 * raw AES-GCM key (base64) that a trusted browser holds non-extractable in IndexedDB.
 */
export interface DeviceKey {
  readonly userId: string;
  readonly deviceSlot: string;
  readonly deviceKey: string;
}

/**
 * Makes this browser a trusted device of `key`'s account: puts the device key into the crypto
 * worker's IndexedDB store (`ygg-keys`, `device-keys`), as setup or an approval would have. Opens
 * the sign-in page first when the page is not on the app's origin yet.
 */
export async function holdDeviceKey(page: Page, key: DeviceKey): Promise<void> {
  if (!page.url().startsWith("http")) await page.goto("/sign-in");
  await page.evaluate(async ({ userId, deviceSlot, deviceKey }) => {
    const raw = Uint8Array.from(atob(deviceKey), (c) => c.charCodeAt(0));
    const cryptoKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("ygg-keys", 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore("device-keys", { keyPath: "userId" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("device-keys", "readwrite");
      tx.objectStore("device-keys").put({ userId, slotId: deviceSlot, key: cryptoKey });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, key);
}

/**
 * Signs in on a browser that holds `key`, whose keys then unlock by themselves, and waits for the
 * start page.
 */
export async function signInWithDevice(page: Page, email: string, key: DeviceKey): Promise<void> {
  await holdDeviceKey(page, key);
  await signInWithOtp(page, email);
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
}

/**
 * On the unlock screen of a browser that holds no device key: gives it `key` and reloads, so the
 * keys unlock by themselves, and waits for the start page.
 */
export async function unlockWithDeviceKey(page: Page, key: DeviceKey): Promise<void> {
  await holdDeviceKey(page, key);
  await page.reload();
  // A new account's welcome comes after the sign-in page, which asked for the keys first.
  await completeWelcome(page);
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
}

/**
 * Clicks `button` in a pop-out window that the press closes, and waits until it has closed. The
 * window may close before the browser acknowledges the click: that error is the expected outcome,
 * not a failure.
 */
export async function clickClosing(window: Page, button: Locator): Promise<void> {
  const closed = window.waitForEvent("close");
  await button.click().catch((error: unknown) => {
    if (!window.isClosed()) throw error;
  });
  await closed;
}

/**
 * From guided project creation, the setup a project without a published version opens on, to
 * the full editor (the same draft). Its tour starts by itself the first time: it is left first.
 */
export async function openFullEditor(page: Page): Promise<void> {
  await expect(page.locator('[data-guide="guided-setup"]')).toBeVisible();
  const tour = page.locator(".driver-popover");
  // The tour starts once the draft is loaded: wait for it, briefly, then leave it.
  await tour.waitFor({ timeout: 3000 }).catch(() => undefined);
  if (await tour.isVisible()) await page.keyboard.press("Escape");
  await page.locator('[data-guide="guided-full-editor"]').click();
  await expect(page.locator('[data-guide="wizard-steps"]')).toBeVisible();
}

/** After a manual lock, unlocks again with this browser's device key. */
export async function unlockAgain(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Continue on this browser" }).click();
}

/**
 * Unlocks this page if it asks: a page load unlocks by itself with the held device key, while a
 * tab locked by hand (Lock, here or in another tab) waits for "Continue on this browser".
 */
export async function unlockHere(page: Page): Promise<void> {
  const ask = page.getByRole("button", { name: "Continue on this browser" });
  const screen = page.getByRole("heading", { name: "Confirm it's you" });
  const unlocking = page.getByText("Opening…");
  await expect
    .poll(
      async () =>
        (await ask.isVisible()) || (!(await screen.isVisible()) && !(await unlocking.isVisible())),
    )
    .toBe(true);
  if (await ask.isVisible()) await ask.click();
}

/** The sign-in page keeps the ways in besides the data password behind a disclosure. */
export async function openOtherWays(page: Page): Promise<void> {
  const closed = page.locator('[data-guide="unlock-other-ways"]:not([open]) > summary');
  if (await closed.isVisible()) await closed.click();
}

/**
 * Approves `fresh`, a browser on its unlock screen, from `trusted`, a browser of the same account
 * that holds its keys (specs/ygg1 §11.6): `fresh` shows a QR code, whose link `trusted` opens;
 * both show the same verification code, and `trusted` confirms. Leaves `fresh` unlocked.
 */
export async function approveDevice(trusted: Page, fresh: Page): Promise<void> {
  await openOtherWays(fresh);
  await fresh.getByRole("button", { name: "Approve from another device" }).click();
  const qr = fresh.locator('[data-guide="ask-approval"] svg[data-url]');
  await expect(qr).toBeVisible();
  const link = (await qr.getAttribute("data-url")) ?? "";
  expect(link).toMatch(/\/security\?approve=[0-9A-Z]{8}$/);
  await trusted.goto(link);
  const panel = trusted.locator('[data-guide="approve-device"]');
  await expect(panel.getByRole("textbox", { name: "Code on new device" })).toHaveValue(
    link.slice(-8),
  );
  await panel.getByRole("button", { name: "Continue" }).click();
  const theirs = fresh.locator('[data-guide="approval-verification"]');
  await expect(theirs).toHaveText(/^\d{6}$/);
  await expect(panel.locator('[data-guide="approve-device-verification"]')).toHaveText(
    (await theirs.textContent()) ?? "",
  );
  await panel.getByRole("button", { name: "The codes match" }).click();
  await expect(trusted.getByText("Device approved")).toBeVisible();
  // `fresh` takes the key at its next poll: leaving its page before then would drop the request.
  await expect(theirs).toHaveCount(0);
}

/**
 * First sign-in: the keys are set up without a prompt, trusted to this browser, then the data
 * password is chosen (`SEED_PASSWORD`, as every seeded account's). Waits for the start page.
 */
export async function setUpKeys(page: Page, password = SEED_PASSWORD): Promise<void> {
  const form = page.locator('[data-guide="password-first"]');
  const projects = page.getByRole("heading", { name: "Projects" });
  // Demo accounts skip the password step.
  await expect(form.or(projects).first()).toBeVisible();
  if (await form.isVisible()) await choosePassword(page, password);
  await expect(projects).toBeVisible();
}

/** Fills and saves the data password form shown by `SetPassword` (`first` or `change`). */
export async function choosePassword(
  page: Page,
  password = SEED_PASSWORD,
  mode: "first" | "change" = "first",
): Promise<void> {
  const form = page.locator(`[data-guide="password-${mode}"]`);
  await expect(form).toBeVisible();
  await form.locator('[data-guide="password-new"] input').fill(password);
  await form.locator('[data-guide="password-repeat"] input').fill(password);
  await form.locator('[data-guide="password-understood"]').click();
  await form.locator('[data-guide="password-save"]').click();
}

/** On the sign-in page or the unlock screen: types the data password and continues. */
export async function unlockWithPassword(page: Page, password = SEED_PASSWORD): Promise<void> {
  const form = page.locator('[data-guide="unlock-password"]');
  await form.locator('[data-guide="unlock-password-field"] input').fill(password);
  await form.locator('[data-guide="unlock-password-submit"]').click();
}

/** Opens the account menu and picks `item`. */
export async function accountMenu(page: Page, email: string, item: string): Promise<void> {
  // The rail's button carries the email; in the workspace the account's entries are the More
  // menu's.
  await page
    .getByRole("button", { name: email })
    .or(page.locator('[data-guide="workspace-more"]'))
    .first()
    .click();
  await page.getByRole("menuitem", { name: item }).click();
}

/**
 * Picks an entry of the workspace's More menu (spec §12) by its `data-guide`: `open-shortcuts`,
 * `focus-mode`, `toggle-tasks`, `pop-out`, `pop-out-viewer`, `pop-in`, `guide-button`.
 */
export async function more(page: Page, guide: string): Promise<void> {
  await page.locator('[data-guide="workspace-more"]').click();
  await page.locator(`[role="menuitem"][data-guide="${guide}"]`).click();
}

/**
 * Opens an entry of the toolbar that holds its choices in a popover (spec §12), unless it is
 * open already, and returns the popover: `viewer-layout` (the layouts, and a one-plane volume's
 * planes), `volume-image-menu` and `stack-image-menu` (the window presets, Invert, the view's
 * turns), `overlays-menu`, `hanging-layout` (a study's hanging protocols). Escape closes it.
 */
export async function toolbarMenu(page: Page, guide: string): Promise<Locator> {
  const popover = page.locator(`[data-guide="${guide}-popover"]`);
  if ((await popover.count()) === 0) await page.locator(`[data-guide="${guide}"]`).click();
  await expect(popover).toBeVisible();
  return popover;
}

/**
 * Picks the viewer layout named `name` ("Three planes", "One plane", "Image by image", "Side by
 * side"…) in the toolbar's Layout entry, and closes the entry, so the keys and the pointer are the
 * viewer's again.
 */
export async function pickLayout(page: Page, name: string): Promise<void> {
  const layouts = await toolbarMenu(page, "viewer-layout");
  await layouts.getByRole("radio", { name, exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(layouts).toBeHidden();
}

/**
 * Shows the worklist (spec §12) and returns it. In view mode it is docked, unless hidden; beside
 * annotation mode's tasks it is a drawer that closes after each pick, opened here again.
 */
export async function showWorklist(page: Page): Promise<Locator> {
  const worklist = page.locator('[data-guide="workspace-worklist"]');
  const toggle = page.locator('[data-guide="toggle-worklist"]');
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(worklist).toBeVisible();
  return worklist;
}

/** A new superadmin signed in, their second step put off, on the console's overview. */
export async function signInAsSuperadmin(page: Page): Promise<string> {
  const email = createUser(uniqueEmail("root"), { superadmin: true });
  await signInWithOtp(page, email);
  await expect(page).toHaveURL("/admin");
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  return email;
}

/**
 * The terms of use and the privacy notice inside `scope`: links to the landing site's
 * pages, which resolve.
 */
export async function expectLegalLinks(scope: Locator): Promise<void> {
  const page = scope.page();
  for (const [guide, path, title] of [
    ["legal-terms", "/terms/", "Terms of use"],
    ["legal-privacy", "/privacy/", "Privacy notice"],
  ] as const) {
    const link = scope.locator(`[data-guide="${guide}"]`);
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute("href", `${SITE_URL}${path}`);
    await expect(link).toHaveAttribute("target", "_blank");
    const response = await page.request.get(`${SITE_URL}${path}`);
    expect(response.status(), `${SITE_URL}${path}`).toBe(200);
    const html = await response.text();
    expect(html).toContain(`<title>${title}`);
    expect(html).not.toContain("DRAFT");
  }
}

/** Enters the workspace's annotation mode (spec §12) with its Annotate button. */
export async function annotate(page: Page): Promise<void> {
  await page.locator('[data-guide="annotate-mode"]').click();
  await expect(page.locator('[data-guide="workspace"][data-annotating]')).toBeVisible();
}

/**
 * Annotation mode's task panel shows one task at a time (spec §12): picks the task named `name`
 * (or a section's questions, "Questions") in its switcher.
 */
export async function showTask(page: Page, name: string): Promise<void> {
  const switcher = page.locator('[data-guide="task-switcher"]');
  // A single task: its name as a heading, nothing to pick.
  if ((await switcher.getByRole("button").count()) === 0) {
    await expect(switcher).toContainText(name);
    return;
  }
  await switcher.getByRole("button").click();
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await page.getByRole("option", { name: new RegExp(`^${escaped}`) }).click();
  await expect(switcher.getByRole("button")).toContainText(name);
  // The panel gives the keys back to the workspace once the page turns (a typed letter would
  // pick another task); picking the page already shown keeps the focus, so let it go here.
  const button = switcher.getByRole("button");
  await expect(button)
    .not.toBeFocused({ timeout: 1000 })
    .catch(() => button.blur());
}

/**
 * Opens the workspace side bar's panel `id` (spec §12): `info`, `answers`, `opinions`,
 * `guidelines` or `history`. Returns the panel. In annotation mode the answers are the work
 * column's: nothing to open, and it is what is returned.
 */
export async function openPanel(page: Page, id: string): Promise<Locator> {
  await expect(page.locator('[data-guide="workspace"]')).toBeVisible({ timeout: 30_000 });
  if (
    id === "answers" &&
    (await page.locator('[data-guide="workspace"][data-annotating]').count())
  ) {
    const column = page.locator('[data-guide="workspace-task-panel"]');
    await expect(column).toBeVisible({ timeout: 30_000 });
    return column;
  }
  const button = page.locator(`[data-guide="rail-${id}"]`);
  if ((await button.getAttribute("aria-pressed")) !== "true") await button.click();
  const panel = page.locator(`[data-guide="rail-panel"][data-panel="${id}"]`);
  await expect(panel).toBeVisible();
  return panel;
}

/**
 * Where the open item's tasks show: the work column in annotation mode, the side bar's Answers in
 * view mode (spec §12).
 */
export async function showAnswers(page: Page): Promise<void> {
  await openPanel(page, "answers");
}

/** A workspace path in annotation mode: `path` with `mode=annotate` added to its query. */
export function annotating(path: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}mode=annotate`;
}

/** The workspace's sync cloud (spec §12): where the reader's work stands. */
export function syncCloud(page: Page): Locator {
  return page.locator('[data-guide="sync-state"]');
}

/** Waits until the sync cloud says every change is on the server. */
export async function expectSynced(page: Page, timeout = 30_000): Promise<void> {
  await expect(syncCloud(page)).toHaveAttribute("data-state", "synced", { timeout });
}

/**
 * Submits by leaving annotation mode (a project with explicit submission, spec §6), waits until
 * everything is on the server, then annotates again unless `stay` says to remain in view mode.
 */
export async function submitByLeaving(page: Page, { stay = false } = {}): Promise<void> {
  await page.locator('[data-guide="view-mode"]').click();
  await expect(page.locator('[data-guide="workspace"][data-annotating]')).toHaveCount(0);
  await expectSynced(page);
  if (!stay) await annotate(page);
}

/** A new release to share with others: its data was checked, and identifies nobody. */
export async function stateDataChecked(page: Page): Promise<void> {
  await page.getByText("To share with others", { exact: true }).click();
  const name = /^I have checked the data in this release/;
  // React Aria checkboxes: the label takes the click for the visually hidden input.
  await page.getByText(name).click();
  await expect(page.getByRole("checkbox", { name })).toBeChecked();
}

/**
 * New release defaults to "Everything": picks "A selection" in its What, so the rows to export
 * show (a choice the form keeps on this device).
 */
export async function chooseExportSelection(page: Page): Promise<void> {
  const scope = page.locator('[data-guide="export-scope"]');
  await scope.getByRole("button").click();
  await page.getByRole("option", { name: "A selection", exact: true }).click();
  await expect(scope.getByRole("button")).toContainText("A selection");
}

/**
 * Types `value` (`2026-11-21`, or `2026-11-21T18:30`) into a design-system DateField (`field`: its
 * root or its group), segment by segment, whatever order the interface language shows them in.
 */
export async function fillDate(field: Locator, value: string): Promise<void> {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(value);
  if (!match) throw new Error(`not a date: ${value}`);
  const [, year, month, day, hour, minute] = match;
  // Year and month first, so the day is never clamped to a shorter month.
  for (const [type, digits] of [
    ["year", year],
    ["month", month],
    ["day", day],
    ["hour", hour],
    ["minute", minute],
  ] as const) {
    if (digits === undefined) continue;
    const segment = field.locator(`[data-type="${type}"]`);
    await segment.focus();
    await segment.pressSequentially(digits);
  }
  await expect(field.locator('[data-type="year"]')).toHaveAttribute(
    "aria-valuenow",
    String(Number(year)),
  );
}

/**
 * Nothing on the page scrolls sideways: neither the document nor any scroller inside it (the
 * page's main area, a table's frame). Polled, for layouts that settle after data arrives.
 */
export async function expectNoSidewaysScroll(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const wide = [];
        if (document.documentElement.scrollWidth > innerWidth) wide.push("document");
        for (const node of document.querySelectorAll<HTMLElement>("body *")) {
          const { overflowX } = getComputedStyle(node);
          if (overflowX !== "auto" && overflowX !== "scroll") continue;
          if (node.scrollWidth > node.clientWidth + 1)
            wide.push(node.dataset.guide ?? (node.id || node.tagName));
        }
        return wide;
      }),
    )
    .toEqual([]);
}

/**
 * The elements that scroll vertically now (the document as "document"): a page that fits shows
 * none, and one that does not shows exactly one, never a scroller inside another.
 */
export async function verticalScrollers(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const tall = [];
    if (document.documentElement.scrollHeight > innerHeight) tall.push("document");
    for (const node of document.querySelectorAll<HTMLElement>("body *")) {
      const { overflowY } = getComputedStyle(node);
      if (overflowY !== "auto" && overflowY !== "scroll") continue;
      if (node.scrollHeight > node.clientHeight + 1)
        tall.push(node.dataset.guide ?? (node.id || node.tagName));
    }
    return tall;
  });
}

/**
 * The setup draft's exact JSON, downloaded with the header's "Download settings file" (the app
 * shows no settings text); a project that encrypts its texts asks first, and is answered yes.
 */
export async function downloadSettings(
  page: Page,
  format: "YAML" | "JSON (exact)" = "JSON (exact)",
): Promise<string> {
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download settings file" }).click();
  await page.getByRole("menuitem", { name: format }).click();
  const plaintext = page.getByRole("alertdialog", {
    name: "Export the encrypted text in plaintext?",
  });
  const asked = await Promise.race([
    download.then(() => false),
    plaintext.waitFor().then(() => true),
  ]);
  if (asked) await plaintext.getByRole("button", { name: "Export in plaintext" }).click();
  return readFileSync(await (await download).path(), "utf8");
}

/** No element that scrolls vertically now sits inside another that does (the document included). */
export async function expectNoNestedScroll(page: Page): Promise<void> {
  const nested = await page.evaluate(() => {
    const scrolls = (node: HTMLElement) => {
      const { overflowY } = getComputedStyle(node);
      return (
        (overflowY === "auto" || overflowY === "scroll") &&
        node.scrollHeight > node.clientHeight + 1
      );
    };
    const tall = [...document.querySelectorAll<HTMLElement>("body *")].filter(scrolls);
    const documentScrolls = document.documentElement.scrollHeight > innerHeight;
    return tall
      .filter(
        (node) => documentScrolls || tall.some((other) => other !== node && other.contains(node)),
      )
      .map((node) => node.dataset.guide ?? (node.id || node.tagName));
  });
  expect(nested).toEqual([]);
}

/**
 * Puts a processor's register dialog in a mode: `hand` (descriptor file and keys) or `code` (a
 * pairing code). It opens on a code (a processor another institution runs) unless this server
 * runs a processor for the entry, which a catalog entry with keys says (one a test running in
 * parallel may offer); it decides once the catalog is in.
 */
export async function registerMode(dialog: Locator, mode: "hand" | "code"): Promise<void> {
  const switcher = dialog.locator('[data-guide="pairing-mode"]');
  await expect(switcher).toBeVisible();
  await expect(dialog.locator('[data-guide="register-loading"]')).toHaveCount(0);
  const shown = dialog.locator(
    mode === "hand" ? '[data-guide="register-descriptor-file"]' : '[data-guide="pairing-start"]',
  );
  if ((await shown.count()) === 0) await switcher.click();
  await expect(shown).toBeVisible();
}

/**
 * Lists every shape of a geometry task in the task panel (collapsed by default, `shapeList.ts`), as
 * a reader who expanded it once: for specs about the list's rows.
 */
export async function expandShapeLists(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    try {
      localStorage.setItem("ygg-shape-list", "open");
    } catch {
      // No storage: the list stays collapsed.
    }
  });
}
