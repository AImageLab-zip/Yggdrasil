/**
 * Accessibility sweep: axe (WCAG 2.2 A/AA, light and dark) on every route of the app
 * with real content, and a keyboard-only pass of the golden path's member side: sign in, unlock,
 * open the project and its workspace, answer a task and submit it without the mouse. Every route
 * is also checked for a Save button: work autosaves.
 *
 * Drawing and editing shapes by keyboard alone is the second half of that pass, in
 * `shape-editing.spec.ts` (it needs a real volume to draw on).
 *
 * The axe tests run twice: in English and in Italian, the browser asking for Italian.
 *
 * Other specs check the dialogs and states of each page; this one makes sure no route is left out.
 * The route list mirrors `src/router.tsx`: `ROUTES` must name each of its paths.
 */
import { readFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { ok, Session } from "../../../scripts/seed/client.ts";
import { expectNoViolations } from "./axe.ts";
import { API_PORT, WEB_URL } from "./env.ts";
import { FreshProject } from "./fresh.ts";
import {
  expectSynced,
  holdDeviceKey,
  openPanel,
  readOtp,
  signInAsSuperadmin,
  signInWithOtp,
  uniqueEmail,
  unlockWithDeviceKey,
} from "./helpers.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic", options: [] },
      layout: "mpr",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "grade",
      name: "Grade",
      type: "ygg.classification.single@1",
      level: "patient",
      required: true,
      config: {
        options: [
          { id: "low", name: "Low grade" },
          { id: "high", name: "High grade" },
        ],
      },
    },
  ],
});

/** Every path of `src/router.tsx`, as declared there. */
const ROUTES = [
  "sign-in",
  "sign-up",
  "new-browser",
  "remove-admin",
  "unsubscribe",
  "request",
  "download",
  "/",
  "projects/$projectId",
  "projects/$projectId/people",
  "projects/$projectId/members",
  "projects/$projectId/processors",
  "projects/$projectId/releases",
  "projects/$projectId/export",
  "projects/$projectId/snapshots",
  "projects/$projectId/statistics",
  "projects/$projectId/data",
  "projects/$projectId/archive",
  "projects/$projectId/workspace",
  "projects/$projectId/upload",
  "projects/$projectId/setup",
  "account",
  "devices",
  "profile",
  "passkeys",
  "security",
  "admin",
  "projects",
  "status",
  "health",
  "maintenance",
  "activity",
  "requests",
  "requests/$requestId",
  "feedback",
  "users",
  "users/$userId",
  "updates",
  "processors",
  "plugins",
  "settings",
  "audit",
];

test("the sweep names every route of the router", () => {
  const source = readFileSync(new URL("../src/router.tsx", import.meta.url), "utf8");
  const declared = [...source.matchAll(/path: "([^"]+)"/g)].map((m) => m[1]);
  expect(new Set(declared)).toEqual(new Set(ROUTES));
});

const LANGUAGES = ["en", "it"] as const;
type Language = (typeof LANGUAGES)[number];
const CATALOGS: Record<Language, Record<string, string>> = {
  en: JSON.parse(readFileSync(new URL("../src/i18n/en.json", import.meta.url), "utf8")),
  it: JSON.parse(readFileSync(new URL("../src/i18n/it.json", import.meta.url), "utf8")),
};

/** A plain message of `language`'s catalog, its `{name}` arguments filled in. */
function textOf(language: Language, id: string, values: Record<string, string> = {}): string {
  const text = CATALOGS[language][id];
  if (text === undefined) throw new Error(`no message ${id}`);
  return text.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? `{${name}}`);
}

async function visit(page: Page, path: string, ready: Locator): Promise<void> {
  await page.goto(path);
  await expect(ready).toBeVisible({ timeout: 30_000 });
  await expectNoViolations(page);
  // Work autosaves (CLAUDE.md's invariant): no route has a Save button.
  await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  // Every page names itself in the document title (WCAG 2.4.2): "People · Project · Yggdrasil".
  await expect(page).toHaveTitle(/^.+ · Yggdrasil$/);
  await expectNoPageScroll(page);
}

/**
 * The page never scrolls as a whole at a desktop size: its panes do. Hidden inputs and `sr-only`
 * text escaping an unpositioned scroller would stretch the document into an empty canvas, and
 * longer labels (the Italian run of the sweep) must not push it sideways.
 */
async function expectNoPageScroll(page: Page): Promise<void> {
  const size = page.viewportSize();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight))
    .toBeLessThanOrEqual(0);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
    .toBeLessThanOrEqual(0);
  if (size) await page.setViewportSize(size);
}

for (const language of LANGUAGES) {
  test.describe(language, () => {
    const t = (id: string, values?: Record<string, string>) => textOf(language, id, values);
    /** From the next page on, the app in `language` (as a choice made in this browser). */
    const speak = async (page: Page) => {
      if (language !== "en")
        await page.addInitScript((locale) => localStorage.setItem("ygg-locale", locale), language);
    };

    test(`axe on every signed-out route (${language})`, async ({ page }) => {
      await speak(page);
      await visit(page, "/sign-in", page.getByRole("heading", { name: t("signIn.title") }));
      await expect(page.locator("html")).toHaveAttribute("lang", language);
      await visit(page, "/request", page.getByRole("heading", { name: t("request.title") }));
      await visit(page, "/sign-up", page.getByRole("heading", { name: t("signUp.title") }));
      await visit(page, "/new-browser", page.getByRole("heading", { name: t("newBrowser.title") }));
      await visit(
        page,
        "/remove-admin",
        page.getByRole("heading", { name: t("removeAdmin.title") }),
      );
      await visit(
        page,
        "/unsubscribe",
        page.getByRole("heading", { name: t("unsubscribe.title") }),
      );
      // An export link's page, for a link that is not known (export.spec.ts follows real ones).
      await visit(
        page,
        `/download#ygx_${"A".repeat(43)}`,
        page.locator('[data-guide="download-state"][data-state="unknown"]'),
      );
      // An unknown path inside the app.
      await visit(
        page,
        "/no-such-page",
        page.getByRole("heading", { name: t("routes.notFoundTitle") }),
      );
    });

    test(`axe on every member route, with content (${language})`, async ({ page }) => {
      test.setTimeout(180_000);
      const { project, sites } = await FreshProject.createActive(`a11y-${language}`, MANIFEST, [
        "Modena",
      ]);
      const site = sites.get("Modena") ?? "";
      const { patient } = await project.createSeries(site, "A11Y-001", "ct", "ygg.volume@1");
      await project.annotate(
        "grade@1",
        "ygg.classification.single@1",
        { kind: "patient", id: patient },
        {
          body: { choice: "high" },
        },
      );
      await signInWithOtp(page, project.admin.email);
      await unlockWithDeviceKey(page, project.admin.device);
      await speak(page);
      const base = `/projects/${project.id}`;

      await visit(page, "/", page.getByRole("heading", { name: t("projects.title") }));
      await expect(page.locator("html")).toHaveAttribute("lang", language);
      await visit(page, base, page.getByRole("heading", { name: project.title }));
      await visit(
        page,
        `${base}/people`,
        page
          .getByRole("grid", { name: t("members.tableLabel") })
          .getByRole("row")
          .nth(1),
      );
      await visit(page, `${base}/people?view=readers`, page.locator('[data-guide="readers-none"]'));
      await visit(page, `${base}/processors`, page.locator('[data-guide="pipeline"]'));
      await visit(page, `${base}/processors?view=jobs`, page.locator('[data-guide="jobs-panel"]'));
      await visit(page, `${base}/releases`, page.locator('[data-guide="export-no-worker"]'));
      // The former Export, Snapshots and Archive addresses open the Releases page's views.
      await visit(page, `${base}/export`, page.locator('[data-guide="export-no-worker"]'));
      await visit(page, `${base}/snapshots`, page.locator('[data-guide="snapshots-new"]'));
      await visit(page, `${base}/archive`, page.getByText(t("archive.noAnnotations")).first());
      await visit(page, `${base}/statistics`, page.locator('[data-guide="stats-progress"]'));
      await page.locator('[data-guide="stats-tab-reports"]').click();
      await expectNoViolations(page);
      await visit(
        page,
        `${base}/data?item=${patient}`,
        page.locator('[data-guide="data-patient"]'),
      );
      await visit(page, `${base}/workspace?item=${patient}`, page.locator('[data-guide="rail"]'));
      // The side bar's panels of what is open and of the answers.
      await openPanel(page, "info");
      await expectNoViolations(page);
      await openPanel(page, "answers");
      await expect(page.locator('[data-guide="task-grade"]')).toBeVisible();
      await expectNoViolations(page);
      // Annotation mode: the worklist hidden, the tools in the floating palette.
      await visit(
        page,
        `${base}/workspace?item=${patient}&mode=annotate`,
        page.locator('[data-guide="workspace"][data-annotating] [data-guide="task-grade"]'),
      );
      await visit(page, `${base}/upload`, page.locator('[data-guide="upload-choose-files"]'));
      await visit(
        page,
        `${base}/setup`,
        page.getByRole("heading", { level: 1, name: t("projectSetup.settings") }),
      );
      // The wizard's workspace preview, open on the tasks step with its sample volume.
      await page.locator('[data-guide="wizard-step-tasks"]').click();
      await page.locator('[data-guide="workspace-preview-toggle"]').click();
      await expect(
        page.locator('[data-guide="workspace-preview-shell"] [data-guide="volume-viewer"]'),
      ).toHaveAttribute("data-loaded", "true", { timeout: 30_000 });
      await expect(page.locator('[data-guide="preview-task-grade"]')).toBeVisible();
      await expectNoViolations(page);
      // The same project's conversation about changing it.
      await visit(
        page,
        `${base}/setup?change=true`,
        page.locator('[data-guide="guided-change-examples"]'),
      );
      await visit(page, "/account/devices", page.getByText(t("devices.thisDevice")));
      await visit(page, "/account/profile", page.locator('[data-guide="terms-accepted"]'));
      await visit(page, "/account/security", page.locator('[data-guide="security-slots"]'));
    });

    test(`axe on every console route, with content (${language})`, async ({ page }) => {
      test.setTimeout(180_000);
      const project = await FreshProject.create(`a11y-console-${language}`);
      // A request to open, submitted as the form does.
      const requester = uniqueEmail(`a11y-requester-${language}`);
      const session = new Session(`http://127.0.0.1:${API_PORT}`, WEB_URL);
      const asked = new Date(Date.now() - 1000);
      await session.api.POST("/v1/auth/otp", {
        body: { email: requester, purpose: "verify-email" },
      });
      const verified = ok(
        await session.api.POST("/v1/auth/otp/verify", {
          body: {
            email: requester,
            code: await readOtp(requester, asked),
            purpose: "verify-email",
          },
        }),
        "verifying the requester",
      );
      if (verified.purpose !== "verify-email") throw new Error("unexpected verification purpose");
      const request = ok(
        await session.api.POST("/v1/project-requests", {
          body: {
            verificationToken: verified.verificationToken,
            requesterName: "Ada Access",
            institution: "E2E Institute",
            projectTitle: "Accessible requests",
            summary: "Synthetic data only.",
            modalities: ["CT"],
            dataVolume: "1 patient",
            annotators: 1,
            ethics: "pending",
            duration: "1 month",
            support: "hosted",
          },
        }),
        "submitting a request",
      );

      await signInAsSuperadmin(page);
      await speak(page);
      await visit(page, "/admin", page.getByRole("heading", { name: t("admin.overview.heading") }));
      await expect(page.locator("html")).toHaveAttribute("lang", language);
      await visit(
        page,
        "/admin/projects",
        page.getByRole("heading", { name: t("admin.projects.heading") }),
      );
      await visit(
        page,
        `/admin/projects/${project.id}`,
        page.getByRole("heading", { name: project.title }),
      );
      // The Status page, also where Health, Live users and Maintenance used to be.
      for (const path of [
        "/admin/status",
        "/admin/health",
        "/admin/maintenance",
        "/admin/activity",
      ]) {
        await visit(page, path, page.getByRole("heading", { name: t("admin.status.heading") }));
      }
      await visit(
        page,
        "/admin/requests",
        page.getByRole("heading", { name: t("admin.requests.heading") }),
      );
      await visit(
        page,
        "/admin/feedback",
        page.getByRole("heading", { name: t("admin.feedback.heading") }),
      );
      await visit(
        page,
        `/admin/requests/${request.id}`,
        page.getByRole("heading", { name: "Accessible requests" }),
      );
      await visit(
        page,
        "/admin/users",
        page.getByRole("heading", { name: t("admin.users.heading") }),
      );
      await visit(
        page,
        "/admin/users?tier=demo",
        page.locator('[data-guide="console-demo-figures"]'),
      );
      await visit(
        page,
        "/admin/updates",
        page.getByRole("heading", { name: t("admin.updates.heading") }),
      );
      await visit(
        page,
        `/admin/users/${project.admin.userId}`,
        page.getByRole("heading", { name: project.admin.email }),
      );
      await visit(
        page,
        "/admin/processors",
        page.getByRole("heading", { name: t("admin.catalog.heading") }),
      );
      await visit(
        page,
        "/admin/plugins",
        page.getByRole("heading", { name: t("admin.plugins.heading") }),
      );
      await visit(
        page,
        "/admin/settings",
        page.getByRole("heading", { name: t("admin.settings.heading") }),
      );
      // The audit log, unfolded on the Status page.
      await visit(page, "/admin/audit", page.locator('[data-guide="console-audit-row"]').first());
    });
  });
}

/**
 * Presses Tab until `target` has the focus, as a keyboard user would reach it; fails if it
 * never does within `limit` presses.
 */
async function tabTo(page: Page, target: Locator, limit = 60): Promise<void> {
  for (let i = 0; i < limit; i++) {
    if (await target.evaluate((element) => element === document.activeElement).catch(() => false)) {
      return;
    }
    await page.keyboard.press("Tab");
  }
  throw new Error(`not reachable with Tab: ${target}`);
}

test("keyboard only: sign in, unlock, open the workspace, answer and submit", async ({ page }) => {
  test.setTimeout(180_000);
  const { project, sites } = await FreshProject.createActive("keyboard", MANIFEST, ["Modena"]);
  await project.createSeries(sites.get("Modena") ?? "", "KEY-001", "ct", "ygg.volume@1");
  const { email, device } = project.admin;

  // This browser holds the admin's device key, so the keys unlock without a step.
  await holdDeviceKey(page, device);
  await page.goto("/sign-in");
  await tabTo(page, page.getByLabel("Email"));
  await page.keyboard.type(email);
  const asked = new Date(Date.now() - 1000);
  await page.keyboard.press("Enter");
  const code = page.getByLabel("Code");
  await expect(code).toBeVisible();
  await tabTo(page, code);
  await page.keyboard.type(await readOtp(email, asked));
  await page.keyboard.press("Enter");
  // An admin is asked to set the second step up, and may still put it off.
  await tabTo(page, page.locator('[data-guide="second-step-later"]'));
  await page.keyboard.press("Enter");

  // The welcome form: profile and research-use terms (spec §9).
  const welcome = page.locator('[data-guide="welcome"]');
  await tabTo(page, welcome.getByRole("textbox", { name: "Given name" }));
  await page.keyboard.type("Kay");
  await tabTo(page, welcome.getByRole("textbox", { name: "Family name" }));
  await page.keyboard.type("Board");
  await tabTo(page, welcome.getByRole("radio", { name: "Research institution" }));
  await page.keyboard.press("Space");
  await tabTo(page, welcome.getByRole("textbox", { name: "Institution" }));
  await page.keyboard.type("Keyboard Institute");
  await tabTo(page, welcome.getByRole("checkbox", { name: "I accept the terms" }));
  await page.keyboard.press("Space");
  await tabTo(page, welcome.getByRole("button", { name: "Accept and continue" }));
  await page.keyboard.press("Enter");

  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible({ timeout: 20_000 });
  await tabTo(page, page.getByRole("link", { name: project.title }));
  await page.keyboard.press("Enter");
  const workspace = page.locator('[data-guide="project-workspace"]');
  await expect(workspace).toBeVisible();
  await tabTo(page, workspace);
  await page.keyboard.press("Enter");

  // The account's first visit to the workspace: its tour starts by itself, with the keyboard
  // in it. Escape leaves it at any step.
  const guide = page.getByRole("dialog", { name: "Guide" });
  await expect(guide).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Escape");
  await expect(guide).toHaveCount(0);

  // The queue opens the patient that still needs the required grade.
  const next = page.locator('[data-guide="next-item"]');
  await expect(next).toBeVisible({ timeout: 30_000 });
  await tabTo(page, next);
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-guide="workspace-patient"]')).toHaveText("KEY-001");
  // Shift+A enters annotation mode, where answers change: the item's tasks show at once.
  await page.keyboard.press("Shift+A");
  await expect(page.locator('[data-guide="workspace"][data-annotating]')).toBeVisible();
  const grade = page.locator('[data-guide="task-grade"]');
  await expect(grade).toBeVisible({ timeout: 30_000 });
  // Number keys pick options of the active task.
  await tabTo(page, grade.getByRole("radio", { name: "Low grade" }));
  await page.keyboard.press("ArrowDown");
  await expect(grade.getByRole("radio", { name: "High grade" })).toBeChecked();
  await expectSynced(page);
  // View leaves annotation mode, which submits (explicit submission).
  await tabTo(page, page.locator('[data-guide="view-mode"]'));
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-guide="workspace"][data-annotating]')).toHaveCount(0);
  await expect
    .poll(
      async () => (await project.annotationsOf({ task: "grade" })).map(({ row }) => row.status),
      {
        timeout: 30_000,
      },
    )
    .toEqual(["submitted"]);
  await expectNoViolations(page);
});
