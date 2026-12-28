/**
 * Changing a published project in the guided conversation (surface brief
 * `src/pages/ProjectSetup.tsx`), against the suite's stand-in provider (`llm-stub.ts`):
 * - from Settings it opens on "What do you want to change?" with requests made from the project;
 *   a stated change is applied with Undo and listed in plain words, can be taken back, stays in
 *   the full editor's draft both ways, and is published as the next version by the review;
 * - removing a task with saved annotations says how many and asks what to do; nothing is
 *   published until that is answered, and the choice is what publishing does;
 * - what is not changed there is said with a link, and without an assistant one line says so and
 *   leads to the full editor.
 */
import { type Browser, expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, unlockWithDeviceKey } from "./helpers.ts";
import { CHANGE_SAYS, stubChats } from "./llm-stub.ts";

test.describe.configure({ timeout: 120_000 });

const MANIFEST = `${JSON.stringify(
  {
    manifestVersion: 1,
    modalities: [{ id: "ct", plugin: "ygg.volume@1", name: "CT" }],
    tasks: [
      {
        id: "lesions",
        name: "Lesions",
        type: "ygg.geometry.point@1",
        level: "series",
        modality: "ct",
        config: {
          labels: [
            { id: "nodule", name: "Nodule", color: "#E5484D" },
            { id: "cyst", name: "Cyst", color: "#0091FF" },
          ],
        },
      },
      {
        id: "finding",
        name: "Finding",
        type: "ygg.classification.single@1",
        level: "patient",
        config: {
          options: [
            { id: "present", name: "Present" },
            { id: "absent", name: "Absent" },
          ],
        },
      },
    ],
  },
  null,
  2,
)}\n`;

/** The project's admin on its Settings; with `assistant` false, the installation has none. */
async function openSettings(browser: Browser, project: FreshProject, assistant = true) {
  const page = await (await browser.newContext()).newPage();
  if (!assistant) {
    await page.route("**/v1/llm", (route) =>
      route.fulfill({ json: { enabled: false, provider: null, host: null, model: null } }),
    );
  }
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(`/projects/${project.id}`);
  await page.locator('[data-guide="project-manifest"]').click();
  await page
    .locator(".driver-popover")
    .waitFor({ timeout: 3000 })
    .catch(() => undefined);
  await page.keyboard.press("Escape");
  return page;
}

async function openConversation(page: Page) {
  await page.locator('[data-guide="manifest-change"]').click();
  await expect(page.locator('[data-guide="guided-setup"]')).toBeVisible();
  await page
    .locator(".driver-popover")
    .waitFor({ timeout: 3000 })
    .catch(() => undefined);
  await page.keyboard.press("Escape");
}

const guide = (page: Page, name: string) => page.locator(`[data-guide="${name}"]`);
const option = (page: Page, id: string) =>
  page.locator(`[data-guide="guided-option"][data-option="${id}"]`);

/** The preview's sample volume is on screen: its loader's fading words are not checked by axe. */
const previewLoaded = (page: Page) =>
  expect(
    page.locator('[data-guide="workspace-preview-shell"] [data-guide="volume-viewer"]'),
  ).toHaveAttribute("data-loaded", "true", { timeout: 30_000 });

const latest = async (project: FreshProject) => {
  const { data } = await project.admin.session.api.GET("/v1/projects/{project_id}", {
    params: { path: { project_id: project.id } },
  });
  return data?.manifestVersion;
};

test("a label added in conversation is listed, taken back, edited by hand and published", async ({
  browser,
}) => {
  const { project } = await FreshProject.createActive("change", MANIFEST, ["Modena"]);
  const page = await openSettings(browser, project);
  const before = (await stubChats("change")).length;

  await test.step("the first screen asks what to change, with the project's own names", async () => {
    await openConversation(page);
    await expect(page.getByRole("heading", { name: "What do you want to change?" })).toBeVisible();
    await expect(guide(page, "guided-decisions")).toContainText("What to mark: 2 tasks");
    const box = page.getByRole("textbox", { name: "What to change, in your own words" });
    await page.getByRole("button", { name: "Add a label to “Lesions”…" }).click();
    // It fills the box, to finish: nothing is sent.
    await expect(box).toHaveValue("Add a label to “Lesions”: ");
    await expect(box).toBeFocused();
    await expectNoViolations(page);
    await page.keyboard.type("Necrosis");
    await page.keyboard.press("Enter");
  });

  await test.step("the change is applied, listed in words and marked in the decisions", async () => {
    await expect(guide(page, "guided-change")).toHaveText(/Added “Necrosis” to “Lesions”/);
    await expect(guide(page, "guided-accepted")).toContainText("Add Necrosis to “Lesions”");
    await expect(guide(page, "guided-decision-marks")).toContainText("1 change");
    await expect(guide(page, "preview-task-lesions")).toContainText("Necrosis");
    await expect(guide(page, "guided-question").last()).toContainText("Anything else to change?");
    await previewLoaded(page);
    await expectNoViolations(page);
  });

  await test.step("the full editor has the same draft, both ways", async () => {
    await guide(page, "guided-full-editor").click();
    await expect(guide(page, "manifest-to-publish-count")).toHaveText("1 change to publish");
    await openConversation(page);
    await expect(guide(page, "guided-change")).toHaveCount(1);
    await expect(guide(page, "guided-answer")).toContainText("Necrosis");
  });

  await test.step("taken back and asked again", async () => {
    await guide(page, "guided-take-back").click();
    await expect(guide(page, "guided-change")).toHaveCount(0);
    await expect(guide(page, "guided-say").last()).toHaveText(
      "Taken back: Added “Necrosis” to “Lesions”",
    );
    await page
      .getByRole("textbox", { name: "Say what else to change, or answer" })
      .fill("Necrosis");
    await page.keyboard.press("Enter");
    await expect(guide(page, "guided-change")).toHaveCount(1);
  });

  await test.step("what is not changed here is said, with a link", async () => {
    await page
      .getByRole("textbox", { name: "Say what else to change, or answer" })
      .fill("Invite Anna as a reader.");
    await page.keyboard.press("Enter");
    await expect(guide(page, "guided-say").last()).toHaveText(CHANGE_SAYS);
    await expect(
      guide(page, "guided-places").getByRole("link", { name: "People" }),
    ).toHaveAttribute("href", `/projects/${project.id}/people`);
  });

  await test.step("what else is possible is listed behind one button", async () => {
    await expect(guide(page, "guided-list")).toHaveCount(0);
    await guide(page, "guided-possible").click();
    await expect(guide(page, "guided-list")).toHaveAttribute("data-stage", "marks");
    const points = page.locator('[data-guide="guided-row"][data-row="ygg.geometry.point@1"]');
    await expect(points).toHaveAttribute("data-on", "true");
    await previewLoaded(page);
    await expectNoViolations(page);
    // The decisions lead to the other stages' lists; folders have their own page.
    await guide(page, "guided-decision-readers").click();
    await expect(guide(page, "guided-list")).toContainText("Data page");
    await guide(page, "guided-possible").click();
    await expect(guide(page, "guided-list")).toHaveCount(0);
  });

  await test.step("the review publishes version 2", async () => {
    await guide(page, "guided-review-open").click();
    const review = guide(page, "guided-review");
    await expect(review).toContainText("Added “Necrosis” to “Lesions”");
    await expect(review).toContainText("No saved annotation uses what these changes take away.");
    await expect(review).toContainText("The other person in the project moves to version 2");
    await expect(guide(page, "guided-review-ready")).toBeVisible();
    await previewLoaded(page);
    await expectNoViolations(page);
    await guide(page, "guided-publish").click();
    await expect(guide(page, "manifest-published")).toContainText("Version 2 is live", {
      timeout: 30_000,
    });
    expect(await latest(project)).toBe(2);
  });

  await test.step("the next conversation starts from version 2, empty", async () => {
    await openConversation(page);
    await expect(page.getByRole("heading", { name: "What do you want to change?" })).toBeVisible();
  });

  // The provider read the request with the draft it is about. Other tests talk to the same
  // stand-in meanwhile, so the chat is found by its words.
  const chat = (await stubChats("change"))
    .slice(before)
    .find(({ messages }) => messages[1]?.content?.includes("“Lesions”: Necrosis"));
  expect(chat?.messages[1]?.content).toContain("The project is published, version 1");
});

test("removing a task with saved annotations asks what to do with them, then does it", async ({
  browser,
}) => {
  const { project, sites } = await FreshProject.createActive("change-saved", MANIFEST, ["Modena"]);
  const rows = await project.createSeries(sites.get("Modena") ?? "", "CHG-1", "ct", "ygg.volume@1");
  const annotation = await project.annotate(
    "finding@1",
    "ygg.classification.single@1",
    { kind: "patient", id: rows.patient },
    { body: { choice: "present" } },
  );
  const page = await openSettings(browser, project);
  await openConversation(page);
  await page
    .getByRole("textbox", { name: "What to change, in your own words" })
    .fill("Remove the task Finding.");
  await page.keyboard.press("Enter");

  await test.step("the count and the choices, none preselected", async () => {
    await expect(guide(page, "guided-question").last()).toContainText(
      "“Finding”, which you removed, has 1 saved annotation. What should happen to it?",
    );
    await expect(option(page, "archive")).toBeVisible();
    await expect(option(page, "keep")).toBeVisible();
    // Focus is on the question: no answer looks chosen.
    await expect(guide(page, "guided-answers")).toBeFocused();
    await expect(guide(page, "guided-change-existing")).toHaveText("1 saved annotation: to decide");
    await previewLoaded(page);
    await expectNoViolations(page);
  });

  await test.step("nothing can be published before it is answered", async () => {
    await guide(page, "guided-review-open").click();
    await expect(guide(page, "guided-review-todo")).toContainText("Decide what happens");
    await expect(guide(page, "guided-publish")).toBeDisabled();
    await guide(page, "guided-existing-decide").click();
  });

  await test.step("archived when version 2 is published", async () => {
    await option(page, "archive").click();
    await expect(guide(page, "guided-change-existing")).toHaveText("1 saved annotation: archived");
    // The question's own answer leads to the review.
    await option(page, "review").click();
    await expect(guide(page, "guided-existing")).toContainText("1 saved annotation: archived");
    await expect(guide(page, "guided-review-ready")).toBeVisible();
    await previewLoaded(page);
    await expectNoViolations(page);
    await guide(page, "guided-publish").click();
    await expect(guide(page, "manifest-published")).toContainText("Version 2 is live", {
      timeout: 30_000,
    });
    const archived = await project.admin.session.api.GET("/v1/projects/{project_id}/annotations", {
      params: { path: { project_id: project.id }, query: { archived: true } },
    });
    expect(archived.data?.items.map((row) => row.id)).toEqual([annotation]);
  });
});

test("without an assistant one line says so and leads to the full editor", async ({ browser }) => {
  const { project } = await FreshProject.createActive("change-off", MANIFEST, ["Modena"]);
  const page = await openSettings(browser, project, false);
  await openConversation(page);
  await expect(guide(page, "guided-assistant-absent")).toContainText("changed in the full editor");
  await expect(guide(page, "guided-start-text")).toHaveCount(0);
  await expectNoViolations(page);
  await guide(page, "guided-change-editor").click();
  // Ready to edit, on the tasks.
  await expect(guide(page, "manifest-discard")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Annotation tasks" })).toBeVisible();
});
