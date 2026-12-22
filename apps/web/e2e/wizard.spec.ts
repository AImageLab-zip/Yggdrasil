import { readFileSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { parse, stringify } from "yaml";
import { STEPS } from "../src/wizard/steps.ts";
import { expectNoViolations } from "./axe.ts";
import { FreshProject } from "./fresh.ts";
import {
  downloadSettings,
  expectNoNestedScroll,
  expectNoSidewaysScroll,
  openFullEditor,
  setUpKeys,
  signInWithOtp,
  uniqueEmail,
  unlockWithDeviceKey,
} from "./helpers.ts";

// The setup wizard (spec §11) on fresh project shells (`FreshProject.createShell`): every person
// has a browser context of their own.

const root = new URL("../../..", import.meta.url).pathname;
const templateText = (id: string) => readFileSync(`${root}specs/templates/${id}.json`, "utf8");

async function newPage(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

/** The shell's admin on a trusted browser, in the wizard. */
async function openWizard(browser: Browser, project: FreshProject): Promise<Page> {
  const page = await newPage(browser);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  const card = page.locator('[data-guide="project-card"]').filter({ hasText: project.title });
  await card.locator('[data-guide="project-setup"]').click();
  await expect(page.getByRole("heading", { name: `Set up ${project.title}` })).toBeVisible();
  await openFullEditor(page);
  return page;
}

async function goToStep(page: Page, step: string, heading: string): Promise<void> {
  await page.locator(`[data-guide="wizard-step-${step}"]`).click();
  await expect(page.getByRole("heading", { level: 2, name: heading })).toBeVisible();
}

/** Downloads the draft from the header's "Download settings file". */
async function exportAs(page: Page, format: "YAML" | "JSON (exact)"): Promise<Buffer> {
  return Buffer.from(await downloadSettings(page, format));
}

const memberRow = (page: Page, email: string) =>
  page
    .getByRole("grid", { name: "People in the project" })
    .getByRole("row")
    .filter({ hasText: email });

test("a shell becomes an active project with a signed first manifest", async ({ browser }) => {
  const project = await FreshProject.createShell("wizard");
  const page = await openWizard(browser, project);
  await expect(page.locator('[data-guide="project-status"]')).toHaveText("New");

  // Basics: a starter template, then the settings and a site.
  await page.getByRole("button", { name: "Start from a template" }).click();
  await page.getByRole("menuitem", { name: "Clinical forms only" }).click();
  await page.getByRole("textbox", { name: "Retention period (months)" }).fill("120");
  await page.getByRole("textbox", { name: "Retention period (months)" }).press("Tab");
  await page.getByRole("textbox", { name: "Ethics approval reference" }).fill("CE 2026/42");
  await page.getByRole("textbox", { name: "New site" }).fill("Bologna");
  await page.getByRole("button", { name: "Add site" }).click();
  await expect(page.locator('[data-guide="wizard-site"]')).toHaveText("Bologna");
  // The pseudonym pattern previews the first code at the first site; a refused one says why.
  const preview = page.locator('[data-guide="wizard-pseudonym-preview"]');
  await expect(preview).toHaveText("First pseudonym at Bologna: BOLOGNA-0001");
  const pattern = page.getByRole("textbox", { name: "Pseudonym pattern" });
  await pattern.fill("{site}-0001");
  await expect(page.getByText("Use exactly one counter: {n} or {n:4}.")).toBeVisible();
  await pattern.fill("STUDY-{site}-{n:3}");
  await expect(preview).toHaveText("First pseudonym at Bologna: STUDY-BOLOGNA-001");
  // The protocol is encrypted: it waits for the project key.
  await expect(page.locator('[data-guide="wizard-private"]')).toContainText("Needs encryption on");
  await expectNoViolations(page);

  // Declarations, then the key.
  await goToStep(page, "keys", "Declarations and encryption");
  const create = page.locator('[data-guide="project-key-create"]');
  await expect(create).toBeDisabled();
  // React Aria checkboxes: the label takes the click for the visually hidden input.
  for (const name of [/only properly anonymized data/, /nobody can recover the data/]) {
    await page.getByText(name).click();
    await expect(page.getByRole("checkbox", { name })).toBeChecked();
  }
  await expectNoViolations(page);
  await page.getByRole("button", { name: "Record declarations" }).click();
  await expect(page.locator('[data-guide="declarations-recorded"]')).toContainText(
    "Declarations recorded by you",
  );
  // Server-managed keys are the default; this project is end-to-end encrypted.
  await page.getByText(/Only members' devices read the data/).click();
  await create.click();
  await expect(page.locator('[data-guide="project-keyed"]')).toHaveText("Encryption is on.");
  await expect(page.locator('[data-guide="project-status"]')).toHaveText("Setting up");

  // Now the protocol can be written, encrypted under epoch 1.
  await goToStep(page, "basics", "Basics");
  const protocol = page.locator('[data-guide="wizard-protocol"]');
  await protocol.getByRole("textbox", { name: "Protocol" }).fill("Enrol adults with COPD.");
  // It saves as it is typed: there is no Save button.
  await expect(protocol.getByRole("button", { name: "Save" })).toHaveCount(0);
  await expect(
    page.locator('[data-guide="wizard-private"] [data-guide="autosave-state"]'),
  ).toHaveText("All changes saved.", { timeout: 15_000 });

  // Members: a second admin, admitted by this admin's app once they have keys.
  await goToStep(page, "members", "People");
  await expect(page.locator('[data-guide="two-admins"]')).toContainText("(1 now)");
  const email = uniqueEmail("second-admin");
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Invite people" });
  await dialog.getByRole("textbox", { name: "Email" }).fill(email);
  await dialog.getByRole("button", { name: /Role$/ }).click();
  await page.getByRole("option", { name: "Admin" }).click();
  await dialog.getByRole("button", { name: "Send invitation" }).click();
  await expect(dialog).toBeHidden();
  await expect(memberRow(page, email)).toContainText("Invited");
  await expectNoViolations(page);

  const second = await newPage(browser);
  await signInWithOtp(second, email);
  await setUpKeys(second);
  await expect(
    second.locator('[data-guide="invitation"]').filter({ hasText: project.title }),
  ).toContainText("Waiting for access");

  await page.reload();
  await expect(memberRow(page, email)).toContainText("Has access");
  await expect(page.locator('[data-guide="wizard-active"]')).toBeVisible();
  await expect(page.locator('[data-guide="project-status"]')).toHaveText("Active");

  // Every step fits the window: nothing scrolls sideways, and no scroller sits in another.
  for (const [width, height] of [
    [1280, 800],
    [1440, 900],
  ] as const) {
    await page.setViewportSize({ width, height });
    for (const step of STEPS) {
      await page.locator(`[data-guide="wizard-step-${step}"]`).click();
      await expect(
        page.locator(`section[aria-labelledby="wizard-step-title"][data-guide="wizard-${step}"]`),
      ).toBeVisible();
      await expectNoSidewaysScroll(page);
      await expectNoNestedScroll(page);
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 });

  // Review and publish: the draft's exact bytes become version 1.
  await goToStep(page, "review", "Review and publish");
  await expect(page.locator('[data-guide="wizard-problems"]')).toContainText("No problems found");
  const forms = JSON.parse(templateText("forms-only")) as Record<string, unknown>;
  const expected = `${JSON.stringify(
    {
      manifestVersion: 1,
      settings: {
        retentionMonths: 120,
        ethicsReference: "CE 2026/42",
        pseudonymPattern: "STUDY-{site}-{n:3}",
      },
      modalities: forms.modalities,
      structure: forms.structure,
      tasks: forms.tasks,
    },
    null,
    2,
  )}\n`;
  // No settings text on screen: the downloaded file is the draft.
  await expect(page.locator('[data-guide="manifest-json"]')).toHaveCount(0);
  expect(await downloadSettings(page)).toBe(expected);
  await expectNoViolations(page);
  await page.getByRole("button", { name: "Publish version 1" }).click();
  await expect(page.locator('[data-guide="manifest-published"]')).toHaveText(
    "Version 1 is live and published.",
  );
  await expect(page.locator('[data-guide="manifest-next"]')).toBeVisible();
  const published = await page.request.get(`/v1/projects/${project.id}/manifests/1`);
  expect(((await published.json()) as { manifest: string }).manifest).toBe(expected);

  // The declarations are in the audit chain: the API's, never shown to the admin.
  const audit = (await (await page.request.get(`/v1/projects/${project.id}/audit`)).json()) as {
    action: string;
  }[];
  expect(audit.some((event) => event.action === "project.declare")).toBe(true);
  await expect(page.locator('[data-guide="project-key-changes"]')).toHaveCount(0);
});

test("server-managed keys are the default, for good, and say so", async ({ browser }) => {
  const project = await FreshProject.createShell("open");
  const page = await openWizard(browser, project);
  await goToStep(page, "keys", "Declarations and encryption");
  for (const name of [/only properly anonymized data/, /nobody can recover the data/]) {
    await page.getByText(name).click();
  }
  await page.getByRole("button", { name: "Record declarations" }).click();
  // Server-managed keys by default (owner decision, 28 Nov 2026); the card takes the click for
  // the visually hidden input, and the button names the outcome.
  const open = /Server-managed keys/;
  const e2e = /End-to-end encrypted/;
  await expect(page.getByRole("radio", { name: open })).toBeChecked();
  await page.getByText(/Only members' devices read the data/).click();
  await expect(page.getByRole("radio", { name: e2e })).toBeChecked();
  await expect(page.getByRole("button", { name: "Turn on end-to-end encryption" })).toBeVisible();
  await page.getByText(/For your lab's own work/).click();
  await expect(page.getByRole("radio", { name: open })).toBeChecked();
  await expectNoViolations(page);
  await page.getByRole("button", { name: "Turn on server-managed keys" }).click();
  await expect(page.locator('[data-guide="project-keyed"]')).toBeVisible();
  await expect(page.locator('[data-guide="project-open"]')).toContainText(
    "Server-managed keys: the server can read the data.",
  );
  await expect(page.getByRole("radio", { name: open })).toHaveCount(0);
  await expect(page.locator('[data-guide="project-encryption"]')).toHaveText("Server encrypted");
  await expectNoViolations(page);
  // The choice is the signed log's: an escrow record before epoch 1, and the server's signing
  // key, with which it admits invitees itself (YGG1 1.11).
  const log = (await (await page.request.get(`/v1/projects/${project.id}/log`)).json()) as {
    type: string;
  }[];
  expect(log.map((entry) => entry.type)).toEqual(["genesis", "escrow", "escrow-signer", "epoch"]);
  const read = (await (await page.request.get(`/v1/projects/${project.id}`)).json()) as {
    open: boolean;
    demo: boolean;
    status: string;
  };
  expect(read.open).toBe(true);
  expect(read.demo).toBe(false);
  // The server's escrow keeps the key, so its one admin is enough: active once keyed.
  expect(read.status).toBe("active");
  // An open project may become a demo project (spec §9), applied as it is ticked.
  const demo = /Demo: anyone with a demo account/;
  await expect(page.getByRole("checkbox", { name: demo })).not.toBeChecked();
  await page.getByText(demo).click();
  await expect(page.getByRole("checkbox", { name: demo })).toBeChecked();
  await expect
    .poll(
      async () =>
        ((await (await page.request.get(`/v1/projects/${project.id}`)).json()) as { demo: boolean })
          .demo,
    )
    .toBe(true);
});

test("the first version needs a site; ethics and tasks are warnings; upload explains a missing site", async ({
  browser,
}) => {
  const project = await FreshProject.createShell("sites");
  const page = await openWizard(browser, project);
  await page.getByRole("button", { name: "Start from a template" }).click();
  await page.getByRole("menuitem", { name: "Clinical forms only" }).click();
  // Basics counts the missing site.
  await expect(page.locator('[data-guide="wizard-step-basics"]')).toContainText(/Basics1 /);
  await goToStep(page, "keys", "Declarations and encryption");
  for (const name of [/only properly anonymized data/, /nobody can recover the data/]) {
    await page.getByText(name).click();
  }
  await page.getByRole("button", { name: "Record declarations" }).click();
  await page.locator('[data-guide="project-key-create"]').click();
  await expect(page.locator('[data-guide="project-keyed"]')).toBeVisible();

  await goToStep(page, "review", "Review and publish");
  await expect(page.locator('[data-guide="wizard-site-needed"]')).toContainText(
    "Add at least one site",
  );
  await expect(page.locator('[data-guide="wizard-warnings"]')).toContainText(
    "No ethics approval reference",
  );
  await expect(page.getByRole("button", { name: "Publish version 1" })).toBeDisabled();
  await expectNoViolations(page);
  await page.locator('[data-guide="wizard-site-needed"]').getByRole("link").click();
  // The section's longer explanation is behind its "?" button.
  await page
    .locator('[data-guide="wizard-sites"]')
    .getByRole("button", { name: "About Sites" })
    .click();
  await expect(page.getByRole("dialog", { name: "Sites" })).toContainText("need no new manifest");
  await page.keyboard.press("Escape");
  await page.getByRole("textbox", { name: "New site" }).fill("Modena");
  await page.getByRole("button", { name: "Add site" }).click();
  await expect(page.locator('[data-guide="wizard-site"]')).toHaveText("Modena");
  await goToStep(page, "review", "Review and publish");
  await expect(page.locator('[data-guide="wizard-site-needed"]')).toHaveCount(0);
  // Warnings do not block publishing.
  await expect(page.getByRole("button", { name: "Publish version 1" })).toBeEnabled();

  // An active project whose only site is gone: the upload page says why and where to add one.
  const { project: active, sites } = await FreshProject.createActive(
    "no-sites",
    templateText("forms-only"),
    ["Gone"],
  );
  const deleted = await active.admin.session.api.DELETE(
    "/v1/projects/{project_id}/sites/{site_id}",
    { params: { path: { project_id: active.id, site_id: sites.get("Gone") ?? "" } } },
  );
  expect(deleted.response.status).toBe(204);
  const admin = await newPage(browser);
  await signInWithOtp(admin, active.admin.email);
  await unlockWithDeviceKey(admin, active.admin.device);
  await admin.goto(`/projects/${active.id}/upload`);
  await expect(admin.locator('[data-guide="upload-no-sites"]')).toContainText("No sites yet");
  await admin.getByRole("link", { name: "Add a site in Basics" }).click();
  await expect(admin.locator('[data-guide="wizard-sites"]')).toBeVisible();
});

test("the wizard shows a problem once its field is left, in plain words, and all at Review", async ({
  browser,
}) => {
  const project = await FreshProject.createShell("touched");
  const page = await openWizard(browser, project);
  const problems = page.locator('[data-guide="manifest-problems"]');
  // An empty draft lacks a modality: the step list counts it, nothing reads as an error.
  await expect(page.locator('[data-guide="wizard-step-modalities-todo"]')).toHaveText("1 to do");
  await goToStep(page, "modalities", "Modalities");
  await expect(problems).toHaveCount(0);

  // A new timepoint shows nothing until it is left.
  await goToStep(page, "structure", "Data structure");
  const timepoints = page.locator('[data-guide="wizard-timepoints"]');
  await timepoints.getByRole("button", { name: "Add timepoint" }).click();
  await expect(problems).toHaveCount(0);
  await page.getByRole("heading", { level: 2, name: "Data structure" }).click();
  await expect(timepoints.locator('[data-guide="manifest-problems"]')).toHaveText(
    "Timepoint 1Give this timepoint a name.",
  );
  await expect(page.locator("#content")).not.toContainText("/structure");

  // Review lists everything in words, and the steps then show it all.
  await goToStep(page, "review", "Review and publish");
  await expect(page.locator('[data-guide="wizard-problems"]')).toContainText(
    "Add at least one modality.",
  );
  await expect(page.locator('[data-guide="wizard-problems"]')).not.toContainText("schema");
  await goToStep(page, "modalities", "Modalities");
  await expect(problems).toContainText("Add at least one modality.");
});

test("modalities: a list beside the selected one, the catalog behind Add modality", async ({
  browser,
}) => {
  const project = await FreshProject.createShell("columns");
  const page = await openWizard(browser, project);
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToStep(page, "modalities", "Modalities");
  const entries = page.locator('[data-guide="wizard-modality-entries"]');
  const rows = entries.locator('[data-guide^="modality-row-"]');
  // With no modality yet the catalog is on the step.
  await page.getByRole("button", { name: "Add Volumes" }).click();
  await expect(rows).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Add 2D images" })).toHaveCount(0);
  // Then behind "Add modality"; the one added is selected.
  await page.getByRole("button", { name: "Add modality" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Add 2D images" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(rows).toHaveCount(2);
  await expect(entries.locator('[data-guide="modality-entry-1"]')).toBeVisible();
  await expect(entries.locator('[data-guide="modality-entry-0"]')).toHaveCount(0);
  // The list sits beside the editor on wide screens; the selection is in the address.
  const [list, editor] = [
    await rows.first().boundingBox(),
    await entries.locator('[data-guide="modality-entry-1"]').boundingBox(),
  ];
  expect((editor?.x ?? 0) > (list?.x ?? 0) + (list?.width ?? 0) - 1).toBe(true);
  await rows.first().click();
  await expect(entries.locator('[data-guide="modality-entry-0"]')).toBeVisible();
  await expect(page).toHaveURL(/item=modalities\.0/);
  await page.reload();
  await expect(entries.locator('[data-guide="modality-entry-0"]')).toBeVisible();
  await expectNoViolations(page);

  // On a tablet they stack, the list first.
  await page.setViewportSize({ width: 700, height: 900 });
  const [narrow, stacked] = [
    await rows.last().boundingBox(),
    await entries.locator('[data-guide="modality-entry-0"]').boundingBox(),
  ];
  expect((stacked?.y ?? 0) >= (narrow?.y ?? 0) + (narrow?.height ?? 0)).toBe(true);

  // On a phone, Settings is for a wider screen: one plain line instead of the editor.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('[data-guide="wider-screen"]')).toHaveText("Open on a wider screen");
  await expect(entries).toHaveCount(0);
  await expectNoViolations(page);
  // The overview reads on a phone, without the setup it would start.
  await page.locator('[data-guide="nav-menu"]').click();
  await page.getByRole("dialog").getByRole("link", { name: "Overview" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator('[data-guide="wider-screen"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="project-setup"]')).toHaveCount(0);
  await expect(page.locator('[data-guide="activation-checklist"]')).toHaveCount(0);
});

test("tasks: each type says what it records, and example tasks start from the templates", async ({
  browser,
}) => {
  const project = await FreshProject.createShell("task-help");
  const page = await openWizard(browser, project);
  await goToStep(page, "tasks", "Annotation tasks");
  const adder = page.locator('[data-guide="add-task"]');
  await adder.getByRole("button", { name: /Task type$/ }).click();
  await page.getByRole("option", { name: "Ordinal scale", exact: true }).click();
  await expect(page.locator('[data-guide="add-task-help"]')).toContainText(
    "One level of an ordered scale",
  );
  await expect(page.locator('[data-guide="add-task-help"]')).toContainText("For example: Likert");

  await page.getByRole("button", { name: "Start from an example" }).click();
  await page
    .getByRole("menuitem", { name: /\(Dermatology photo classification\)$/ })
    .first()
    .click();
  const card = page.locator('[data-guide="task-0"]');
  await expect(card.getByRole("textbox", { name: "Name" }).first()).toHaveValue("Diagnosis");
  await expect(card.locator('[data-guide="task-type-help"]')).toContainText("For example:");

  // Research options: a confidence task joins after the task, bound like it.
  await card.locator('[data-guide="task-confidence"]').click();
  await expect(page.locator('[data-guide^="task-row-"]')).toHaveCount(2);
  await page.locator('[data-guide="task-row-1"]').click();
  const rating = page.locator('[data-guide="task-1"]');
  await expect(rating.locator('[data-guide="task-confidence-of"]')).toContainText(
    "Confidence in Diagnosis",
  );
  await expect(rating.getByRole("textbox", { name: "Name" }).first()).toHaveValue(
    "Confidence: Diagnosis",
  );
  await page.locator('[data-guide="task-row-0"]').click();
  await card.locator('[data-guide="task-random-assist"]').click();
  await expect(card.getByRole("textbox", { name: "Items with AI help (%)" })).toHaveValue("50");
  await card.locator('[data-guide="task-known-answers"]').click();
  await expectNoViolations(page);
  // Off again, the confidence task goes.
  await card.locator('[data-guide="task-confidence"]').click();
  await expect(page.locator('[data-guide^="task-row-"]')).toHaveCount(1);
});

test("the project home lists what activation still needs, until the project is active", async ({
  browser,
}) => {
  const project = await FreshProject.createShell("activation");
  const page = await openWizard(browser, project);
  await page.goto(`/projects/${project.id}`);
  const checklist = page.locator('[data-guide="activation-checklist"]');
  await expect(checklist).toBeVisible();
  for (const item of ["manifest", "site", "keys", "admin"]) {
    await expect(checklist.locator(`[data-guide="activation-${item}"]`)).toContainText("To do");
  }
  await expectNoViolations(page);
  await checklist.getByRole("link", { name: "Invite a second admin" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "People" })).toBeVisible();

  // An active project has no checklist.
  const { project: active } = await FreshProject.createActive(
    "activated",
    templateText("forms-only"),
    ["Modena"],
  );
  const admin = await newPage(browser);
  await signInWithOtp(admin, active.admin.email);
  await unlockWithDeviceKey(admin, active.admin.device);
  await admin.goto(`/projects/${active.id}`);
  await expect(admin.getByRole("heading", { level: 1, name: active.title })).toBeVisible();
  await expect(admin.locator('[data-guide="activation-checklist"]')).toHaveCount(0);
});

test("an imported manifest validates and exports byte for byte", async ({ browser }) => {
  const project = await FreshProject.createShell("template");
  const page = await openWizard(browser, project);
  const fileInput = page.locator('input[type="file"]');

  // Not a valid manifest: refused, and the draft stays as it was.
  await fileInput.setInputFiles({
    name: "broken.json",
    mimeType: "application/json",
    buffer: Buffer.from('{"manifestVersion": 1}'),
  });
  const refusal = page.getByRole("alertdialog");
  await expect(refusal).toContainText("Not imported: the file is not a valid manifest.");
  await refusal.getByRole("button", { name: "Close" }).click();
  // A file that is no manifest at all is named once, without a list of fields.
  await fileInput.setInputFiles({
    name: "other.json",
    mimeType: "application/json",
    buffer: Buffer.from('{"hello": "world"}'),
  });
  await expect(refusal).toHaveText(/this file is not a project manifest/);
  await refusal.getByRole("button", { name: "Close" }).click();

  // Tabs, no final newline and non-ASCII text survive the round trip.
  const template = JSON.parse(templateText("dental-cbct")) as {
    modalities: { name?: string }[];
  };
  const first = template.modalities[0];
  if (first) first.name = "CBCT — arcata dentale";
  const text = JSON.stringify(template, null, "\t");
  await fileInput.setInputFiles({
    name: "dental.json",
    mimeType: "application/json",
    buffer: Buffer.from(text),
  });
  await expect(page.getByText("Manifest imported into the draft")).toBeVisible();

  const exported = () => exportAs(page, "JSON (exact)");
  expect((await exported()).equals(Buffer.from(text))).toBe(true);

  // The draft is resumable: after a reload it is still there, unchanged.
  await page.reload();
  await expect(page.getByRole("heading", { name: `Set up ${project.title}` })).toBeVisible();
  await goToStep(page, "review", "Review and publish");
  expect((await exported()).equals(Buffer.from(text))).toBe(true);

  // YAML imports as well, and exports as YAML holding the same manifest.
  const forms = JSON.parse(templateText("forms-only")) as unknown;
  await fileInput.setInputFiles({
    name: "forms.yaml",
    mimeType: "application/yaml",
    buffer: Buffer.from(stringify(forms)),
  });
  // It would replace a draft with content: asked first, and Undo is offered after.
  const replace = page.getByRole("alertdialog", { name: "Replace the draft?" });
  await replace.getByRole("button", { name: "Cancel" }).click();
  expect(await downloadSettings(page)).toBe(text);
  await fileInput.setInputFiles({
    name: "forms.yaml",
    mimeType: "application/yaml",
    buffer: Buffer.from(stringify(forms)),
  });
  await replace.getByRole("button", { name: "Replace" }).click();
  await expect.poll(async () => JSON.parse(await downloadSettings(page))).toEqual(forms);
  expect(parse((await exportAs(page, "YAML")).toString("utf8"))).toEqual(forms);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => downloadSettings(page)).toBe(text);
});

test("once the project has a key, the draft continues in another browser", async ({ browser }) => {
  const project = await FreshProject.create("server-draft");
  const first = await openWizard(browser, project);
  await goToStep(first, "structure", "Data structure");
  const saved = first.waitForResponse(
    (response) =>
      response.url().endsWith(`/v1/projects/${project.id}/setup-draft`) &&
      response.request().method() === "PUT" &&
      response.ok(),
  );
  const timepoints = first.locator('[data-guide="wizard-timepoints"]');
  await timepoints.getByRole("button", { name: "Add timepoint" }).click();
  await timepoints.getByRole("textbox", { name: "Name", exact: true }).fill("Baseline");
  await saved;
  // Nothing in the header explains where it is kept.
  await expect(first.locator('[data-guide="wizard-draft-here"]')).toHaveText("Draft");

  const second = await openWizard(browser, project);
  await goToStep(second, "structure", "Data structure");
  await expect(
    second
      .locator('[data-guide="wizard-timepoints"]')
      .getByRole("textbox", { name: "Name", exact: true }),
  ).toHaveValue("Baseline");
});

test("a shell shows its setup and members only; other pages say to finish setup first", async ({
  browser,
}) => {
  const project = await FreshProject.createShell("setup-first");
  const page = await openWizard(browser, project);
  await page.goto(`/projects/${project.id}`);
  await expect(page.getByRole("heading", { level: 1, name: project.title })).toBeVisible();
  await expect(page.locator('[data-guide="project-setup"]')).toBeVisible();
  await expect(page.locator('[data-guide="project-members"]')).toBeVisible();
  for (const anchor of ["export", "snapshots", "workspace", "upload", "processors"]) {
    await expect(page.locator(`[data-guide="project-${anchor}"]`)).toHaveCount(0);
  }
  for (const path of ["export", "workspace", "upload", "statistics"]) {
    await page.goto(`/projects/${project.id}/${path}`);
    await expect(page.locator('[data-guide="setup-first"] h1')).toContainText("once");
    await expect(page.locator('[data-guide="activation-checklist"]')).toBeVisible();
    await expect(page.getByText("log was not verified")).toHaveCount(0);
  }
  await page.goto(`/projects/${project.id}/upload`);
  await expect(
    page.getByRole("heading", { name: "Upload opens once the project is set up" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Set up the project" }).click();
  await expect(page.getByRole("heading", { name: `Set up ${project.title}` })).toBeVisible();
  await page.goto(`/projects/${project.id}/members`);
  await expect(page.getByRole("grid", { name: "People in the project" })).toBeVisible();
  await expect(page.getByText("log was not verified")).toHaveCount(0);
  await expectNoViolations(page);
});
