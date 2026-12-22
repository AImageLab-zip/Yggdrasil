/**
 * Agent replays (`specs/replay/agent-v1.md`): a series whose attachment holds an agent's replay
 * (a synthetic one, no real data) offers it in the side bar; replaying it puts the run's steps in
 * the work column and the player under the image (the agent's words, what it does, the steps),
 * follows its views (the window of each view), steps with the keys, shows each commit, sums the
 * run up at the end, and stays accessible, without a plaintext Blob or URL.
 */
import { gzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { orientationPhantom } from "../../../scripts/seed/synthetic.ts";
import { REPLAY_MEDIA_TYPE } from "../src/replay/document.ts";
import { syntheticReplay } from "../src/replay/fixture.ts";
import { expectNoViolations } from "./axe.ts";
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
  // Under reduced motion a run opens paused on its first step: the reader starts it.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await signInWithOtp(page, project.admin.email);
  await unlockWithDeviceKey(page, project.admin.device);
  await page.goto(`/projects/${project.id}/workspace?item=${series}`);
  await unlockHere(page);
  const viewer = page.locator('[data-guide="volume-viewer"]');
  await expect(viewer).toHaveAttribute("data-state", "ready", { timeout: 30_000 });

  await test.step("the side bar lists the run: model, host, length and outcome", async () => {
    await page.locator('[data-guide="rail-replay"]').click();
    const entry = page.locator('[data-guide="replay-entry"]');
    await expect(entry).toContainText("synthetic-model");
    await expect(entry).toContainText("claude-code · high effort");
    await expect(entry).toContainText("15 steps");
    await expect(entry).toContainText("2 of 3 objects committed");
    await entry.getByRole("button", { name: "Play the run of synthetic-model" }).click();
  });

  const player = page.locator('[data-guide="replay-player"]');
  const run = page.locator('[data-guide="replay-run"]');
  const clock = player.locator('[data-guide="replay-clock"]');
  await test.step("the run opens in the work column and the player, on its first step", async () => {
    // The list gives the image its room back; the run's steps take the tasks' place.
    await expect(page.locator('[data-guide="replay-list"]')).toHaveCount(0);
    await expect(run.locator('[data-guide="replay-run-model"]')).toHaveText("synthetic-model");
    await expect(run.locator('[data-guide="replay-step"]')).toHaveCount(15);
    await expect(player.locator('[data-guide="replay-model"]')).toHaveText("synthetic-model");
    // The agent's words under the image, not over it.
    await expect(player.locator('[data-guide="replay-caption"]')).toHaveText(
      "Looking at the scan.",
    );
    await expect(clock).toContainText("Step 1 of 15");
    await expect(player.getByRole("alert")).toHaveCount(0);
    // The list's Play left with the list: the focus is on the player's.
    await expect(player.locator('[data-guide="replay-play"]')).toBeFocused();
  });

  await test.step("the arrow keys step; the viewer follows the agent's view", async () => {
    await page.keyboard.press("ArrowRight");
    await expect(clock).toContainText("Step 2 of 15");
    await expect
      .poll(() => volumeHook(page, series).voi("axial"))
      .toEqual({ lower: -50, upper: 250 });
    // The slice has the number the viewer's own counter shows.
    const slice = page.locator('[data-guide="volume-axial"] [data-guide="volume-position"]');
    await expect
      .poll(async () => `Looks at slice ${/\d+/.exec(await slice.innerText())?.[0]}`)
      .toBe(await player.locator('[data-guide="replay-doing"]').innerText());
  });

  await test.step("a step of the work column jumps there: a commit shows over the image", async () => {
    await run.getByRole("button", { name: /Commits liver/ }).click();
    await expect(clock).toContainText("Step 8 of 15");
    await expect(run.locator('[aria-current="step"]')).toContainText("Good.");
    await expect(page.locator('[data-guide="replay-commit"]')).toHaveText("Committed liver");
    await expect(
      run.locator('[aria-current="step"] [data-guide="replay-confidence"]'),
    ).toHaveAttribute("aria-label", "Confidence 4/5");
    await expectNoViolations(page);
  });

  await test.step("the cheat sheet lists the replay's keys", async () => {
    await page.keyboard.press("?");
    const sheet = page.getByRole("dialog");
    await expect(sheet).toContainText("Agent replay");
    await expect(sheet).toContainText("Play or pause the replay");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
  });

  await test.step("the end sums the run up", async () => {
    await player.getByRole("slider", { name: "Steps of the run" }).focus();
    await page.keyboard.press("End");
    await expect(clock).toContainText("Step 15 of 15");
    const end = player.locator('[data-guide="replay-end"]');
    await expect(end).toContainText("Run finished");
    await expect(end).toContainText("2 of 3 objects committed");
    await expect(end.locator('[data-guide="replay-committed"]')).toHaveText(["liver", "spleen"]);
    await expect(end.getByRole("button", { name: "Watch again" })).toBeVisible();
    await expectNoViolations(page);
  });

  await test.step("closing the replay gives the viewer and the tasks back", async () => {
    await player.getByRole("button", { name: "Close replay" }).click();
    await expect(player).toHaveCount(0);
    // …and the focus, lost with the player, on the side bar's Replay.
    await expect(page.locator('[data-guide="rail-replay"]')).toBeFocused();
    await expect(run).toHaveCount(0);
    await expect(page.locator('[data-guide="task-panel"]')).toBeVisible();
    await expect(viewer).toHaveAttribute("data-state", "ready");
  });
  expect(await leaks(page)).toEqual([]);
});
