/**
 * The Models stage of the guided setup (spec §11, architecture §40), with invented models the
 * catalog offers to this project only, against the suite's stand-in provider (`llm-stub.ts`):
 * - only what fits the project's tasks is listed; a model that merely reads the same images waits
 *   folded, with what it would need; the assistant hears of the first alone and proposes it;
 * - accepted, it is connected to the task it helps with, and the review says when it works;
 * - creating the project connects it, signed by its admin; when that fails, the project's page says
 *   so and goes on from where it stopped.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, type Page, type TestInfo, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { signInAsSuperadmin, signInWithOtp, unlockWithDeviceKey } from "./helpers.ts";
import { MODEL_REASON, stubChats } from "./llm-stub.ts";

const guide = (page: Page, name: string) => page.locator(`[data-guide="${name}"]`);

/** An invented model's descriptor: masks of volumes. */
const descriptor = (id: string, name: string, over: object) => ({
  id: `org.example.${id}`,
  version: "1.0.0",
  name,
  inputs: { level: "series", modalities: ["ygg.volume@1"] },
  outputs: [{ id: "mask", type: "ygg.segmentation.labelmap@1" }],
  triggers: ["manual"],
  access: "per-job",
  ...over,
});

function publicKeys(testInfo: TestInfo, name: string): object {
  const keys = testInfo.outputPath(`${name}.json`);
  const cwd = new URL("../../..", import.meta.url).pathname;
  const run = (args: string[]) =>
    execFileSync("uv", ["run", "ygg-processor", ...args], { cwd, encoding: "utf8" });
  run(["keygen", "--keys", keys]);
  expect(readFileSync(keys, "utf8").length).toBeGreaterThan(0);
  return JSON.parse(run(["public-keys", "--keys", keys])) as object;
}

async function connected(project: FreshProject) {
  const params = { path: { project_id: project.id } };
  const { api } = project.admin.session;
  const own = await api.GET("/v1/projects/{project_id}", { params });
  const listed = await api.GET("/v1/projects/{project_id}/processors", { params });
  return {
    pipeline: own.data?.pipelineVersion ?? null,
    active: (listed.data ?? []).filter((p) => p.status === "active").map((p) => p.processor),
  };
}

test("a model that fits is proposed, connected to its task, and finished after a failure", async ({
  page: console_,
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const project = await FreshProject.createShell("models");
  const suffix = Date.now().toString(36);
  const helper = `Click helper ${suffix}`;
  const teeth = `Tooth finder ${suffix}`;
  await signInAsSuperadmin(console_);
  for (const [name, document] of [
    [
      "helper",
      descriptor("click-helper", helper, {
        description: "Outlines the structure you click in, on any CT or MRI.",
        triggers: ["interactive"],
        interaction: { mode: "segment", prompts: ["point"] },
      }),
    ],
    [
      "teeth",
      descriptor("tooth-finder", teeth, {
        outputs: [
          { id: "teeth", type: "ygg.segmentation.labelmap@1", labels: ["canine", "molar"] },
        ],
      }),
    ],
  ] as const) {
    const status = await console_.evaluate(
      async (body) =>
        (
          await fetch("/v1/admin/processor-catalog", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        ).status,
      {
        descriptorBytes: Buffer.from(JSON.stringify(document)).toString("base64"),
        publicKeys: publicKeys(testInfo, name),
        project: project.id,
      },
    );
    expect(status).toBe(201);
  }

  const page = await (await browser.newContext()).newPage();
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  const card = guide(page, "project-card").filter({ hasText: project.title });
  await card.locator('[data-guide="project-setup"]').click();
  await expect(page.locator(".driver-popover")).toBeVisible();
  await page.keyboard.press("Escape");
  const goOn = guide(page, "guided-go-on");
  const list = guide(page, "guided-list");
  const row = (name: string) => guide(page, "guided-row").filter({ hasText: name });

  await test.step("the list holds what fits, the rest folded, and one is proposed", async () => {
    await page
      .getByRole("textbox", { name: "Your project in your own words" })
      .fill("Abdominal CT. Outline the liver and the tumours.");
    await page.keyboard.press("Enter");
    await expect(list).toHaveAttribute("data-stage", "marks", { timeout: 20_000 });
    await goOn.click();
    await expect(list).toHaveAttribute("data-stage", "readers");
    await guide(page, "guided-proposal").getByRole("button", { name: "Not now" }).click();
    await goOn.click();
    await expect(list).toHaveAttribute("data-stage", "models");
    await expect(row(helper)).toBeVisible();
    await expect(row(helper)).toContainText("Not running now");
    await expect(row(teeth)).toBeHidden();
    await guide(page, "guided-list-folded").locator("summary").click();
    await expect(row(teeth)).toContainText("Adds a task for its results: “Teeth”.");
    const proposal = guide(page, "guided-proposal");
    await expect(proposal).toContainText(`Models: ${helper}`);
    await expect(proposal).toContainText("It helps readers with “Outlines” while they mark");
    await expect(proposal).toContainText(MODEL_REASON);
    await expect(
      page.locator('[data-guide="workspace-preview-shell"] [data-guide="volume-viewer"]'),
    ).toHaveAttribute("data-loaded", "true", { timeout: 30_000 });
    await expectNoViolations(page);
    await proposal.locator('[data-guide="guided-proposal-accept"]').click();
    await expect(row(helper)).toHaveAttribute("data-on", "true");
    // The provider heard of the one that fits, by its author's words, and of no other.
    const chat = (await stubChats("guide")).findLast(({ messages }) =>
      messages[1]?.content?.includes(helper),
    );
    expect(chat?.messages[1]?.content).toContain("Outlines the structure you click in");
    expect(chat?.messages[1]?.content).not.toContain(teeth);
  });

  await test.step("the review says what it does; creating stops at nothing, and says what is left", async () => {
    await goOn.click();
    await guide(page, "guided-privacy-sites").click();
    await page.getByRole("textbox", { name: "New site" }).fill("Modena");
    await page.getByRole("button", { name: "Add site" }).click();
    await expect(goOn).toBeEnabled({ timeout: 30_000 });
    await guide(page, "guided-review-open").click();
    await expect(guide(page, "guided-review-model")).toContainText(
      `${helper}: It helps readers with “Outlines” while they mark`,
    );
    await expect(guide(page, "guided-review-ready")).toBeVisible();
    await page.route(`**/v1/projects/${project.id}/processors`, (route) =>
      route.request().method() === "POST" ? route.abort() : route.continue(),
    );
    await guide(page, "guided-create").click();
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`), { timeout: 30_000 });
    const notice = guide(page, "models-unconnected");
    await expect(notice).toContainText(`Not connected yet: ${helper}.`, { timeout: 30_000 });
    expect(await connected(project)).toEqual({ pipeline: 1, active: [] });
    await expectNoViolations(page);
  });

  await test.step("pressing again goes on from there", async () => {
    await page.unroute(`**/v1/projects/${project.id}/processors`);
    await guide(page, "models-connect-again").click();
    await expect(guide(page, "models-unconnected")).toHaveCount(0, { timeout: 30_000 });
    // The pipeline was published already: once.
    expect(await connected(project)).toEqual({ pipeline: 1, active: ["click-helper"] });
  });
});
