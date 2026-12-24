/**
 * Demo projects (spec §9): an open project its admins make a demo, which every demo account
 * visits without being a member. The visitor sees the project and its items, annotates in its
 * tab's memory only (nothing reaches the server), and asks to join; the admins see the request.
 */
import { expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { Account, FreshProject } from "./fresh.ts";
import {
  annotate,
  openPanel,
  operatorSql,
  signInWithOtp,
  uniqueEmail,
  unlockHere,
  unlockWithDeviceKey,
} from "./helpers.ts";
import { OPEN_SEED_TITLE, signInSeeded, VISITOR } from "./seeded.ts";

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
      id: "note",
      name: "Note",
      type: "ygg.value.text@1",
      level: "patient",
      config: { maxLength: 200 },
    },
  ],
  settings: { submission: "auto" },
});

const field = (page: Page) =>
  page.locator('[data-guide="task-note"]').getByRole("textbox", { name: "Note" });

test("a demo account visits a demo project, annotates in memory and asks to join", async ({
  page,
}) => {
  const { project, sites } = await FreshProject.createActive("demo", MANIFEST, ["Modena"], {
    open: true,
  });
  const made = await project.admin.session.api.PUT("/v1/projects/{project_id}/demo", {
    params: { path: { project_id: project.id } },
    body: { demo: true, dataCheck: 1 },
  });
  expect(made.response.status).toBe(200);
  const { patient } = await project.createSeries(
    sites.get("Modena") ?? "",
    "DEMO-001",
    "ct",
    "ygg.volume@1",
  );

  const visitor = await Account.create(uniqueEmail("visitor"));
  operatorSql("UPDATE users SET tier = 'demo' WHERE email = %s", [visitor.email]);
  await signInWithOtp(page, visitor.email);
  await unlockWithDeviceKey(page, visitor.device);

  // Listed among the projects, as a visitor of a demo.
  const card = page.getByRole("link", { name: project.title });
  await expect(card).toBeVisible();
  await card.click();
  await expect(page.getByRole("heading", { name: project.title })).toBeVisible();
  await expect(page.locator('[data-guide="project-demo"]')).toHaveText("Public demo");
  await expect(page.locator('[data-guide="project-role"]')).toHaveText("Visitor");
  await expect(page.locator('[data-guide="project-members"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="project-key-changes"]')).toHaveCount(0);
  await expectNoViolations(page);

  // The workspace: the item opens, and what the visitor writes stays in the tab.
  await page.goto(`/projects/${project.id}/workspace?item=${patient}`);
  await unlockHere(page);
  await expect(page.locator('[data-guide="demo-banner"]')).toBeVisible({ timeout: 30_000 });
  await openPanel(page, "answers");
  await expect(page.locator('[data-guide="task-note"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-guide="sync-state"]')).toHaveCount(0);
  await annotate(page);
  await field(page).fill("tried in the demo");
  await expect(field(page)).toHaveValue("tried in the demo");
  await expectNoViolations(page);
  // Past the session's save delay, still nothing on the server.
  await page.waitForTimeout(5000);
  expect(await project.annotationsOf({ task: "note" })).toEqual([]);

  // Asking to join: the request reaches the admins.
  await page.locator('[data-guide="project-join-request"]').click();
  await expect(page.locator('[data-guide="project-join-requested"]')).toBeVisible();
  const requests = await project.admin.session.api.GET("/v1/projects/{project_id}/join-requests", {
    params: { path: { project_id: project.id } },
  });
  expect(requests.data?.map((request) => request.email)).toEqual([visitor.email]);

  // A reload forgets what the visitor wrote.
  await page.reload();
  await unlockHere(page);
  await expect(field(page)).toBeVisible({ timeout: 30_000 });
  await expect(field(page)).toHaveValue("");
});

const CLASSIFICATION = "ygg.classification.single@1";

const PUBLISHING = JSON.stringify({
  ...JSON.parse(MANIFEST),
  tasks: [
    ...JSON.parse(MANIFEST).tasks,
    {
      id: "grade",
      name: "Grade",
      type: CLASSIFICATION,
      level: "patient",
      config: {
        options: [
          { id: "low", name: "Low" },
          { id: "high", name: "High" },
        ],
      },
    },
    {
      id: "finding",
      name: "Finding",
      type: CLASSIFICATION,
      level: "series",
      modality: "ct",
      config: {
        options: [
          { id: "normal", name: "Normal" },
          { id: "lesion", name: "Lesion" },
        ],
      },
    },
  ],
  processors: [
    {
      id: "classifier",
      trigger: "manual",
      access: "per-job",
      outputs: [{ output: "finding", task: "finding" }],
    },
  ],
});

const CLASSIFIER = {
  id: "ygg.classifier",
  version: "1.0.0",
  name: "Classifier",
  inputs: { level: "series", modalities: ["ygg.volume@1"] },
  outputs: [{ id: "finding", type: CLASSIFICATION }],
  triggers: ["manual"],
  access: "per-job",
};

test("a visitor sees what a demo project publishes, and its own work stays in the tab", async ({
  page,
}, testInfo) => {
  const { project, sites } = await FreshProject.createActive("published", PUBLISHING, ["Modena"], {
    open: true,
  });
  const params = { path: { project_id: project.id } };
  const { api } = project.admin.session;
  expect(
    (
      await api.PUT("/v1/projects/{project_id}/demo", {
        params,
        body: { demo: true, dataCheck: 1 },
      })
    ).response.status,
  ).toBe(200);
  const { patient, series } = await project.createSeries(
    sites.get("Modena") ?? "",
    "DEMO-002",
    "ct",
    "ygg.volume@1",
  );
  // A reference note the admin publishes, the public task's grade, and a processor's proposal.
  const note = await project.annotate(
    "note@1",
    "ygg.value.text@1",
    { kind: "patient", id: patient },
    { body: { text: "the reference reading" } },
  );
  const published = await api.PUT(
    "/v1/projects/{project_id}/annotations/{annotation_id}/published",
    {
      params: { path: { project_id: project.id, annotation_id: note } },
      body: { published: true, dataCheck: 1 },
    },
  );
  expect(published.response.status).toBe(200);
  await project.annotate(
    "grade@1",
    CLASSIFICATION,
    { kind: "patient", id: patient },
    {
      body: { choice: "high" },
    },
  );
  expect(
    (
      await api.PUT("/v1/projects/{project_id}/public-tasks", {
        params,
        body: { tasks: ["grade"], dataCheck: 1 },
      })
    ).response.status,
  ).toBe(200);
  await project.registerProcessor("classifier", CLASSIFIER);
  await project.proposeAnswer(
    testInfo.outputPath("proposal.json"),
    "finding@1",
    CLASSIFICATION,
    { kind: "series", id: series },
    { body: { choice: "lesion" } },
  );

  const visitor = await Account.create(uniqueEmail("visitor"));
  operatorSql("UPDATE users SET tier = 'demo' WHERE email = %s", [visitor.email]);
  // Every write the visitor's page sends to the project's annotations.
  const writes: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() !== "GET" &&
      request.url().includes(`/projects/${project.id}/annotation`)
    ) {
      writes.push(`${request.method()} ${request.url()}`);
    }
  });
  await signInWithOtp(page, visitor.email);
  await unlockWithDeviceKey(page, visitor.device);
  await page.goto(`/projects/${project.id}/workspace?item=${patient}`);
  await unlockHere(page);
  await expect(page.locator('[data-guide="demo-banner"]')).toBeVisible({ timeout: 30_000 });

  // The published note and the public task's grade, published by the project and not verified
  // against the log, their author not named.
  await openPanel(page, "opinions");
  const items = page.locator('[data-guide="review-item"]');
  await expect(items).toHaveCount(2, { timeout: 30_000 });
  await expect(page.locator('[data-guide="review-unverifiable"]')).toHaveCount(0);
  await expect(items.locator('[data-guide="annotation-published"]')).toHaveCount(2);
  await expect(page.locator('[data-guide="annotation-author-unverified"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="annotation-publish"]')).toHaveCount(0);
  const authors = await page.locator('[data-guide="review-author"]').allTextContents();
  expect(authors.join(" ")).not.toContain(project.admin.email);
  // Opinions show answers as text.
  await expect(
    items.locator('[data-guide="field-answer"]', { hasText: "the reference reading" }),
  ).toHaveCount(1);
  await expectNoViolations(page);

  // The visitor's own answer stays in the tab: nothing is written to the server.
  await annotate(page);
  await field(page).fill("my own reading");
  await expect(field(page)).toHaveValue("my own reading");
  await page.waitForTimeout(5000);
  const notes = await project.annotationsOf({ task: "note" });
  expect(notes.map(({ payload }) => payload.body)).toEqual([{ text: "the reference reading" }]);

  // The processor's proposal on the series, readable, published by the project.
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);
  await openPanel(page, "answers");
  const proposal = page.locator('[data-guide="proposal"]');
  await expect(proposal).toBeVisible({ timeout: 30_000 });
  await expect(proposal.locator('[data-guide="annotation-published"]')).toBeVisible();
  await expect(proposal.locator('[data-guide="proposal-unverifiable"]')).toHaveCount(0);
  // The series has no image: the viewer says so, legibly in both themes.
  await expect(page.locator('[data-guide="volume-viewer"]').getByRole("alert")).toContainText(
    "Volume failed to load.",
    { timeout: 30_000 },
  );
  await expectNoViolations(page);
  expect(writes).toEqual([]);
});

const WITH_TOOLS = JSON.stringify({
  ...JSON.parse(MANIFEST),
  tasks: [
    {
      id: "lesion-mask",
      name: "Lesion mask",
      type: "ygg.segmentation.labelmap@1",
      level: "series",
      modality: "ct",
      config: { labels: [{ id: "lesion", name: "Lesion", color: "#12A594" }] },
    },
  ],
  processors: [
    {
      id: "sam",
      trigger: "interactive",
      access: "per-job",
      outputs: [{ output: "mask", task: "lesion-mask" }],
    },
  ],
});

test("a visitor sees the AI tools and cannot use them", async ({ page }) => {
  const { project, sites } = await FreshProject.createActive("ai-tools", WITH_TOOLS, ["Modena"], {
    open: true,
  });
  const made = await project.admin.session.api.PUT("/v1/projects/{project_id}/demo", {
    params: { path: { project_id: project.id } },
    body: { demo: true, dataCheck: 1 },
  });
  expect(made.response.status).toBe(200);
  const { series } = await project.createSeries(
    sites.get("Modena") ?? "",
    "DEMO-003",
    "ct",
    "ygg.volume@1",
  );
  const visitor = await Account.create(uniqueEmail("visitor"));
  operatorSql("UPDATE users SET tier = 'demo' WHERE email = %s", [visitor.email]);
  await signInWithOtp(page, visitor.email);
  await unlockWithDeviceKey(page, visitor.device);
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);
  await expect(page.locator('[data-guide="demo-banner"]')).toBeVisible({ timeout: 30_000 });
  await annotate(page);

  // Every write the page sends from here: none, a job or session above all.
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" && request.url().includes("/v1/")) {
      writes.push(`${request.method()} ${request.url()}`);
    }
  });
  // Smart segment is there, enabled, as for members; using it says visitors cannot.
  const smart = page.locator('[data-guide="palette-smart-segment"]');
  await expect(smart).toBeVisible({ timeout: 30_000 });
  await expect(smart).toBeEnabled();
  await smart.click();
  await expect(page.getByText("Visitors cannot use AI tools")).toBeVisible();
  await expect(smart).not.toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("s");
  await page.waitForTimeout(2000);
  expect(writes).toEqual([]);
});

test("the seeded demo account visits the seeded open demo project", async ({ page }) => {
  await signInSeeded(page, VISITOR);
  await page.getByRole("link", { name: OPEN_SEED_TITLE }).click();
  await expect(page.getByRole("heading", { name: OPEN_SEED_TITLE })).toBeVisible();
  await expect(page.locator('[data-guide="project-demo"]')).toHaveText("Public demo");
  await expect(page.locator('[data-guide="project-role"]')).toHaveText("Visitor");

  // The worklist decrypts the seeded patients with the key the visit seals.
  await page.locator('[data-guide="project-workspace"]').click();
  const tree = page.locator('[data-guide="worklist-tree"]');
  await expect(tree.getByRole("row", { name: /OPEN-001/ })).toBeVisible({ timeout: 30_000 });
  await expect(tree.getByRole("row", { name: /OPEN-002/ })).toBeVisible();
  await expect(page.locator('[data-guide="worklist-unreadable"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="demo-banner"]')).toBeVisible();

  // What the seed publishes: a reference reading, a public task's landmark and a processor's
  // proposal, each author a pseudonym.
  const projectId = new URL(page.url()).pathname.split("/")[2];
  const shown = (await (
    await page.request.get(`/v1/projects/${projectId}/annotations`)
  ).json()) as {
    items: { task: string; provenance: { actor: { kind: string } }; published?: boolean }[];
  };
  const tasks = shown.items.map((item) => item.task.split("@")[0]).sort();
  expect(tasks).toEqual(["finding", "landmarks", "threshold-mask"]);
  expect(shown.items.find((item) => item.task.startsWith("finding@"))?.published).toBe(true);
});
