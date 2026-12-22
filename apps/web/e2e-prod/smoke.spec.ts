/**
 * The production smoke test: on the stack of deploy/compose.yml, behind Caddy
 * with TLS and the production CSP, a member signs in with an email code, unlocks their keys,
 * uploads one PNG through the real ingest (de-identified and encrypted in the browser, sent to
 * storage through the S3 host) and views it decrypted in the workspace, with no CSP violation.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { photoPng } from "@yggdrasil/scripts/synthetic";
import { FreshProject } from "../e2e/fresh.ts";
import { signInWithOtp, unlockWithDeviceKey } from "../e2e/helpers.ts";
import { enableViewerHooks, viewerHook } from "../e2e/viewer.ts";
import { recordCspViolations, smoke } from "./stack.ts";

const MANIFEST = readFileSync(
  new URL("../../../scripts/seed/manifest.json", import.meta.url),
  "utf8",
);

test("a member signs in, uploads a photo and views it, under the production CSP", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const violations = recordCspViolations(page);
  await page.addInitScript(enableViewerHooks);
  const { project } = await FreshProject.createActive("smoke", MANIFEST, ["Modena"]);
  const file = testInfo.outputPath("lesion.png");
  writeFileSync(file, photoPng());

  // Sign in with a code from the email on a browser that holds the admin's device key, which
  // unlocks the keys (and again after a reload).
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  expect(new URL(page.url()).origin).toBe(new URL(smoke.appUrl).origin);

  // Upload: the real ingest worker de-identifies the PNG; the container goes to the S3 host.
  const storage: string[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith(smoke.s3Url)) storage.push(request.method());
  });
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-upload"]').click();
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="upload-choose-files"]').click();
  await (await chooser).setFiles(file);
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText("1 file");
  await page.getByRole("textbox", { name: "Pseudonym" }).fill("SMOKE-001");
  const status = page.locator('[data-guide="upload-status"]');
  await page.locator('[data-guide="upload-review"]').click();
  await expect(status).toHaveAttribute("data-phase", "review");
  // Photos are flagged; nothing waits on a confirmation, only on the review itself.
  const reviewed = page.locator('[data-guide="upload-review-series"]');
  await expect(reviewed).toHaveCount(1);
  await expect(reviewed).toHaveAttribute("data-state", "done", { timeout: 60_000 });
  await page.locator('[data-guide="upload-start"]').click();
  await expect(status).toHaveText("Upload complete.", { timeout: 60_000 });
  expect(storage).toContain("PUT");

  // View it: decrypted in the browser from a presigned GET, decoded from memory.
  await page.goto(`/projects/${project.id}/workspace`);
  // The Workspace opens on the only item with work left.
  const viewer = page.locator('[data-guide="stack-viewer"]');
  await expect(viewer).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
  await expect(viewer.locator('[data-guide="stack-position"]')).toHaveText("Image 1 of 1");
  expect(storage).toContain("GET");
  const item = new URL(page.url()).searchParams.get("item");
  if (!item) throw new Error("no item open");
  // The synthetic photo: a dark lesion in the middle, skin in the corner.
  const photo = viewerHook(page, item);
  const near = (actual: number[], expected: number[]) => {
    for (const [i, value] of expected.entries()) {
      expect(Math.abs((actual[i] ?? 0) - value), `${actual} near ${expected}`).toBeLessThan(8);
    }
  };
  near((await photo.sampleImage([128, 96])).rgb, [92, 58, 44]);
  near((await photo.sampleImage([5, 5])).rgb, [222, 180, 150]);

  expect(violations, "CSP violations").toEqual([]);
});
