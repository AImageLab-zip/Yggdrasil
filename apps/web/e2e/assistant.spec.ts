/**
 * The LLM assistant (spec §11, §12, §13; architecture §40) against the suite's stand-in
 * OpenAI-compatible provider (`llm-stub.ts`), which answers each purpose by its system prompt:
 * - "Describe your project": the assistant calls the browser's tools, a validated manifest comes
 *   back with what it changes in the draft, and using it fills the wizard's steps; the
 *   description autosaves on the device. Then "Change by instruction" and "Translate texts"
 *   change that draft.
 * Project definition is the assistant's only use (owner, 2026-12-19): in-app help, the request
 * summary and the statistics polish were removed.
 * The provider sees the text each purpose sends, never anything else of a project.
 */
import { expect, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
import { type Chat, EDITED, type Purpose, SUMMARY, stubChats } from "./llm-stub.ts";

// One test after the other, in one worker: the chats it checks are its own.
test.describe.configure({ mode: "default" });

const DESCRIPTION = "Smoking history study: age, smoking status and pack-years at enrolment.";

/** The chats of `purpose` the shared stand-in answered since `before` were counted. */
async function chatsSince(purpose: Purpose, before: number): Promise<Chat[]> {
  return (await stubChats(purpose)).slice(before);
}

async function inputValues(page: Page): Promise<string[]> {
  return page
    .locator("main input")
    .evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
}

test("an admin describes the project, then changes and translates the draft", async ({ page }) => {
  test.setTimeout(240_000);
  const project = await FreshProject.create("describe");
  const before = {
    describe: (await stubChats("describe")).length,
    edit: (await stubChats("edit")).length,
    texts: (await stubChats("texts")).length,
  };
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(`/projects/${project.id}/setup?step=basics`);
  await unlockHere(page);

  const dialog = page.locator('[data-guide="wizard-describe-dialog"]');
  const description = dialog.getByRole("textbox", { name: "Description" });
  await test.step("the dialog marks the AI and starts from the questions", async () => {
    await page.locator('[data-guide="wizard-describe"]').click();
    await expect(dialog.locator('[data-guide="wizard-describe-notice"]')).toContainText(
      "AI assistant (e2e-stub). No patient data",
    );
    await expect(description).toHaveValue(/^Research question or goal:/);
    await expectNoViolations(page);
  });

  await test.step("the description autosaves on the device", async () => {
    await description.fill(DESCRIPTION);
    await page.waitForTimeout(600);
    await dialog.getByRole("button", { name: "Close" }).click();
    await page.reload();
    await unlockHere(page);
    await page.locator('[data-guide="wizard-describe"]').click();
    await expect(description).toHaveValue(DESCRIPTION);
  });

  await test.step("the assistant drafts a manifest the wizard's checks pass", async () => {
    await dialog.getByRole("button", { name: "Draft the manifest" }).click();
    const result = dialog.locator('[data-guide="wizard-describe-result"]');
    // What the draft changes, not the model's text.
    await expect(result).toContainText("Quality of life", { timeout: 60_000 });
    await expect(result).not.toContainText(SUMMARY);
    await expect(result).toContainText("Tokens used: 3,000 in, 300 out.");
    await expectNoViolations(page);
    await dialog.getByRole("button", { name: "Use this draft" }).click();
    await expect(dialog).toBeHidden();
  });

  await test.step("the steps show the draft", async () => {
    await page.goto(`/projects/${project.id}/setup?step=tasks`);
    await unlockHere(page);
    // The step lists the tasks and edits the one selected (list plus detail).
    const row = page.getByRole("option", { name: /^Quality of life/ });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.click();
    await expect.poll(() => inputValues(page), { timeout: 30_000 }).toContain("Quality of life");
  });

  await test.step("a change by instruction shows what it changes, then fills the steps", async () => {
    await page.locator('[data-guide="wizard-assistant"]').click();
    await page.getByRole("menuitem", { name: "Change by instruction" }).click();
    const edit = page.locator('[data-guide="wizard-assistant-edit"]');
    const instruction = edit.getByRole("textbox", { name: "Instruction" });
    await instruction.fill("Call the quality of life task Wellbeing.");
    await page.waitForTimeout(600);
    await edit.getByRole("button", { name: "Change the draft" }).click();
    const result = edit.locator('[data-guide="wizard-assistant-result"]');
    await expect(result).toContainText("Wellbeing", { timeout: 60_000 });
    await expect(result).not.toContainText(EDITED);
    await expectNoViolations(page);
    await edit.getByRole("button", { name: "Use this draft" }).click();
    await expect(edit).toBeHidden();
    await expect.poll(() => inputValues(page), { timeout: 30_000 }).toContain("Wellbeing");
  });

  await test.step("a translation writes the fields it was given", async () => {
    await page.locator('[data-guide="wizard-assistant"]').click();
    await page.getByRole("menuitem", { name: "Translate texts" }).click();
    const translate = page.locator('[data-guide="wizard-assistant-translate"]');
    await translate.getByRole("button", { name: "Translate", exact: true }).click();
    const result = translate.locator('[data-guide="wizard-assistant-result"]');
    await expect(result).toContainText("Qualità della vita", { timeout: 60_000 });
    await expectNoViolations(page);
    await translate.getByRole("button", { name: "Use these texts" }).click();
    await expect(translate).toBeHidden();
    await expect.poll(() => inputValues(page), { timeout: 30_000 }).toContain("Qualità della vita");
  });

  // Each purpose got its own text and the tools' answers, nothing else of the project.
  const described = await chatsSince("describe", before.describe);
  expect(described).toHaveLength(3);
  expect(described[0]?.model).toBe("e2e-stub");
  expect(described[0]?.messages[1]).toEqual({ role: "user", content: DESCRIPTION });
  const validated = JSON.parse(described[2]?.messages.at(-1)?.content ?? "{}") as {
    valid?: boolean;
  };
  expect(validated.valid).toBe(true);
  expect((await chatsSince("edit", before.edit))[0]?.messages[1]?.content).toContain(
    "Call the quality of life task Wellbeing.",
  );
  const texts = (await chatsSince("texts", before.texts))[0];
  expect(texts?.tools).toHaveLength(1);
  // A translation sends the texts only, not the rest of the draft.
  expect(texts?.messages[1]?.content).toContain('"Wellbeing"');
  expect(texts?.messages[1]?.content).not.toContain("manifestVersion");
  expect(errors).toEqual([]);
});
