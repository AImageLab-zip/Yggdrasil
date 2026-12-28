/**
 * Derived series (spec §10, architecture §39) with the SDK's projection processor
 * (`sdk/python-processor/examples/projection`) run against the suite's API:
 *
 * - an admin registers it for an entry that runs on upload, its series output bound to a
 *   picture modality entry;
 * - uploading a CT starts its job; the processor writes a new picture series next to the CT;
 * - the workspace lists it with its "Derived" mark, opens it in the picture viewer, and names its
 *   source and processor (from the signed metadata) with a link to the CT: in the top bar from
 *   1440px, in a popover below (the pseudonym keeps its room);
 * - the workspace's chain pass marks it chained (no on-upload processor reads pictures here).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, type Page, type TestInfo, test } from "@playwright/test";
import { newUid, orientationCt } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { API_PORT } from "./env.ts";
import { FreshProject } from "./fresh.ts";
import {
  checkPatientsFirst,
  createUser,
  registerMode,
  signInWithOtp,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { LOCAL_SERVICES_ARGS } from "./viewer.ts";

const root = new URL("../../..", import.meta.url).pathname;
const EXAMPLE = `${root}sdk/python-processor/examples/projection`;
const DESCRIPTOR = `${EXAMPLE}/descriptor.json`;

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
    { id: "pano", plugin: "ygg.image2d@1", name: "Projection", formats: ["png"] },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "quality",
      name: "Quality",
      type: "ygg.classification.boolean@1",
      level: "series",
      modality: "pano",
    },
  ],
  processors: [
    {
      id: "projection",
      trigger: "on-upload",
      access: "per-job",
      outputs: [{ output: "projection", modality: "pano" }],
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

function yggProcessor(args: string[], env: Record<string, string> = {}) {
  const run = spawnSync("uv", ["run", "ygg-processor", ...args], {
    cwd: EXAMPLE,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 180_000,
  });
  if (run.status !== 0) throw new Error(`ygg-processor ${args[0]} failed:\n${run.stderr}`);
  return { stdout: run.stdout.trim(), stderr: run.stderr };
}

async function visit(page: Page, path: string) {
  await page.goto(path);
  await unlockHere(page);
}

async function expandAll(page: Page) {
  await expect(page.locator('[data-guide="worklist-tree"]')).toBeVisible();
  for (const kind of ["patient", "study", "group"]) {
    const collapsed = page.locator(`[data-guide="worklist-${kind}"][aria-expanded="false"]`);
    while ((await collapsed.count()) > 0) await collapsed.first().getByRole("button").click();
  }
}

/**
 * The top bar's pseudonym and provenance are whole and inside the bar (not truncated, not pushed
 * out of its middle), and the project link keeps its 24px. On a phone the middle scrolls: the
 * provenance's button comes into view with focus.
 */
async function expectRoomInTopBar(page: Page, phone = false) {
  const patient = page.locator('[data-guide="workspace-patient"]');
  await expect(patient).toHaveText("DER-001");
  const room = await patient.evaluate((element) => {
    // The top bar's content, which scrolls on a phone: what is outside it is out of sight.
    const content = element.closest('[data-guide="workspace-top-bar-content"]') as HTMLElement;
    const bar = content.getBoundingClientRect();
    const inside = (selector: string) => {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      return box !== undefined && box.left >= bar.left - 0.5 && box.right <= bar.right + 0.5;
    };
    return {
      truncated: element.scrollWidth > element.clientWidth,
      patient: inside('[data-guide="workspace-patient"]'),
      derived: inside('[data-guide="workspace-derived"]'),
      project:
        document.querySelector('[data-guide="workspace-project"]')?.getBoundingClientRect().width ??
        0,
    };
  });
  expect(room).toEqual({
    truncated: false,
    patient: true,
    // The top bar has room for it at every width since it lost the patient count.
    derived: true,
    project: expect.any(Number),
  });
  expect(room.project).toBeGreaterThanOrEqual(24);
  if (phone) {
    const trigger = page.locator('[data-guide="workspace-derived"] button');
    await page.locator('[data-guide="workspace-project"]').focus();
    await page.keyboard.press("Tab");
    await expect(trigger).toBeFocused();
    await expect(trigger).toBeInViewport({ ratio: 1 });
  }
}

test("derived series: a processor writes a picture series next to a CT", async ({
  page,
}, testInfo: TestInfo) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const signedOut = message.text().includes("status of 401 (Unauthorized)");
    if (message.type() === "error" && !signedOut) errors.push(message.text());
  });

  const { project } = await FreshProject.createActive("derived", MANIFEST, ["Modena"]);
  const keysFile = testInfo.outputPath("processor-keys.json");
  yggProcessor(["keygen", "--keys", keysFile]);
  const publicKeys = yggProcessor(["public-keys", "--keys", keysFile]).stdout;
  const files = orientationCt("Doe^Jane", "axial", {
    patientId: "MRN-41",
    description: "PHANTOM",
    studyUid: newUid(),
  }).files;
  const paths = files.map((bytes, i) => {
    const path = testInfo.outputPath(`phantom-${i}.dcm`);
    writeFileSync(path, bytes);
    return path;
  });
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  // Connecting a processor by hand is a superadmin's (owner decision of 29 November 2026).
  createUser(project.admin.email, { superadmin: true });

  let configured = { processorId: "", token: "", root: "" };
  await test.step("register the projection processor", async () => {
    await visit(page, `/projects/${project.id}/processors?view=connections`);
    const entry = page.locator('[data-guide="processor-entry"]');
    await expect(entry).toContainText("Entry projection");
    await entry.locator('[data-guide="processor-entry-register"]').click();
    const dialog = page.locator('[data-guide="register-dialog"]');
    await registerMode(dialog, "hand");
    const chooser = page.waitForEvent("filechooser");
    await dialog.locator('[data-guide="register-descriptor-file"]').click();
    await (await chooser).setFiles(DESCRIPTOR);
    await expect(dialog.locator('[data-guide="register-described"]')).toContainText(
      "Volume projection (ygg.projection 1.0.0)",
    );
    await dialog.getByRole("textbox", { name: "Public keys" }).fill(publicKeys);
    await dialog.locator('[data-guide="register-submit"]').click();
    const id = dialog.getByRole("textbox", { name: "Registration ID" });
    await expect(id).toBeVisible();
    configured = {
      processorId: await id.inputValue(),
      token: await dialog.getByRole("textbox", { name: "Token" }).inputValue(),
      root: await dialog.getByRole("textbox", { name: "Project root" }).inputValue(),
    };
    await dialog.locator('[data-guide="processor-token-done"]').click();
  });

  await test.step("uploading a CT starts its job", async () => {
    await visit(page, `/projects/${project.id}`);
    await page.locator('[data-guide="project-data"]').click();
    await page.locator('[data-guide="project-upload"]').click();
    await checkPatientsFirst(page);
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-guide="upload-choose-files"]').click();
    await (await chooser).setFiles(paths);
    await expect(page.locator('[data-guide="upload-scan"]')).toContainText(`${paths.length} file`);
    await page
      .locator('[data-guide="upload-patient"]')
      .getByRole("textbox", { name: "Pseudonym" })
      .fill("DER-001");
    const status = page.locator('[data-guide="upload-status"]');
    await page.locator('[data-guide="upload-start"]').click();
    await expect(status).toHaveText("Upload complete", { timeout: 90_000 });
    await expect(page.locator('[data-guide="upload-jobs"]')).toHaveText(
      "Volume projection: 1 job started.",
    );
  });

  await test.step("the processor writes the projection as a new series", async () => {
    const work = testInfo.outputPath("work");
    mkdirSync(work, { recursive: true });
    const { stderr } = yggProcessor(["run", "projection:process", "--once", "--wait", "5"], {
      YGG_PROCESSOR_URL: `http://127.0.0.1:${API_PORT}`,
      YGG_PROCESSOR_ID: configured.processorId,
      YGG_PROCESSOR_TOKEN: configured.token,
      YGG_PROCESSOR_KEYS: keysFile,
      YGG_PROCESSOR_DESCRIPTOR: DESCRIPTOR,
      YGG_PROCESSOR_ROOT: configured.root,
      YGG_PROCESSOR_STATE: testInfo.outputPath("processor-state.json"),
      YGG_PROCESSOR_WORK_DIR: work,
    });
    await testInfo.attach("processor.log", { body: stderr, contentType: "text/plain" });
  });

  await test.step("the workspace lists and opens it with its provenance", async () => {
    await visit(page, `/projects/${project.id}/workspace`);
    await expandAll(page);
    const series = page.locator('[data-guide="worklist-series"]');
    await expect(series).toHaveCount(2, { timeout: 30_000 });
    const derived = series.filter({ has: page.locator('[data-guide="worklist-derived"]') });
    await expect(derived).toHaveCount(1);
    await expect(derived.locator('[data-guide="worklist-derived"]')).toHaveAttribute(
      "title",
      "Derived from PHANTOM by Volume projection",
    );
    await derived.click();
    await expect(page.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
      "data-state",
      "ready",
      { timeout: 30_000 },
    );
    // From 1440px the top bar has room for the provenance in words, next to the pseudonym.
    await page.setViewportSize({ width: 1440, height: 800 });
    await expect(page.locator('[data-guide="workspace-derived"]')).toHaveText(
      "Derived from PHANTOM by Volume projectionOpen the source",
    );
    await expectRoomInTopBar(page);
    // Below, the provenance yields first: a "Derived" button, named by it, opens it in a popover.
    for (const [width, height] of [
      [1280, 720],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect(page.locator('[data-guide="workspace-derived"]')).toHaveText("Derived");
      await expectRoomInTopBar(page, width < 768);
      await expectNoViolations(page);
    }
    await page.setViewportSize({ width: 1280, height: 720 });

    // The chain pass of this workspace marks it chained: nothing here runs on pictures.
    const { api } = project.admin.session;
    await expect
      .poll(
        async () =>
          (
            await api.GET("/v1/projects/{project_id}/series", {
              params: { path: { project_id: project.id }, query: { chain: "pending" } },
            })
          ).data?.items.length,
        { timeout: 30_000 },
      )
      .toBe(0);

    await page.getByRole("button", { name: "Derived from PHANTOM by Volume projection" }).click();
    await expect(
      page.getByRole("dialog", { name: "Derived from PHANTOM by Volume projection" }),
    ).toBeVisible();
    await expectNoViolations(page);
    await page.locator('[data-guide="workspace-derived-source"]').click();
    await expect(page.locator('[data-guide="workspace-derived"]')).toHaveCount(0);
  });

  expect(errors).toEqual([]);
});
