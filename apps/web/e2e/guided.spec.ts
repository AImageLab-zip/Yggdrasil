/**
 * Guided project creation (surface brief `src/pages/ProjectSetup.tsx`): a project with no
 * published version opens on it.
 * - Without a language model (the installation's assistant reported off): one line says so, the
 *   questions lead and the examples wait in a menu; several image types and several things to
 *   mark at once; every answer a change in the log with Undo; a refused change says why and
 *   leaves the draft; the page itself never scrolls; the Privacy decision through the full
 *   editor's own pieces, nothing preselected; "Review and create" in plain sentences, then
 *   version 1. The full editor works on the same draft, both ways, and "Start over" leads back to
 *   the first screen after asking.
 * - With the assistant (the suite's stand-in provider, `llm-stub.ts`): the box for one's own words
 *   leads; a typed sentence becomes the changes it stated, accepted with Undo, and one waiting
 *   proposal with its reason, written as it streams in under the assistant's name; accepted, the
 *   scripted questions go on to models, privacy and the review.
 */
import { type Browser, expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
import { GUIDE_REASON, GUIDE_SAYS, stubChats } from "./llm-stub.ts";

/**
 * The shell's admin, signed in on a trusted browser, on the project's setup; with `assistant`
 * false, the installation's assistant reads as off, as on an installation without one.
 */
async function openSetup(
  browser: Browser,
  project: FreshProject,
  { assistant = false }: { assistant?: boolean } = {},
): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  if (!assistant) {
    await page.route("**/v1/llm", (route) =>
      route.fulfill({ json: { enabled: false, provider: null, host: null, model: null } }),
    );
  }
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  const card = page.locator('[data-guide="project-card"]').filter({ hasText: project.title });
  await card.locator('[data-guide="project-setup"]').click();
  await expect(
    page.getByRole("heading", { level: 1, name: `Set up ${project.title}` }),
  ).toBeVisible();
  await expect(page.locator('[data-guide="guided-setup"]')).toBeVisible();
  return page;
}

const option = (page: Page, id: string) =>
  page.locator(`[data-guide="guided-option"][data-option="${id}"]`);
const example = async (page: Page, id: string) => {
  await page.locator('[data-guide="guided-examples"]').click();
  await page.locator(`[data-guide="guided-example"][data-example="${id}"]`).click();
};
/** How far the page's main area scrolls: the guided frame fills it, its panes scroll inside. */
const pageScroll = (page: Page) =>
  page.evaluate(() => {
    const main = document.querySelector("main");
    return main ? main.scrollHeight - main.clientHeight : 0;
  });
const decision = (page: Page, id: string) => page.locator(`[data-guide="guided-decision-${id}"]`);

test("five questions make a project, each answer a change with Undo, then version 1", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const project = await FreshProject.createShell("guided");
  const page = await openSetup(browser, project);

  await test.step("the first screen: examples, the questions, five open decisions", async () => {
    // The tour starts by itself the first time, and can be left.
    await expect(page.locator(".driver-popover")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".driver-popover")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "What is your project?" })).toBeVisible();
    // No box for free text: nothing here reads it without an assistant. One line says why.
    await expect(page.locator('[data-guide="guided-start-text"]')).toHaveCount(0);
    await expect(page.locator('[data-guide="guided-assistant-absent"]')).toContainText(
      "Console → Settings → AI assistant",
    );
    // The questions lead; the examples wait in a menu.
    await expect(page.locator('[data-guide="guided-questions"]')).toBeFocused();
    await page.locator('[data-guide="guided-examples"]').click();
    await expect(page.locator('[data-guide="guided-example"]')).toHaveCount(5);
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-guide="guided-review-open"]')).toBeDisabled();
    await expectNoViolations(page);
  });

  await test.step("questions by click, several answers at once, each applied with Undo", async () => {
    await page.locator('[data-guide="guided-questions"]').click();
    await expect(page.locator('[data-guide="guided-decisions"]')).toBeVisible();
    // Keyboard: the focus moves to the question's first quick answer, a check box.
    await expect(option(page, "ygg.volume@1").getByRole("checkbox")).toBeFocused();
    await page.keyboard.press("Space");
    await option(page, "ygg.image2d@1").click();
    await expect(page.locator('[data-guide="guided-choose"]')).toHaveText(
      "Continue with 2 choices",
    );
    await page.locator('[data-guide="guided-choose"]').click();
    await expect(decision(page, "images")).toHaveAttribute("data-state", "decided");
    await expect(page.locator('[data-guide="guided-answer"]').first()).toContainText(
      "Volumes and 2D images",
    );
    // Both are entries of the preview, in its worklist: a drawer, the preview being narrow.
    const preview = page.locator('[data-guide="workspace-preview-shell"]');
    await preview.getByRole("button", { name: "Show the worklist" }).click();
    await expect(page.locator('[data-guide="preview-entries"]')).toContainText("2D images");
    await preview.getByRole("button", { name: "Hide the worklist" }).click();
    await option(page, "outline").click();
    await option(page, "note").click();
    await page.locator('[data-guide="guided-choose"]').click();
    await page.locator('[data-guide="guided-names"] textarea').fill("Liver\nTumour\nPortal vein");
    await page.locator('[data-guide="guided-add"]').click();
    await expect(decision(page, "marks")).toHaveAttribute("data-state", "decided");
    // The preview's work column has both tasks.
    await expect(page.locator('[data-guide="preview-task-structures"]')).toContainText(
      "Portal vein",
    );
    await expect(page.locator('[data-guide="preview-task-notes"]')).toBeVisible();
    await option(page, "done").click();
    await option(page, "two").click();
    // Two readers on an outline: a correction stage is proposed, waiting for the person.
    const proposal = page.locator('[data-guide="guided-proposal"]');
    await expect(proposal).toContainText("Add a correction stage");
    await expect(decision(page, "readers")).toHaveAttribute("data-state", "proposed");
    // The preview's sample volume is on screen (its loader's fading words are not checked).
    await expect(
      page.locator('[data-guide="workspace-preview-shell"] [data-guide="volume-viewer"]'),
    ).toHaveAttribute("data-loaded", "true", { timeout: 30_000 });
    await expectNoViolations(page);
    await proposal.locator('[data-guide="guided-proposal-accept"]').click();
    await expect(decision(page, "readers")).toHaveAttribute("data-state", "decided");
    // A conversation taller than its pane scrolls in the pane, never the page below the frame.
    expect(await pageScroll(page)).toBeLessThanOrEqual(1);
  });

  await test.step("a refused change says why and leaves the draft as it was", async () => {
    // Undo the images while a task is on them: refused.
    await page
      .locator('[data-guide="guided-accepted"]')
      .filter({ hasText: "Images: Volumes" })
      .locator('[data-guide="guided-undo"]')
      .click();
    await expect(page.locator('[data-guide="guided-refused"]')).toContainText(
      "Something else in the draft uses it.",
    );
    await expect(decision(page, "images")).toHaveAttribute("data-state", "decided");
  });

  await test.step("the conversation is kept on this device", async () => {
    await page.reload();
    await unlockHere(page);
    await expect(page.locator('[data-guide="guided-refused"]')).toBeVisible();
    await expect(option(page, "none")).toBeVisible();
  });

  await test.step("models, then Privacy: nothing permanent is preselected", async () => {
    await option(page, "none").click();
    await expect(decision(page, "models")).toHaveAttribute("data-state", "decided");
    await page.locator('[data-guide="guided-privacy-sites"]').click();
    await page.getByRole("textbox", { name: "New site" }).fill("Modena");
    await page.getByRole("button", { name: "Add site" }).click();
    await expect(page.locator('[data-guide="wizard-site"]')).toHaveText("Modena");
    await page.locator('[data-guide="guided-privacy-declarations"]').click();
    for (const name of [/only properly anonymized data/, /nobody can recover the data/]) {
      await expect(page.getByRole("checkbox", { name })).not.toBeChecked();
      await page.getByText(name).click();
    }
    await page.getByRole("button", { name: "Record declarations" }).click();
    await expect(page.locator('[data-guide="declarations-recorded"]')).toBeVisible();
    await page.locator('[data-guide="guided-privacy-encryption"]').click();
    const create = page.locator('[data-guide="project-key-create"]');
    const choice = page.locator('[data-guide="project-open-choice"]');
    // The installation's escrow key, once read, offers the choice (none is preselected).
    await choice.waitFor({ timeout: 10_000 }).catch(() => undefined);
    if (await choice.isVisible()) {
      await expect(choice.getByRole("radio", { checked: true })).toHaveCount(0);
      await expect(create).toBeDisabled();
      await page.getByText(/For your lab's own work/).click();
    }
    await create.click();
    // Decided, the panel closes on its own, so its "Encryption is on." may never be seen.
    await expect(decision(page, "privacy")).toHaveAttribute("data-state", "decided", {
      timeout: 30_000,
    });
  });

  await test.step("review in plain sentences, then create version 1", async () => {
    await page.locator('[data-guide="guided-review-open"]').click();
    const sentences = page.locator('[data-guide="guided-review-sentences"]');
    await expect(sentences).toContainText("Readers paint Liver, Tumour and Portal vein");
    await expect(sentences).toContainText("Each item is read by 2 readers, independently.");
    await expect(page.locator('[data-guide="guided-review-ready"]')).toBeVisible();
    await expectNoViolations(page);
    await page.locator('[data-guide="guided-create"]').click();
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`), { timeout: 30_000 });
    const published = await project.admin.session.api.GET("/v1/projects/{project_id}", {
      params: { path: { project_id: project.id } },
    });
    expect(published.data?.manifestVersion).toBe(1);
  });
});

test("an example opens with its decisions made, and the full editor edits the same draft", async ({
  browser,
}) => {
  const project = await FreshProject.createShell("guided-example");
  const page = await openSetup(browser, project);
  await page
    .locator(".driver-popover")
    .waitFor({ timeout: 3000 })
    .catch(() => undefined);
  await page.keyboard.press("Escape");
  await example(page, "dental-cbct");
  for (const id of ["images", "marks"]) {
    await expect(decision(page, id)).toHaveAttribute("data-state", "decided");
  }
  await expect(page.locator('[data-guide="guided-accepted"]')).toContainText(
    "Started from the example “Dental CBCT”",
  );
  await expect(page.locator('[data-guide="preview-task-canal-seg"]')).toBeVisible();
  // The full editor holds the same draft, and leads back.
  await page.locator('[data-guide="guided-full-editor"]').click();
  await page.locator('[data-guide="wizard-step-tasks"]').click();
  await expect(page.getByText("Inferior alveolar canals").first()).toBeVisible();
  await page.locator('[data-guide="wizard-guided"]').click();
  await expect(page.locator('[data-guide="guided-decisions"]')).toBeVisible();
  await expect(page.locator('[data-guide="guided-accepted"]')).toContainText("Dental CBCT");
  // Back to the first screen to choose differently: it asks first, since the draft has parts.
  await page.locator('[data-guide="guided-start-over"]').click();
  await expect(page.getByRole("alertdialog", { name: "Start over?" })).toBeVisible();
  await page.getByRole("button", { name: "Keep going" }).click();
  await expect(page.locator('[data-guide="guided-accepted"]')).toContainText("Dental CBCT");
  await page.locator('[data-guide="guided-start-over"]').click();
  await page.locator('[data-guide="guided-start-over-confirm"]').click();
  await expect(page.getByRole("heading", { name: "What is your project?" })).toBeVisible();
  // Its decisions are open again.
  for (const name of ["Images, open", "What to mark, open"]) {
    await expect(
      page.locator(`[data-guide="guided-decisions"] li[aria-label="${name}"]`),
    ).toBeVisible();
  }
  await example(page, "surgical-phase-recognition");
  await expect(page.locator('[data-guide="guided-accepted"]')).toContainText(
    "Surgical phase recognition",
  );
  await expect(page.locator('[data-guide="guided-accepted"]')).not.toContainText("Dental CBCT");
});

test("a video example shows its sample video in the preview, played by the real player", async ({
  browser,
}) => {
  const project = await FreshProject.createShell("guided-video");
  const page = await openSetup(browser, project);
  await page
    .locator(".driver-popover")
    .waitFor({ timeout: 3000 })
    .catch(() => undefined);
  await page.keyboard.press("Escape");
  await example(page, "surgical-phase-recognition");
  const preview = page.locator('[data-guide="workspace-preview-shell"]');
  // The plugin's sample WebM (12 s of a public laparoscopy video at 15 frames a second), decoded
  // with WebCodecs: the stack viewer and its video bar, and the video's credit under it.
  await expect(preview.locator('[data-guide="stack-viewer"]')).toHaveAttribute(
    "data-state",
    "ready",
    { timeout: 30_000 },
  );
  await expect(preview.locator('[data-guide="video-time"]')).toContainText("of 180");
  await expect(page.locator('[data-guide="preview-credit"]')).toContainText("CC BY 4.0");
  await expect(preview.getByText(/No sample images/)).toHaveCount(0);
  await expectNoViolations(page);
});

test("with the assistant, a sentence becomes accepted changes and one proposal", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const project = await FreshProject.createShell("guided-assistant");
  const page = await openSetup(browser, project, { assistant: true });
  await page
    .locator(".driver-popover")
    .waitFor({ timeout: 3000 })
    .catch(() => undefined);
  await page.keyboard.press("Escape");
  const before = (await stubChats("guide")).length;

  await test.step("the first screen leads with the box for one's own words", async () => {
    await expect(page.locator('[data-guide="guided-assistant-notice"]')).toContainText(
      "AI assistant (e2e-stub). No patient data",
    );
    await expect(
      page.getByRole("textbox", { name: "Your project in your own words" }),
    ).toBeFocused();
    // Examples and the questions stay, quieter.
    await expect(page.locator('[data-guide="guided-examples"]')).toBeVisible();
    await expect(page.locator('[data-guide="guided-questions"]')).toHaveText(
      "Answer the questions yourself",
    );
    await expect(page.locator('[data-guide="guided-assistant-absent"]')).toHaveCount(0);
    await expectNoViolations(page);
  });

  await test.step("the sentence streams in, the stated changes apply, one waits", async () => {
    await page
      .getByRole("textbox", { name: "Your project in your own words" })
      .fill("Abdominal CT. Outline the liver and the tumours.");
    await page.getByRole("button", { name: "Start", exact: true }).click();
    // The person's words show at once; the assistant's sentence grows outside the live log.
    await expect(page.locator('[data-guide="guided-answer"]')).toContainText("Abdominal CT.");
    await expect(page.locator('[data-guide="guided-streaming"]')).toContainText("Abdominal CT");
    await expect(page.locator('[data-guide="guided-say"]')).toHaveText(GUIDE_SAYS);
    // The assistant's turn under its name, marked as AI.
    await expect(
      page.locator('[data-guide="guided-speaker"][data-speaker="assistant"]').first(),
    ).toHaveText("Assistant");
    await expect(page.locator('[data-guide="guided-streaming"]')).toHaveCount(0);
    const accepted = page.locator('[data-guide="guided-accepted"]');
    await expect(accepted).toHaveCount(2);
    await expect(accepted.first()).toContainText("Images: Volumes");
    await expect(accepted.nth(1)).toContainText("Liver and Tumour");
    await expect(accepted.first().locator('[data-guide="guided-undo"]')).toBeVisible();
    await expect(decision(page, "images")).toHaveAttribute("data-state", "decided");
    await expect(decision(page, "marks")).toHaveAttribute("data-state", "decided");
    // The reading plan was inferred: it waits, violet, with its reason.
    const proposal = page.locator('[data-guide="guided-proposal"]');
    await expect(proposal).toContainText("2 readers per item, independently");
    await expect(proposal).toContainText(GUIDE_REASON);
    await expect(decision(page, "readers")).toHaveAttribute("data-state", "proposed");
    await expect(page.locator('[data-guide="preview-task-outlines"]')).toContainText("Tumour");
    await expect(page.locator('[data-guide="guided-composer"]')).toBeVisible();
    await expect(
      page.locator('[data-guide="workspace-preview-shell"] [data-guide="volume-viewer"]'),
    ).toHaveAttribute("data-loaded", "true", { timeout: 30_000 });
    await expectNoViolations(page);
  });

  await test.step("accepted, the scripted questions take over, then the review", async () => {
    await page.locator('[data-guide="guided-proposal-accept"]').click();
    await expect(decision(page, "readers")).toHaveAttribute("data-state", "decided");
    await expect(option(page, "none")).toBeVisible();
    await page.locator('[data-guide="guided-review-open"]').click();
    const sentences = page.locator('[data-guide="guided-review-sentences"]');
    await expect(sentences).toContainText("Liver and Tumour");
    await expect(sentences).toContainText("Each item is read by 2 readers, independently.");
  });

  // The provider saw the sentence as the person's words, with the draft, not its stated change
  // twice: one call for the stated changes, one (told they applied) for the proposal.
  // Other tests talk to the same stand-in meanwhile, so its calls are found by their words.
  const chats = (await stubChats("guide"))
    .slice(before)
    .filter(({ messages }) =>
      messages[1]?.content?.includes(
        "The person wrote: <person>Abdominal CT. Outline the liver and the tumours.</person>",
      ),
    );
  expect(chats).toHaveLength(2);
  expect(chats[0]?.stream).toBe(true);
  expect(chats[1]?.messages.filter((message) => message.role === "tool")).toHaveLength(3);
});

test("the assistant asks how to mark cells once, and the choice can change later", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const project = await FreshProject.createShell("guided-cells");
  const page = await openSetup(browser, project, { assistant: true });
  await page
    .locator(".driver-popover")
    .waitFor({ timeout: 3000 })
    .catch(() => undefined);
  await page.keyboard.press("Escape");
  await page
    .getByRole("textbox", { name: "Your project in your own words" })
    .fill("Histology crops, PNG and JPEG. Three types of cells: pyramidal, interneuron and glia.");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  const accepted = page.locator('[data-guide="guided-accepted"]');
  await expect(page.locator('[data-guide="guided-question"]')).toContainText(
    "Pyramidal, Interneuron and Glia: how should they be marked?",
  );
  // The images are in; the task waits for the answer. One way is recommended.
  await expect(accepted).toHaveCount(1);
  await expect(decision(page, "marks")).toHaveAttribute("data-state", "open");
  await expect(page.locator('[data-guide="guided-option"]')).toHaveCount(3);
  await expect(option(page, "ygg.geometry.polygon@1")).toContainText("Recommended");
  await expectNoViolations(page);
  await option(page, "ygg.geometry.point@1").click();
  await expect(accepted.nth(1)).toContainText("Task “Cells”: mark points");
  await expect(decision(page, "marks")).toHaveAttribute("data-state", "decided");
  // Changed from the decisions: the task stays, marked another way.
  await decision(page, "marks").click();
  await option(page, "shape:cells").click();
  await expectNoViolations(page);
  await option(page, "ygg.geometry.box@1").click();
  await expect(accepted.nth(2)).toContainText("Task “Cells”, now: draw boxes");
});
