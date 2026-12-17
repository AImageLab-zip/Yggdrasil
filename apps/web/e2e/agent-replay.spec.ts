/**
 * Agent replays (`specs/replay/agent-v1.md`): a series whose attachment holds an agent's replay
 * (a synthetic one, no real data) offers it in the side bar; replaying it shows the agent's words,
 * follows its views (the window of each view), draws the objects' masks, steps through the run,
 * and shows each commit's card, without a plaintext Blob or URL.
 */
import { gzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { orientationPhantom } from "../../../scripts/seed/synthetic.ts";
import { REPLAY_MEDIA_TYPE } from "../src/replay/document.ts";
import { syntheticReplay } from "../src/replay/fixture.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithOtp, unlockHere, unlockWithDeviceKey } from "./helpers.ts";
import {
  enableViewerHooks,
  instrumentPlaintext,
  LOCAL_SERVICES_ARGS,
  leaks,
  volumeHook,
} from "./viewer.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["nifti"],
      deid: { profile: "ps3.15-basic" },
      layout: "mpr",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    {
      id: "trace",
      name: "Agent trace",
      type: "ygg.attachment.file@1",
      level: "series",
      modality: "ct",
    },
  ],
});

test.use({ launchOptions: { args: LOCAL_SERVICES_ARGS } });

test("an agent's replay plays over its series, read-only", async ({ page }) => {
  test.setTimeout(180_000);
  const { project, sites } = await FreshProject.createActive("replay", MANIFEST, ["Modena"]);
  const { series } = await project.createSeries(
    sites.get("Modena") ?? "",
    "REP-001",
    "ct",
    "ygg.volume@1",
  );
  await project.uploadAsset(series, gzipSync(orientationPhantom("sform-las")), {
    kind: "asset",
    format: "nifti",
    mediaType: "application/gzip",
  });
  // The phantom's grid is 41 × 37 × 33 voxels (i, j, k): the agent's array is (k, j, i).
  const replay = { ...syntheticReplay(), series, grid: { kind: "volume", shape: [33, 37, 41] } };
  const file = gzipSync(JSON.stringify(replay));
  const asset = await project.uploadAsset(
    series,
    file,
    { kind: "asset", format: "attachment", mediaType: REPLAY_MEDIA_TYPE },
    "derived",
  );
  await project.annotate(
    "trace@1",
    "ygg.attachment.file@1",
    { kind: "series", id: series },
    {
      body: {
        files: [
          { asset, name: "agent-replay.json.gz", mediaType: REPLAY_MEDIA_TYPE, size: file.length },
        ],
      },
    },
    [asset],
  );

  await page.addInitScript(enableViewerHooks);
  await page.addInitScript(instrumentPlaintext);
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);
  const viewer = page.locator('[data-guide="volume-viewer"]');
  await expect(viewer).toHaveAttribute("data-state", "ready", { timeout: 30_000 });

  await test.step("the side bar lists the replay", async () => {
    await page.locator('[data-guide="rail-replay"]').click();
    const entry = page.locator('[data-guide="replay-entry"]');
    await expect(entry).toContainText("claude-code · synthetic-model · high");
    await expect(entry).toContainText("3 objects · 2 committed");
    await entry.getByRole("button", { name: "Replay" }).click();
  });

  const player = page.locator('[data-guide="replay-player"]');
  await test.step("the player opens on the first step", async () => {
    // The agent's words: a subtitle over the viewer.
    await expect(page.locator('[data-guide="replay-caption"]')).toHaveText("Looking at the scan.");
    await expect(player.locator('[data-guide="replay-clock"]')).toContainText("Step 1 of 15");
    await expect(player.getByRole("alert")).toHaveCount(0);
  });

  await test.step("the viewer follows the agent's view: its window", async () => {
    await player.getByRole("button", { name: "Next step" }).click();
    await expect(player.locator('[data-guide="replay-clock"]')).toContainText("Step 2 of 15");
    await expect
      .poll(() => volumeHook(page, series).voi("axial"))
      .toEqual({ lower: -50, upper: 250 });
  });

  await test.step("a commit shows its card; the end shows both commits", async () => {
    for (let n = 0; n < 6; n++) await player.getByRole("button", { name: "Next step" }).click();
    await expect(player.locator('[data-guide="replay-clock"]')).toContainText("Step 8 of 15");
    const card = page.locator('[data-guide="replay-commit"]');
    await expect(card).toContainText("liver");
    await expect(card.locator('[data-guide="replay-confidence"]')).toHaveAttribute(
      "aria-label",
      "Confidence 4/5",
    );
    await expect(card).toContainText("Good.");
    await player.getByRole("slider", { name: "Position" }).focus();
    await page.keyboard.press("End");
    await expect(player.locator('[data-guide="replay-clock"]')).toContainText("Step 15 of 15");
    await expect(page.locator('[data-guide="replay-commit"]')).toContainText("spleen");
  });

  await test.step("closing the replay gives the viewer back", async () => {
    await player.getByRole("button", { name: "Close replay" }).click();
    await expect(player).toHaveCount(0);
    await expect(viewer).toHaveAttribute("data-state", "ready");
  });
  expect(await leaks(page)).toEqual([]);
});
