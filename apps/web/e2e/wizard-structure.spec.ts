import { readFileSync } from "node:fs";
import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import { openFullEditor, signInWithOtp, unlockWithDeviceKey } from "./helpers.ts";

// The structure, modalities and tasks steps of the setup wizard (spec §11 steps 3–5): each starter
// template is built from an empty draft through the UI, and the exported draft equals it. Then the
// encrypted-text switch on a published manifest.

// Each test types a whole manifest, and checks axe in both themes: twice the default time.
test.describe.configure({ timeout: 60_000 });

const root = new URL("../../..", import.meta.url).pathname;
const template = (id: string) =>
  JSON.parse(readFileSync(`${root}specs/templates/${id}.json`, "utf8")) as Record<string, unknown>;

async function openWizard(browser: Browser, label: string): Promise<[Page, FreshProject]> {
  const project = await FreshProject.createShell(label);
  const page = await (await browser.newContext()).newPage();
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  const card = page.locator('[data-guide="project-card"]').filter({ hasText: project.title });
  await card.locator('[data-guide="project-setup"]').click();
  await expect(page.getByRole("heading", { name: `Set up ${project.title}` })).toBeVisible();
  await openFullEditor(page);
  return [page, project];
}

async function goToStep(page: Page, step: string, heading: string): Promise<void> {
  await page.locator(`[data-guide="wizard-step-${step}"]`).click();
  await expect(page.getByRole("heading", { level: 2, name: heading })).toBeVisible();
}

/** Picks `option` in the select labelled `label` inside `scope`. */
async function pick(scope: Locator, label: string, option: string): Promise<void> {
  await scope.getByRole("button", { name: new RegExp(`${label}$`) }).click();
  await scope.page().getByRole("option", { name: option, exact: true }).click();
}

/** Ticks or unticks a React Aria checkbox: its label takes the click for the hidden input. */
async function toggle(scope: Locator, name: string, checked: boolean): Promise<void> {
  const box = scope.getByRole("checkbox", { name, exact: true });
  await scope.getByText(name, { exact: true }).click();
  await expect(box).toBeChecked({ checked });
}

async function fillNumber(scope: Locator, name: string, value: string): Promise<void> {
  const field = scope.getByRole("textbox", { name, exact: true });
  await field.fill(value);
  await field.press("Tab");
}

/**
 * Fills a list editor (options, levels, timepoints, sequences, labels) with `rows` of name and ID,
 * pressing its add button until it has enough rows.
 */
async function fillRows(
  group: Locator,
  add: string,
  rows: readonly (readonly [string, string])[],
): Promise<void> {
  const names = group.getByRole("textbox", { name: "Name", exact: true });
  for (let count = await names.count(); count < rows.length; count++) {
    await group.getByRole("button", { name: add, exact: true }).click();
    await expect(names).toHaveCount(count + 1);
  }
  for (const [index, [name, id]] of rows.entries()) {
    await names.nth(index).fill(name);
    await group.getByRole("textbox", { name: "ID", exact: true }).nth(index).fill(id);
  }
}

/**
 * Adds a modality from the catalog: shown on the step while the project has none, then behind
 * "Add modality". The new entry is selected; returns its editor.
 */
async function addModality(page: Page, plugin: string): Promise<Locator> {
  const count = await page.locator('[data-guide^="modality-row-"]').count();
  if (count > 0) await page.getByRole("button", { name: "Add modality" }).click();
  await page.getByRole("button", { name: `Add ${plugin}` }).click();
  await expect(page.locator('[data-guide^="modality-row-"]')).toHaveCount(count + 1);
  return page.locator(`[data-guide="modality-entry-${count}"]`);
}

/** Adds a task of `type`, then gives it its name and ID. */
async function addTask(page: Page, type: string, name: string, id: string): Promise<Locator> {
  const count = await page.locator('[data-guide^="task-row-"]').count();
  const adder = page.locator('[data-guide="add-task"]');
  await pick(adder, "Task type", type);
  await adder.getByRole("button", { name: "Add task" }).click();
  const card = page.locator(`[data-guide="task-${count}"]`);
  await card.getByRole("textbox", { name: "Name", exact: true }).first().fill(name);
  await card.getByRole("textbox", { name: "ID", exact: true }).first().fill(id);
  return card;
}

/** Adds a clinical form field of `type`, then gives it its name and ID. */
async function addField(page: Page, type: string, name: string, id: string): Promise<Locator> {
  const count = await page.locator('[data-guide^="form-field-row-"]').count();
  const adder = page.locator('[data-guide="add-field"]');
  await pick(adder, "Field type", type);
  await adder.getByRole("button", { name: "Add field" }).click();
  const card = page.locator(`[data-guide="form-field-${count}"]`);
  await card.getByRole("textbox", { name: "Name", exact: true }).first().fill(name);
  await card.getByRole("textbox", { name: "ID", exact: true }).first().fill(id);
  return card;
}

const group = (scope: Locator, name: string) => scope.getByRole("group", { name, exact: true });

async function exported(page: Page): Promise<unknown> {
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download settings file" }).click();
  await page.getByRole("menuitem", { name: "JSON (exact)" }).click();
  return JSON.parse(readFileSync(await (await download).path(), "utf8"));
}

/**
 * The structure, modalities and tasks steps leave no problems, and the draft exports as
 * `expected`. A fresh shell still lacks what Basics adds: a site (blocking) and an ethics
 * reference (a warning).
 */
async function expectDraft(page: Page, expected: unknown): Promise<void> {
  await goToStep(page, "review", "Review and publish");
  const problems = page.locator('[data-guide="wizard-problems"]');
  await expect(problems.locator('[data-guide="wizard-site-needed"]')).toContainText(
    "Add at least one site.",
  );
  await expect(problems.locator('[data-guide="wizard-warnings"] > li')).toHaveText([
    /^No ethics approval reference\./,
  ]);
  await expect(problems.locator('[data-guide="manifest-problems"]')).toHaveCount(0);
  expect(await exported(page)).toEqual(expected);
}

test("the brain tumour MRI template, built in the wizard", async ({ browser }) => {
  const [page] = await openWizard(browser, "brain");
  await fillNumber(page.locator("main"), "Retention period (months)", "120");

  await goToStep(page, "modalities", "Modalities");
  await page.getByRole("searchbox", { name: "Search the catalog" }).fill("mri");
  await expect(page.locator('[data-guide="catalog-ygg.image2d"]')).toBeHidden();
  const mri = await addModality(page, "Volumes");
  await mri.getByRole("textbox", { name: "Display name" }).fill("Brain MRI");
  await mri.getByRole("textbox", { name: "ID", exact: true }).first().fill("mri");
  await fillRows(group(mri, "Sequences"), "Add sequence", [
    ["T1", "T1"],
    ["T1 post-contrast", "T1c"],
    ["T2", "T2"],
    ["FLAIR", "FLAIR"],
  ]);
  await toggle(mri, "NRRD", false);
  await toggle(mri, "Keep shifted dates", true);
  await toggle(mri, "Keep age and sex", true);
  await pick(mri, "Default layout", "Three planes");
  await expectNoViolations(page);

  await goToStep(page, "structure", "Data structure");
  await fillRows(group(page.locator("main"), "Timepoints"), "Add timepoint", [
    ["Baseline", "baseline"],
    ["Follow-up", "follow-up"],
  ]);
  for (const [index, sequence] of ["T1", "T1 post-contrast", "T2", "FLAIR"].entries()) {
    await page.getByRole("button", { name: "Add required series" }).click();
    const row = page.getByRole("listitem", { name: `Required series ${index + 1}` });
    await pick(row, "Sequence", sequence);
  }
  const age = await addField(page, "Number", "Age at diagnosis", "age");
  await age.getByRole("textbox", { name: "Unit" }).fill("a");
  await fillNumber(age, "Minimum", "0");
  await fillNumber(age, "Maximum", "120");
  await toggle(age, "Whole numbers only", true);
  await toggle(age, "Required", true);
  const idh = await addField(page, "Single choice", "IDH status", "idh");
  await fillRows(group(idh, "Options"), "Add", [
    ["Wild type", "wildtype"],
    ["Mutant", "mutant"],
    ["Unknown", "unknown"],
  ]);
  // The preview renders the form as uploaders see it.
  const preview = page.locator('[data-guide="wizard-form-preview"]');
  await expect(preview.getByRole("radio", { name: "Mutant" })).toBeVisible();
  await expectNoViolations(page);

  await goToStep(page, "tasks", "Annotation tasks");
  const seg = await addTask(page, "Labelmap", "Tumour segmentation", "tumor-seg");
  await fillRows(group(seg, "Labels"), "Add label", [
    ["Necrotic core", "core"],
    ["Edema", "edema"],
    ["Enhancing tumour", "enhancing"],
  ]);
  await toggle(seg, "Required", true);
  await fillNumber(seg, "Readers per item", "2");
  await toggle(seg, "Correction stage (another annotator corrects submitted items)", true);
  await seg
    .getByRole("textbox", { name: "Annotation guideline" })
    .fill("Segment on T1c and FLAIR. Edema is the FLAIR hyperintensity outside the enhancing rim.");
  const grade = await addTask(page, "Single choice", "Grade", "grade");
  await pick(grade, "Level", "Patient");
  await fillRows(group(grade, "Options"), "Add", [
    ["Low-grade glioma", "LGG"],
    ["High-grade glioma", "HGG"],
  ]);
  await toggle(grade, "Required", true);
  await expectNoViolations(page);

  await expectDraft(page, template("brain-tumour-mri"));
});

test("the workspace preview follows the draft, on sample images only", async ({ browser }) => {
  const [page] = await openWizard(browser, "preview");
  // The preview's four-cell protocol needs a laptop's width beside the navigation rail: at 1280px
  // its cell labels crowd each other (axe's target-size).
  await page.setViewportSize({ width: 1440, height: 900 });
  // What the page fetches from here on: no project data, no storage.
  const fetched: string[] = [];
  page.on("request", (request) => fetched.push(request.url()));

  await goToStep(page, "modalities", "Modalities");
  const mri = await addModality(page, "Volumes");
  await mri.getByRole("textbox", { name: "Display name" }).fill("Brain MRI");
  await mri.getByRole("textbox", { name: "ID", exact: true }).first().fill("mri");
  await fillRows(group(mri, "Sequences"), "Add sequence", [
    ["T1", "t1"],
    ["T1c", "t1c"],
    ["T2", "t2"],
    ["FLAIR", "flair"],
  ]);
  await pick(mri, "Default hanging protocol", "T1, T1c, T2 and FLAIR side by side");

  await goToStep(page, "tasks", "Annotation tasks");
  const grade = await addTask(page, "Single choice", "Grade", "grade");
  await pick(grade, "Level", "Patient");
  await fillRows(group(grade, "Options"), "Add", [
    ["Low grade", "low"],
    ["High grade", "high"],
  ]);
  const toggle = page.locator('[data-guide="workspace-preview-toggle"]');
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  const preview = page.locator('[data-guide="workspace-preview-shell"]');
  const panel = preview.locator('[data-guide="preview-tasks"]');
  await expect(panel.locator('[data-guide="preview-task-grade"]')).toContainText("Grade");
  await expect(panel.getByRole("radio", { name: "High grade" })).toBeVisible();

  // The entry's hanging protocol, on the four sample sequences.
  const protocol = preview.locator('[data-guide="hanging-protocol"]');
  await expect(protocol).toHaveAttribute("data-protocol", "t1-t1c-t2-flair", { timeout: 30_000 });
  const cells = protocol.locator('[data-guide="hanging-cell"]');
  await expect(cells.locator('[data-guide="hanging-cell-label"]')).toHaveText([
    "T1",
    "T1c",
    "T2",
    "FLAIR",
  ]);
  for (const cell of await cells.all()) {
    await expect(cell.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
      "data-loaded",
      "true",
      { timeout: 30_000 },
    );
  }

  // Editing the task updates the panel at once.
  // The ID typed was the one the name makes, so it follows the new name (unpublished task).
  await grade.getByRole("textbox", { name: "Name", exact: true }).first().fill("Tumour grade");
  await expect(panel.locator('[data-guide="preview-task-tumour-grade"]')).toContainText(
    "Tumour grade",
  );
  await fillRows(group(grade, "Options"), "Add", [
    ["Low grade", "low"],
    ["High grade", "high"],
    ["Not assessable", "na"],
  ]);
  await expect(panel.getByRole("radio", { name: "Not assessable" })).toBeVisible();
  const seg = await addTask(page, "Labelmap", "Tumour", "tumour");
  await expect(seg).toBeVisible();
  await expect(panel.locator('[data-guide="preview-task-tumour"]')).toBeVisible();
  await expectNoViolations(page);

  // Plugins declare their own samples: a mesh and a signal recording.
  await goToStep(page, "modalities", "Modalities");
  const teeth = await addModality(page, "Surface mesh");
  await teeth.getByRole("textbox", { name: "Display name" }).fill("Teeth");
  await teeth.getByRole("textbox", { name: "ID", exact: true }).first().fill("teeth");
  const eeg = await addModality(page, "Signals (ECG, EEG)");
  await eeg.getByRole("textbox", { name: "Display name" }).fill("EEG");
  await eeg.getByRole("textbox", { name: "ID", exact: true }).first().fill("eeg");
  // The entries are in the preview's worklist, a drawer at this width that closes on a choice.
  const entries = preview.locator('[data-guide="preview-entries"]');
  const choose = async (name: string) => {
    await preview.getByRole("button", { name: "Show the worklist" }).click();
    await entries.getByText(name, { exact: true }).click();
    await expect(entries).toBeHidden();
  };
  await choose("Teeth");
  await expect(preview.locator('[data-guide="mesh-viewer"]')).toHaveAttribute(
    "data-state",
    "ready",
    { timeout: 30_000 },
  );
  await choose("EEG");
  await expect(preview.locator('[data-guide="signal-viewer"]')).toHaveAttribute(
    "data-state",
    "ready",
    { timeout: 30_000 },
  );
  await expect(preview.locator('[data-guide="signal-viewer"]')).toContainText("of 0:10.000");

  // The preview stays open across steps (a device preference), and reads nothing of the project.
  await goToStep(page, "structure", "Data structure");
  await expect(page.locator('[data-guide="workspace-preview-shell"]')).toBeVisible();
  const projectData = fetched.filter(
    (url) =>
      /\/v1\/projects\/[^/]+\/(patients|studies|series|assets|annotations)/.test(url) ||
      url.startsWith("http://127.0.0.1:3900"),
  );
  expect(projectData).toEqual([]);
  // The samples are the app's own files, fetched when shown: the four MRI sequences.
  expect(fetched.filter((url) => /\/samples\/brain-[a-z0-9]+\.nii\.gz/.test(url))).toHaveLength(4);
});

test("the dental CBCT template, built in the wizard", async ({ browser }) => {
  const [page] = await openWizard(browser, "dental");

  await goToStep(page, "modalities", "Modalities");
  const cbct = await addModality(page, "Volumes");
  await cbct.getByRole("textbox", { name: "Display name" }).fill("CBCT");
  await cbct.getByRole("textbox", { name: "ID", exact: true }).first().fill("cbct");
  await toggle(cbct, "NIfTI", false);
  await toggle(cbct, "NRRD", false);
  await toggle(cbct, "Keep age and sex", true);
  await pick(cbct, "Default layout", "Three planes");

  await goToStep(page, "structure", "Data structure");
  await fillRows(group(page.locator("main"), "Timepoints"), "Add timepoint", [
    ["Pre-operative", "pre-op"],
    ["Post-operative", "post-op"],
  ]);
  await page.getByRole("button", { name: "Add required series" }).click();

  await goToStep(page, "tasks", "Annotation tasks");
  const canals = await addTask(page, "Labelmap", "Inferior alveolar canals", "canal-seg");
  await fillRows(group(canals, "Labels"), "Add label", [
    ["Left canal", "canal-left"],
    ["Right canal", "canal-right"],
  ]);
  await toggle(canals, "Required", true);
  const landmarks = await addTask(page, "Point", "Mental foramina", "landmarks");
  await fillRows(group(landmarks, "Labels"), "Add label", [
    ["Left mental foramen", "foramen-left"],
    ["Right mental foramen", "foramen-right"],
  ]);
  const quality = await addTask(page, "Ordinal scale", "Image quality", "quality");
  await fillRows(group(quality, "Levels, lowest first"), "Add", [
    ["Non-diagnostic", "1"],
    ["Poor", "2"],
    ["Adequate", "3"],
    ["Good", "4"],
    ["Excellent", "5"],
  ]);
  await toggle(quality, "Required", true);

  await expectDraft(page, template("dental-cbct"));

  // The steps later versions fill in pass axe too.
  for (const [step, heading] of [["guides", "Guides"]] as const) {
    await goToStep(page, step, heading);
    await expectNoViolations(page);
  }

  // The guides step shows the walkthroughs generated from the draft and previews the task panel;
  // a label guideline goes into the label's config and shows as a card in the preview.
  // Each walkthrough is a row; Preview lists its steps.
  const steps = async (tour: string) => {
    await page.locator(`[data-guide="guides-tour-preview-${tour}"]`).click();
    return page.getByRole("dialog").locator('[data-guide="guides-tour-steps"]');
  };
  const close = async () => {
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  };
  let walkthroughs = await steps("workspace");
  await expect(walkthroughs).toContainText("Segment Left canal with the brush (B).");
  await expect(walkthroughs).toContainText("Pick Left mental foramen, then click the image (P).");
  await expectNoViolations(page);
  await close();
  await expect(await steps("upload")).toContainText("CBCT: DICOM.");
  await close();
  await page
    .getByRole("textbox", { name: "Guideline for Left canal" })
    .fill("Follow the canal from the mandibular to the mental foramen.");
  await page.getByRole("tab", { name: "Task panel" }).click();
  await expect(
    page.locator('[data-guide="preview-task-canal-seg"] [data-guide="guideline-canal-left"]'),
  ).toContainText("Follow the canal from the mandibular to the mental foramen.");
  walkthroughs = await steps("workspace");
  await expect(walkthroughs).toContainText(
    "Follow the canal from the mandibular to the mental foramen.",
  );
  await close();
  await expectNoViolations(page);
  const draft = (await exported(page)) as {
    tasks: { id: string; config: { labels: { id: string; guideline?: string }[] } }[];
  };
  const canal = draft.tasks.find((task) => task.id === "canal-seg");
  expect(canal?.config.labels.find((label) => label.id === "canal-left")?.guideline).toBe(
    "Follow the canal from the mandibular to the mental foramen.",
  );
});

test("the dermatology photo template, built in the wizard", async ({ browser }) => {
  const [page] = await openWizard(browser, "derma");

  await goToStep(page, "modalities", "Modalities");
  const photo = await addModality(page, "2D images");
  await photo.getByRole("textbox", { name: "Display name" }).fill("Clinical photo");
  await photo.getByRole("textbox", { name: "ID", exact: true }).first().fill("photo");
  await toggle(photo, "DICOM", false);
  await pick(photo, "De-identification profile", "Strip metadata");
  await pick(photo, "Default layout", "One image");

  await goToStep(page, "tasks", "Annotation tasks");
  const diagnosis = await addTask(page, "Single choice", "Diagnosis", "diagnosis");
  await pick(diagnosis, "Level", "Image");
  await fillRows(group(diagnosis, "Options"), "Add", [
    ["Melanoma", "melanoma"],
    ["Nevus", "nevus"],
    ["Basal cell carcinoma", "bcc"],
    ["Squamous cell carcinoma", "scc"],
    ["Seborrhoeic keratosis", "sk"],
    ["Other", "other"],
  ]);
  await toggle(diagnosis, "Required", true);
  await fillNumber(diagnosis, "Readers per item", "3");

  const abcd = await addTask(page, "Multiple choice", "ABCD criteria", "abcd");
  await pick(abcd, "Level", "Image");
  await fillRows(group(abcd, "Options"), "Add", [
    ["Asymmetry", "asymmetry"],
    ["Irregular border", "border"],
    ["Colour variegation", "color"],
    ["Diameter > 6 mm", "diameter"],
  ]);
  // Show-if: asked only for melanoma and nevus.
  await toggle(abcd, "Show only when a condition holds", true);
  await pick(abcd, "Condition", "Is one of");
  // "Equals melanoma", the first condition offered, became "is one of: melanoma".
  await expect(abcd.getByRole("checkbox", { name: "Melanoma" })).toBeChecked();
  await toggle(abcd, "Nevus", true);

  const lesion = await addTask(page, "Box", "Lesion", "lesion");
  await pick(lesion, "Level", "Image");
  await fillRows(group(lesion, "Labels"), "Add label", [["Lesion", "lesion"]]);

  const notes = await addTask(page, "Free text", "Notes", "notes");
  await pick(notes, "Level", "Image");
  await toggle(notes, "Several lines", true);

  await expectDraft(page, template("dermatology-photo"));
});

test("the forms-only template, built in the wizard", async ({ browser }) => {
  const [page] = await openWizard(browser, "forms");

  await goToStep(page, "modalities", "Modalities");
  await addModality(page, "Forms only");

  await goToStep(page, "structure", "Data structure");
  await fillRows(group(page.locator("main"), "Timepoints"), "Add timepoint", [
    ["Enrolment", "enrolment"],
    ["6 months", "month-6"],
  ]);
  const age = await addField(page, "Number", "Age", "age");
  await age.getByRole("textbox", { name: "Unit" }).fill("a");
  await fillNumber(age, "Minimum", "18");
  await fillNumber(age, "Maximum", "120");
  await toggle(age, "Whole numbers only", true);
  await toggle(age, "Required", true);
  const smoker = await addField(page, "Yes or no", "Smoker", "smoker");
  await toggle(smoker, "Required", true);
  const packs = await addField(page, "Number", "Pack-years", "pack-years");
  await fillNumber(packs, "Minimum", "0");
  await toggle(packs, "Show only when a condition holds", true);
  await pick(packs, "Answer of", "Smoker");
  await expect(packs.getByRole("button", { name: /Value$/ })).toContainText("Yes");
  // The preview follows the condition.
  const preview = page.locator('[data-guide="wizard-form-preview"]');
  await expect(preview.getByRole("textbox", { name: "Pack-years" })).toBeHidden();
  await preview.getByRole("radio", { name: "Yes" }).click();
  await expect(preview.getByRole("textbox", { name: "Pack-years" })).toBeVisible();

  await goToStep(page, "tasks", "Annotation tasks");
  const symptoms = await addTask(page, "Multiple choice", "Symptoms", "symptoms");
  await pick(symptoms, "Level", "Study");
  await fillRows(group(symptoms, "Options"), "Add", [
    ["Cough", "cough"],
    ["Dyspnoea", "dyspnoea"],
    ["Fatigue", "fatigue"],
    ["Fever", "fever"],
  ]);
  const qol = await addTask(page, "Ordinal scale", "Quality of life", "qol");
  await pick(qol, "Level", "Study");
  await fillRows(group(qol, "Levels, lowest first"), "Add", [
    ["Very poor", "1"],
    ["Poor", "2"],
    ["Fair", "3"],
    ["Good", "4"],
    ["Very good", "5"],
  ]);
  await toggle(qol, "Required", true);
  const comments = await addTask(page, "Free text", "Comments", "comments");
  await pick(comments, "Level", "Study");
  await toggle(comments, "Several lines", true);
  await fillNumber(comments, "Maximum length", "2000");

  await expectDraft(page, template("forms-only"));
});

test("with the switch on, names are published encrypted and members read them", async ({
  browser,
}) => {
  const [page, project] = await openWizard(browser, "encrypted");
  await page.getByRole("button", { name: "Start from a template" }).click();
  await page.getByRole("menuitem", { name: "Dermatology photo classification" }).click();
  await toggle(page.locator("main"), "Encrypt names and guidelines", true);
  // The first version needs a site.
  await page.getByRole("textbox", { name: "New site" }).fill("Modena");
  await page.getByRole("button", { name: "Add site" }).click();
  await expect(page.locator('[data-guide="wizard-site"]')).toHaveText("Modena");

  await goToStep(page, "keys", "Declarations and encryption");
  for (const name of [/only properly anonymized data/, /nobody can recover the data/]) {
    await page.getByText(name).click();
  }
  await page.getByRole("button", { name: "Record declarations" }).click();
  await page.locator('[data-guide="project-key-create"]').click();
  await expect(page.locator('[data-guide="project-keyed"]')).toBeVisible();

  await goToStep(page, "review", "Review and publish");
  await expect(page.locator('[data-guide="wizard-summary"]')).toContainText(
    "Names and guidelinesEncrypted",
  );
  await page.getByRole("button", { name: "Publish version 1" }).click();
  await expect(page.locator('[data-guide="manifest-published"]')).toBeVisible();

  // The server holds EncryptedText under epoch 1 for every name; IDs stay plaintext.
  const response = await page.request.get(`/v1/projects/${project.id}/manifests/1`);
  const published = JSON.parse(((await response.json()) as { manifest: string }).manifest) as {
    modalities: { id: string; name: unknown }[];
    tasks: { id: string; name: unknown; config: { options?: { id: string; name: unknown }[] } }[];
  };
  const encrypted = { enc: expect.any(String), id: expect.any(String), epoch: 1 };
  expect(published.modalities[0]).toMatchObject({ id: "photo", name: encrypted });
  expect(published.tasks[0]).toMatchObject({ id: "diagnosis", name: encrypted });
  expect(published.tasks[0]?.config.options?.[0]).toMatchObject({
    id: "melanoma",
    name: encrypted,
  });
  expect(JSON.stringify(published)).not.toContain("Melanoma");

  // A member's app decrypts them: after a reload, the read-only steps show the names.
  await page.reload();
  await goToStep(page, "tasks", "Annotation tasks");
  const diagnosis = page.locator('[data-guide="task-0"]');
  await expect(diagnosis.getByRole("heading", { name: "Diagnosis" })).toBeVisible();
  await expect(diagnosis.getByRole("textbox", { name: "Name", exact: true }).nth(1)).toHaveValue(
    "Melanoma",
  );
  await expect(
    diagnosis.getByRole("textbox", { name: "Name", exact: true }).first(),
  ).toBeDisabled();
  await goToStep(page, "basics", "Basics");
  await expect(page.getByRole("checkbox", { name: /Encrypt names/ })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Encrypt names/ })).toBeDisabled();
  await expectNoViolations(page);
});
