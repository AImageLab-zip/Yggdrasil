/**
 * The MVP's golden path in one run, every step through the app as its people use it:
 *
 * 1. a researcher requests a project on the public form; a superadmin approves it;
 * 2. the requester, now its first admin, sets it up in the wizard (an imported manifest, a site,
 *    the declarations and the project key), invites a second admin and publishes version 1;
 * 3. uploads a DICOM CT series through the real ingest (de-identified and encrypted in the
 *    browser);
 * 4. annotates it in the workspace: a classification of the patient, a box and a labelmap on the
 *    series, then submits them;
 * 5. registers the threshold processor (`sdk/python-processor/examples/threshold`), runs it on
 *    the series, and sees its proposal in the task panel, for a member to correct.
 *
 * Nothing is set up from Node except the superadmin account and the processor's own keys; the
 * Node side only reads what the server stores (statuses, never content) at the end.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { ok, Session } from "../../../scripts/seed/client.ts";
import { newUid, orientationCt } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { API_PORT, WEB_URL } from "./env.ts";
import {
  annotate,
  createUser,
  downloadSettings,
  expectSynced,
  openFullEditor,
  openPanel,
  readMail,
  readOtp,
  registerMode,
  setUpKeys,
  showTask,
  signInAsSuperadmin,
  signInWithOtp,
  uniqueEmail,
} from "./helpers.ts";
import {
  drawnShapes,
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  volumeHook,
} from "./viewer.ts";

const root = new URL("../../..", import.meta.url).pathname;
const EXAMPLE = `${root}sdk/python-processor/examples/threshold`;
const DESCRIPTOR = `${EXAMPLE}/descriptor.json`;

const MANIFEST = `${JSON.stringify(
  {
    manifestVersion: 1,
    modalities: [
      {
        id: "ct",
        plugin: "ygg.volume@1",
        name: "CT",
        formats: ["dicom"],
        deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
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
        config: {
          options: [
            { id: "low", name: "Low grade" },
            { id: "high", name: "High grade" },
          ],
        },
      },
      {
        id: "extent",
        name: "Lesion extent",
        type: "ygg.geometry.box@1",
        level: "series",
        modality: "ct",
        config: { labels: [{ id: "lesion", name: "Lesion", color: "#FFB224" }] },
      },
      {
        id: "tumour",
        name: "Tumour",
        type: "ygg.segmentation.labelmap@1",
        level: "series",
        modality: "ct",
        config: { labels: [{ id: "core", name: "Core", color: "#E5484D" }] },
      },
      {
        id: "bone",
        name: "Bone",
        type: "ygg.segmentation.labelmap@1",
        level: "series",
        modality: "ct",
        config: { labels: [{ id: "foreground", name: "Bone", color: "#30A46C" }] },
      },
    ],
    processors: [
      {
        id: "threshold",
        trigger: "manual",
        access: "per-job",
        outputs: [{ output: "mask", task: "bone" }],
      },
    ],
  },
  null,
  2,
)}\n`;

type Point3 = [number, number, number];
/** The phantom's right marker, on the axial slice z = 0 (scripts/seed/synthetic.ts). */
const MARKER: Point3 = [-35, 0, 0];

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

/** Letters only, so a title never holds the eight digits that `readOtp` takes for a code. */
function letters(n = 10): string {
  return Array.from({ length: n }, () =>
    String.fromCharCode(97 + Math.floor(Math.random() * 26)),
  ).join("");
}

async function newPage(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

/** `ygg-processor` from the threshold example's folder; returns what it logs. */
function yggProcessor(args: string[], env: Record<string, string> = {}): string {
  const run = spawnSync("uv", ["run", "ygg-processor", ...args], {
    cwd: EXAMPLE,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 180_000,
  });
  if (run.status !== 0) throw new Error(`ygg-processor ${args[0]} failed:\n${run.stderr}`);
  return `${run.stdout}${run.stderr}`;
}

async function goToStep(page: Page, step: string, heading: string): Promise<void> {
  await page.locator(`[data-guide="wizard-step-${step}"]`).click();
  await expect(page.getByRole("heading", { level: 2, name: heading })).toBeVisible();
}

/** Opens the workspace on the project's only series and waits for every slice. */
async function openSeries(page: Page, projectId: string, annotating = false): Promise<string> {
  await page.goto(`/projects/${projectId}/workspace`);
  await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible({ timeout: 30_000 });
  for (const kind of ["patient", "study", "group"]) {
    const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
  }
  await page.locator('[data-guide="worklist-series"]').first().click();
  await expect(page.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
    "data-loaded",
    "true",
    { timeout: 60_000 },
  );
  if (annotating) await annotate(page);
  else await openPanel(page, "answers");
  return new URL(page.url()).searchParams.get("item") ?? "";
}

test("golden path: request, approve, set up, invite, upload, annotate, process", async ({
  browser,
  page,
}, testInfo) => {
  test.setTimeout(600_000);
  const requesterEmail = uniqueEmail("golden");
  const title = `Golden path ${letters()}`;
  let projectId = "";

  // The requester's browser, trusted once keys are set up, so page loads keep them unlocked.
  const requester = await newPage(browser);
  await requester.addInitScript(enableViewerHooks);
  await requester.addInitScript(instrumentPlaintext);
  const errors: string[] = [];
  requester.on("pageerror", (error) => errors.push(error.message));
  requester.on("console", (message) => {
    // Answers the app expects: 401 before signing in, 404 for keys not set up yet.
    const expected = /status of (401 \(Unauthorized\)|404 \(Not Found\))/.test(message.text());
    if (message.type() === "error" && !expected) errors.push(message.text());
  });
  requester.on("response", (response) => {
    const url = new URL(response.url());
    if (response.status() === 404 && url.pathname !== "/v1/me/keys") {
      errors.push(`404 ${url.pathname}`);
    }
    if (response.status() >= 500) errors.push(`${response.status()} ${url.pathname}`);
  });

  await test.step("a researcher requests a project on the public form", async () => {
    await requester.goto("/request");
    await requester.getByRole("textbox", { name: "Your name" }).fill("Grace Golden");
    await requester.getByRole("textbox", { name: "Institution" }).fill("E2E Institute");
    await requester.getByRole("textbox", { name: "Email" }).fill(requesterEmail);
    await requester.getByRole("textbox", { name: "Project title" }).fill(title);
    await requester
      .getByRole("textbox", { name: "Project summary" })
      .fill("Segment lesions on synthetic CT.");
    await requester
      .locator('[data-guide="request-modalities"]')
      .getByText("CT", { exact: true })
      .click();
    await requester.getByRole("textbox", { name: "Estimated data volume" }).fill("5 patients");
    await requester.getByRole("textbox", { name: "Number of readers" }).fill("2");
    await requester.locator('[data-guide="request-ethics"]').getByText("Under review").click();
    await requester.getByRole("textbox", { name: "Expected duration" }).fill("6 months");
    await requester
      .locator('[data-guide="request-support"]')
      .getByText("A project hosted on this instance")
      .click();
    const asked = new Date(Date.now() - 1000);
    await requester.getByRole("button", { name: "Verify email and send" }).click();
    await requester
      .getByRole("textbox", { name: "Code" })
      .fill(await readOtp(requesterEmail, asked));
    await expect(requester.getByRole("heading", { name: "Request sent" })).toBeVisible();
  });

  await test.step("a superadmin approves it, which invites the requester", async () => {
    await signInAsSuperadmin(page);
    await page
      .getByRole("region", { name: "Console sections" })
      .getByRole("link", { name: "Requests" })
      .click();
    await page.getByRole("searchbox", { name: "Filter by title, name or email" }).fill(title);
    const row = page.locator('[data-guide="console-request-row"]', { hasText: title });
    await row.getByRole("link", { name: title }).click();
    const approvedAt = new Date(Date.now() - 1000);
    await page.getByRole("button", { name: "Approve" }).click();
    const dialog = page.getByRole("dialog", { name: "Approve this request?" });
    // The storage quota starts empty: the superadmin sets it (the request only asked for volume).
    await dialog.getByRole("textbox", { name: "Storage quota" }).fill("100");
    await dialog.getByRole("button", { name: "Approve and invite" }).click();
    await expect(dialog).toBeHidden();
    expect(await readMail(requesterEmail, /^Set up your project /, approvedAt)).toContain(title);
  });

  await test.step("the requester sets the project up in the wizard", async () => {
    await signInWithOtp(requester, requesterEmail);
    await setUpKeys(requester);
    const card = requester.locator('[data-guide="project-card"]').filter({ hasText: title });
    await card.locator('[data-guide="project-setup"]').click();
    await expect(requester.getByRole("heading", { name: `Set up ${title}` })).toBeVisible();
    await openFullEditor(requester);
    projectId = new URL(requester.url()).pathname.split("/")[2] ?? "";
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    await requester.locator('input[type="file"]').setInputFiles({
      name: "golden.json",
      mimeType: "application/json",
      buffer: Buffer.from(MANIFEST),
    });
    await expect(requester.getByText("Manifest imported into the draft")).toBeVisible();
    await requester.getByRole("textbox", { name: "New site" }).fill("Modena");
    await requester.getByRole("button", { name: "Add site" }).click();
    await expect(requester.locator('[data-guide="wizard-site"]')).toHaveText("Modena");

    await goToStep(requester, "keys", "Declarations and encryption");
    for (const name of [/only properly anonymized data/, /nobody can recover the data/]) {
      await requester.getByText(name).click();
    }
    await requester.getByRole("button", { name: "Record declarations" }).click();
    // End-to-end encrypted, so a second admin's browser is needed (server-managed is the default).
    await requester.getByText(/Only members' devices read the data/).click();
    await requester.locator('[data-guide="project-key-create"]').click();
    await expect(requester.locator('[data-guide="project-keyed"]')).toHaveText("Encryption is on.");
  });

  await test.step("invites a second admin, who joins; the project becomes active", async () => {
    await goToStep(requester, "members", "People");
    const email = uniqueEmail("golden-admin");
    await requester.getByRole("button", { name: "Invite", exact: true }).click();
    const dialog = requester.getByRole("dialog", { name: "Invite people" });
    await dialog.getByRole("textbox", { name: "Email" }).fill(email);
    await dialog.getByRole("button", { name: /Role$/ }).click();
    await requester.getByRole("option", { name: "Admin" }).click();
    await dialog.getByRole("button", { name: "Send invitation" }).click();
    await expect(dialog).toBeHidden();

    const second = await newPage(browser);
    await signInWithOtp(second, email);
    await setUpKeys(second);
    await expect(
      second.locator('[data-guide="invitation"]').filter({ hasText: title }),
    ).toContainText("Waiting for access");
    await second.context().close();

    // The first admin's app admits the new admin (a signed invitation, keys never seen).
    await requester.reload();
    await expect(requester.locator('[data-guide="project-status"]')).toHaveText("Active", {
      timeout: 30_000,
    });
  });

  await test.step("publishes version 1 of the manifest", async () => {
    await goToStep(requester, "review", "Review and publish");
    expect(await downloadSettings(requester)).toBe(MANIFEST);
    await requester.getByRole("button", { name: "Publish version 1" }).click();
    await expect(requester.locator('[data-guide="manifest-published"]')).toHaveText(
      "Version 1 is live and published.",
    );
  });

  await test.step("uploads a DICOM CT series through the real ingest", async () => {
    const files = orientationCt("Doe^Jane", "axial", {
      patientId: "MRN-GOLD",
      description: "PHANTOM",
      studyUid: newUid(),
    }).files;
    const paths = files.map((bytes, i) => {
      const path = testInfo.outputPath(`phantom-${i}.dcm`);
      writeFileSync(path, bytes);
      return path;
    });
    await requester.goto(`/projects/${projectId}`);
    await requester.locator('[data-guide="project-upload"]').click();
    const chooser = requester.waitForEvent("filechooser");
    await requester.locator('[data-guide="upload-choose-files"]').click();
    await (await chooser).setFiles(paths);
    await expect(requester.locator('[data-guide="upload-scan"]')).toContainText(
      `${paths.length} files`,
    );
    await requester
      .locator('[data-guide="upload-patient"]')
      .getByRole("textbox", { name: "Pseudonym" })
      .fill("GOLD-001");
    const status = requester.locator('[data-guide="upload-status"]');
    await requester.locator('[data-guide="upload-review"]').click();
    await expect(status).toHaveAttribute("data-phase", "review");
    const reviewed = requester.locator('[data-guide="upload-review-series"]');
    await expect(reviewed.and(requester.locator('[data-state="running"]'))).toHaveCount(0, {
      timeout: 60_000,
    });
    await requester.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete.", { timeout: 120_000 });
  });

  let seriesId = "";
  await test.step("annotates: a classification, a box and a labelmap, submitted as they are complete", async () => {
    seriesId = await openSeries(requester, projectId, true);
    const panel = requester.locator('[data-guide="workspace-task-panel"]');
    const patient = panel.locator('[data-guide="task-section-patient"]');
    const series = panel.locator('[data-guide="task-section-series"]');
    const ct = volumeHook(requester, seriesId);

    // The classification, on the patient: the first task not done, so the panel opens on it.
    await patient.locator('[data-guide="task-grade"]').getByText("High grade").click();
    await expect(
      patient.locator('[data-guide="task-grade"]').getByRole("radio", { name: "High grade" }),
    ).toBeChecked();

    // A box on the axial view (its task shown, O arms the box tool), drawn with two clicks on
    // opposite corners: the single-pointer alternative to dragging (WCAG 2.5.7).
    await showTask(requester, "Lesion extent");
    await requester.locator('[data-guide="workspace-viewer"]').hover();
    await requester.keyboard.press("o");
    await expect(series.locator('[data-guide="task-extent"]')).toBeVisible();
    const centre = await ct.focalPoint("axial");
    const [x0, y0] = await ct.clientPoint("axial", [centre[0] - 30, centre[1] - 30, centre[2]]);
    const [x1, y1] = await ct.clientPoint("axial", [centre[0] - 10, centre[1] + 10, centre[2]]);
    await requester.mouse.click(x0, y0);
    await requester.mouse.move(x1, y1, { steps: 4 });
    await requester.mouse.click(x1, y1);
    await expect
      .poll(async () => (await drawnShapes(requester, "axial")).shapes.map((s) => s.task))
      .toContain("extent");
    const extent = (await drawnShapes(requester, "axial")).shapes.find((s) => s.task === "extent");
    const { min = [], max = [] } = extent?.selector.geometry ?? {};
    for (const [got, want] of [
      [min[0], centre[0] - 30],
      [min[1], centre[1] - 30],
      [max[0], centre[0] - 10],
      [max[1], centre[1] + 10],
    ]) {
      expect(Math.abs((got ?? Number.NaN) - (want ?? 0))).toBeLessThan(1.5);
    }
    await requester.keyboard.press("Escape");

    // A labelmap: the brush on the marker, on the axial slice through the phantom's centre.
    const target: Point3 = [10, (await ct.focalPoint("coronal"))[1], 0];
    const [cx, cy] = await ct.clientPoint("coronal", target);
    await requester.mouse.click(cx, cy);
    await expect.poll(async () => (await ct.focalPoint("axial"))[2]).toBeCloseTo(0, 1);
    await showTask(requester, "Tumour");
    const tumour = series.locator('[data-guide="task-tumour"]');
    await tumour.locator('[data-guide="labelmap-label-core"]').click();
    await tumour.getByRole("slider", { name: "Diameter" }).fill("10");
    await tumour.getByRole("slider", { name: "Diameter" }).press("Tab");
    const [mx, my] = await ct.clientPoint("axial", MARKER);
    await requester.mouse.move(mx, my);
    await requester.mouse.down();
    await requester.mouse.up();
    // The sync cloud says where the work stands; no Submit button, no "Submitted" chips:
    // automatic submission (the default) submits complete answers (checked on the server below).
    await expectSynced(requester);
    await expectNoViolations(requester);
    await expect(panel.getByRole("button", { name: "Submit" })).toHaveCount(0);
    await expect(panel.locator('[data-guide="annotation-status"]')).toHaveCount(0);
  });

  await test.step("registers the threshold processor, runs it and sees its proposal", async () => {
    const keysFile = testInfo.outputPath("processor-keys.json");
    yggProcessor(["keygen", "--keys", keysFile]);
    const publicKeys = yggProcessor(["public-keys", "--keys", keysFile]).trim();

    // Connecting a processor by hand is a superadmin's (owner decision of 29 November 2026): the
    // requester runs this one too, as the lab's operator.
    createUser(requesterEmail, { superadmin: true });
    await requester.goto(`/projects/${projectId}/processors?view=connections`);
    const entry = requester.locator('[data-guide="processor-entry"]');
    await entry.locator('[data-guide="processor-entry-register"]').click();
    const dialog = requester.locator('[data-guide="register-dialog"]');
    await registerMode(dialog, "hand");
    const chooser = requester.waitForEvent("filechooser");
    await dialog.locator('[data-guide="register-descriptor-file"]').click();
    await (await chooser).setFiles(DESCRIPTOR);
    await dialog.getByRole("textbox", { name: "Public keys" }).fill(publicKeys);
    await dialog.locator('[data-guide="register-submit"]').click();
    const processorId = await dialog.getByRole("textbox", { name: "Registration ID" }).inputValue();
    const token = await dialog.getByRole("textbox", { name: "Token" }).inputValue();
    // The trust anchor the operator configures: the project's root.
    const root = await dialog.getByRole("textbox", { name: "Project root" }).inputValue();
    expect(root).toMatch(/^[0-9a-f]{64}$/);
    await dialog.locator('[data-guide="processor-token-done"]').click();

    await openSeries(requester, projectId);
    await requester.locator('[data-guide="run-processor-open"]').click();
    const run = requester.locator('[data-guide="run-dialog"]');
    await expect(run.locator('[data-guide="run-scope"]')).toContainText("1 series");
    await run.locator('[data-guide="run-submit"]').click();
    await expect(run).toBeHidden();

    const work = testInfo.outputPath("work");
    mkdirSync(work, { recursive: true });
    const log = yggProcessor(["run", "threshold:process", "--once", "--wait", "10"], {
      YGG_PROCESSOR_URL: `http://127.0.0.1:${API_PORT}`,
      YGG_PROCESSOR_ID: processorId,
      YGG_PROCESSOR_TOKEN: token,
      YGG_PROCESSOR_KEYS: keysFile,
      YGG_PROCESSOR_DESCRIPTOR: DESCRIPTOR,
      YGG_PROCESSOR_ROOT: root,
      YGG_PROCESSOR_STATE: testInfo.outputPath("processor-state.json"),
      YGG_PROCESSOR_WORK_DIR: work,
    });
    await testInfo.attach("processor.log", { body: log, contentType: "text/plain" });

    await openSeries(requester, projectId);
    const proposal = requester.locator('[data-guide="task-bone"] [data-guide="proposal"]');
    await expect(proposal).toContainText("Threshold segmentation 1.0.0", { timeout: 30_000 });
    await expect(proposal.getByRole("button", { name: /^(Accept|Reject)$/ })).toHaveCount(0);
  });

  await test.step("the server holds what happened, and the browser leaked no plaintext", async () => {
    const session = new Session(`http://127.0.0.1:${API_PORT}`, WEB_URL);
    await session.signIn(requesterEmail);
    const { items } = ok(
      await session.api.GET("/v1/projects/{project_id}/annotations", {
        params: { path: { project_id: projectId }, query: { limit: 100 } },
      }),
      "listing the annotations",
    );
    const states = items.map((a) => `${a.task} ${a.provenance.actor.kind} ${a.status}`).sort();
    expect(states).toEqual([
      "bone@1 processor proposal",
      "extent@1 user submitted",
      "grade@1 user submitted",
      "tumour@1 user submitted",
    ]);
    expect(await leaks(requester)).toEqual([]);
    expect(errors).toEqual([]);
  });
});
