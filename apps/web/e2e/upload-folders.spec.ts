/**
 * New patients go straight into folders (spec §6, §7): shared among the folders with readers on
 * the Upload page, into the folders the files came in, or into one named on the command line.
 * Then dividing goes on after a failure, and a folder's last reader does not become a viewer
 * without a word.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { ok } from "../../../scripts/seed/client.ts";
import { photoPng } from "../../../scripts/seed/synthetic.ts";
import { expectNoViolations } from "./axe.ts";
import { Account, FreshProject } from "./fresh.ts";
import { signInWithDevice, uniqueEmail } from "./helpers.ts";
import { loginYgg, Ygg } from "./ygg.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      name: "Photo",
      formats: ["png"],
      deid: { profile: "strip-metadata" },
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [],
});

let drawn = 0;

/** `paths` under `root`, each a picture of its own. */
function pictures(root: string, paths: readonly string[]): string {
  for (const path of paths) {
    const file = join(root, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, photoPng(64 + drawn++, 48));
  }
  return root;
}

async function chooseFolder(page: Page, root: string) {
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="upload-choose-folder"]').click();
  await (await chooser).setFiles(root);
}

test("new patients go into folders, from the page and the command line", async ({
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  const { project } = await FreshProject.createActive("upfold", MANIFEST, ["Modena"]);
  const anna = await Account.create(uniqueEmail("anna"));
  const marco = await Account.create(uniqueEmail("marco"));
  await project.admit(anna, "annotator");
  await project.admit(marco, "annotator");
  const { api } = project.admin.session;
  const path = { project_id: project.id };
  /** Patients per folder, in the folders' order, and in none. */
  const sizes = async () => {
    const { items, noFolder } = ok(
      await api.GET("/v1/projects/{project_id}/folders", { params: { path } }),
      "the folders",
    );
    return [...items.map(({ patients }) => patients), noFolder.patients];
  };

  await signInWithDevice(page, project.admin.email, project.admin.device);
  await page.goto(`/projects/${project.id}/upload`);

  // No folders yet: the choice is an admin's, under More options.
  await expect(page.locator('[data-guide="upload-drop"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-guide="upload-folder"]')).toBeHidden();
  await page.locator('[data-guide="upload-options"] summary').click();
  await page.locator('[data-guide="upload-folder"]').getByRole("button").click();
  await page.getByRole("option", { name: "New folder" }).click();
  await expect(page.locator('[data-guide="upload-folder-name"] input')).toHaveValue("Batch 1");
  await expectNoViolations(page);
  await chooseFolder(page, pictures(testInfo.outputPath("one"), ["N-1/a.png"]));
  const status = page.locator('[data-guide="upload-status"]');
  await expect(status).toHaveAttribute("data-phase", "done", { timeout: 60_000 });
  const result = page.locator('[data-guide="upload-folders"]');
  await expect(result).toHaveText("Batch 1: 1 patient");
  expect(await sizes()).toEqual([1, 0]);

  // Shared among the folders with readers: Batch 1 has none.
  await project.folder("Anna", [anna], []);
  await project.folder("Marco", [marco], []);
  await page.reload();
  await page.locator('[data-guide="upload-folder"]').getByRole("button").click();
  await page.getByRole("option", { name: "Share evenly among the folders" }).click();
  await expectNoViolations(page);
  const four = ["S-1/a.png", "S-2/a.png", "S-3/a.png", "S-4/a.png"];
  await chooseFolder(page, pictures(testInfo.outputPath("shared"), four));
  await expect(status).toHaveAttribute("data-phase", "done", { timeout: 60_000 });
  await expect(result).toHaveText("Anna: 2 patientsMarco: 2 patients");
  expect(await sizes()).toEqual([1, 2, 2, 0]);
  await expect(page.locator('[data-guide="upload-own-folders"]')).toHaveCount(0);

  // The files' own folders: offered, not done unless asked. "Anna" exists already.
  await page.reload();
  const own = ["Anna/O-1/a.png", "Anna/O-2/a.png", "Third year/O-3/a.png"];
  await chooseFolder(page, pictures(testInfo.outputPath("own"), own));
  await expect(status).toHaveAttribute("data-phase", "done", { timeout: 60_000 });
  expect(await sizes()).toEqual([1, 2, 2, 3]);
  const offer = page.locator('[data-guide="upload-own-folders"]');
  await expect(offer).toContainText("Anna, Third year");
  await expect(offer).toContainText("None may be a patient's name.");
  await expectNoViolations(page);
  await offer.getByRole("button", { name: "Use my folders" }).click();
  await expect(result).toHaveText("Anna: 2 patientsThird year: 1 patient", { timeout: 30_000 });
  await expect(offer).toHaveCount(0);
  expect(await sizes()).toEqual([1, 4, 2, 1, 0]);

  // The command line: an admin's makes a missing folder, an annotator's says which there are.
  const configDir = testInfo.outputPath("config");
  await loginYgg(project.admin.email, configDir);
  const folder = pictures(testInfo.outputPath("cli"), ["C-1/a.png", "C-2/a.png"]);
  const mapping = testInfo.outputPath("mapping.csv");
  const args = ["upload", folder, "--project", project.id, "--mapping", mapping];
  const upload = (...extra: string[]) =>
    new Ygg([...args, "--assign", "CLI-", ...extra], configDir);
  const dry = upload("--folder", "Night shift", "--dry-run");
  expect(await dry.code(), dry.text).toBe(0);
  expect(dry.text).toContain("Folder Night shift (new): 2 new patients.");
  expect(await sizes()).toEqual([1, 4, 2, 1, 0]);
  const sent = upload("--folder", "Night shift");
  expect(await sent.code(), sent.text).toBe(0);
  expect(await sizes()).toEqual([1, 4, 2, 1, 2, 0]);
  const again = upload("--folder", "Marco");
  expect(await again.code(), again.text).toBe(0);
  expect(again.text).toContain("2 patients already in the project stay where they are.");
  expect(await sizes()).toEqual([1, 4, 2, 1, 2, 0]);

  // Dividing: the second folder's patients fail to move, and the rest is made on a second press.
  const loose = pictures(testInfo.outputPath("loose"), ["L-1/a.png", "L-2/a.png"]);
  await page.reload();
  await chooseFolder(page, loose);
  await expect(status).toHaveAttribute("data-phase", "done", { timeout: 60_000 });
  await page.goto(`/projects/${project.id}/data?view=folders`);
  await page.locator('[data-guide="folder-divide"]').click();
  const dialog = page.getByRole("dialog", { name: "Divide patients" });
  await dialog.getByText("A number of folders", { exact: true }).click();
  let moves = 0;
  await page.route("**/folders/move", (route) =>
    ++moves === 2 ? route.fulfill({ status: 500, json: {} }) : route.continue(),
  );
  await dialog.locator('[data-guide="divide-apply"]').click();
  await expect(dialog.locator('[data-guide="divide-stopped"]')).toContainText(
    "1 of 2 folders made.",
  );
  await expect(dialog.locator('[data-guide="divide-made"]')).toHaveCount(1);
  await expectNoViolations(page);
  await dialog.getByRole("button", { name: "Make the rest" }).click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  expect(await sizes()).toEqual([1, 4, 2, 1, 2, 1, 1, 0]);

  // Marco is the only name on his folder: making him a viewer opens it, and says so first.
  await page.goto(`/projects/${project.id}/members`);
  const row = page.getByRole("row").filter({ hasText: marco.email });
  await row.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Change role" }).click();
  const role = page.getByRole("dialog", { name: "Change role" });
  await role.getByRole("button", { name: /Role$/ }).click();
  await page.getByRole("option", { name: "Viewer" }).click();
  await expect(role.locator('[data-guide="folder-opens"]')).toHaveText(
    "Nobody is left on Marco: it opens to every reader.",
  );
  await expect(row).toContainText("Annotator");
  await expectNoViolations(page);
  await role.getByRole("button", { name: "Make viewer" }).click();
  await expect(row).toContainText("Viewer");
});
