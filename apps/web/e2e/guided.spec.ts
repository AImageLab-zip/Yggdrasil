/**
 * Guided project creation (surface brief `src/pages/ProjectSetup.tsx`): a project with no
 * published version opens on it.
 * - Without a language model (the installation's assistant reported off): one line says so, the
 *   questions lead and the examples wait in a menu; each stage lists all that can be done there,
 *   a row ticked at once or after a short form, every one a change in the log with Undo, and "How
 *   it works" opens its card; a refused change says why and leaves the draft; the page itself
 *   never scrolls; folders are planned and made empty with the project; Details through the full
 *   editor's own pieces; "Review and create" in plain sentences, with what was not used, then
 *   version 1. The full editor works on the same draft, both ways, and "Start over" leads back to
 *   the first screen after asking.
 * - With the assistant (the suite's stand-in provider, `llm-stub.ts`): the box for one's own words
 *   leads; a typed sentence becomes the changes it stated, accepted with Undo, over the same list;
 *   asked how something works, it opens that row's card; going on to who reads, it adds one
 *   waiting proposal with its reason.
 */
import { type Browser, expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
import { GUIDE_EXPLAINS, GUIDE_REASON, GUIDE_SAYS, stubChats } from "./llm-stub.ts";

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

/** A row of the stage's list, and its "How it works". */
const row = (page: Page, id: string) => page.locator(`[data-guide="guided-row"][data-row="${id}"]`);
const how = (page: Page, id: string) => page.locator(`[data-guide="guided-how"][data-row="${id}"]`);
const goOn = (page: Page) => page.locator('[data-guide="guided-go-on"]').click();
const stage = (page: Page, id: string) =>
  expect(page.locator('[data-guide="guided-list"]')).toHaveAttribute("data-stage", id);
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

  await test.step("the images: rows ticked at once, each with Undo", async () => {
    await page.locator('[data-guide="guided-questions"]').click();
    await expect(page.locator('[data-guide="guided-decisions"]')).toBeVisible();
    await stage(page, "images");
    // Keyboard: the focus moves to the list's first row.
    await expect(row(page, "ygg.volume@1")).toBeFocused();
    await expect(page.locator('[data-guide="guided-go-on"]')).toBeDisabled();
    await page.keyboard.press("Enter");
    await expect(row(page, "ygg.volume@1")).toHaveAttribute("data-on", "true");
    await row(page, "ygg.image2d@1").click();
    await expect(page.locator('[data-guide="guided-accepted"]')).toHaveCount(2);
    await expect(decision(page, "images")).toHaveAttribute("data-state", "decided");
    // Both are entries of the preview, in its worklist: a drawer, the preview being narrow.
    const preview = page.locator('[data-guide="workspace-preview-shell"]');
    await preview.getByRole("button", { name: "Show the worklist" }).click();
    await expect(page.locator('[data-guide="preview-entries"]')).toContainText("2D images");
    await preview.getByRole("button", { name: "Hide the worklist" }).click();
    await goOn(page);
  });

  await test.step("what to mark: a card, forms in place, and what several images need", async () => {
    await stage(page, "marks");
    // All the tools these images take are listed, none of those they do not.
    await expect(row(page, "ygg.geometry.cobb@1")).toBeVisible();
    await expect(row(page, "ygg.temporal.phases@1")).toHaveCount(0);
    await how(page, "ygg.geometry.bidirectional@1").click();
    await expect(page.locator('[data-guide="guided-card"]')).toContainText("You get two lengths");
    await expectNoViolations(page);
    await how(page, "ygg.geometry.bidirectional@1").click();
    await expect(page.locator('[data-guide="guided-card"]')).toHaveCount(0);
    await row(page, "ygg.segmentation.labelmap@1").click();
    await page.locator('[data-guide="guided-names"] textarea').fill("Liver\nTumour\nPortal vein");
    await page.locator('[data-guide="guided-add"]').click();
    await expect(decision(page, "marks")).toHaveAttribute("data-state", "decided");
    // The focus is back on the row, which holds the task.
    await expect(row(page, "ygg.segmentation.labelmap@1")).toBeFocused();
    await expect(row(page, "ygg.segmentation.labelmap@1")).toContainText("Structures");
    await expect(page.locator('[data-guide="preview-task-structures"]')).toContainText(
      "Portal vein",
    );
    await row(page, "ygg.value.text@1").click();
    await page
      .locator('[data-guide="guided-row-form"]')
      .getByRole("textbox", { name: "Question readers answer" })
      .fill("Notes");
    await page.locator('[data-guide="guided-add"]').click();
    await expect(page.locator('[data-guide="preview-task-notes"]')).toBeVisible();
    await goOn(page);
  });

  await test.step("who reads: folders, two readers, a correction stage", async () => {
    await stage(page, "readers");
    await row(page, "folders-readers").click();
    await page.locator('[data-guide="guided-add"]').click();
    await expect(page.locator('[data-guide="guided-accepted"]').last()).toContainText(
      "A folder for each of 2 readers",
    );
    await row(page, "twice").click();
    await row(page, "readers-two").click();
    await expect(row(page, "readers-two")).toHaveAttribute("aria-pressed", "true");
    await row(page, "correction").click();
    await page
      .locator('[data-guide="guided-list"] label')
      .filter({ hasText: "Structures" })
      .click();
    await expect(page.locator('[data-guide="guided-accepted"]').last()).toContainText(
      "Add a correction stage",
    );
    await expect(decision(page, "readers")).toHaveAttribute("data-state", "decided");
    // The preview's sample volume is on screen (its loader's fading words are not checked).
    await expect(
      page.locator('[data-guide="workspace-preview-shell"] [data-guide="volume-viewer"]'),
    ).toHaveAttribute("data-loaded", "true", { timeout: 30_000 });
    await expectNoViolations(page);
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
    await stage(page, "readers");
    await expect(row(page, "folders-readers")).toHaveAttribute("data-on", "true");
  });

  await test.step("models, then Details: a site is all it needs", async () => {
    await goOn(page);
    await expect(page.locator('[data-guide="guided-question"]').last()).toContainText("model");
    await goOn(page);
    await expect(decision(page, "models")).toHaveAttribute("data-state", "decided");
    await expect(page.locator('[data-guide="guided-go-on"]')).toBeDisabled();
    await page.locator('[data-guide="guided-privacy-sites"]').click();
    await page.getByRole("textbox", { name: "New site" }).fill("Modena");
    await page.getByRole("button", { name: "Add site" }).click();
    await expect(decision(page, "privacy")).toHaveAttribute("data-state", "decided", {
      timeout: 30_000,
    });
    await goOn(page);
    await expect(option(page, "review")).toBeVisible();
  });

  await test.step("review in plain sentences, then create version 1", async () => {
    await page.locator('[data-guide="guided-review-open"]').click();
    const sentences = page.locator('[data-guide="guided-review-sentences"]');
    await expect(sentences).toContainText("Readers paint Liver, Tumour and Portal vein");
    await expect(sentences).toContainText("Each item is read by 2 readers, independently.");
    await expect(sentences).toContainText(
      "Folders: A folder for each of 2 readers and a small folder read by two.",
    );
    const unused = page.locator('[data-guide="guided-review-unused"]');
    await expect(unused.getByText("Largest diameters")).toBeHidden();
    await unused.locator("summary").filter({ hasText: "What to mark" }).click();
    await expect(unused.getByText("Largest diameters")).toBeVisible();
    await expect(unused).not.toContainText("Paint structures");
    await expect(page.locator('[data-guide="guided-review-ready"]')).toBeVisible();
    await expectNoViolations(page);
    await page.locator('[data-guide="guided-create"]').click();
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`), { timeout: 30_000 });
    const published = await project.admin.session.api.GET("/v1/projects/{project_id}", {
      params: { path: { project_id: project.id } },
    });
    expect(published.data?.manifestVersion).toBe(1);
  });

  await test.step("the folders are there, empty and without names on them", async () => {
    const { data } = await project.admin.session.api.GET("/v1/projects/{project_id}/folders", {
      params: { path: { project_id: project.id } },
    });
    expect(data?.items.map(({ patients, readers }) => [patients, readers.length])).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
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

test("with the assistant, a sentence becomes accepted changes over the same list", async ({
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
    // The list of the next stage is under it, with what was said ticked.
    await stage(page, "marks");
    await expect(row(page, "ygg.segmentation.labelmap@1")).toHaveAttribute("data-on", "true");
    await expect(page.locator('[data-guide="preview-task-outlines"]')).toContainText("Tumour");
    await expect(page.locator('[data-guide="guided-composer"]')).toBeVisible();
    await expect(
      page.locator('[data-guide="workspace-preview-shell"] [data-guide="volume-viewer"]'),
    ).toHaveAttribute("data-loaded", "true", { timeout: 30_000 });
    await expectNoViolations(page);
  });

  await test.step("asked how something works, it opens that row's card, and Add its form", async () => {
    const box = page.locator('[data-guide="guided-composer"] textarea');
    await box.fill("How do the largest diameters work?");
    await page.keyboard.press("Enter");
    await expect(page.locator('[data-guide="guided-say"]').last()).toHaveText(GUIDE_EXPLAINS);
    const card = page.locator('[data-guide="guided-log"] [data-guide="guided-card"]');
    await expect(card).toContainText("Draw the longest line across a lesion");
    await card.locator('[data-guide="guided-card-add"]').click();
    await expect(page.locator('[data-guide="guided-names"] textarea')).toBeFocused();
    await page.keyboard.type("Lesion");
    await page.locator('[data-guide="guided-add"]').click();
    await expect(row(page, "ygg.geometry.bidirectional@1")).toHaveAttribute("data-on", "true");
  });

  await test.step("going on to who reads, one proposal arrives by itself", async () => {
    await goOn(page);
    await stage(page, "readers");
    const proposal = page.locator('[data-guide="guided-proposal"]');
    await expect(proposal).toContainText("2 readers per item, independently");
    await expect(proposal).toContainText(GUIDE_REASON);
    await expect(decision(page, "readers")).toHaveAttribute("data-state", "proposed");
    await proposal.locator('[data-guide="guided-proposal-accept"]').click();
    await expect(decision(page, "readers")).toHaveAttribute("data-state", "decided");
    await page.locator('[data-guide="guided-review-open"]').click();
    const sentences = page.locator('[data-guide="guided-review-sentences"]');
    await expect(sentences).toContainText("Liver and Tumour");
    await expect(sentences).toContainText(
      "For “Outlines”: each item is read by 2 readers, independently.",
    );
  });

  // The provider saw the sentence as the person's words with the rows it may name; told its
  // changes applied, it had nothing to add.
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
  expect(chats[0]?.messages[1]?.content).toContain("ygg.geometry.bidirectional@1");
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
  await row(page, "ygg.geometry.point@1").click();
  await page.locator('[data-guide="guided-reshape"]').click();
  await expectNoViolations(page);
  await option(page, "ygg.geometry.box@1").click();
  await expect(accepted.nth(2)).toContainText("Task “Cells”, now: draw boxes");
});
