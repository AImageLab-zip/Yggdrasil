/**
 * The installation's dictation processor (spec §13, architecture §29 and §40), with the SDK's
 * scripted test processor run as an operator runs one (`ygg-processor serve --claim`):
 *
 * - a superadmin chooses it in Console → Settings, which says that it runs and where it is used;
 * - a project being set up with a free-text task says so in its review; left out, the choice is
 *   kept with the draft and nothing is added; kept, creating the project adds it, signed;
 * - an existing project's admin adds it on the Processors page with one press, and a reader then
 *   dictates;
 * - withdrawn from the catalog, the setting says so and the projects keep it.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type Browser, expect, type Page, type TestInfo, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { expectNoViolations } from "./axe.ts";
import { INSTITUTION, WEB_URL } from "./env.ts";
import { FreshProject } from "./fresh.ts";
import { signInAsSuperadmin, signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
import { openSeries, uploadPhantom } from "./phantom.ts";
import { enableViewerHooks, LOCAL_SERVICES_ARGS } from "./viewer.ts";

const EXAMPLE = new URL("../../../sdk/python-processor/examples/scripted-captions", import.meta.url)
  .pathname;
const SCRIPT = "Hypodense lesion in segment four, about two centimetres.";
const text = (id: string, name: string) => ({
  id,
  name,
  type: "ygg.value.text@1",
  level: "series",
  modality: "ct",
});
const MANIFEST = JSON.stringify({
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
  tasks: [text("finding", "Finding"), text("report", "Report")],
});

test.use({
  launchOptions: {
    args: [
      ...LOCAL_SERVICES_ARGS,
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
    ],
  },
  permissions: ["microphone"],
});

const option = (page: Page, id: string) =>
  page.locator(`[data-guide="guided-option"][data-option="${id}"]`);
const decision = (page: Page, id: string) => page.locator(`[data-guide="guided-decision-${id}"]`);

/** The scripted processor under a name of this run's own, run with claims as its operator does. */
function operate(testInfo: TestInfo, name: string) {
  const descriptor = testInfo.outputPath("descriptor.json");
  const document = JSON.parse(readFileSync(`${EXAMPLE}/descriptor.json`, "utf8")) as object;
  writeFileSync(descriptor, `${JSON.stringify({ ...document, name }, null, 2)}\n`);
  const keys = testInfo.outputPath("keys.json");
  const run = (args: string[]) =>
    execFileSync("uv", ["run", "ygg-processor", ...args], { cwd: EXAMPLE, encoding: "utf8" });
  run(["keygen", "--keys", keys]);
  const publicKeys = JSON.parse(run(["public-keys", "--keys", keys])) as object;
  const work = testInfo.outputPath("work");
  const state = testInfo.outputPath("state");
  for (const folder of [work, state]) mkdirSync(folder, { recursive: true });
  let log = "";
  const serve = (): ChildProcess => {
    const child = spawn(
      "uv",
      ["run", "ygg-processor", "serve", "scripted_captions:handle", "--wait", "5"],
      {
        cwd: EXAMPLE,
        env: {
          ...process.env,
          YGG_PROCESSOR_URL: WEB_URL,
          YGG_PROCESSOR_CLAIM: "1",
          YGG_PROCESSOR_KEYS: keys,
          YGG_PROCESSOR_DESCRIPTOR: descriptor,
          YGG_PROCESSOR_STATE: `${state}/trust.json`,
          YGG_PROCESSOR_WORK_DIR: work,
        },
      },
    );
    child.stderr?.on("data", (data: Buffer) => {
      log += data.toString();
    });
    return child;
  };
  return { bytes: readFileSync(descriptor), publicKeys, serve, log: () => log };
}

/** A shell project's guided setup, up to its review: CT volumes, a free-text note, one reader. */
async function setUpWithNote(browser: Browser, project: FreshProject): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.route("**/v1/llm", (route) =>
    route.fulfill({ json: { enabled: false, provider: null, host: null, model: null } }),
  );
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page
    .locator('[data-guide="project-card"]')
    .filter({ hasText: project.title })
    .locator('[data-guide="project-setup"]')
    .click();
  await expect(page.locator(".driver-popover")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator('[data-guide="guided-questions"]').click();
  await option(page, "ygg.volume@1").click();
  await page.locator('[data-guide="guided-choose"]').click();
  await option(page, "note").click();
  await page.locator('[data-guide="guided-choose"]').click();
  await option(page, "done").click();
  await option(page, "one").click();
  // A transcriber draws no first version: it is not among the models.
  await expect(option(page, "none")).toBeVisible();
  await expect(page.locator('[data-guide="guided-option"]')).not.toContainText(["Dictation"]);
  await option(page, "none").click();
  await page.locator('[data-guide="guided-privacy-sites"]').click();
  await page.getByRole("textbox", { name: "New site" }).fill("Modena");
  await page.getByRole("button", { name: "Add site" }).click();
  await page.locator('[data-guide="guided-privacy-declarations"]').click();
  for (const name of [/only properly anonymized data/, /nobody can recover the data/]) {
    await page.getByText(name).click();
  }
  await page.getByRole("button", { name: "Record declarations" }).click();
  await expect(page.locator('[data-guide="declarations-recorded"]')).toBeVisible();
  await page.locator('[data-guide="guided-privacy-encryption"]').click();
  const choice = page.locator('[data-guide="project-open-choice"]');
  await choice.waitFor({ timeout: 10_000 }).catch(() => undefined);
  if (await choice.isVisible()) await page.getByText(/For your lab's own work/).click();
  await page.locator('[data-guide="project-key-create"]').click();
  await expect(decision(page, "privacy")).toHaveAttribute("data-state", "decided", {
    timeout: 30_000,
  });
  await page.locator('[data-guide="guided-review-open"]').click();
  await expect(page.locator('[data-guide="guided-review-ready"]')).toBeVisible();
  return page;
}

/** The project's processors as the server lists them, and its pipeline's version. */
async function processorsOf(project: FreshProject) {
  const { api } = project.admin.session;
  const params = { path: { project_id: project.id } };
  const listed = ok(await api.GET("/v1/projects/{project_id}/processors", { params }), "listing");
  const read = ok(await api.GET("/v1/projects/{project_id}", { params }), "reading the project");
  return {
    pipeline: read.pipelineVersion ?? null,
    active: listed.filter((p) => p.status === "active").map((p) => p.processor),
  };
}

test("the installation's dictation processor: chosen once, added by each project's admin", async ({
  page: console_,
  browser,
}, testInfo) => {
  test.setTimeout(600_000);
  const name = `Dictation ${Date.now().toString(36)}`;
  const processor = operate(testInfo, name);
  await signInAsSuperadmin(console_);
  /** The console's own API, as the superadmin signed in. */
  const send = (method: string, path: string, body?: object) =>
    console_.evaluate(
      async ([method, path, body]) => {
        const response = await fetch(path, {
          method,
          headers: { "content-type": "application/json" },
          ...(body && { body: JSON.stringify(body) }),
        });
        if (!response.ok) throw new Error(`${path}: ${response.status}`);
        return response.status === 204 ? null : await response.json();
      },
      [method, path, body] as const,
    );
  const entry = (await send("POST", "/v1/admin/processor-catalog", {
    descriptorBytes: processor.bytes.toString("base64"),
    publicKeys: processor.publicKeys,
  })) as { id: string };
  const speech = console_.locator('[data-guide="settings-speech"]');
  const status = speech.locator('[data-guide="settings-speech-status"]');
  let serving: ChildProcess | undefined;
  try {
    await test.step("the console: one choice, and whether it runs", async () => {
      await console_.goto("/admin/settings");
      await expect(speech).toContainText("None chosen: new projects start without dictation.");
      await speech.locator('[data-guide="settings-speech-processor"]').getByRole("button").click();
      await console_.getByRole("option", { name }).click();
      await expect(console_.getByText("Dictation processor changed.")).toBeVisible();
      await expect(status).toContainText("Not running: it has never reached this server.");
      await expect(status).toContainText("No project has it yet");
      await expectNoViolations(console_);
      // Started, it says so before any project has it.
      serving = processor.serve();
      await expect(async () => {
        await console_.reload();
        await expect(status).toContainText("Running", { timeout: 2000 });
      }).toPass({ timeout: 60_000 });
      await expect(status).toContainText("No project has it yet");
    });

    const left = await FreshProject.createShell("nodictation");
    const leaving = await setUpWithNote(browser, left);
    await test.step("setup: the review says who hears the readers; left out, nothing is added", async () => {
      const choice = leaving.locator('[data-guide="setup-dictation"]');
      const box = choice.getByRole("checkbox", {
        name: "Let readers dictate the free-text answers",
      });
      await expect(box).toBeChecked();
      await expect(choice).toContainText(`their voice goes to ${name}, run by ${INSTITUTION}`);
      await expectNoViolations(leaving);
      await choice.getByText("Let readers dictate").click();
      await expect(box).not.toBeChecked();
      // The full editor's review shows the same draft, the choice included.
      await leaving.goto(`/projects/${left.id}/setup?step=review`);
      await unlockHere(leaving);
      await expect(box).not.toBeChecked();
      await expectNoViolations(leaving);
      await leaving.locator('[data-guide="manifest-publish"]').click();
      await expect(leaving.locator('[data-guide="manifest-published"]')).toBeVisible({
        timeout: 30_000,
      });
      expect(await processorsOf(left)).toEqual({ pipeline: null, active: [] });
    });

    await test.step("setup: kept, creating the project adds it, signed by its admin", async () => {
      const kept = await FreshProject.createShell("dictation");
      const keeping = await setUpWithNote(browser, kept);
      await keeping.locator('[data-guide="guided-create"]').click();
      await expect(keeping).toHaveURL(new RegExp(`/projects/${kept.id}$`), { timeout: 30_000 });
      // Added from the project's page, just after.
      await expect
        .poll(() => processorsOf(kept), { timeout: 30_000 })
        .toEqual({ pipeline: 1, active: ["scripted-captions"] });
      await console_.reload();
      await expect(status).toContainText("In 1 project");
      await keeping.context().close();
    });
    await leaving.context().close();

    await test.step("an existing project: one press, then a reader dictates", async () => {
      const { project } = await FreshProject.createActive("adddictation", MANIFEST, ["Modena"]);
      const page = await (await browser.newContext({ permissions: ["microphone"] })).newPage();
      await page.addInitScript(enableViewerHooks);
      await signInWithOtp(page, project.admin.email);
      await unlockWithDeviceKey(page, project.admin.device);
      await page.goto(`/projects/${project.id}/processors`);
      await unlockHere(page);
      const hint = page.locator('[data-guide="pipeline-dictation"]');
      await expect(hint).toContainText("Readers cannot dictate the free-text answers yet.");
      await expect(hint).toContainText(`${name}, run by ${INSTITUTION}`);
      await expectNoViolations(page);
      await hint.locator('[data-guide="pipeline-dictation-add"]').click();
      await expect(page.getByText("Dictation added.")).toBeVisible({ timeout: 30_000 });
      await expect(hint).toHaveCount(0);
      expect(await processorsOf(project)).toEqual({ pipeline: 1, active: ["scripted-captions"] });
      // One step, on both free-text tasks.
      await expect(page.locator('[data-guide="pipeline-step-writes"]')).toHaveCount(2);
      await expectNoViolations(page);

      await page.goto("/");
      await unlockWithDeviceKey(page, project.admin.device);
      await uploadPhantom(page, project, testInfo, "DIC-001");
      await page.goto("/");
      await unlockWithDeviceKey(page, project.admin.device);
      await openSeries(page, project, true);
      const task = page.locator('[data-guide="task-finding"]');
      const toggle = task.locator('[data-guide="dictation-toggle"]');
      const box = task.getByRole("textbox", { name: "Finding" });
      await toggle.click();
      await expect(box).toHaveValue(/^Hypodense lesion/, { timeout: 120_000 });
      await toggle.click();
      await expect(box).toHaveValue(SCRIPT, { timeout: 30_000 });
      await page.context().close();
    });

    await test.step("withdrawn: the setting says so, the projects keep it", async () => {
      await send("POST", `/v1/admin/processor-catalog/${entry.id}/withdraw`);
      await console_.reload();
      await expect(speech).toContainText("It was withdrawn from the catalog.");
      await expect(status).toContainText("In 2 projects");
      await expectNoViolations(console_);
      await speech.locator('[data-guide="settings-speech-processor"]').getByRole("button").click();
      await console_.getByRole("option", { name: "None" }).click();
      await expect(speech).toContainText("None chosen");
    });
  } finally {
    // The setting is the installation's: other specs find none.
    await send("PUT", "/v1/admin/settings/dictation", { entry: null }).catch(() => undefined);
    serving?.kill("SIGINT");
    await testInfo.attach("processor.log", { body: processor.log(), contentType: "text/plain" });
  }
});
