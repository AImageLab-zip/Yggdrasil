/**
 * More of the app and the landing site under the production CSP: the DICOM ingest and the volume
 * viewer (decode and volume workers, WebAssembly, WebGL), the setup wizard, the public request
 * form, and the docs with their search. Each test fails on any CSP violation.
 */
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, test } from "@playwright/test";
import { ctSeries, type PixelEncoding } from "@yggdrasil/scripts/synthetic";
import { FreshProject } from "../e2e/fresh.ts";
import { signInAsSuperadmin, signInWithOtp, unlockWithDeviceKey } from "../e2e/helpers.ts";
import { recordCspViolations, smoke } from "./stack.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic" },
      layout: "mpr",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "finding",
      name: "Finding",
      type: "ygg.classification.single@1",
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
});

interface CharLs {
  JpegLSEncoder: new () => {
    getDecodedBuffer(frame: object): Uint8Array;
    encode(): void;
    getEncodedBuffer(): Uint8Array;
    delete(): void;
  };
}

/** JPEG-LS, so the viewer decodes with the WebAssembly codec in its decode worker. */
async function jpegLs(): Promise<PixelEncoding> {
  const require = createRequire(import.meta.url);
  const factory = require("@cornerstonejs/codec-charls/wasmjs") as () => Promise<CharLs>;
  const charls = await factory();
  return {
    transferSyntax: "1.2.840.10008.1.2.4.80",
    encode(pixels, columns, rows) {
      const encoder = new charls.JpegLSEncoder();
      const frame = { width: columns, height: rows, bitsPerSample: 12, componentCount: 1 };
      encoder.getDecodedBuffer(frame).set(pixels);
      encoder.encode();
      const bitstream = Uint8Array.from(encoder.getEncodedBuffer());
      encoder.delete();
      return bitstream;
    },
  };
}

test("a CT series: DICOM ingest, the MPR viewer and the task panel", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  const violations = recordCspViolations(page);
  const { project } = await FreshProject.createActive("csp", MANIFEST, ["Modena"]);
  const series = ctSeries("Doe^Jane", {
    slices: 8,
    size: 32,
    patientId: "MRN-9",
    encoding: await jpegLs(),
  });
  const paths = series.files.map((bytes, i) => {
    const path = testInfo.outputPath(`ct-${i}.dcm`);
    writeFileSync(path, bytes);
    return path;
  });

  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.getByRole("link", { name: project.title }).click();
  await page.locator('[data-guide="project-upload"]').click();
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-guide="upload-choose-files"]').click();
  await (await chooser).setFiles(paths);
  await expect(page.locator('[data-guide="upload-scan"]')).toContainText("8 files");
  await page.getByRole("textbox", { name: "Pseudonym" }).fill("CSP-001");
  const status = page.locator('[data-guide="upload-status"]');
  await page.locator('[data-guide="upload-review"]').click();
  await expect(status).toHaveAttribute("data-phase", "review");
  await expect(page.locator('[data-guide="upload-review-series"]')).toHaveAttribute(
    "data-state",
    "done",
  );
  await page.locator('[data-guide="upload-start"]').click();
  await expect(status).toHaveText("Upload complete.", { timeout: 60_000 });

  await page.goto(`/projects/${project.id}/workspace`);
  // The Workspace opens on the only item with work left, ready to annotate.
  // The three planes of the volume viewer, laid out from the decrypted, decoded instances.
  await expect(page.locator('[data-guide="volume-viewer"]')).toHaveAttribute(
    "data-loaded",
    "true",
    { timeout: 30_000 },
  );
  for (const plane of ["axial", "sagittal", "coronal"]) {
    await expect(page.locator(`[data-guide="volume-${plane}"]`)).toBeVisible();
  }
  // The tour starts by itself on a first visit: leave it, then answer the finding.
  await page.getByRole("button", { name: "Close the guide" }).click();
  await expect(page.locator('[data-guide="workspace"][data-annotating]')).toBeVisible();
  // The radio's drawn circle covers its input; the click lands on the label either way.
  await page.getByRole("radio", { name: "Lesion" }).click({ force: true });
  await expect(page.getByRole("radio", { name: "Lesion" })).toBeChecked();

  expect(violations, "CSP violations").toEqual([]);
});

test("the setup wizard of a new project", async ({ page }) => {
  const violations = recordCspViolations(page);
  const project = await FreshProject.createShell("wizard");
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  const card = page.locator('[data-guide="project-card"]').filter({ hasText: project.title });
  await card.locator('[data-guide="project-setup"]').click();
  await expect(page.getByRole("heading", { name: `Set up ${project.title}` })).toBeVisible();
  // The tour starts by itself the first time: leave it, then the first question and its preview.
  await expect(page.locator(".driver-popover")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator('[data-guide="guided-questions"]').click();
  await page.locator('[data-guide="guided-option"][data-option="ygg.volume@1"]').click();
  await page.locator('[data-guide="guided-choose"]').click();
  await expect(page.locator('[data-guide="workspace-preview-shell"]')).toBeVisible();
  expect(violations, "CSP violations").toEqual([]);
});

test("a superadmin's passkey and the console", async ({ page }) => {
  const violations = recordCspViolations(page);
  // WebAuthn with the virtual authenticator, for the stack's RP ID (YGG_WEBAUTHN_RP_ID).
  await signInAsSuperadmin(page);
  const sections = page.getByRole("region", { name: "Console sections" });
  await sections.getByRole("link", { name: "All projects" }).click();
  await expect(page.locator('[data-guide="console-projects"]')).toBeVisible();
  // The status page: every probe of the production stack answers.
  await sections.getByRole("link", { name: "Status" }).click();
  await expect(page.locator('[data-guide="console-health-status"]')).toHaveText(
    "Services reachable",
  );
  expect(violations, "CSP violations").toEqual([]);
});

test("the public request form", async ({ page }) => {
  const violations = recordCspViolations(page);
  await page.goto("/request");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.getByRole("textbox", { name: "Email" }).fill("someone@example.org");
  // The API names the landing site's legal texts (YGG_SITE_URL, passed by compose).
  const terms = page.locator('[data-guide="request-terms"] [data-guide="legal-terms"]');
  await expect(terms).toHaveAttribute("href", `${smoke.siteUrl}/terms/`);
  expect(violations, "CSP violations").toEqual([]);
});

test("the landing site and its docs search", async ({ page }) => {
  const violations = recordCspViolations(page);
  await page.goto(`${smoke.siteUrl}/`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  for (const path of ["/docs/", "/docs/install/", "/security/", "/privacy/", "/terms/"]) {
    await page.goto(`${smoke.siteUrl}${path}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  }
  // Starlight's search (Pagefind: WebAssembly and index fragments from the same host).
  await page.getByRole("button", { name: "Search" }).first().click();
  await page
    .getByRole("dialog", { name: "Search" })
    .getByRole("textbox", { name: "Search" })
    .fill("backup");
  await expect(page.locator(".pagefind-ui__result").first()).toBeVisible({ timeout: 15_000 });
  expect(violations, "CSP violations").toEqual([]);
});
