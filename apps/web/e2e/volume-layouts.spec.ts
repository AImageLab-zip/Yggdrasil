/**
 * Layouts suited to the series (plugin API 1.3.0, `layoutsFor`): a NIfTI volume is one file the
 * stack viewer cannot page through, so its series offers no `stack` layout, and a manifest entry
 * whose default layout is `stack` opens it in the first layout that suits it (MPR).
 */
import { gzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { orientationPhantom } from "../../../scripts/seed/synthetic.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, toolbarMenu, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
import { LOCAL_SERVICES_ARGS } from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "mr",
      plugin: "ygg.volume@1",
      name: "MR",
      formats: ["dicom", "nifti"],
      deid: { profile: "ps3.15-basic" },
      layout: "stack",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

test("a NIfTI series offers no stack layout and opens in MPR", async ({ page }) => {
  test.setTimeout(120_000);
  const { project, sites } = await FreshProject.createActive("layouts", MANIFEST, ["Modena"]);
  const { series } = await project.createSeries(
    sites.get("Modena") ?? "",
    "LAY-001",
    "mr",
    "ygg.volume@1",
  );
  await project.uploadAsset(series, gzipSync(orientationPhantom("sform-las")), {
    kind: "asset",
    format: "nifti",
    mediaType: "application/gzip",
  });
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);

  const viewer = page.locator('[data-guide="volume-viewer"]');
  await expect(viewer).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
  await expect(viewer).toHaveAttribute("data-layout", "mpr");
  // One entry of the toolbar, which opens the layouts, each by its name.
  const layouts = await toolbarMenu(page, "viewer-layout");
  await expect
    .poll(() =>
      layouts
        .getByRole("radio")
        .evaluateAll((radios) => radios.map((radio) => radio.getAttribute("aria-label"))),
    )
    .toEqual(["Three planes", "One plane", "Three planes and 3D", "3D"]);
  await expect(page.locator('[data-guide="stack-viewer"]')).toHaveCount(0);
  await expect(page.getByText(/Unsupported format/)).toHaveCount(0);

  // A button shows the hand. The one plane's Axial, Sagittal and Coronal come under the layouts,
  // in the same entry, once that layout shows, each with its key.
  const button = page.locator('[data-guide="viewer-layout-plane"]');
  expect(await button.evaluate((element) => getComputedStyle(element).cursor)).toBe("pointer");
  await button.click();
  await expect(viewer).toHaveAttribute("data-layout", "plane");
  await expect(layouts.locator('[data-guide="volume-planes"]').getByRole("radio")).toHaveText([
    "AxialA",
    "SagittalS",
    "CoronalC",
  ]);
  // The entry closed, each layout has its key.
  await page.keyboard.press("Escape");
  for (const [key, layout] of [
    ["Shift+S", "plane"],
    ["Shift+T", "mpr-3d"],
    ["Shift+M", "mpr"],
  ] as const) {
    await page.keyboard.press(key);
    await expect(viewer).toHaveAttribute("data-layout", layout);
  }
});
